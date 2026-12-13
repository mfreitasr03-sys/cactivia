import { sql } from 'drizzle-orm';
import { withMember, type Database, type MemberRole, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import { recordAudit } from '../audit';
import { CONTEXT_ENGINE_VERSION, buildContextSnapshot, type ContextPackage } from '../context';
import type { MemberCtx } from '../imports';
import {
  ELIGIBILITY_RULES_VERSION,
  evaluateEligibilityBatchInTx,
  type EligibilityDecision,
} from '../policy';
import {
  PRIORITY_VERSION,
  aggregateEligibility,
  compareCandidates,
  computePriority,
  valuePercentilesByContact,
  type PriorityFactor,
} from './priority';

/**
 * Etapa 2.9 — lista de reativação em rascunho, candidatos e prioridade
 * (decisões D-1–D-9 aprovadas por Marlon em 2026-12-12).
 *
 * Montagem síncrona sob demanda (D-6) numa transação `withMember` com trava
 * consultiva por lista: contatos do universo → elegibilidade em lote por
 * destino (motor 2.7b, mesma função pura) → snapshot de contexto por
 * contato (2.8, dedupe por fingerprint) → prioridade determinística só dos
 * elegíveis → candidatos persistidos únicos por (lista, contato) + auditoria
 * sem dados pessoais. Nada é enviado a partir da lista (D11); a decisão
 * gravada é foto do instante, nunca autorização de abordagem futura — a
 * Etapa 3 reavalia no send gate.
 */

export type RecoveryErrorCode =
  'invalid_input' | 'forbidden' | 'list_not_found' | 'candidate_not_found' | 'universe_too_large';

export class RecoveryError extends Error {
  constructor(
    readonly code: RecoveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RecoveryError';
  }
}

/** Papéis que criam e recalculam (D-8, espelha quem importa); leitura é de todos. */
export const RECOVERY_WRITE_ROLES: readonly MemberRole[] = ['owner', 'admin', 'operator'];

/** Finalidade fixa da v1 (D-8): lista de reativação é reativação comercial. */
export const RECOVERY_PURPOSE = 'commercial_reactivation';

export const RECOVERY_CHANNELS = ['email', 'whatsapp', 'phone'] as const;
export type RecoveryChannel = (typeof RECOVERY_CHANNELS)[number];

/**
 * Limite honesto da montagem síncrona (D-6): acima dele o cálculo recusa com
 * erro claro em vez de travar a tela — fila é decisão futura, não timeout
 * silencioso. Medido no cálculo completo (bench:recovery-full, Postgres
 * descartável local): 1.000 contatos ≈ 7,1 s frio / 3,1 s recálculo;
 * 5.000 ≈ 27,0 s / 17,1 s segurando transação e trava — sem folga para o
 * síncrono, por isso o teto é 1.000. Registro em docs/development/etapa-2-9.md.
 */
export const RECOVERY_CALCULATION_MAX_CONTACTS = 1000;

export interface RecoveryListSummary {
  id: string;
  name: string;
  universe: 'customer' | 'lead';
  purpose: string;
  channels: string[];
  status: 'draft';
  createdBy: string;
  lastCalculatedAt: string | null;
  calculationVersion: string | null;
  createdAt: string;
  updatedAt: string;
  counts: { total: number; eligible: number; blocked: number; ineligible: number; unknown: number };
}

export interface RecoveryCandidateView {
  candidateId: string;
  contactId: string;
  fullName: string | null;
  companyName: string | null;
  universe: string;
  eligibilityResult: string;
  eligibilityReason: string;
  chosenChannel: string | null;
  /** Destino escolhido mascarado na leitura da lista; completo nunca aqui. */
  chosenChannelMasked: string | null;
  channels: { channel: string; maskedValue: string; isValid: boolean }[];
  contextSnapshotId: string | null;
  strategy: string | null;
  requiresHumanReview: boolean;
  priorityScore: number | null;
  priorityFactors: PriorityFactor[] | null;
  priorityVersion: string | null;
  evaluatedAt: string;
}

export interface RecoveryCandidateDetail extends RecoveryCandidateView {
  eligibilityRefs: EligibilityDecision[];
  contextPackage: ContextPackage | null;
}

export interface RecoveryListDetail {
  list: RecoveryListSummary;
  candidates: RecoveryCandidateView[];
  total: number;
  page: number;
  pageSize: number;
}

export interface RecoveryCalculationSummary {
  listId: string;
  calculatedAt: string;
  calculationVersion: string;
  counts: RecoveryListSummary['counts'];
}

function iso(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function maskValue(channel: string, value: string): string {
  if (channel === 'email') {
    const at = value.indexOf('@');
    return at <= 0 ? '•••' : `${value.slice(0, 1)}•••${value.slice(at)}`;
  }
  const digits = value.replace(/\D/g, '');
  return digits.length < 4 ? '•••' : `••• ${digits.slice(-4)}`;
}

function assertWriteRole(role: MemberRole): void {
  if (!RECOVERY_WRITE_ROLES.includes(role)) {
    throw new RecoveryError('forbidden', 'Seu papel não pode criar ou recalcular listas.');
  }
}

type ListRow = {
  id: string;
  name: string;
  universe: 'customer' | 'lead';
  purpose: string;
  channels: string[];
  status: 'draft';
  createdBy: string;
  lastCalculatedAt: string | null;
  calculationVersion: string | null;
  createdAt: string;
  updatedAt: string;
};

const LIST_COLUMNS = sql`
  id, name, universe, purpose, channels, status, created_by as "createdBy",
  last_calculated_at::text as "lastCalculatedAt",
  calculation_version as "calculationVersion",
  created_at::text as "createdAt", updated_at::text as "updatedAt"`;

async function countsForLists(
  tx: Tx,
  listIds: string[],
): Promise<Map<string, RecoveryListSummary['counts']>> {
  const out = new Map<string, RecoveryListSummary['counts']>();
  for (const id of listIds) {
    out.set(id, { total: 0, eligible: 0, blocked: 0, ineligible: 0, unknown: 0 });
  }
  if (listIds.length === 0) return out;
  const { rows } = await tx.execute<{ listId: string; result: string; n: number }>(sql`
    select list_id as "listId", eligibility_result as result, count(*)::int as n
      from app.recovery_candidates
     where list_id in (${sql.join(
       listIds.map((id) => sql`${id}`),
       sql`, `,
     )})
     group by list_id, eligibility_result`);
  for (const r of rows) {
    const counts = out.get(r.listId);
    if (!counts) continue;
    counts.total += r.n;
    if (r.result === 'eligible') counts.eligible += r.n;
    else if (r.result === 'blocked') counts.blocked += r.n;
    else if (r.result === 'ineligible') counts.ineligible += r.n;
    else if (r.result === 'unknown') counts.unknown += r.n;
  }
  return out;
}

function toSummary(row: ListRow, counts: RecoveryListSummary['counts']): RecoveryListSummary {
  return {
    ...row,
    lastCalculatedAt: iso(row.lastCalculatedAt),
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
    counts,
  };
}

export async function createRecoveryList(
  db: Database,
  ctx: MemberCtx,
  input: { name: string; universe: string; channels: string[] },
): Promise<RecoveryListSummary> {
  const name = input.name?.trim() ?? '';
  if (name.length < 1 || name.length > 120) {
    throw new RecoveryError('invalid_input', 'Dê um nome de 1 a 120 caracteres para a lista.');
  }
  if (input.universe !== 'customer' && input.universe !== 'lead') {
    throw new RecoveryError('invalid_input', 'Universo inválido.');
  }
  const channels = [...new Set(input.channels ?? [])];
  if (
    channels.length === 0 ||
    channels.some((c) => !(RECOVERY_CHANNELS as readonly string[]).includes(c))
  ) {
    throw new RecoveryError('invalid_input', 'Escolha ao menos um canal válido.');
  }
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const { rows } = await tx.execute<ListRow>(sql`
      insert into app.recovery_lists
        (organization_id, name, universe, purpose, channels, created_by)
      values (${ctx.organizationId}, ${name}, ${input.universe}, ${RECOVERY_PURPOSE},
              array[${sql.join(
                channels.map((c) => sql`${c}`),
                sql`, `,
              )}]::text[], ${ctx.userId})
      returning ${LIST_COLUMNS}`);
    const row = rows[0]!;
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'recovery_list.created',
      entityType: 'recovery_list',
      entityId: row.id,
      metadata: { universe: row.universe, purpose: row.purpose, channels: row.channels },
    });
    return toSummary(row, { total: 0, eligible: 0, blocked: 0, ineligible: 0, unknown: 0 });
  });
}

export async function listRecoveryLists(
  db: Database,
  ctx: MemberCtx,
): Promise<RecoveryListSummary[]> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<ListRow>(sql`
      select ${LIST_COLUMNS} from app.recovery_lists order by created_at desc, id desc`);
    const counts = await countsForLists(
      tx,
      rows.map((r) => r.id),
    );
    return rows.map((r) => toSummary(r, counts.get(r.id)!));
  });
}

async function readList(tx: Tx, listId: string): Promise<ListRow> {
  const { rows } = await tx.execute<ListRow>(sql`
    select ${LIST_COLUMNS} from app.recovery_lists where id = ${listId}`);
  if (!rows[0]) throw new RecoveryError('list_not_found', 'Lista não encontrada.');
  return rows[0];
}

type CandidateRow = {
  candidateId: string;
  contactId: string;
  fullName: string | null;
  companyName: string | null;
  universe: string;
  eligibilityResult: string;
  eligibilityReason: string;
  chosenChannelId: string | null;
  chosenChannel: string | null;
  chosenValue: string | null;
  eligibilityRefs: EligibilityDecision[];
  contextSnapshotId: string | null;
  strategy: string | null;
  requiresHumanReview: boolean;
  priorityScore: number | null;
  priorityFactors: PriorityFactor[] | null;
  priorityVersion: string | null;
  evaluatedAt: string;
  channels: { channel: string; value: string; isValid: boolean }[] | null;
};

const CANDIDATE_COLUMNS = sql`
  c.id as "candidateId", c.contact_id as "contactId", ct.full_name as "fullName",
  co.name as "companyName", ct.universe,
  c.eligibility_result as "eligibilityResult",
  c.eligibility_reason as "eligibilityReason",
  c.chosen_channel_id as "chosenChannelId", c.chosen_channel as "chosenChannel",
  chosen.value_normalized as "chosenValue",
  c.eligibility_refs as "eligibilityRefs",
  c.context_snapshot_id as "contextSnapshotId", c.strategy,
  c.requires_human_review as "requiresHumanReview",
  c.priority_score as "priorityScore", c.priority_factors as "priorityFactors",
  c.priority_version as "priorityVersion",
  c.evaluated_at::text as "evaluatedAt",
  (select jsonb_agg(jsonb_build_object(
            'channel', ch.channel, 'value', ch.value_normalized,
            'isValid', ch.is_valid) order by ch.channel, ch.id)
     from app.contact_channels ch where ch.contact_id = c.contact_id) as channels`;

function toCandidateView(row: CandidateRow): RecoveryCandidateView {
  return {
    candidateId: row.candidateId,
    contactId: row.contactId,
    fullName: row.fullName,
    companyName: row.companyName,
    universe: row.universe,
    eligibilityResult: row.eligibilityResult,
    eligibilityReason: row.eligibilityReason,
    chosenChannel: row.chosenChannel,
    chosenChannelMasked:
      row.chosenChannel && row.chosenValue ? maskValue(row.chosenChannel, row.chosenValue) : null,
    channels: (row.channels ?? []).map((ch) => ({
      channel: ch.channel,
      maskedValue: maskValue(ch.channel, ch.value),
      isValid: ch.isValid,
    })),
    contextSnapshotId: row.contextSnapshotId,
    strategy: row.strategy,
    requiresHumanReview: row.requiresHumanReview,
    priorityScore: row.priorityScore,
    priorityFactors: row.priorityFactors,
    priorityVersion: row.priorityVersion,
    evaluatedAt: iso(row.evaluatedAt)!,
  };
}

export async function getRecoveryList(
  db: Database,
  ctx: MemberCtx,
  listId: string,
  opts: { page?: number; pageSize?: number; filter?: string; query?: string } = {},
): Promise<RecoveryListDetail> {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 50)));
  const filter =
    opts.filter === 'eligible' || opts.filter === 'not_eligible' ? opts.filter : undefined;
  const query = opts.query?.trim().slice(0, 100) || undefined;
  return withMember(db, ctx, async (tx) => {
    const list = await readList(tx, listId);
    const counts = await countsForLists(tx, [list.id]);
    const filterSql =
      filter === 'eligible'
        ? sql`and c.eligibility_result = 'eligible'`
        : filter === 'not_eligible'
          ? sql`and c.eligibility_result <> 'eligible'`
          : sql``;
    const querySql = query
      ? sql`and (ct.full_name ilike ${'%' + query.replace(/[%_\\]/g, '\\$&') + '%'} escape '\\'
                 or co.name ilike ${'%' + query.replace(/[%_\\]/g, '\\$&') + '%'} escape '\\')`
      : sql``;
    const { rows: countRows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n
        from app.recovery_candidates c
        join app.contacts ct on ct.id = c.contact_id
        left join app.companies co on co.id = ct.company_id
       where c.list_id = ${listId} ${filterSql} ${querySql}`);
    const total = countRows[0]?.n ?? 0;
    const { rows } = await tx.execute<CandidateRow>(sql`
      select ${CANDIDATE_COLUMNS}
        from app.recovery_candidates c
        join app.contacts ct on ct.id = c.contact_id
        left join app.companies co on co.id = ct.company_id
        left join app.contact_channels chosen on chosen.id = c.chosen_channel_id
       where c.list_id = ${listId} ${filterSql} ${querySql}
       order by (c.eligibility_result = 'eligible') desc,
                c.priority_score desc nulls last, c.contact_id asc
       limit ${pageSize} offset ${(page - 1) * pageSize}`);
    return {
      list: toSummary(list, counts.get(list.id)!),
      candidates: rows.map(toCandidateView),
      total,
      page,
      pageSize,
    };
  });
}

export async function getRecoveryCandidate(
  db: Database,
  ctx: MemberCtx,
  listId: string,
  contactId: string,
): Promise<RecoveryCandidateDetail> {
  return withMember(db, ctx, async (tx) => {
    await readList(tx, listId);
    const { rows } = await tx.execute<CandidateRow>(sql`
      select ${CANDIDATE_COLUMNS}
        from app.recovery_candidates c
        join app.contacts ct on ct.id = c.contact_id
        left join app.companies co on co.id = ct.company_id
        left join app.contact_channels chosen on chosen.id = c.chosen_channel_id
       where c.list_id = ${listId} and c.contact_id = ${contactId}`);
    const row = rows[0];
    if (!row) throw new RecoveryError('candidate_not_found', 'Candidato não encontrado.');
    let contextPackage: ContextPackage | null = null;
    if (row.contextSnapshotId) {
      const { rows: snaps } = await tx.execute<{ package: ContextPackage }>(sql`
        select package from app.context_snapshots where id = ${row.contextSnapshotId}`);
      contextPackage = snaps[0]?.package ?? null;
    }
    return { ...toCandidateView(row), eligibilityRefs: row.eligibilityRefs, contextPackage };
  });
}

function factDate(pkg: ContextPackage, kind: string): string | null {
  const fact = pkg.facts.find((f) => f.kind === kind);
  const value = fact?.value as { occurredAt?: string | null } | undefined;
  return value?.occurredAt ?? null;
}

/**
 * Monta ou recalcula a lista inteira numa transação. Recalcular reavalia o
 * universo: contato novo entra, quem saiu do universo sai, candidato
 * existente é atualizado na mesma linha e perde a nota no mesmo ato se
 * deixar de ser elegível. Dois recálculos simultâneos da mesma lista se
 * serializam na trava consultiva — nunca intercalam avaliações.
 */
export async function calculateRecoveryList(
  db: Database,
  ctx: MemberCtx,
  keyring: SuppressionKeyring | null,
  listId: string,
  opts: { asOf?: Date } = {},
): Promise<RecoveryCalculationSummary> {
  const asOf = opts.asOf ?? new Date();
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`recovery_list:${listId}`}))`);
    const list = await readList(tx, listId);

    const { rows: contacts } = await tx.execute<{ id: string; universe: 'customer' | 'lead' }>(
      sql`select id, universe from app.contacts
           where universe = ${list.universe} order by id`,
    );
    if (contacts.length > RECOVERY_CALCULATION_MAX_CONTACTS) {
      throw new RecoveryError(
        'universe_too_large',
        `Universo de ${contacts.length} contatos acima do limite síncrono de ` +
          `${RECOVERY_CALCULATION_MAX_CONTACTS}; a montagem em fila é etapa futura.`,
      );
    }
    const contactIds = contacts.map((c) => c.id);

    // Destinos nos canais da lista (valor normalizado só para o HMAC de
    // supressão e para mascarar na leitura — nunca sai do servidor).
    const { rows: destinations } =
      contactIds.length === 0
        ? {
            rows: [] as {
              contactChannelId: string;
              contactId: string;
              channel: string;
              valueNormalized: string;
              isValid: boolean;
            }[],
          }
        : await tx.execute<{
            contactChannelId: string;
            contactId: string;
            channel: string;
            valueNormalized: string;
            isValid: boolean;
          }>(sql`
            select id as "contactChannelId", contact_id as "contactId", channel,
                   value_normalized as "valueNormalized", is_valid as "isValid"
              from app.contact_channels
             where contact_id in (${sql.join(
               contactIds.map((id) => sql`${id}`),
               sql`, `,
             )})
               and channel in (${sql.join(
                 list.channels.map((c) => sql`${c}`),
                 sql`, `,
               )})
             order by contact_id, channel, id`);

    const decisions = await evaluateEligibilityBatchInTx(tx, ctx.organizationId, keyring, {
      destinations,
      purpose: list.purpose,
      at: asOf,
    });
    const decisionsByContact = new Map<string, EligibilityDecision[]>();
    for (const d of destinations) {
      const decision = decisions.get(d.contactChannelId);
      if (!decision) continue;
      const listForContact = decisionsByContact.get(d.contactId) ?? [];
      listForContact.push(decision);
      decisionsByContact.set(d.contactId, listForContact);
    }

    // Deal relevante por contato (valor da prioridade, D-4): aberto mais
    // recente; sem aberto, o mais recente. Recorte no asOf como no contexto.
    const { rows: dealRows } =
      contactIds.length === 0
        ? {
            rows: [] as {
              contactId: string;
              amount: string | null;
              currency: string | null;
              status: string | null;
              openedAt: string | null;
              closedAt: string | null;
              id: string;
            }[],
          }
        : await tx.execute<{
            contactId: string;
            amount: string | null;
            currency: string | null;
            status: string | null;
            openedAt: string | null;
            closedAt: string | null;
            id: string;
          }>(sql`
            select contact_id as "contactId", amount::text as amount, currency, status,
                   opened_at::text as "openedAt", closed_at::text as "closedAt", id
              from app.deals
             where contact_id in (${sql.join(
               contactIds.map((id) => sql`${id}`),
               sql`, `,
             )})
               and coalesce(opened_at, created_at) <= ${asOf.toISOString()}::timestamptz`);
    const relevantDeal = new Map<string, { amount: number | null; currency: string | null }>();
    {
      const byContact = new Map<string, typeof dealRows>();
      for (const d of dealRows) {
        const arr = byContact.get(d.contactId) ?? [];
        arr.push(d);
        byContact.set(d.contactId, arr);
      }
      for (const [contactId, deals] of byContact) {
        const key = (d: (typeof dealRows)[number]) =>
          `${d.status === 'open' ? '1' : '0'}|${d.closedAt ?? d.openedAt ?? ''}|${d.id}`;
        const best = [...deals].sort((a, b) => (key(a) > key(b) ? -1 : 1))[0]!;
        relevantDeal.set(contactId, {
          amount: best.amount === null ? null : Number(best.amount),
          currency: best.currency,
        });
      }
    }

    // Contexto de todos (análise ≠ autorização), com dedupe da 2.8.
    interface Prepared {
      contactId: string;
      universe: 'customer' | 'lead';
      aggregated: ReturnType<typeof aggregateEligibility>;
      snapshotId: string;
      pkg: ContextPackage;
    }
    const prepared: Prepared[] = [];
    for (const contact of contacts) {
      const snapshot = await buildContextSnapshot(tx, ctx.organizationId, {
        contactId: contact.id,
        asOf,
      });
      prepared.push({
        contactId: contact.id,
        universe: contact.universe,
        aggregated: aggregateEligibility(decisionsByContact.get(contact.id) ?? [], list.channels),
        snapshotId: snapshot.snapshotId,
        pkg: snapshot.package,
      });
    }

    // Valor relativo (D-4): percentil dentro da lista calculada, só entre
    // elegíveis com valor positivo e moeda explícita na moeda predominante;
    // valor sem moeda nunca ganha pontos (moeda nunca assumida) e o resto
    // vale 0 declarado.
    const { currency, percentileByContact } = valuePercentilesByContact(
      prepared
        .filter((p) => p.aggregated.result === 'eligible')
        .map((p) => ({
          contactId: p.contactId,
          amount: relevantDeal.get(p.contactId)?.amount ?? null,
          currency: relevantDeal.get(p.contactId)?.currency ?? null,
        })),
    );

    const counts = { total: 0, eligible: 0, blocked: 0, ineligible: 0, unknown: 0 };
    for (const p of prepared) {
      const agg = p.aggregated;
      counts.total++;
      counts[agg.result]++;
      const priority =
        agg.result === 'eligible'
          ? computePriority(
              {
                universe: p.universe,
                stage: p.pkg.stage,
                sufficiencyLevel: p.pkg.sufficiency.level,
                lastInteractionAt: factDate(p.pkg, 'last_interaction'),
                lastPurchaseAt: factDate(p.pkg, 'purchase'),
                valuePercentile: percentileByContact.get(p.contactId) ?? null,
                valueCurrency: percentileByContact.has(p.contactId) ? currency : null,
              },
              asOf,
            )
          : null;
      await tx.execute(sql`
        insert into app.recovery_candidates (
          organization_id, list_id, contact_id, eligibility_result,
          eligibility_reason, chosen_channel_id, chosen_channel,
          eligibility_refs, context_snapshot_id, strategy,
          requires_human_review, priority_score, priority_factors,
          priority_version, evaluated_at)
        values (
          ${ctx.organizationId}, ${list.id}, ${p.contactId}, ${agg.result},
          ${agg.reason}, ${agg.chosen?.contactChannelId ?? null},
          ${agg.chosen?.channel ?? null},
          ${JSON.stringify(agg.decisions)}::jsonb, ${p.snapshotId},
          ${p.pkg.strategy}, ${p.pkg.requiresHumanReview},
          ${priority?.score ?? null},
          ${priority ? JSON.stringify(priority.factors) : null}::jsonb,
          ${priority?.version ?? null}, ${asOf.toISOString()}::timestamptz)
        on conflict (organization_id, list_id, contact_id) do update set
          eligibility_result = excluded.eligibility_result,
          eligibility_reason = excluded.eligibility_reason,
          chosen_channel_id = excluded.chosen_channel_id,
          chosen_channel = excluded.chosen_channel,
          eligibility_refs = excluded.eligibility_refs,
          context_snapshot_id = excluded.context_snapshot_id,
          strategy = excluded.strategy,
          requires_human_review = excluded.requires_human_review,
          priority_score = excluded.priority_score,
          priority_factors = excluded.priority_factors,
          priority_version = excluded.priority_version,
          evaluated_at = excluded.evaluated_at,
          updated_at = now()`);
    }

    // Quem saiu do universo sai da lista no mesmo cálculo.
    if (contactIds.length === 0) {
      await tx.execute(sql`delete from app.recovery_candidates where list_id = ${list.id}`);
    } else {
      await tx.execute(sql`
        delete from app.recovery_candidates
         where list_id = ${list.id}
           and contact_id not in (${sql.join(
             contactIds.map((id) => sql`${id}`),
             sql`, `,
           )})`);
    }

    const calculationVersion = `${PRIORITY_VERSION}+${ELIGIBILITY_RULES_VERSION}+${CONTEXT_ENGINE_VERSION}`;
    await tx.execute(sql`
      update app.recovery_lists
         set last_calculated_at = ${asOf.toISOString()}::timestamptz,
             calculation_version = ${calculationVersion},
             updated_at = now()
       where id = ${list.id}`);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'recovery_list.calculated',
      entityType: 'recovery_list',
      entityId: list.id,
      metadata: { counts, calculationVersion },
    });
    return {
      listId: list.id,
      calculatedAt: asOf.toISOString(),
      calculationVersion,
      counts,
    };
  });
}

export { compareCandidates };
