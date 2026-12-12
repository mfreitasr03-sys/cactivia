import { sql } from 'drizzle-orm';
import { withMember, withTenant, type Database, type Tx } from '@retorna/db';
import { NOOP_EXTRACTOR, type LlmProvider } from '../ai';
import type { MemberCtx } from '../imports';
import { buildContextPackage, validatePackageEvidence } from './package';
import {
  CONTEXT_ENGINE_VERSION,
  contextPackageSchema,
  type ContextPackage,
  type ContextProjection,
} from './types';

/**
 * Serviço da Etapa 2.8: lê a projeção mínima (D-5), constrói o pacote pela
 * função pura, valida a evidência contra o banco (D-2) e persiste o
 * snapshot imutável com deduplicação por fingerprint (D-6). Construção sob
 * demanda — sem fila, sem schedule, sem relógio interno (`asOf` injetado).
 *
 * A transação recebida já está restrita à organização (`withMember` na web,
 * `withTenant` no worker); RLS é a fronteira. Contato inexistente ou de
 * outra organização é erro de chamada, não snapshot neutro.
 */

export class ContextError extends Error {
  constructor(
    readonly code: 'contact_not_found' | 'evidence_invalid' | 'batch_too_large',
    message: string,
  ) {
    super(message);
    this.name = 'ContextError';
  }
}

export interface ContextSnapshot {
  snapshotId: string;
  package: ContextPackage;
  reused: boolean;
  createdAt: string;
}

export interface BuildContextOptions {
  asOf: Date;
  /** Porta D9: padrão no-op; itens extraídos são descartados na v1 (D-7). */
  extractor?: LlmProvider;
}

/** Lista de uuids como array do Postgres (binding de array via drizzle). */
function uuidArray(ids: string[]) {
  return sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
}

/** timestamptz do Postgres → ISO 8601 UTC (formato do pacote/fingerprint). */
function iso(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/**
 * Projeção recortada no `asOf` (endurecimento 3), mesma semântica da função
 * pura: eventos por `occurred_at`, deals por `coalesce(opened_at,
 * created_at)`, observações por `coalesce(observed_at, recorded_at)` —
 * sempre `<= asOf`. O extrator e a validação de evidência só veem o que já
 * existia no `asOf`.
 */
async function readProjection(tx: Tx, contactId: string, asOf: Date): Promise<ContextProjection> {
  const asOfIso = asOf.toISOString();
  const { rows: contacts } = await tx.execute<{
    id: string;
    universe: 'customer' | 'lead';
    lifecycleStage: string | null;
    ownerName: string | null;
    lastInteractionAt: string | null;
    hasSensitiveData: boolean;
    companyId: string | null;
  }>(sql`
    select id, universe, lifecycle_stage as "lifecycleStage",
           owner_name as "ownerName",
           last_interaction_at::text as "lastInteractionAt",
           has_sensitive_data as "hasSensitiveData",
           company_id as "companyId"
      from app.contacts where id = ${contactId}`);
  const contact = contacts[0];
  if (!contact) {
    throw new ContextError('contact_not_found', 'Contato não encontrado nesta organização.');
  }

  let company: ContextProjection['company'] = null;
  if (contact.companyId) {
    const { rows } = await tx.execute<{ id: string; name: string; segment: string | null }>(sql`
      select id, name, segment from app.companies where id = ${contact.companyId}`);
    company = rows[0] ?? null;
  }

  // D-5: nunca `raw`, nunca `loss_reason_raw` (só o código estruturado).
  const { rows: deals } = await tx.execute<ContextProjection['deals'][number]>(sql`
    select id, title, stage, status, amount::text as amount, currency,
           product_names as "productNames", loss_reason_code as "lossReasonCode",
           opened_at::text as "openedAt", closed_at::text as "closedAt"
      from app.deals
     where contact_id = ${contactId}
       and coalesce(opened_at, created_at) <= ${asOfIso}::timestamptz`);

  // D-5: só eventos normais; sem summary/body/author — só a existência.
  const { rows: events } = await tx.execute<ContextProjection['events'][number]>(sql`
    select id, type, direction, occurred_at::text as "occurredAt",
           deal_id as "dealId",
           (summary is not null and btrim(summary) <> '') as "hasSummary",
           (body is not null and btrim(body) <> '') as "hasBody"
      from app.timeline_events
     where contact_id = ${contactId} and sensitivity = 'normal'
       and occurred_at <= ${asOfIso}::timestamptz
     order by occurred_at, id`);

  const dealIds = deals.map((d) => d.id);
  const { rows: observations } = await tx.execute<ContextProjection['observations'][number]>(sql`
    select id,
           case when contact_id is not null then 'contact'
                when company_id is not null then 'company' else 'deal' end as "entityType",
           coalesce(contact_id, company_id, deal_id) as "entityId",
           field, observed_at::text as "observedAt", applied
      from app.field_observations
     where (contact_id = ${contactId}
        or (${contact.companyId}::uuid is not null and company_id = ${contact.companyId})
        or (${dealIds.length} > 0 and deal_id = any(${uuidArray(dealIds)})))
       and coalesce(observed_at, recorded_at) <= ${asOfIso}::timestamptz`);

  return {
    contact: { ...contact, lastInteractionAt: iso(contact.lastInteractionAt) },
    company,
    deals: deals.map((d) => ({ ...d, openedAt: iso(d.openedAt), closedAt: iso(d.closedAt) })),
    events: events.map((e) => ({ ...e, occurredAt: iso(e.occurredAt)! })),
    observations: observations.map((o) => ({ ...o, observedAt: iso(o.observedAt) })),
  };
}

/**
 * D-2: valida no banco que cada evidência existe e pertence ao contato (ou
 * à empresa dele) nesta organização. Referência inválida aborta a
 * construção — nenhum snapshot parcial.
 */
/** Exportada só para o teste de regressão do endurecimento 1 (não vai ao index). */
export async function validateEvidenceInDb(
  tx: Tx,
  contactId: string,
  companyId: string | null,
  pkg: ContextPackage,
): Promise<void> {
  const refs = pkg.facts.flatMap((f) => f.evidence);
  const idsOf = (type: string) => [
    ...new Set(refs.filter((r) => r.type === type).map((r) => r.id)),
  ];
  const checks: { type: string; ids: string[]; query: ReturnType<typeof sql> }[] = [
    {
      type: 'timeline_event',
      ids: idsOf('timeline_event'),
      query: sql`select count(*)::int as n from app.timeline_events
                  where contact_id = ${contactId} and sensitivity = 'normal'
                    and id = any(${uuidArray(idsOf('timeline_event'))})`,
    },
    {
      type: 'deal',
      ids: idsOf('deal'),
      query: sql`select count(*)::int as n from app.deals
                  where contact_id = ${contactId} and id = any(${uuidArray(idsOf('deal'))})`,
    },
    {
      type: 'field_observation',
      ids: idsOf('field_observation'),
      query: sql`select count(*)::int as n from app.field_observations
                  where (contact_id = ${contactId}
                         or (${companyId}::uuid is not null and company_id = ${companyId})
                         or deal_id in (select id from app.deals where contact_id = ${contactId}))
                    and id = any(${uuidArray(idsOf('field_observation'))})`,
    },
    {
      // Endurecimento 1: os ids citados são conferidos um a um — evidência
      // contact:<outro-uuid> não passa contando a existência do contato.
      type: 'contact',
      ids: idsOf('contact'),
      query: sql`select count(*)::int as n from app.contacts
                  where id = ${contactId} and id = any(${uuidArray(idsOf('contact'))})`,
    },
    {
      type: 'company',
      ids: idsOf('company'),
      query: sql`select count(*)::int as n from app.companies
                  where ${companyId}::uuid is not null and id = ${companyId}
                    and id = any(${uuidArray(idsOf('company'))})`,
    },
  ];
  for (const check of checks) {
    if (check.ids.length === 0) continue;
    const { rows } = await tx.execute<{ n: number }>(check.query);
    if ((rows[0]?.n ?? 0) !== check.ids.length) {
      throw new ContextError(
        'evidence_invalid',
        `Evidência ${check.type} inexistente ou de outro contato; construção abortada.`,
      );
    }
  }
}

type SnapshotRow = {
  id: string;
  package: unknown;
  createdAt: string;
};

async function findByFingerprint(
  tx: Tx,
  contactId: string,
  engineVersion: string,
  fingerprint: string,
): Promise<SnapshotRow | null> {
  const { rows } = await tx.execute<SnapshotRow>(sql`
    select id, package, created_at::text as "createdAt"
      from app.context_snapshots
     where contact_id = ${contactId}
       and engine_version = ${engineVersion}
       and input_fingerprint = ${fingerprint}`);
  return rows[0] ?? null;
}

export async function buildContextSnapshot(
  tx: Tx,
  organizationId: string,
  input: { contactId: string } & BuildContextOptions,
): Promise<ContextSnapshot> {
  const projection = await readProjection(tx, input.contactId, input.asOf);
  const pkg = buildContextPackage(projection, input.asOf);

  // D-7: a porta é exercitada, mas nenhum item extraído vira fato na v1 —
  // nem com evidência. Extração verificada é a 2.10.
  const extractor = input.extractor ?? NOOP_EXTRACTOR;
  await extractor.extract({
    events: projection.events.map((e) => ({ id: e.id, type: e.type, occurredAt: e.occurredAt })),
  });

  const evidenceErrors = validatePackageEvidence(pkg, projection);
  if (evidenceErrors.length > 0) {
    throw new ContextError('evidence_invalid', evidenceErrors.join('; '));
  }
  await validateEvidenceInDb(tx, input.contactId, projection.contact.companyId, pkg);

  const existing = await findByFingerprint(
    tx,
    input.contactId,
    pkg.engineVersion,
    pkg.inputFingerprint,
  );
  if (existing) {
    return {
      snapshotId: existing.id,
      package: contextPackageSchema.parse(existing.package),
      reused: true,
      createdAt: existing.createdAt,
    };
  }

  const { rows: previous } = await tx.execute<{ id: string }>(sql`
    select id from app.context_snapshots
     where contact_id = ${input.contactId}
     order by created_at desc, id desc limit 1`);

  const { rows: inserted } = await tx.execute<SnapshotRow>(sql`
    insert into app.context_snapshots (
      organization_id, contact_id, engine_version, as_of, input_fingerprint,
      universe, stage, interruption, sufficiency_level, sufficiency_score,
      strategy, requires_human_review, package, supersedes_id)
    values (
      ${organizationId}, ${input.contactId}, ${pkg.engineVersion},
      ${input.asOf.toISOString()}, ${pkg.inputFingerprint}, ${pkg.universe},
      ${pkg.stage}, ${pkg.interruption}, ${pkg.sufficiency.level},
      ${pkg.sufficiency.score}, ${pkg.strategy}, ${pkg.requiresHumanReview},
      ${JSON.stringify(pkg)}::jsonb, ${previous[0]?.id ?? null})
    on conflict (organization_id, contact_id, engine_version, input_fingerprint)
    do nothing
    returning id, package, created_at::text as "createdAt"`);

  if (inserted[0]) {
    return {
      snapshotId: inserted[0].id,
      package: pkg,
      reused: false,
      createdAt: inserted[0].createdAt,
    };
  }
  // Corrida de construção simultânea: a outra transação venceu o dedupe.
  const raced = await findByFingerprint(
    tx,
    input.contactId,
    pkg.engineVersion,
    pkg.inputFingerprint,
  );
  if (!raced) throw new ContextError('evidence_invalid', 'Snapshot não persistido nem encontrado.');
  return {
    snapshotId: raced.id,
    package: contextPackageSchema.parse(raced.package),
    reused: true,
    createdAt: raced.createdAt,
  };
}

/**
 * Último snapshot da versão CORRENTE do engine. Snapshot de versão antiga
 * (semântica anterior) não é legível pelo schema corrente e nunca é
 * devolvido nem lança erro: sem snapshot corrente, o retorno é `null` e o
 * chamador constrói (`buildContextSnapshot` substitui o antigo via
 * `supersedes_id`). Pacote da versão corrente com forma inválida continua
 * erro claro de parse — corrupção não vira `null` silencioso.
 */
export async function getLatestContextSnapshot(
  tx: Tx,
  input: { contactId: string },
): Promise<ContextSnapshot | null> {
  const { rows } = await tx.execute<SnapshotRow>(sql`
    select id, package, created_at::text as "createdAt"
      from app.context_snapshots
     where contact_id = ${input.contactId}
       and engine_version = ${CONTEXT_ENGINE_VERSION}
     order by created_at desc, id desc limit 1`);
  if (!rows[0]) return null;
  return {
    snapshotId: rows[0].id,
    package: contextPackageSchema.parse(rows[0].package),
    reused: true,
    createdAt: rows[0].createdAt,
  };
}

export interface ContextBatchSummary {
  requested: number;
  built: number;
  reused: number;
  failed: { contactId: string; code: string }[];
}

/** Teto duro do lote, seleção automática ou lista explícita (endurecimento 4). */
export const CONTEXT_BATCH_MAX = 5000;

/** Lote sob demanda (demo/2.9): sequencial, com resumo por contato. */
export async function buildContextSnapshotsForOrg(
  tx: Tx,
  organizationId: string,
  input: { asOf: Date; contactIds?: string[]; limit?: number; extractor?: LlmProvider },
): Promise<ContextBatchSummary> {
  const limit = Math.min(CONTEXT_BATCH_MAX, Math.max(1, Math.floor(input.limit ?? 1000)));
  // Lista explícita deduplicada (contadores honestos) e sob o mesmo teto:
  // acima dele é erro claro, nunca truncamento silencioso.
  let contactIds = input.contactIds ? [...new Set(input.contactIds)] : undefined;
  if (contactIds && contactIds.length > CONTEXT_BATCH_MAX) {
    throw new ContextError(
      'batch_too_large',
      `Lote de ${contactIds.length} contatos acima do teto de ${CONTEXT_BATCH_MAX}; divida a chamada.`,
    );
  }
  if (!contactIds) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select id from app.contacts order by created_at, id limit ${limit}`);
    contactIds = rows.map((r) => r.id);
  }
  const summary: ContextBatchSummary = {
    requested: contactIds.length,
    built: 0,
    reused: 0,
    failed: [],
  };
  for (const contactId of contactIds) {
    try {
      // Savepoint por contato: falha de um não aborta o lote inteiro.
      const result = await tx.transaction((sp) =>
        buildContextSnapshot(sp as Tx, organizationId, {
          contactId,
          asOf: input.asOf,
          extractor: input.extractor,
        }),
      );
      if (result.reused) summary.reused++;
      else summary.built++;
    } catch (e) {
      summary.failed.push({
        contactId,
        code: e instanceof ContextError ? e.code : 'build_failed',
      });
    }
  }
  return summary;
}

// Wrappers no padrão do repo (web = withMember, worker/sistema = withTenant).
export function buildContextSnapshotForMember(
  db: Database,
  ctx: MemberCtx,
  input: { contactId: string } & BuildContextOptions,
): Promise<ContextSnapshot> {
  return withMember(db, ctx, (tx) => buildContextSnapshot(tx, ctx.organizationId, input));
}

export function buildContextSnapshotSystem(
  db: Database,
  organizationId: string,
  input: { contactId: string } & BuildContextOptions,
): Promise<ContextSnapshot> {
  return withTenant(db, organizationId, (tx) => buildContextSnapshot(tx, organizationId, input));
}

export function getLatestContextSnapshotForMember(
  db: Database,
  ctx: MemberCtx,
  input: { contactId: string },
): Promise<ContextSnapshot | null> {
  return withMember(db, ctx, (tx) => getLatestContextSnapshot(tx, input));
}
