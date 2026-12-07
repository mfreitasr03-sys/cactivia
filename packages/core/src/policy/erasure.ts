import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { withMember, type Database, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import type { MemberCtx } from '../imports';
import { SuppressionError, type ErasureIdentities } from './suppression';
import {
  requireKeyring,
  suppressionHmac,
  suppressionHmacExternalRef,
  suppressionHmacsAllVersions,
  suppressionHmacsExternalRefAllVersions,
} from './suppression-hmac';
import {
  buildErasureCanonical,
  loadErasureSigner,
  type ErasureIdentityTuple,
} from './erasure-signing';

/**
 * Exclusão de contato (D12, PR 2.7c-1) — invólucro da fronteira única.
 *
 * A operação transacional vive INTEIRAMENTE no banco, em
 * app.erase_contact(...) (migration 0019): é o único objeto executável
 * por retorna_app para exclusão — as funções auxiliares (auditoria e
 * marcação) tiveram o EXECUTE revogado e os DMLs diretos exclusivos da
 * exclusão foram revogados do papel web. Nenhum efeito parcial é
 * alcançável por SQL direto.
 *
 * Autorização criptográfica (A2): este serviço lê as identidades do
 * contato, calcula os HMACs de supressão com o keyring (a chave HMAC
 * nunca sai do servidor) e ASSINA o canônico da operação com a chave
 * privada Ed25519 do servidor. O banco reconstrói o canônico a partir do
 * seu próprio snapshot e verifica a assinatura com a chave pública
 * (pgsodium) antes de qualquer efeito: omitir, trocar ou adulterar
 * qualquer identificador, HMAC, ator, motivo ou requestRef invalida a
 * operação.
 *
 * Protocolo B2: no máximo DUAS tentativas, cada uma uma invocação
 * independente de withMember chamando a função (que faz snapshot →
 * locks → releitura → comparação internamente). Divergência entre o
 * conjunto assinado e o snapshot do banco → 'erasure_unstable' sem
 * efeitos; a segunda tentativa relê e reassina tudo.
 *
 * Orçamento de tempo (D4): prazo total monotônico de 25 s
 * (performance.now). Cada tentativa limita lock_timeout e
 * statement_timeout ao orçamento restante, e um watchdog cancela
 * ativamente o backend (pg_cancel_backend) se o prazo expirar no meio
 * da tentativa — a conexão de controle é reservada ANTES da transação,
 * para estar disponível mesmo com o pool ocupado. Esgotamento do
 * orçamento e 57014 são ERROS OPERACIONAIS (exceções), não desfechos.
 */

export const ERASURE_ROLES = ['owner', 'admin'] as const;
export const ERASURE_REASON_CODES = ['titular_request', 'legal_order', 'internal_review'] as const;
export type ErasureReasonCode = (typeof ERASURE_REASON_CODES)[number];

/** Limites D4 — derivados do benchmark documentado (margem ≥ 2×). */
export const ERASURE_LIMITS = {
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 15_000,
  totalDeadlineMs: 25_000,
  maxAffectedRows: 20_000,
} as const;

export class ErasureError extends Error {
  constructor(public readonly code: 'forbidden' | 'invalid_input') {
    super(`erasure: ${code}`);
    this.name = 'ErasureError';
  }
}

/** Erro operacional: orçamento de tempo esgotado ou statement cancelado. */
export class ErasureTimeoutError extends Error {
  constructor(message = 'erasure: total deadline exceeded') {
    super(message);
    this.name = 'ErasureTimeoutError';
  }
}

/** Erro operacional: chave de assinatura ausente no servidor (falha fechada). */
export class ErasureSigningError extends Error {
  constructor() {
    super('erasure: signing key unavailable');
    this.name = 'ErasureSigningError';
  }
}

export interface ErasureCounts {
  channels: number;
  permissions: number;
  timelineEvents: number;
  observations: number;
  externalRefs: number;
  dealsDetached: number;
  /** Negócios sem empresa: preservados como histórico anonimizado (marca D12). */
  dealsAnonymized: number;
  stagingRows: number;
}

export type ErasureOutcome =
  | {
      status: 'erased';
      counts: ErasureCounts;
      suppressionsEnsured: number;
      /** Arquivos-fonte: o expurgo de bytes é do PR 2.7c-3. */
      filePurge: 'pending' | 'not_applicable';
    }
  | { status: 'contact_not_found' }
  | { status: 'erasure_busy' }
  | { status: 'erasure_unstable' }
  | { status: 'erasure_requires_async'; counts: ErasureCounts };

interface IdentitySnapshot {
  companyId: string | null;
  fullName: string | null;
  channels: { channel: string; value: string }[];
  externalRefs: { dataSourceId: string; externalId: string }[];
}

async function readIdentity(tx: Tx, contactId: string): Promise<IdentitySnapshot | null> {
  const contact = await tx.execute<{ companyId: string | null; fullName: string | null }>(sql`
    select company_id as "companyId", full_name as "fullName"
      from app.contacts where id = ${contactId}`);
  if (!contact.rows[0]) return null;
  const channels = await tx.execute<{ channel: string; value: string }>(sql`
    select channel, value_normalized as value from app.contact_channels
     where contact_id = ${contactId} order by channel, value_normalized`);
  const refs = await tx.execute<{ dataSourceId: string; externalId: string }>(sql`
    select data_source_id as "dataSourceId", external_id as "externalId"
      from app.external_refs
     where contact_id = ${contactId} and entity_type = 'contact'
     order by data_source_id, external_id`);
  return {
    companyId: contact.rows[0].companyId,
    fullName: contact.rows[0].fullName,
    channels: channels.rows,
    externalRefs: refs.rows,
  };
}

function identitiesOf(snap: IdentitySnapshot): ErasureIdentities {
  return {
    emails: snap.channels.filter((c) => c.channel === 'email').map((c) => c.value),
    phones: [...new Set(snap.channels.filter((c) => c.channel !== 'email').map((c) => c.value))],
    externalRefs: snap.externalRefs,
  };
}

async function assertErasureRole(tx: Tx, userId: string): Promise<void> {
  const { rows } = await tx.execute<{ role: string }>(sql`
    select role from app.memberships where user_id = ${userId} and status = 'active'`);
  const role = rows[0]?.role;
  if (!role || !(ERASURE_ROLES as readonly string[]).includes(role)) {
    throw new ErasureError('forbidden');
  }
}

/** Tuplas assinadas: identificador + HMAC atual + HMACs de todas as versões. */
function tuplesOf(
  orgId: string,
  ring: SuppressionKeyring,
  ids: ErasureIdentities,
): ErasureIdentityTuple[] {
  const hex = (b: Buffer) => b.toString('hex');
  const tuples: ErasureIdentityTuple[] = [];
  for (const email of ids.emails) {
    tuples.push({
      kind: 'email',
      origin: '',
      value: email,
      hmac: hex(suppressionHmac(ring, orgId, 'email', email, ring.currentVersion)),
      allHmacs: suppressionHmacsAllVersions(ring, orgId, 'email', email)
        .map((c) => hex(c.hmac))
        .sort(),
    });
  }
  for (const phone of ids.phones) {
    tuples.push({
      kind: 'phone',
      origin: '',
      value: phone,
      hmac: hex(suppressionHmac(ring, orgId, 'phone', phone, ring.currentVersion)),
      allHmacs: suppressionHmacsAllVersions(ring, orgId, 'phone', phone)
        .map((c) => hex(c.hmac))
        .sort(),
    });
  }
  for (const ref of ids.externalRefs) {
    tuples.push({
      kind: 'external_ref',
      origin: ref.dataSourceId,
      value: ref.externalId,
      hmac: hex(
        suppressionHmacExternalRef(
          ring,
          orgId,
          ref.dataSourceId,
          ref.externalId,
          ring.currentVersion,
        ),
      ),
      allHmacs: suppressionHmacsExternalRefAllVersions(
        ring,
        orgId,
        ref.dataSourceId,
        ref.externalId,
      )
        .map((b) => hex(b))
        .sort(),
    });
  }
  return tuples;
}

function pgCode(e: unknown): string | undefined {
  let code = (e as { code?: string }).code;
  let cause = (e as { cause?: unknown }).cause;
  while (!code && cause && typeof cause === 'object') {
    code = (cause as { code?: string }).code;
    cause = (cause as { cause?: unknown }).cause;
  }
  return code;
}

type CancelClient = {
  query(text: string, values: unknown[]): Promise<unknown>;
  release(): void;
};

export interface ErasureHooks {
  /** Somente testes: executado após cada pré-leitura, fora de transação. */
  afterPreRead?: (attempt: number) => Promise<void>;
  /** Somente testes: substitui o teto de registros afetados. */
  maxAffectedRowsOverride?: number;
  /** Somente testes: fonte monotônica injetável (padrão: performance.now). */
  monotonicNow?: () => number;
  /** Somente testes: substitui o prazo total de 25 s (watchdog real). */
  totalDeadlineMsOverride?: number;
  /**
   * Somente testes: chamado quando o watchdog solicita o cancelamento do
   * backend da tentativa. `canceled` é o retorno de pg_cancel_backend
   * (true = o sinal foi enviado ao backend correto).
   */
  onWatchdogCancel?: (info: { pid: number; canceled: boolean }) => void;
}

interface FunctionResult {
  outcome: string;
  counts?: ErasureCounts;
  suppressionsEnsured?: number;
  filePurge?: 'pending' | 'not_applicable';
}

export async function eraseContact(
  db: Database,
  ctx: MemberCtx,
  keyring: SuppressionKeyring | null,
  input: { contactId: string; reasonCode: ErasureReasonCode; requestRef?: string },
  hooks: ErasureHooks = {},
): Promise<ErasureOutcome> {
  const ring = requireKeyring(keyring);
  if (!(ERASURE_REASON_CODES as readonly string[]).includes(input.reasonCode)) {
    throw new ErasureError('invalid_input');
  }
  if (input.requestRef !== undefined && !/^[A-Za-z0-9._:-]{1,100}$/.test(input.requestRef)) {
    throw new ErasureError('invalid_input');
  }
  const signer = loadErasureSigner();
  if (!signer) throw new ErasureSigningError();

  // Prazo total medido EXCLUSIVAMENTE com relógio monotônico.
  const monotonicNow = hooks.monotonicNow ?? (() => performance.now());
  const deadlineMs = hooks.totalDeadlineMsOverride ?? ERASURE_LIMITS.totalDeadlineMs;
  const startedAt = monotonicNow();
  const remainingMs = () => deadlineMs - (monotonicNow() - startedAt);

  for (let attempt = 1; attempt <= 2; attempt++) {
    // Pré-leitura FORA da transação da tentativa (leitura própria).
    const pre = await withMember(db, ctx, async (tx) => {
      await assertErasureRole(tx, ctx.userId);
      return readIdentity(tx, input.contactId);
    });
    if (!pre) return { status: 'contact_not_found' };
    await hooks.afterPreRead?.(attempt);

    const tuples = tuplesOf(ctx.organizationId, ring, identitiesOf(pre));
    const canonical = buildErasureCanonical({
      organizationId: ctx.organizationId,
      contactId: input.contactId,
      actorUserId: ctx.userId,
      reasonCode: input.reasonCode,
      requestRef: input.requestRef,
      signingKeyId: signer.keyId,
      suppressionVersion: ring.currentVersion,
      tuples,
    });
    const signature = signer.sign(canonical);

    const remaining = remainingMs();
    if (remaining <= 0) throw new ErasureTimeoutError();
    const lockMs = Math.max(1, Math.min(ERASURE_LIMITS.lockTimeoutMs, Math.floor(remaining)));
    const stmtMs = Math.max(1, Math.min(ERASURE_LIMITS.statementTimeoutMs, Math.floor(remaining)));

    // Conexão de controle do watchdog: reservada ANTES da transação, para
    // o cancelamento não disputar conexão com o pool ocupado.
    const cancelClient: CancelClient = await db.$client.connect();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await withMember(db, ctx, async (tx) => {
        await tx.execute(sql`select set_config('lock_timeout', ${String(lockMs)}, true)`);
        await tx.execute(sql`select set_config('statement_timeout', ${String(stmtMs)}, true)`);
        const pidRows = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const pid = pidRows.rows[0]!.pid;
        // O watchdog é o cancelador primário: dispara 100 ms ANTES do
        // statement_timeout da tentativa, que permanece como rede de
        // segurança. Antes, ambos usavam o mesmo instante — o
        // statement_timeout sempre vencia (ou disputava) o cancelamento e
        // o watchdog nunca era o mecanismo que efetivamente cancelava.
        const watchdogDelayMs = Math.max(0, stmtMs - 100);
        watchdog = setTimeout(() => {
          void (async () => {
            let canceled = false;
            try {
              const res = (await cancelClient.query('select pg_cancel_backend($1) as canceled', [
                pid,
              ])) as { rows: Array<{ canceled: boolean }> };
              canceled = res.rows[0]?.canceled ?? false;
            } catch {
              // pg_cancel_backend falhou: o hook observa canceled=false.
            }
            try {
              hooks.onWatchdogCancel?.({ pid, canceled });
            } catch {
              // Hook de teste: nunca pode derrubar o watchdog.
            }
          })();
        }, watchdogDelayMs);
        const rows = await tx.execute<{ result: FunctionResult }>(sql`
          select app.erase_contact(
            ${input.contactId}::uuid, ${input.reasonCode}, ${input.requestRef ?? null},
            ${signer.keyId}, ${ring.currentVersion},
            ${JSON.stringify(tuples)}::jsonb, ${'\\x' + signature.toString('hex')}::bytea,
            ${hooks.maxAffectedRowsOverride ?? ERASURE_LIMITS.maxAffectedRows}) as result`);
        return rows.rows[0]!.result;
      });
      if (result.outcome === 'erased') {
        return {
          status: 'erased',
          counts: result.counts!,
          suppressionsEnsured: result.suppressionsEnsured!,
          filePurge: result.filePurge!,
        };
      }
      if (result.outcome === 'contact_not_found') return { status: 'contact_not_found' };
      if (result.outcome === 'erasure_requires_async') {
        return { status: 'erasure_requires_async', counts: result.counts! };
      }
      // erasure_unstable: divergência — no máximo UMA segunda tentativa.
      if (attempt === 2) return { status: 'erasure_unstable' };
      if (remainingMs() <= 0) throw new ErasureTimeoutError();
      continue;
    } catch (e) {
      const code = pgCode(e);
      if (code === '55P03') return { status: 'erasure_busy' };
      if (code === '57014') throw new ErasureTimeoutError('erasure: statement canceled (57014)');
      if (code === '42501') throw new ErasureError('forbidden');
      throw e;
    } finally {
      if (watchdog) clearTimeout(watchdog);
      cancelClient.release();
    }
  }
  return { status: 'erasure_unstable' };
}

export { SuppressionError };
