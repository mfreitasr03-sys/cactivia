import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { withMember, type Database, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import { recordAudit } from '../audit';
import type { MemberCtx } from '../imports';
import { ensureErasureSuppressions, SuppressionError, type ErasureIdentities } from './suppression';
import { requireKeyring } from './suppression-hmac';

/**
 * Exclusão de contato (D12, PR 2.7c-1) — núcleo transacional.
 *
 * Contrato (docs de decisão da Etapa 2.7c):
 * - Só owner/admin; organização sempre do contexto autenticado (withMember).
 * - Antes de apagar, garante block 'erasure' (all/all) para TODOS os
 *   identificadores conhecidos: e-mail, telefone/WhatsApp (identidade
 *   compartilhada 'phone') e cada referência externa (identidade
 *   'external_ref' com a origem no domínio HMAC). Sem valor em claro fora
 *   do banco canônico: blocks guardam só HMAC.
 * - Protocolo de locks (B2): pré-leitura fora da transação → transação
 *   independente → locks consultivos na MESMA ordem/formato da
 *   consolidação → releitura → conjuntos divergentes = rollback integral
 *   e, no máximo, UMA segunda transação independente. Nenhum lock é
 *   adquirido depois da releitura. lock_timeout → 'erasure_busy' sem
 *   retry. Divergência persistente → 'erasure_unstable' sem alterações.
 * - Limites (D4, benchmark em docs/development/etapa-2-7c-1.md): contagem
 *   prévia dentro da transação; acima do teto, rollback integral e
 *   'erasure_requires_async' — nenhuma supressão parcial, nenhum marcador.
 * - Negócios: desvínculo + expurgo de texto livre (D-2); sem empresa, o
 *   negócio é preservado como histórico anonimizado (marca técnica
 *   anonymized_by_erasure, protegida por CHECK + grant + política).
 *   Companies nunca é
 *   alterado por este fluxo: a identificação de MEI/empresa individual e o
 *   destino de companies.name/document aguardam a decisão J-1 (pendente).
 * - Auditoria estruturada 'contact.erased' na mesma transação, sem
 *   justificativa livre e sem PII.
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

class ErasureAbort extends Error {
  constructor(
    public readonly kind: 'unstable' | 'requires_async',
    public readonly counts?: ErasureCounts,
  ) {
    super(`erasure abort: ${kind}`);
    this.name = 'ErasureAbort';
  }
}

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

/** Chaves de lock no formato EXATO da consolidação (§12.11). */
function lockKeysOf(ids: ErasureIdentities): string[] {
  const keys = new Set<string>();
  for (const e of ids.emails) keys.add(`email:${e}`);
  for (const p of ids.phones) keys.add(`phone:${p}`);
  for (const r of ids.externalRefs) keys.add(`ext:${r.dataSourceId}:${r.externalId}`);
  return [...keys].sort();
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function assertErasureRole(tx: Tx, userId: string): Promise<void> {
  const { rows } = await tx.execute<{ role: string }>(sql`
    select role from app.memberships where user_id = ${userId} and status = 'active'`);
  const role = rows[0]?.role;
  if (!role || !(ERASURE_ROLES as readonly string[]).includes(role)) {
    throw new ErasureError('forbidden');
  }
}

/** Condição SQL de uma linha de staging pertencer a qualquer identificador. */
function stagingIdentityCondition(ids: ErasureIdentities) {
  const parts: ReturnType<typeof sql>[] = [];
  const idPaths = [sql`normalized->'identity'`, sql`normalized->'activity'->'contactRef'`];
  for (const path of idPaths) {
    for (const e of ids.emails) {
      parts.push(sql`(${path}->'emails') @> ${JSON.stringify([e])}::jsonb`);
    }
    for (const p of ids.phones) {
      parts.push(sql`(${path}->'phones') @> ${JSON.stringify([p])}::jsonb`);
    }
    for (const r of ids.externalRefs) {
      parts.push(
        sql`(${path}->>'externalId' = ${r.externalId} and exists (
              select 1 from app.import_jobs j
               where j.id = import_rows.import_job_id
                 and j.data_source_id = ${r.dataSourceId}))`,
      );
    }
  }
  if (parts.length === 0) return sql`false`;
  return sql.join(parts, sql` or `);
}

export interface ErasureHooks {
  /** Somente testes: executado após cada pré-leitura, fora de transação. */
  afterPreRead?: (attempt: number) => Promise<void>;
  /** Somente testes: substitui o teto de registros afetados. */
  maxAffectedRowsOverride?: number;
  /** Somente testes: fonte monotônica injetável (padrão: performance.now). */
  monotonicNow?: () => number;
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
  // Prazo total medido EXCLUSIVAMENTE com relógio monotônico
  // (performance.now): imune a ajustes do relógio civil do sistema.
  const monotonicNow = hooks.monotonicNow ?? (() => performance.now());
  const startedAt = monotonicNow();
  const checkDeadline = () => {
    if (monotonicNow() - startedAt > ERASURE_LIMITS.totalDeadlineMs) {
      throw new ErasureAbort('requires_async');
    }
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    // Pré-leitura FORA da transação de escrita (transação de leitura própria).
    const pre = await withMember(db, ctx, async (tx) => {
      await assertErasureRole(tx, ctx.userId);
      return readIdentity(tx, input.contactId);
    });
    if (!pre) return { status: 'contact_not_found' };
    await hooks.afterPreRead?.(attempt);
    const preIds = identitiesOf(pre);
    const preKeys = lockKeysOf(preIds);

    try {
      return await withMember(db, ctx, async (tx) => {
        await tx.execute(
          sql`select set_config('lock_timeout', ${String(ERASURE_LIMITS.lockTimeoutMs)}, true)`,
        );
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(ERASURE_LIMITS.statementTimeoutMs)}, true)`,
        );
        for (const key of preKeys) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`import:${key}`}))`);
        }
        // Releitura já com TODOS os locks: nenhum lock novo depois daqui.
        const now = await readIdentity(tx, input.contactId);
        if (!now) throw new ErasureAbort('unstable');
        const nowIds = identitiesOf(now);
        if (!sameSet(preKeys, lockKeysOf(nowIds))) throw new ErasureAbort('unstable');
        checkDeadline();

        // Contagem prévia: acima do teto, nada é escrito.
        const stagingCond = stagingIdentityCondition(nowIds);
        const countsRows = await tx.execute<{
          permissions: number;
          timelineEvents: number;
          observations: number;
          deals: number;
          dealsAnonymized: number;
          orphanDealIds: string[];
          staging: number;
        }>(sql`
          select
            (select count(*)::int from app.communication_permissions p
              where p.contact_channel_id in (
                select id from app.contact_channels where contact_id = ${input.contactId})) as permissions,
            (select count(*)::int from app.timeline_events where contact_id = ${input.contactId}) as "timelineEvents",
            (select count(*)::int from app.field_observations where contact_id = ${input.contactId}) as observations,
            (select count(*)::int from app.deals where contact_id = ${input.contactId} and company_id is not null) as deals,
            (select count(*)::int from app.deals where contact_id = ${input.contactId} and company_id is null) as "dealsAnonymized",
        (select coalesce(array_agg(id), '{}'::uuid[]) from app.deals where contact_id = ${input.contactId} and company_id is null) as "orphanDealIds",
            (select count(*)::int from app.import_rows
              where contact_id = ${input.contactId}
                 or (normalized is not null and (${stagingCond}))) as staging`);
        const c = countsRows.rows[0]!;
        const counts: ErasureCounts = {
          channels: now.channels.length,
          permissions: c.permissions,
          timelineEvents: c.timelineEvents,
          observations: c.observations,
          externalRefs: now.externalRefs.length,
          dealsDetached: c.deals,
          dealsAnonymized: c.dealsAnonymized,
          stagingRows: c.staging,
        };
        // Total = registros efetivamente removidos ou alterados, sem dupla
        // contagem: negócios com empresa (desvinculados) e sem empresa
        // (removidos) são conjuntos disjuntos.
        const total =
          counts.channels +
          counts.permissions +
          counts.timelineEvents +
          counts.observations +
          counts.externalRefs +
          counts.dealsDetached +
          counts.dealsAnonymized +
          counts.stagingRows;
        if (total > (hooks.maxAffectedRowsOverride ?? ERASURE_LIMITS.maxAffectedRows)) {
          throw new ErasureAbort('requires_async', counts);
        }

        // 1) Supressões garantidas ANTES de qualquer remoção.
        const ensured = await ensureErasureSuppressions(
          tx,
          ctx.organizationId,
          ring,
          ctx.userId,
          nowIds,
        );
        checkDeadline();

        // 2) Auditoria estruturada, sem PII, na mesma transação — ANTES dos
        // negócios: a função restrita de marcação (migration 0017) exige o
        // evento contact.erased já gravado nesta transação, pelo mesmo ator.
        // Se qualquer passo posterior falhar, tudo reverte junto.
        await recordAudit(tx, {
          organizationId: ctx.organizationId,
          actor: { type: 'user', id: ctx.userId },
          action: 'contact.erased',
          entityType: 'contact',
          entityId: input.contactId,
          metadata: {
            reasonCode: input.reasonCode,
            ...(input.requestRef ? { requestRef: input.requestRef } : {}),
            counts,
            suppressionsEnsured: ensured,
          },
        });

        // 3) Negócios: desvínculo + expurgo de conteúdo pessoal (D-2).
        // Com empresa: preservado e sanitizado por UPDATE direto (colunas
        // concedidas). Sem empresa: preservado como histórico anonimizado
        // EXCLUSIVAMENTE pela função restrita do banco — a web não tem
        // grant de UPDATE sobre anonymized_by_erasure.
        if (c.deals > 0) {
          await tx.execute(sql`
            update app.deals
               set contact_id = null, title = null, loss_reason_raw = null,
                   raw = '{}'::jsonb, updated_at = now()
             where contact_id = ${input.contactId} and company_id is not null`);
        }
        for (const dealId of c.orphanDealIds) {
          await tx.execute(sql`select app.mark_deal_anonymized_by_erasure(${dealId}::uuid)`);
        }

        // 4) Staging da pessoa: vinculado e órfão por identidade.
        let filesPending = 0;
        if (c.staging > 0) {
          const del = await tx.execute<{ importJobId: string }>(sql`
            delete from app.import_rows
             where contact_id = ${input.contactId}
                or (normalized is not null and (${stagingCond}))
             returning import_job_id as "importJobId"`);
          const jobIds = [...new Set(del.rows.map((r) => r.importJobId))];
          if (jobIds.length > 0) {
            const files = await tx.execute<{ n: number }>(sql`
              select count(*)::int as n from app.import_files
               where import_job_id in (${sql.join(
                 jobIds.map((j) => sql`${j}`),
                 sql`, `,
               )})`);
            filesPending = files.rows[0]!.n;
          }
        }

        // 5) Contato: cascatas removem canais, permissões, eventos,
        // observações e referências externas.
        await tx.execute(sql`delete from app.contacts where id = ${input.contactId}`);
        checkDeadline();

        return {
          status: 'erased' as const,
          counts,
          suppressionsEnsured: ensured,
          filePurge: filesPending > 0 ? ('pending' as const) : ('not_applicable' as const),
        };
      });
    } catch (e) {
      if (e instanceof ErasureAbort) {
        if (e.kind === 'requires_async') {
          return {
            status: 'erasure_requires_async',
            counts: e.counts ?? {
              channels: 0,
              permissions: 0,
              timelineEvents: 0,
              observations: 0,
              externalRefs: 0,
              dealsDetached: 0,
              dealsAnonymized: 0,
              stagingRows: 0,
            },
          };
        }
        if (attempt === 2) return { status: 'erasure_unstable' };
        continue;
      }
      let code = (e as { code?: string }).code;
      let cause = (e as { cause?: unknown }).cause;
      while (!code && cause && typeof cause === 'object') {
        code = (cause as { code?: string }).code;
        cause = (cause as { cause?: unknown }).cause;
      }
      if (code === '55P03') return { status: 'erasure_busy' };
      throw e;
    }
  }
  return { status: 'erasure_unstable' };
}

export { SuppressionError };
