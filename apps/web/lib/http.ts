import { NextResponse, type NextRequest } from 'next/server';
import { MembershipError, TenantContextError } from '@retorna/db';
import { TenancyError, type TenancyErrorCode } from '@retorna/core/tenancy';
import { ImportError, type ImportErrorCode } from '@retorna/core/imports';
import { RecordsError, type RecordsErrorCode } from '@retorna/core/records';
import { RecoveryError, type RecoveryErrorCode } from '@retorna/core/recovery';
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

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': NO_STORE } });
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
};

const RECORDS_STATUS: Record<RecordsErrorCode, number> = {
  contact_not_found: 404,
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

export async function readJson(request: NextRequest): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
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
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  return next;
}
