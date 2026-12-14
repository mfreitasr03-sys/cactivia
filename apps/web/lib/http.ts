import { NextResponse, type NextRequest } from 'next/server';
import { MembershipError, TenantContextError } from '@retorna/db';
import { TenancyError, type TenancyErrorCode } from '@retorna/core/tenancy';
import { ImportError, type ImportErrorCode } from '@retorna/core/imports';
import { RecordsError, type RecordsErrorCode } from '@retorna/core/records';
import { RecoveryError, type RecoveryErrorCode } from '@retorna/core/recovery';
import { WhatsAppError, type WhatsAppErrorCode } from '@retorna/core/messaging';
import { DiagnosisError, type DiagnosisErrorCode } from '@retorna/core/diagnosis';
import { getDb } from './db';
import { getEnv } from './env';
import { AuthError } from './auth/errors';
import { NO_STORE } from './supabase/cookies';
import { createAuthClient, type AuthClient } from './supabase/server';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': NO_STORE, ...headers },
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Identificador de rota/corpo que não é UUID vira o mesmo 404 de
 * inexistente (anti-enumeração), nunca 500 de cast no banco.
 */
export function assertUuidParams(...values: unknown[]) {
  for (const v of values) if (!isUuid(v)) throw new HttpError(404, 'not_found');
}

const TENANCY_STATUS: Record<TenancyErrorCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  org_creation_not_allowed: 403,
  member_not_found: 404,
  already_member: 409,
  last_owner: 409,
  invitation_invalid: 409,
  invitation_expired: 409,
  invitation_used: 409,
  invitation_revoked: 409,
  invitation_email_mismatch: 409,
  concurrent_modification: 409,
};

const IMPORT_STATUS: Record<ImportErrorCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  job_not_found: 404,
  invalid_state: 409,
  part_conflict: 409,
  concurrent_modification: 409,
  part_too_large: 413,
  file_too_large: 413,
  invalid_file: 422,
  declaration_version_not_approved: 422,
  upload_quota_exceeded: 429,
};

const RECORDS_STATUS: Record<RecordsErrorCode, number> = {
  contact_not_found: 404,
  forbidden: 403,
};

const WHATSAPP_STATUS: Record<WhatsAppErrorCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  candidate_not_found: 404,
  approach_not_found: 404,
  no_whatsapp_channel: 422,
  handoff_not_allowed: 409,
};

const DIAGNOSIS_STATUS: Record<DiagnosisErrorCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  plan_not_found: 404,
  list_not_found: 404,
  sending_disabled: 409,
  not_pending: 409,
  eligibility_unverified: 409,
};

const RECOVERY_STATUS: Record<RecoveryErrorCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  list_not_found: 404,
  candidate_not_found: 404,
  universe_too_large: 422,
};

/** Converte erros em respostas sem detalhes internos nem dados pessoais. */
export function toErrorResponse(e: unknown) {
  if (e instanceof HttpError) return json({ error: e.code }, e.status);
  if (e instanceof RecordsError) {
    return json({ error: e.code }, RECORDS_STATUS[e.code]);
  }
  if (e instanceof WhatsAppError) {
    return json({ error: e.code }, WHATSAPP_STATUS[e.code]);
  }
  if (e instanceof DiagnosisError) {
    return json({ error: e.code }, DIAGNOSIS_STATUS[e.code]);
  }
  if (e instanceof RecoveryError) {
    return json({ error: e.code }, RECOVERY_STATUS[e.code]);
  }
  if (e instanceof ImportError) {
    const retry = e.code === 'concurrent_modification' ? { retry: true } : {};
    return json({ error: e.code, ...retry }, IMPORT_STATUS[e.code]);
  }
  if (e instanceof AuthError)
    return json({ error: e.code }, e.code === 'unauthenticated' ? 401 : 403);
  // Não membro ou organização inexistente/suspensa: 404, sem revelar qual.
  if (e instanceof MembershipError || e instanceof TenantContextError) {
    return json({ error: 'not_found' }, 404);
  }
  if (e instanceof TenancyError) {
    const retry = e.code === 'concurrent_modification' ? { retry: true } : {};
    return json({ error: e.code, ...retry }, TENANCY_STATUS[e.code]);
  }
  console.error('Erro não tratado na API:', (e as Error)?.name ?? 'desconhecido');
  return json({ error: 'internal_error' }, 500);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** CSRF: métodos que alteram estado exigem Origin igual à base da aplicação. */
export function assertSameOrigin(request: NextRequest, appBaseUrl: string) {
  if (SAFE_METHODS.has(request.method)) return;
  if (request.headers.get('origin') !== new URL(appBaseUrl).origin) {
    throw new HttpError(403, 'origin_mismatch');
  }
}

export const JSON_BODY_MAX_BYTES = 64 * 1024;
/** Declaração de importação carrega o columnMap (até 200 colunas). */
export const JSON_BODY_LARGE_MAX_BYTES = 512 * 1024;

/**
 * Corpo JSON com teto de tamanho e Content-Type exigido (auditoria M5):
 * sem teto, rota não autenticada aceitava corpo arbitrário. O teto vale
 * no stream (Content-Length mentiroso não passa) e estouro é 413.
 */
export async function readJson(
  request: NextRequest,
  maxBytes: number = JSON_BODY_MAX_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(\s*;.*)?$/i.test(contentType.trim())) {
    throw new HttpError(415, 'unsupported_media_type');
  }
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'payload_too_large');
  }
  let text: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'payload_too_large');
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(buf);
  } else {
    text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new HttpError(413, 'payload_too_large');
    }
  }
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // corpo inválido
  }
  throw new HttpError(400, 'invalid_json');
}

export interface RouteContext {
  supabase: AuthClient;
  env: ReturnType<typeof getEnv>;
  db: ReturnType<typeof getDb>;
}

/**
 * Envoltório de todo handler: verifica Origin, cria o cliente Auth da requisição,
 * mapeia erros e aplica na resposta os cookies (renovados/limpos) e o
 * Cache-Control: private, no-store.
 */
export async function handle(
  request: NextRequest,
  fn: (ctx: RouteContext) => Promise<NextResponse>,
): Promise<NextResponse> {
  const env = getEnv();
  const { supabase, apply } = createAuthClient(request);
  let response: NextResponse;
  try {
    assertSameOrigin(request, env.APP_BASE_URL);
    response = await fn({ supabase, env, db: getDb() });
  } catch (e) {
    response = toErrorResponse(e);
  }
  return apply(response);
}

/** Redirecionamento só para caminhos internos (evita open redirect). */
export function safeNextPath(next: string | null | undefined): string {
  if (!next) return '/';
  // Controles (tab/newline/CR) são removidos pelo parser de URL do
  // navegador: '/%09/evil.com' viraria '//evil.com' (auditoria M1).
  // Espaço e controles em qualquer posição invalidam o caminho.
  // eslint-disable-next-line no-control-regex -- controles são o alvo da checagem
  if (/[\u0000-\u0020\u007f]/.test(next)) return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  return next;
}
