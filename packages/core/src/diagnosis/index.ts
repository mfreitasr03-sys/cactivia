import { sql } from 'drizzle-orm';
import { withMember, type Database, type MemberRole } from '@retorna/db';
import { recordAudit } from '../audit';
import type { EvidenceRef } from '../context';
import {
  getRecoveryCandidate,
  getRecoveryList,
  RecoveryError,
  type RecoveryCandidateDetail,
  type RecoveryCandidateView,
} from '../recovery';

/**
 * Diagnóstico + bot + relatórios.
 *
 * Diagnóstico ancorado: follow-up só nasce de fato utilizável em mensagem
 * (`usableForMessage`) com evidência citada; insuficiência é declarada e a
 * mensagem vira neutra, sem inventar contexto. O bot seleciona os melhores
 * elegíveis, prepara a cadência de 3 e para na aprovação humana da seleção
 * e das mensagens. Envio desligado nesta fatia: nem aprovado dispara.
 */

export type DiagnosisErrorCode =
  | 'invalid_input'
  | 'forbidden'
  | 'plan_not_found'
  | 'list_not_found'
  | 'sending_disabled'
  | 'not_pending';

export class DiagnosisError extends Error {
  constructor(
    readonly code: DiagnosisErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DiagnosisError';
  }
}

export const DIAGNOSIS_WRITE_ROLES: readonly MemberRole[] = ['owner', 'admin', 'operator'];
export const DIAGNOSIS_PLAN_MAX_CANDIDATES = 20;

export interface DiagnosisFollowup {
  action: string;
  reason: string;
  evidence: { factId: string; statement: string; refs: EvidenceRef[] }[];
}

export interface PlanCandidate {
  contactId: string;
  fullName: string | null;
  priorityScore: number | null;
  diagnosis: {
    summary: string;
    followups: DiagnosisFollowup[];
    insufficiency: {
      level: string;
      score: number;
      unknowns: { field: string; impact: string }[];
      declared: string | null;
    };
  };
  messages: { step: 1 | 2 | 3; body: string; factIds: string[] }[];
}

export interface DiagnosisPlanPayload {
  candidates: PlanCandidate[];
  excludedForReview: number;
  sendingEnabled: false;
  selectionApproved?: string[];
}

export interface DiagnosisPlanView {
  id: string;
  listId: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  payload: DiagnosisPlanPayload;
  createdBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  sendingEnabled: false;
}

const OPT_OUT = 'Se não quiser receber mensagens, responda PARAR.';
const FIRST_NAME = (fullName: string | null) => fullName?.trim().split(/\s+/)[0] ?? null;

/** Diagnóstico de um candidato: só fato utilizável vira follow-up/mensagem. */
export function buildCandidateDiagnosis(detail: RecoveryCandidateDetail): PlanCandidate {
  const pkg = detail.contextPackage;
  const usableIds = new Set(pkg?.usableForMessage.factIds ?? []);
  const usableFacts = (pkg?.facts ?? []).filter((f) => usableIds.has(f.id));
  const level = pkg?.sufficiency.level ?? 'insufficient';
  const score = pkg?.sufficiency.score ?? 0;
  const unknowns = pkg?.unknowns ?? [];
  const insufficient = !pkg || level === 'insufficient' || usableFacts.length === 0;
  const declared = insufficient
    ? 'Contexto insuficiente para personalizar com segurança: nenhum fato utilizável foi citado, então a abordagem é neutra e não afirma histórico.'
    : level === 'partial'
      ? 'Contexto parcial: só os fatos citados abaixo sustentam o diagnóstico; o restante é desconhecido e não foi inferido.'
      : null;

  const followups: DiagnosisFollowup[] = usableFacts.slice(0, 3).map((fact) => ({
    action: 'Retomar a conversa a partir deste ponto',
    reason: fact.statement,
    evidence: [{ factId: fact.id, statement: fact.statement, refs: fact.evidence }],
  }));

  const name = FIRST_NAME(detail.fullName);
  const greeting = name ? `Olá, ${name}!` : 'Olá!';
  const anchor = usableFacts[0];
  const messages: PlanCandidate['messages'] = anchor
    ? [
        {
          step: 1,
          body: `${greeting} Retomando nosso contato: ${anchor.statement} Faz sentido conversarmos de novo sobre isso? ${OPT_OUT}`,
          factIds: [anchor.id],
        },
        {
          step: 2,
          body: `${greeting} Passando para saber se ainda faz sentido retomar aquela conversa. Posso te mostrar o próximo passo em poucos minutos. ${OPT_OUT}`,
          factIds: [anchor.id],
        },
        {
          step: 3,
          body: `${greeting} Última tentativa por aqui: se o momento não for bom, sem problema — me diga e eu encerro. ${OPT_OUT}`,
          factIds: [anchor.id],
        },
      ]
    : [
        {
          step: 1,
          body: `${greeting} Trabalhamos com empresas que querem retomar oportunidades paradas. Posso te explicar em poucas linhas? ${OPT_OUT}`,
          factIds: [],
        },
        {
          step: 2,
          body: `${greeting} Só confirmando se faz sentido eu te mostrar como funciona. ${OPT_OUT}`,
          factIds: [],
        },
        {
          step: 3,
          body: `${greeting} Última tentativa por aqui: se não fizer sentido, me diga e eu encerro. ${OPT_OUT}`,
          factIds: [],
        },
      ];

  return {
    contactId: detail.contactId,
    fullName: detail.fullName,
    priorityScore: detail.priorityScore,
    diagnosis: {
      summary: insufficient
        ? 'Sem contexto suficiente para diagnóstico personalizado; abordagem neutra preparada.'
        : `Diagnóstico ancorado em ${usableFacts.length} fato(s) utilizável(is) com evidência citada.`,
      followups,
      insufficiency: { level, score, unknowns, declared },
    },
    messages,
  };
}

/** Melhores elegíveis por prioridade; revisão humana fora da seleção automática. */
export function selectBestCandidates(
  candidates: RecoveryCandidateView[],
  limit: number,
): { selected: RecoveryCandidateView[]; excludedForReview: number } {
  const eligible = candidates.filter((c) => c.eligibilityResult === 'eligible');
  const excludedForReview = eligible.filter((c) => c.requiresHumanReview).length;
  const selected = eligible
    .filter((c) => !c.requiresHumanReview)
    .sort(
      (a, b) =>
        (b.priorityScore ?? 0) - (a.priorityScore ?? 0) || a.contactId.localeCompare(b.contactId),
    )
    .slice(0, Math.max(0, Math.min(limit, DIAGNOSIS_PLAN_MAX_CANDIDATES)));
  return { selected, excludedForReview };
}

type Ctx = { organizationId: string; userId: string };

function assertWriteRole(role: MemberRole): void {
  if (!DIAGNOSIS_WRITE_ROLES.includes(role)) {
    throw new DiagnosisError('forbidden', 'Seu papel não pode preparar ou aprovar planos.');
  }
}

type PlanRow = {
  id: string;
  listId: string;
  status: DiagnosisPlanView['status'];
  payload: DiagnosisPlanPayload;
  createdBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

const PLAN_COLUMNS = sql`
  id, list_id as "listId", status, payload, created_by as "createdBy",
  approved_by as "approvedBy", approved_at::text as "approvedAt",
  created_at::text as "createdAt", updated_at::text as "updatedAt"`;

function toView(row: PlanRow): DiagnosisPlanView {
  return {
    ...row,
    approvedAt: row.approvedAt ? new Date(row.approvedAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    payload: { ...row.payload, sendingEnabled: false },
    sendingEnabled: false,
  };
}

export async function prepareDiagnosisPlan(
  db: Database,
  ctx: Ctx,
  listId: string,
  opts: { limit?: number } = {},
): Promise<DiagnosisPlanView> {
  const limit = Math.min(
    DIAGNOSIS_PLAN_MAX_CANDIDATES,
    Math.max(1, Math.floor(opts.limit ?? 10) || 10),
  );
  let detail;
  try {
    detail = await getRecoveryList(db, ctx, listId, { page: 1, pageSize: 100, filter: 'eligible' });
  } catch (e) {
    if (e instanceof RecoveryError && e.code === 'list_not_found') {
      throw new DiagnosisError('list_not_found', 'Lista não encontrada.');
    }
    throw e;
  }
  const { selected, excludedForReview } = selectBestCandidates(detail.candidates, limit);
  const candidates: PlanCandidate[] = [];
  for (const candidate of selected) {
    const candidateDetail = await getRecoveryCandidate(db, ctx, listId, candidate.contactId);
    candidates.push(buildCandidateDiagnosis(candidateDetail));
  }
  const payload: DiagnosisPlanPayload = { candidates, excludedForReview, sendingEnabled: false };
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const { rows } = await tx.execute<PlanRow>(sql`
      insert into app.diagnosis_plans (organization_id, list_id, status, payload, created_by)
      values (${ctx.organizationId}, ${listId}, 'pending_approval',
              ${JSON.stringify(payload)}::jsonb, ${ctx.userId})
      returning ${PLAN_COLUMNS}`);
    const plan = toView(rows[0]!);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'diagnosis_plan.prepared',
      entityType: 'diagnosis_plan',
      entityId: plan.id,
      metadata: { listId, candidateCount: candidates.length },
    });
    return plan;
  });
}

export async function listDiagnosisPlans(
  db: Database,
  ctx: Ctx,
  listId: string,
): Promise<DiagnosisPlanView[]> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<PlanRow>(sql`
      select ${PLAN_COLUMNS} from app.diagnosis_plans
       where list_id = ${listId} order by created_at desc limit 20`);
    return rows.map(toView);
  });
}

export async function getDiagnosisPlan(
  db: Database,
  ctx: Ctx,
  planId: string,
): Promise<DiagnosisPlanView> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<PlanRow>(sql`
      select ${PLAN_COLUMNS} from app.diagnosis_plans where id = ${planId}`);
    if (!rows[0]) throw new DiagnosisError('plan_not_found', 'Plano não encontrado.');
    return toView(rows[0]);
  });
}

export async function approveDiagnosisPlan(
  db: Database,
  ctx: Ctx,
  planId: string,
  input: { contactIds: string[]; messagesApproved: boolean },
): Promise<DiagnosisPlanView> {
  if (!input.messagesApproved || input.contactIds.length === 0) {
    throw new DiagnosisError(
      'invalid_input',
      'Aprovação exige seleção não vazia e confirmação das mensagens.',
    );
  }
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const { rows } = await tx.execute<PlanRow>(sql`
      select ${PLAN_COLUMNS} from app.diagnosis_plans where id = ${planId} for update`);
    const row = rows[0];
    if (!row) throw new DiagnosisError('plan_not_found', 'Plano não encontrado.');
    if (row.status !== 'pending_approval') {
      throw new DiagnosisError('not_pending', 'Plano já foi decidido.');
    }
    const allowed = new Set(row.payload.candidates.map((c) => c.contactId));
    const selection = [...new Set(input.contactIds)];
    if (selection.some((id) => !allowed.has(id))) {
      throw new DiagnosisError('invalid_input', 'Seleção fora do plano preparado.');
    }
    const payload: DiagnosisPlanPayload = {
      ...row.payload,
      selectionApproved: selection,
      sendingEnabled: false,
    };
    const { rows: updated } = await tx.execute<PlanRow>(sql`
      update app.diagnosis_plans
         set status = 'approved', payload = ${JSON.stringify(payload)}::jsonb,
             approved_by = ${ctx.userId}, approved_at = now(), updated_at = now()
       where id = ${planId}
      returning ${PLAN_COLUMNS}`);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'diagnosis_plan.approved',
      entityType: 'diagnosis_plan',
      entityId: planId,
      metadata: { listId: row.listId, candidateCount: selection.length },
    });
    return toView(updated[0]!);
  });
}

export async function rejectDiagnosisPlan(
  db: Database,
  ctx: Ctx,
  planId: string,
): Promise<DiagnosisPlanView> {
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const { rows } = await tx.execute<PlanRow>(sql`
      select ${PLAN_COLUMNS} from app.diagnosis_plans where id = ${planId} for update`);
    const row = rows[0];
    if (!row) throw new DiagnosisError('plan_not_found', 'Plano não encontrado.');
    if (row.status !== 'pending_approval') {
      throw new DiagnosisError('not_pending', 'Plano já foi decidido.');
    }
    const { rows: updated } = await tx.execute<PlanRow>(sql`
      update app.diagnosis_plans
         set status = 'rejected', updated_at = now()
       where id = ${planId}
      returning ${PLAN_COLUMNS}`);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'diagnosis_plan.rejected',
      entityType: 'diagnosis_plan',
      entityId: planId,
      metadata: { listId: row.listId, candidateCount: row.payload.candidates.length },
    });
    return toView(updated[0]!);
  });
}

/** Disparo não existe nesta fatia — aprovado ou não, nada sai. */
export function dispatchDiagnosisPlan(): never {
  throw new DiagnosisError('sending_disabled', 'Envio desligado: aprovação prepara, não dispara.');
}

// ---------------------------------------------------------------------------
// Relatórios por data
// ---------------------------------------------------------------------------

export interface ApproachReportDay {
  date: string;
  contacted: number;
  replies: number;
  handedOff: number;
  lostExplicit: number;
  lostExhausted: number;
  optOuts: number;
}

export interface PipelineSnapshot {
  selected: number;
  approved: number;
  approached: number;
  replied: number;
  qualified: number;
}

export interface ApproachReport {
  from: string;
  to: string;
  definitions: Record<
    | 'contacted'
    | 'replies'
    | 'handedOff'
    | 'lostExplicit'
    | 'lostExhausted'
    | 'optOuts'
    | 'pipeline',
    string
  >;
  days: ApproachReportDay[];
  totals: Omit<ApproachReportDay, 'date'>;
  pipeline: PipelineSnapshot;
  empty: boolean;
}

export const REPORT_DEFINITIONS: ApproachReport['definitions'] = {
  contacted: 'Abordagens distintas com mensagem de saída aceita pelo provedor no dia.',
  replies: 'Mensagens recebidas no dia.',
  handedOff: 'Abordagens entregues ao vendedor no dia (handoff após interesse).',
  lostExplicit: 'Perda declarada: recusa explícita ou opt-out registrados no dia.',
  lostExhausted: 'Silêncio: cadência de 3 mensagens esgotada sem resposta no dia.',
  optOuts: 'Pedidos de saída (opt-out) registrados no dia.',
  pipeline:
    'Pipeline por contagem de estado interno (selecionado → aprovado → abordado → respondeu → qualificado), sem valor em R$ até integrar o CRM.',
};

export interface ApproachReportRow {
  date: string;
  contacted: number;
  replies: number;
  handedOff: number;
  lostExplicit: number;
  lostExhausted: number;
  optOuts: number;
}

const DAY_MS = 86_400_000;

function parseDay(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new DiagnosisError('invalid_input', 'Data inválida; use AAAA-MM-DD.');
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new DiagnosisError('invalid_input', 'Data inválida; use AAAA-MM-DD.');
  }
  return ms;
}

/** Agregação pura: dias sem movimento entram com zero (vazio honesto). */
export function aggregateApproachReport(
  rows: ApproachReportRow[],
  from: string,
  to: string,
  pipeline: PipelineSnapshot = {
    selected: 0,
    approved: 0,
    approached: 0,
    replied: 0,
    qualified: 0,
  },
): ApproachReport {
  const fromMs = parseDay(from);
  const toMs = parseDay(to);
  if (toMs < fromMs || (toMs - fromMs) / DAY_MS > 365) {
    throw new DiagnosisError('invalid_input', 'Período inválido (máximo de 366 dias).');
  }
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const days: ApproachReportDay[] = [];
  for (let ms = fromMs; ms <= toMs; ms += DAY_MS) {
    const date = new Date(ms).toISOString().slice(0, 10);
    const row = byDate.get(date);
    days.push({
      date,
      contacted: row?.contacted ?? 0,
      replies: row?.replies ?? 0,
      handedOff: row?.handedOff ?? 0,
      lostExplicit: row?.lostExplicit ?? 0,
      lostExhausted: row?.lostExhausted ?? 0,
      optOuts: row?.optOuts ?? 0,
    });
  }
  const totals = days.reduce(
    (acc, d) => ({
      contacted: acc.contacted + d.contacted,
      replies: acc.replies + d.replies,
      handedOff: acc.handedOff + d.handedOff,
      lostExplicit: acc.lostExplicit + d.lostExplicit,
      lostExhausted: acc.lostExhausted + d.lostExhausted,
      optOuts: acc.optOuts + d.optOuts,
    }),
    { contacted: 0, replies: 0, handedOff: 0, lostExplicit: 0, lostExhausted: 0, optOuts: 0 },
  );
  const empty = Object.values(totals).every((n) => n === 0);
  return { from, to, definitions: REPORT_DEFINITIONS, days, totals, pipeline, empty };
}

export async function getApproachReport(
  db: Database,
  ctx: Ctx,
  input: { from: string; to: string },
): Promise<ApproachReport> {
  parseDay(input.from);
  parseDay(input.to);
  const { rows, pipeline } = await withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<ApproachReportRow & Record<string, unknown>>(sql`
      with days as (
        select generate_series(${input.from}::date, ${input.to}::date, interval '1 day')::date as day
      )
      select to_char(d.day, 'YYYY-MM-DD') as date,
        (select count(distinct m.approach_id)::int from app.whatsapp_messages m
          where m.direction = 'outbound' and m.status in ('sent', 'delivered', 'read')
            and coalesce(m.sent_at, m.created_at) >= d.day
            and coalesce(m.sent_at, m.created_at) < d.day + interval '1 day') as contacted,
        (select count(*)::int from app.whatsapp_messages m
          where m.direction = 'inbound'
            and m.received_at >= d.day and m.received_at < d.day + interval '1 day') as replies,
        (select count(*)::int from app.whatsapp_approaches a
          where a.handed_off_at >= d.day and a.handed_off_at < d.day + interval '1 day')
          as "handedOff",
        (select count(*)::int from app.whatsapp_approaches a
          where a.status in ('not_interested', 'opted_out')
            and a.updated_at >= d.day and a.updated_at < d.day + interval '1 day') as "lostExplicit",
        (select count(*)::int from app.whatsapp_approaches a
          where a.status = 'cadence_exhausted'
            and a.updated_at >= d.day and a.updated_at < d.day + interval '1 day') as "lostExhausted",
        (select count(*)::int from app.whatsapp_messages m
          where m.direction = 'inbound' and m.interest_signal = 'opted_out'
            and m.received_at >= d.day and m.received_at < d.day + interval '1 day') as "optOuts"
      from days d order by d.day`);
    const { rows: pipe } = await tx.execute<PipelineSnapshot & Record<string, unknown>>(sql`
      select
        (select coalesce(sum(jsonb_array_length(payload -> 'candidates')), 0)::int
           from app.diagnosis_plans where status = 'pending_approval') as selected,
        (select coalesce(sum(jsonb_array_length(payload -> 'candidates')), 0)::int
           from app.diagnosis_plans where status = 'approved') as approved,
        (select count(*)::int from app.whatsapp_approaches
           where cadence_step > 0 or status in ('sending', 'reply_received', 'handoff_ready', 'handed_off'))
           as approached,
        (select count(*)::int from app.whatsapp_approaches
           where status in ('reply_received', 'handoff_ready', 'handed_off')) as replied,
        (select count(*)::int from app.whatsapp_approaches
           where status in ('handoff_ready', 'handed_off')) as qualified`);
    return { rows, pipeline: pipe[0]! };
  });
  return aggregateApproachReport(rows, input.from, input.to, pipeline);
}
