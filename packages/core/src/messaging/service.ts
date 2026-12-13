import { sql } from 'drizzle-orm';
import { withMember, withTenant, type Database, type MemberRole, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import { recordAudit } from '../audit';
import type { MemberCtx } from '../imports';
import {
  evaluateContactEligibility,
  revokePermissionWithSuppression,
  type EligibilityDecision,
} from '../policy';
import { RECOVERY_PURPOSE } from '../recovery';
import {
  WhatsAppProviderError,
  normalizeWhatsAppDestination,
  type WhatsAppProvider,
} from './provider';
import {
  WHATSAPP_CADENCE_MAX_STEPS,
  classifyInterestSignal,
  decideWhatsAppSendGate,
  type InterestSignal,
  type SendGateBlock,
} from './signals';

/**
 * Abordagem WhatsApp do candidato da lista priorizada (fase WhatsApp).
 *
 * Regras que não negociam:
 * - envio desligado por padrão (flag de ambiente) e sem provedor não envia;
 * - elegibilidade revalidada imediatamente antes de CADA mensagem
 *   (supressão/opt-out/permissão vigentes), falha fechada;
 * - cadência de no máximo 3 mensagens; qualquer resposta pausa a cadência;
 * - handoff ao vendedor só com interesse demonstrado (portão no serviço e
 *   no banco); proposta e fechamento continuam do vendedor;
 * - toda tentativa (enviada, bloqueada ou falha) fica registrada com a
 *   decisão de elegibilidade e auditoria, sem destino completo.
 */

export type WhatsAppErrorCode =
  | 'invalid_input'
  | 'forbidden'
  | 'candidate_not_found'
  | 'approach_not_found'
  | 'no_whatsapp_channel'
  | 'handoff_not_allowed';

export class WhatsAppError extends Error {
  constructor(
    readonly code: WhatsAppErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppError';
  }
}

export const WHATSAPP_WRITE_ROLES: readonly MemberRole[] = ['owner', 'admin', 'operator'];

export interface WhatsAppMessageView {
  id: string;
  direction: 'outbound' | 'inbound';
  cadenceStep: number | null;
  body: string;
  status: string;
  provider: string | null;
  interestSignal: InterestSignal | null;
  failureReason: string | null;
  eligibility: EligibilityDecision | null;
  createdAt: string;
  sentAt: string | null;
  receivedAt: string | null;
}

export interface WhatsAppApproachView {
  id: string;
  listId: string;
  contactId: string;
  contactChannelId: string;
  status: string;
  qualification: string;
  cadenceStep: number;
  cadenceMaxSteps: number;
  handedOffAt: string | null;
  messages: WhatsAppMessageView[];
}

export interface WhatsAppConversationView {
  approach: WhatsAppApproachView | null;
  hasWhatsAppChannel: boolean;
  candidateEligibilityResult: string;
  sendingEnabled: boolean;
  providerConfigured: boolean;
}

export type WhatsAppSendOutcome =
  | { outcome: 'sent'; approach: WhatsAppApproachView; messageId: string }
  | { outcome: 'blocked'; approach: WhatsAppApproachView; block: SendGateBlock }
  | { outcome: 'failed'; approach: WhatsAppApproachView; failureReason: string }
  | { outcome: 'duplicate'; approach: WhatsAppApproachView; messageId: string };

function iso(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function assertWriteRole(role: MemberRole): void {
  if (!WHATSAPP_WRITE_ROLES.includes(role)) {
    throw new WhatsAppError('forbidden', 'Seu papel não pode abordar leads pelo WhatsApp.');
  }
}

type ApproachRow = {
  id: string;
  listId: string;
  contactId: string;
  contactChannelId: string;
  status: string;
  qualification: string;
  cadenceStep: number;
  handedOffAt: string | null;
};

const APPROACH_COLUMNS = sql`
  id, list_id as "listId", contact_id as "contactId",
  contact_channel_id as "contactChannelId", status, qualification,
  cadence_step as "cadenceStep", handed_off_at::text as "handedOffAt"`;

async function readApproachByCandidate(
  tx: Tx,
  listId: string,
  contactId: string,
): Promise<ApproachRow | null> {
  const { rows } = await tx.execute<ApproachRow>(sql`
    select ${APPROACH_COLUMNS} from app.whatsapp_approaches
     where list_id = ${listId} and contact_id = ${contactId}
     order by created_at desc limit 1`);
  return rows[0] ?? null;
}

async function readMessages(tx: Tx, approachId: string): Promise<WhatsAppMessageView[]> {
  const { rows } = await tx.execute<{
    id: string;
    direction: 'outbound' | 'inbound';
    cadenceStep: number | null;
    body: string;
    status: string;
    provider: string | null;
    interestSignal: InterestSignal | null;
    failureReason: string | null;
    eligibility: EligibilityDecision | null;
    createdAt: string;
    sentAt: string | null;
    receivedAt: string | null;
  }>(sql`
    select id, direction, cadence_step as "cadenceStep", body, status, provider,
           interest_signal as "interestSignal", failure_reason as "failureReason",
           eligibility, created_at::text as "createdAt",
           sent_at::text as "sentAt", received_at::text as "receivedAt"
      from app.whatsapp_messages
     where approach_id = ${approachId}
     order by created_at asc, id asc`);
  return rows.map((r) => ({
    ...r,
    createdAt: iso(r.createdAt)!,
    sentAt: iso(r.sentAt),
    receivedAt: iso(r.receivedAt),
  }));
}

async function toApproachView(tx: Tx, row: ApproachRow): Promise<WhatsAppApproachView> {
  return {
    id: row.id,
    listId: row.listId,
    contactId: row.contactId,
    contactChannelId: row.contactChannelId,
    status: row.status,
    qualification: row.qualification,
    cadenceStep: row.cadenceStep,
    cadenceMaxSteps: WHATSAPP_CADENCE_MAX_STEPS,
    handedOffAt: iso(row.handedOffAt),
    messages: await readMessages(tx, row.id),
  };
}

interface CandidateChannel {
  contactChannelId: string;
  valueNormalized: string;
  isValid: boolean;
  eligibilityResult: string;
}

/** Canal WhatsApp do candidato na lista (foto do cálculo; envio revalida). */
async function readCandidateWhatsApp(
  tx: Tx,
  listId: string,
  contactId: string,
): Promise<CandidateChannel> {
  const { rows } = await tx.execute<{
    eligibilityResult: string;
    contactChannelId: string | null;
    valueNormalized: string | null;
    isValid: boolean | null;
  }>(sql`
    select c.eligibility_result as "eligibilityResult",
           ch.id as "contactChannelId", ch.value_normalized as "valueNormalized",
           ch.is_valid as "isValid"
      from app.recovery_candidates c
      left join app.contact_channels ch
        on ch.contact_id = c.contact_id and ch.channel = 'whatsapp'
     where c.list_id = ${listId} and c.contact_id = ${contactId}
     order by ch.is_valid desc, ch.id asc
     limit 1`);
  const row = rows[0];
  if (!row) throw new WhatsAppError('candidate_not_found', 'Candidato não encontrado.');
  if (!row.contactChannelId || !row.valueNormalized) {
    throw new WhatsAppError('no_whatsapp_channel', 'Este contato não tem canal de WhatsApp.');
  }
  return {
    contactChannelId: row.contactChannelId,
    valueNormalized: row.valueNormalized,
    isValid: row.isValid ?? false,
    eligibilityResult: row.eligibilityResult,
  };
}

export async function getWhatsAppConversation(
  db: Database,
  ctx: MemberCtx,
  listId: string,
  contactId: string,
  config: { sendingEnabled: boolean; providerConfigured: boolean },
): Promise<WhatsAppConversationView> {
  return withMember(db, ctx, async (tx) => {
    let candidate: CandidateChannel;
    try {
      candidate = await readCandidateWhatsApp(tx, listId, contactId);
    } catch (e) {
      if (e instanceof WhatsAppError && e.code === 'no_whatsapp_channel') {
        const { rows } = await tx.execute<{ eligibilityResult: string }>(sql`
          select eligibility_result as "eligibilityResult" from app.recovery_candidates
           where list_id = ${listId} and contact_id = ${contactId}`);
        if (!rows[0]) throw new WhatsAppError('candidate_not_found', 'Candidato não encontrado.');
        return {
          approach: null,
          hasWhatsAppChannel: false,
          candidateEligibilityResult: rows[0].eligibilityResult,
          sendingEnabled: config.sendingEnabled,
          providerConfigured: config.providerConfigured,
        };
      }
      throw e;
    }
    const approach = await readApproachByCandidate(tx, listId, contactId);
    return {
      approach: approach ? await toApproachView(tx, approach) : null,
      hasWhatsAppChannel: true,
      candidateEligibilityResult: candidate.eligibilityResult,
      sendingEnabled: config.sendingEnabled,
      providerConfigured: config.providerConfigured,
    };
  });
}

/** Cria (ou devolve) a abordagem do candidato. Idempotente por candidato. */
export async function startWhatsAppApproach(
  db: Database,
  ctx: MemberCtx,
  listId: string,
  contactId: string,
): Promise<WhatsAppApproachView> {
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const candidate = await readCandidateWhatsApp(tx, listId, contactId);
    const existing = await readApproachByCandidate(tx, listId, contactId);
    if (existing) return toApproachView(tx, existing);
    const { rows } = await tx.execute<ApproachRow>(sql`
      insert into app.whatsapp_approaches
        (organization_id, list_id, contact_id, contact_channel_id, channel, created_by)
      values (${ctx.organizationId}, ${listId}, ${contactId},
              ${candidate.contactChannelId}, 'whatsapp', ${ctx.userId})
      on conflict (organization_id, list_id, contact_id, contact_channel_id) do nothing
      returning ${APPROACH_COLUMNS}`);
    const row = rows[0] ?? (await readApproachByCandidate(tx, listId, contactId))!;
    if (rows[0]) {
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'whatsapp_approach.started',
        entityType: 'whatsapp_approach',
        entityId: row.id,
        metadata: { listId, contactId },
      });
    }
    return toApproachView(tx, row);
  });
}

async function recordBlockedAttempt(
  db: Database,
  ctx: MemberCtx,
  approach: ApproachRow,
  input: {
    body: string;
    idempotencyKey: string;
    block: SendGateBlock;
    eligibility: EligibilityDecision | null;
  },
): Promise<WhatsAppApproachView> {
  return withMember(db, ctx, async (tx) => {
    await tx.execute(sql`
      insert into app.whatsapp_messages
        (organization_id, approach_id, direction, cadence_step, body, status,
         idempotency_key, eligibility, failure_reason, created_by)
      values (${ctx.organizationId}, ${approach.id}, 'outbound',
              ${Math.min(approach.cadenceStep + 1, WHATSAPP_CADENCE_MAX_STEPS)},
              ${input.body}, 'blocked', ${input.idempotencyKey},
              ${input.eligibility ? JSON.stringify(input.eligibility) : null}::jsonb,
              ${input.block}, ${ctx.userId})
      on conflict (organization_id, idempotency_key) do nothing`);
    if (input.block === 'eligibility_not_granted') {
      await tx.execute(sql`
        update app.whatsapp_approaches set status = 'blocked', updated_at = now()
         where id = ${approach.id} and status in ('ready', 'awaiting_reply', 'failed')`);
    }
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'whatsapp_message.blocked',
      entityType: 'whatsapp_approach',
      entityId: approach.id,
      metadata: {
        block: input.block,
        eligibilityResult: input.eligibility?.result ?? null,
        eligibilityReason: input.eligibility?.reason ?? null,
      },
    });
    const fresh = await readApproachByCandidate(tx, approach.listId, approach.contactId);
    return toApproachView(tx, fresh ?? approach);
  });
}

/**
 * Envia a próxima mensagem da cadência pelo portão completo.
 * Tentativa bloqueada/falha também é registrada; nada sai sem flag ligada,
 * provedor configurado e elegibilidade revalidada no instante.
 */
export async function sendNextWhatsAppMessage(
  db: Database,
  ctx: MemberCtx,
  keyring: SuppressionKeyring | null,
  provider: WhatsAppProvider | null,
  config: { sendingEnabled: boolean },
  input: { listId: string; contactId: string; body: string; idempotencyKey: string },
): Promise<WhatsAppSendOutcome> {
  const body = input.body?.trim() ?? '';
  if (body.length < 1 || body.length > 4096) {
    throw new WhatsAppError('invalid_input', 'Escreva a mensagem (1 a 4096 caracteres).');
  }
  if (!input.idempotencyKey?.trim() || input.idempotencyKey.length > 200) {
    throw new WhatsAppError('invalid_input', 'Chave de idempotência inválida.');
  }

  // Estado atual + duplicidade pela chave, sob trava da abordagem.
  const prepared = await withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const candidate = await readCandidateWhatsApp(tx, input.listId, input.contactId);
    let approach = await readApproachByCandidate(tx, input.listId, input.contactId);
    if (!approach) {
      const { rows } = await tx.execute<ApproachRow>(sql`
        insert into app.whatsapp_approaches
          (organization_id, list_id, contact_id, contact_channel_id, channel, created_by)
        values (${ctx.organizationId}, ${input.listId}, ${input.contactId},
                ${candidate.contactChannelId}, 'whatsapp', ${ctx.userId})
        on conflict (organization_id, list_id, contact_id, contact_channel_id) do nothing
        returning ${APPROACH_COLUMNS}`);
      approach = rows[0] ?? (await readApproachByCandidate(tx, input.listId, input.contactId))!;
    }
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`whatsapp_approach:${approach.id}`}))`,
    );
    approach = (await readApproachByCandidate(tx, input.listId, input.contactId))!;
    const { rows: dup } = await tx.execute<{ id: string }>(sql`
      select id from app.whatsapp_messages
       where idempotency_key = ${input.idempotencyKey} limit 1`);
    const { rows: inbound } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.whatsapp_messages
       where approach_id = ${approach.id} and direction = 'inbound'`);
    return {
      approach,
      candidate,
      duplicateMessageId: dup[0]?.id ?? null,
      hasInboundReply: (inbound[0]?.n ?? 0) > 0,
      view: await toApproachView(tx, approach),
    };
  });

  if (prepared.duplicateMessageId) {
    return {
      outcome: 'duplicate',
      approach: prepared.view,
      messageId: prepared.duplicateMessageId,
    };
  }

  // Revalidação de elegibilidade no instante do envio (supressão, opt-out,
  // permissão vigente) — nunca a foto da lista.
  const eligibility = await evaluateContactEligibility(db, ctx, keyring, {
    contactChannelId: prepared.approach.contactChannelId,
    purpose: RECOVERY_PURPOSE,
  });

  const gate = decideWhatsAppSendGate({
    sendingEnabled: config.sendingEnabled,
    providerConfigured: provider !== null,
    approachStatus: prepared.approach.status,
    cadenceStep: prepared.approach.cadenceStep,
    hasInboundReply: prepared.hasInboundReply,
    eligibilityResult: eligibility.result,
  });
  if (!gate.allowed) {
    const view = await recordBlockedAttempt(db, ctx, prepared.approach, {
      body,
      idempotencyKey: input.idempotencyKey,
      block: gate.block,
      eligibility,
    });
    return { outcome: 'blocked', approach: view, block: gate.block };
  }

  const step = prepared.approach.cadenceStep + 1;
  // Registra a tentativa como queued e marca sending antes de chamar o
  // provedor: crash no meio não reenvia em silêncio nem perde a tentativa.
  const queued = await withMember(db, ctx, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`whatsapp_approach:${prepared.approach.id}`}))`,
    );
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into app.whatsapp_messages
        (organization_id, approach_id, direction, cadence_step, body, status,
         provider, idempotency_key, eligibility, created_by)
      values (${ctx.organizationId}, ${prepared.approach.id}, 'outbound', ${step},
              ${body}, 'queued', ${provider!.name}, ${input.idempotencyKey},
              ${JSON.stringify(eligibility)}::jsonb, ${ctx.userId})
      on conflict (organization_id, idempotency_key) do nothing
      returning id`);
    if (!rows[0]) return null;
    await tx.execute(sql`
      update app.whatsapp_approaches set status = 'sending', updated_at = now()
       where id = ${prepared.approach.id}`);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'whatsapp_message.attempted',
      entityType: 'whatsapp_approach',
      entityId: prepared.approach.id,
      metadata: {
        cadenceStep: step,
        provider: provider!.name,
        eligibilityResult: eligibility.result,
        eligibilityReason: eligibility.reason,
        rulesVersion: eligibility.rulesVersion,
      },
    });
    return rows[0].id;
  });
  if (!queued) {
    const view = await getWhatsAppConversation(db, ctx, input.listId, input.contactId, {
      sendingEnabled: config.sendingEnabled,
      providerConfigured: provider !== null,
    });
    return { outcome: 'duplicate', approach: view.approach!, messageId: input.idempotencyKey };
  }

  try {
    const result = await provider!.sendText({
      to: normalizeWhatsAppDestination(prepared.candidate.valueNormalized),
      message: body,
      idempotencyKey: input.idempotencyKey,
    });
    const view = await withMember(db, ctx, async (tx) => {
      await tx.execute(sql`
        update app.whatsapp_messages
           set status = 'sent', provider_message_id = ${result.providerMessageId},
               sent_at = now(), updated_at = now()
         where id = ${queued}`);
      await tx.execute(sql`
        update app.whatsapp_approaches
           set status = ${step >= WHATSAPP_CADENCE_MAX_STEPS ? 'cadence_exhausted' : 'awaiting_reply'},
               cadence_step = ${step}, updated_at = now()
         where id = ${prepared.approach.id}`);
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'whatsapp_message.sent',
        entityType: 'whatsapp_approach',
        entityId: prepared.approach.id,
        metadata: { cadenceStep: step, provider: provider!.name },
      });
      const fresh = await readApproachByCandidate(tx, input.listId, input.contactId);
      return toApproachView(tx, fresh!);
    });
    return { outcome: 'sent', approach: view, messageId: queued };
  } catch (e) {
    const failureReason = e instanceof WhatsAppProviderError ? e.code : 'provider_unavailable';
    const view = await withMember(db, ctx, async (tx) => {
      await tx.execute(sql`
        update app.whatsapp_messages
           set status = 'failed', failure_reason = ${failureReason}, updated_at = now()
         where id = ${queued}`);
      await tx.execute(sql`
        update app.whatsapp_approaches set status = 'failed', updated_at = now()
         where id = ${prepared.approach.id}`);
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'whatsapp_message.failed',
        entityType: 'whatsapp_approach',
        entityId: prepared.approach.id,
        metadata: { cadenceStep: step, provider: provider!.name, failureReason },
      });
      const fresh = await readApproachByCandidate(tx, input.listId, input.contactId);
      return toApproachView(tx, fresh!);
    });
    return { outcome: 'failed', approach: view, failureReason };
  }
}

/** Entrega ao vendedor: só com interesse demonstrado, registrado e auditado. */
export async function handOffWhatsAppApproach(
  db: Database,
  ctx: MemberCtx,
  listId: string,
  contactId: string,
): Promise<WhatsAppApproachView> {
  return withMember(db, ctx, async (tx, member) => {
    assertWriteRole(member.role);
    const approach = await readApproachByCandidate(tx, listId, contactId);
    if (!approach) throw new WhatsAppError('approach_not_found', 'Abordagem não encontrada.');
    if (approach.status === 'handed_off') return toApproachView(tx, approach);
    if (approach.qualification !== 'interested' || approach.status !== 'handoff_ready') {
      throw new WhatsAppError(
        'handoff_not_allowed',
        'Entrega ao vendedor só com interesse demonstrado pelo lead.',
      );
    }
    const { rows } = await tx.execute<ApproachRow>(sql`
      update app.whatsapp_approaches
         set status = 'handed_off', handed_off_by = ${ctx.userId},
             handed_off_at = now(), updated_at = now()
       where id = ${approach.id}
      returning ${APPROACH_COLUMNS}`);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'whatsapp_approach.handed_off',
      entityType: 'whatsapp_approach',
      entityId: approach.id,
      metadata: { listId, contactId },
    });
    return toApproachView(tx, rows[0]!);
  });
}

export interface InboundWhatsAppResult {
  outcome: 'recorded' | 'duplicate' | 'ignored_unknown_contact' | 'ignored_no_approach';
  signal: InterestSignal | null;
}

/**
 * Resposta do lead (webhook do provedor, contexto de sistema da organização
 * da instância). Classifica o sinal, pausa a cadência e, no opt-out, revoga
 * a permissão e cria supressão no mesmo ato. Idempotente pelo id do provedor.
 */
export async function recordInboundWhatsAppMessage(
  db: Database,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: { phone: string; body: string; provider: string; providerMessageId: string },
): Promise<InboundWhatsAppResult> {
  const body = input.body?.trim() ?? '';
  if (!body || body.length > 4096 || !input.providerMessageId?.trim()) {
    throw new WhatsAppError('invalid_input', 'Mensagem recebida inválida.');
  }
  const digits = input.phone.replace(/\D/g, '');
  const signal = classifyInterestSignal(body);

  const recorded = await withTenant(db, organizationId, async (tx) => {
    const { rows: channels } = await tx.execute<{
      contactId: string;
      contactChannelId: string;
    }>(sql`
      select contact_id as "contactId", id as "contactChannelId"
        from app.contact_channels
       where channel = 'whatsapp'
         and regexp_replace(value_normalized, '[^0-9]', '', 'g') = ${digits}
       order by is_valid desc, id asc limit 1`);
    const channel = channels[0];
    if (!channel) return { outcome: 'ignored_unknown_contact' as const };
    const { rows: approaches } = await tx.execute<ApproachRow>(sql`
      select ${APPROACH_COLUMNS} from app.whatsapp_approaches
       where contact_id = ${channel.contactId}
       order by created_at desc limit 1`);
    const approach = approaches[0];
    if (!approach) return { outcome: 'ignored_no_approach' as const };
    const { rows: inserted } = await tx.execute<{ id: string }>(sql`
      insert into app.whatsapp_messages
        (organization_id, approach_id, direction, body, status, provider,
         provider_message_id, idempotency_key, interest_signal, received_at)
      values (${organizationId}, ${approach.id}, 'inbound', ${body}, 'received',
              ${input.provider}, ${input.providerMessageId},
              ${`inbound:${input.provider}:${input.providerMessageId}`},
              ${signal}, now())
      on conflict (organization_id, idempotency_key) do nothing
      returning id`);
    if (!inserted[0]) return { outcome: 'duplicate' as const };
    const next =
      signal === 'interested'
        ? { status: 'handoff_ready', qualification: 'interested' }
        : signal === 'not_interested'
          ? { status: 'not_interested', qualification: 'not_interested' }
          : signal === 'opted_out'
            ? { status: 'opted_out', qualification: 'opted_out' }
            : { status: 'replied', qualification: approach.qualification };
    // Interesse demonstrado não é rebaixado por resposta posterior ambígua.
    if (approach.qualification !== 'interested' || signal === 'opted_out') {
      await tx.execute(sql`
        update app.whatsapp_approaches
           set status = ${next.status}, qualification = ${next.qualification},
               updated_at = now()
         where id = ${approach.id} and status <> 'handed_off'`);
    }
    await recordAudit(tx, {
      organizationId,
      actor: { type: 'system' },
      action: 'whatsapp_message.received',
      entityType: 'whatsapp_approach',
      entityId: approach.id,
      metadata: { provider: input.provider, signal },
    });
    return {
      outcome: 'recorded' as const,
      contactChannelId: channel.contactChannelId,
    };
  });

  if (recorded.outcome === 'recorded' && signal === 'opted_out') {
    // Opt-out vira revogação + supressão: nenhuma cadência futura aborda.
    await revokePermissionWithSuppression(db, keyring, {
      organizationId,
      contactChannelId: recorded.contactChannelId,
      purpose: RECOVERY_PURPOSE,
      revocationSource: 'whatsapp_opt_out',
      suppressionChannel: 'whatsapp',
      suppressionReason: 'opt_out',
    });
  }
  return {
    outcome: recorded.outcome,
    signal: recorded.outcome === 'recorded' ? signal : null,
  };
}
