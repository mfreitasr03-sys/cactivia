import { sql } from 'drizzle-orm';
import { withMember, withTenant, type Database, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import type { MemberCtx } from '../imports';
import { coveringBlock, findActiveSuppressions, type SuppressionEntry } from './suppression';
import {
  SuppressionError,
  suppressionHmacsAllVersions,
  valueKindForChannel,
} from './suppression-hmac';

/**
 * Motor central de elegibilidade (Etapa 2.7b).
 *
 * Responde, para UM destino (contact_channel_id), UMA finalidade e UM
 * instante: este destino pode ser abordado? A decisão é determinística,
 * explicável (motivo estável + referências) e falha fechada: só
 * autorização comprovada, vigente e não suprimida resulta em `eligible`;
 * qualquer incerteza técnica resulta em `unknown`, nunca em autorização.
 *
 * A avaliação é uma leitura pura com consistência verificada: os wrappers
 * de tenancy já executam consultas (set_config) na transação, o que torna
 * um SET TRANSACTION tardio inócuo — em vez de depender do nível de
 * isolamento, o motor lê o estado, relê uma impressão digital do mesmo
 * estado e, se ela mudou no meio (revogação/block commitados durante a
 * avaliação), relê tudo uma vez e decide sobre o estado mais recente. A
 * decisão entregue corresponde sempre a UM estado real e completo, nunca
 * a uma mistura de antes/depois. Ela NÃO é reutilizável como autorização
 * de envio — o futuro send gate reavalia imediatamente antes de cada
 * envio. Nenhum evento de auditoria é gerado por avaliação; o consumidor
 * com efeito externo registrará a decisão que utilizou (result, reason,
 * refs, rulesVersion, evaluatedAt) no evento da própria operação.
 */

export const ELIGIBILITY_RULES_VERSION = 'eligibility-v2';

export type EligibilityResult = 'eligible' | 'ineligible' | 'blocked' | 'unknown';
export type EligibilityReason =
  | 'permission_granted'
  | 'no_channel'
  | 'channel_invalid'
  | 'permission_not_yet_valid'
  | 'no_evidence'
  | 'permission_expired'
  | 'permission_revoked'
  | 'suppressed'
  | 'keyring_unavailable'
  | 'key_version_unavailable'
  | 'evaluation_failed'
  | 'inconsistent_data';

export interface EligibilityDecision {
  organizationId: string;
  contactId: string | null;
  contactChannelId: string;
  channel: string | null;
  purpose: string;
  result: EligibilityResult;
  reason: EligibilityReason;
  permissionRef?: string;
  suppressionRef?: string;
  evaluatedAt: string;
  rulesVersion: string;
}

export interface PermissionTail {
  id: string;
  status: 'granted' | 'revoked';
  capturedAt: string | null;
  expiresAt: string | null;
}

/** Cauda da cadeia de permissões de (destino, finalidade) — leitura em `policy`. */
export async function getPermissionTail(
  tx: Tx,
  contactChannelId: string,
  purpose: string,
): Promise<PermissionTail[]> {
  const { rows } = await tx.execute<{
    id: string;
    status: 'granted' | 'revoked';
    capturedAt: string | null;
    expiresAt: string | null;
  }>(sql`
    select p.id, p.status, p.captured_at::text as "capturedAt",
           p.expires_at::text as "expiresAt"
      from app.communication_permissions p
     where p.contact_channel_id = ${contactChannelId} and p.purpose = ${purpose}
       and not exists (select 1 from app.communication_permissions s
                        where s.supersedes_id = p.id)`);
  return rows;
}

export interface DecideInput {
  channelFound: boolean;
  /** is_valid do destino; canal inválido nunca é elegível (auditoria M13). */
  channelValid: boolean;
  keyringOk: boolean;
  /** Existe block vigente, de versão fora do keyring, que PODERIA cobrir este escopo. */
  unverifiableBlockPossible: boolean;
  coveringSuppressionId: string | null;
  tails: PermissionTail[];
  at: Date;
}

export type DecideOutput = Pick<
  EligibilityDecision,
  'result' | 'reason' | 'permissionRef' | 'suppressionRef'
>;

/** Função pura de decisão — a precedência da matriz da Etapa 2.7b mora aqui. */
export function decideEligibility(input: DecideInput): DecideOutput {
  if (!input.keyringOk) return { result: 'unknown', reason: 'keyring_unavailable' };
  if (input.unverifiableBlockPossible) {
    return { result: 'unknown', reason: 'key_version_unavailable' };
  }
  if (input.coveringSuppressionId) {
    return {
      result: 'blocked',
      reason: 'suppressed',
      suppressionRef: input.coveringSuppressionId,
    };
  }
  if (!input.channelFound) return { result: 'ineligible', reason: 'no_channel' };
  if (!input.channelValid) return { result: 'ineligible', reason: 'channel_invalid' };
  if (input.tails.length > 1) return { result: 'unknown', reason: 'inconsistent_data' };
  const tail = input.tails[0];
  if (!tail) return { result: 'ineligible', reason: 'no_evidence' };
  if (tail.status === 'revoked') {
    return { result: 'blocked', reason: 'permission_revoked', permissionRef: tail.id };
  }
  if (tail.capturedAt && new Date(tail.capturedAt) > input.at) {
    // Evidência capturada no futuro não autoriza no presente (M13).
    return { result: 'ineligible', reason: 'permission_not_yet_valid', permissionRef: tail.id };
  }
  if (tail.expiresAt && new Date(tail.expiresAt) <= input.at) {
    return { result: 'ineligible', reason: 'permission_expired', permissionRef: tail.id };
  }
  return { result: 'eligible', reason: 'permission_granted', permissionRef: tail.id };
}

/**
 * Sonda de integridade de versões (corrigida na especificação da 2.7b):
 * NÃO bloqueia por qualquer registro histórico. Retorna true somente se
 * existe um block que (a) é cauda da sua cadeia — logo, não liberado nem
 * substituído; (b) tem effect 'block'; (c) usa versão fora do keyring; e
 * (d) tem alcance que cobriria (canal, finalidade) avaliados, no mesmo
 * tipo de identificador. Sem a chave dessa versão é impossível saber se o
 * HMAC é o deste destino — a incerteza é real e a decisão é `unknown`.
 * Blocks liberados, substituídos, de outro tipo ou de outro escopo NÃO
 * geram `unknown`.
 */
async function hasUnverifiableCoveringBlock(
  tx: Tx,
  keyring: SuppressionKeyring,
  valueKind: string,
  channel: string,
  purpose: string,
): Promise<boolean> {
  const versionsLiteral = `{${[...keyring.versions.keys()].join(',')}}`;
  const { rows } = await tx.execute<{ ok: boolean }>(sql`
    select exists(
      select 1 from app.suppression_entries e
       where e.value_kind = ${valueKind}
         and e.effect = 'block'
         and not (e.key_version = any(${versionsLiteral}::text[]))
         and (e.channel = ${channel} or e.channel = 'all')
         and (e.purpose = ${purpose} or e.purpose = 'all')
         and not exists (select 1 from app.suppression_entries s
                          where s.supersedes_id = e.id)
    ) as ok`);
  return rows[0]?.ok ?? false;
}

interface EvalState {
  contactId: string;
  channel: string;
  tails: PermissionTail[];
  coveringId: string | null;
  unverifiable: boolean;
}

async function readEvalState(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring,
  channel: { contactId: string; channel: string; valueNormalized: string },
  purpose: string,
  contactChannelId: string,
): Promise<EvalState> {
  const valueKind = valueKindForChannel(channel.channel);
  const unverifiable = await hasUnverifiableCoveringBlock(
    tx,
    keyring,
    valueKind,
    channel.channel,
    purpose,
  );
  let coveringId: string | null = null;
  if (!unverifiable) {
    const active = await findActiveSuppressions(
      tx,
      organizationId,
      keyring,
      valueKind,
      channel.valueNormalized,
    );
    coveringId = coveringBlock(active, channel.channel, purpose)?.id ?? null;
  }
  const tails = await getPermissionTail(tx, contactChannelId, purpose);
  return {
    contactId: channel.contactId,
    channel: channel.channel,
    tails,
    coveringId,
    unverifiable,
  };
}

/** Resultado de uma leitura com estabilidade verificada. */
export type StableRead<T> = { stable: true; state: T } | { stable: false };

/**
 * Lê um estado cercado por impressões digitais (antes e depois). Se a
 * impressão mudou durante a leitura, tenta de novo — no máximo
 * `maxAttempts` leituras. Se nenhuma leitura for estável, devolve
 * `{ stable: false }`: o chamador NÃO deve decidir sobre estado
 * potencialmente misto (correção B1 da revisão do PR #21).
 */
export async function readStableState<T>(
  read: () => Promise<T>,
  fingerprint: () => Promise<string>,
  maxAttempts = 2,
): Promise<StableRead<T>> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const before = await fingerprint();
    const state = await read();
    if ((await fingerprint()) === before) return { stable: true, state };
  }
  return { stable: false };
}

/**
 * Impressão digital do estado relevante para uma avaliação:
 * - permissões: o maior `seq` da cadeia do (destino, finalidade) — cadeias
 *   são monotônicas e só crescem por inserção;
 * - supressões: a ASSINATURA das caudas aplicáveis (organização via RLS,
 *   tipo de identificador, canal/finalidade com alcance 'all'), como a
 *   lista ordenada dos ids das caudas. Entradas de supressão são
 *   imutáveis (insert-only, sem UPDATE no modelo), logo a identidade da
 *   cauda identifica seu conteúdo relevante (efeito, escopo, versão).
 *   Inclusão, remoção e SUBSTITUIÇÃO de cauda — mesmo mantendo a mesma
 *   contagem — alteram a assinatura (correção da revisão do PR #21: a
 *   contagem sozinha não detectava substituição).
 */
export async function eligibilityFingerprint(
  tx: Tx,
  input: { contactChannelId: string; purpose: string; valueKind: string; channel: string },
): Promise<string> {
  const { rows } = await tx.execute<{ fp: string }>(sql`
    select (
      coalesce((select max(p.seq) from app.communication_permissions p
                 where p.contact_channel_id = ${input.contactChannelId}
                   and p.purpose = ${input.purpose}), 0)::text
      || ':' ||
      coalesce((select string_agg(e.id::text, ',' order by e.id)
                  from app.suppression_entries e
                 where e.value_kind = ${input.valueKind}
                   and (e.channel = ${input.channel} or e.channel = 'all')
                   and (e.purpose = ${input.purpose} or e.purpose = 'all')
                   and not exists (select 1 from app.suppression_entries s
                                    where s.supersedes_id = e.id)), '')
    ) as fp`);
  return rows[0]!.fp;
}

/** Impressão digital em contexto de sistema (worker/testes de estabilidade). */
export async function eligibilityFingerprintForOrg(
  db: Database,
  organizationId: string,
  input: { contactChannelId: string; purpose: string; valueKind: string; channel: string },
): Promise<string> {
  return withTenant(db, organizationId, (tx) => eligibilityFingerprint(tx, input));
}

async function evaluateInTx(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: { contactChannelId: string; purpose: string; at?: Date },
): Promise<EligibilityDecision> {
  const { rows: nowRows } = await tx.execute<{ now: string }>(sql`select now()::text as now`);
  const evaluatedAtDate = input.at ?? new Date(nowRows[0]!.now);
  const evaluatedAt = evaluatedAtDate.toISOString();
  const base = {
    organizationId,
    contactChannelId: input.contactChannelId,
    purpose: input.purpose,
    evaluatedAt,
    rulesVersion: ELIGIBILITY_RULES_VERSION,
  };

  const { rows: channelRows } = await tx.execute<{
    contactId: string;
    channel: string;
    valueNormalized: string;
    isValid: boolean;
  }>(sql`
    select contact_id as "contactId", channel, value_normalized as "valueNormalized",
           is_valid as "isValid"
      from app.contact_channels where id = ${input.contactChannelId}`);
  const channel = channelRows[0];
  if (!channel) {
    return { ...base, contactId: null, channel: null, result: 'ineligible', reason: 'no_channel' };
  }
  if (!keyring) {
    return {
      ...base,
      contactId: channel.contactId,
      channel: channel.channel,
      result: 'unknown',
      reason: 'keyring_unavailable',
    };
  }

  // Consistência: impressão digital barata do estado (maior seq da cadeia
  // de permissões do destino/finalidade + total de caudas de supressão do
  // mesmo tipo/escopo na organização). Se mudar entre o início e o fim da
  // leitura, o estado é relido uma vez e a decisão sai do estado recente.
  const fingerprint = (): Promise<string> =>
    eligibilityFingerprint(tx, {
      contactChannelId: input.contactChannelId,
      purpose: input.purpose,
      valueKind: valueKindForChannel(channel.channel),
      channel: channel.channel,
    });
  const stable = await readStableState(
    () =>
      readEvalState(tx, organizationId, keyring, channel, input.purpose, input.contactChannelId),
    fingerprint,
  );
  if (!stable.stable) {
    // Estado mudou durante as duas leituras: nenhuma decisão é segura.
    return {
      ...base,
      contactId: channel.contactId,
      channel: channel.channel,
      result: 'unknown',
      reason: 'inconsistent_data',
    };
  }
  const state = stable.state;

  const decided = decideEligibility({
    channelFound: true,
    channelValid: channel.isValid,
    keyringOk: true,
    unverifiableBlockPossible: state.unverifiable,
    coveringSuppressionId: state.coveringId,
    tails: state.tails,
    at: evaluatedAtDate,
  });
  return {
    ...base,
    contactId: channel.contactId,
    channel: channel.channel,
    ...decided,
  };
}

function failedDecision(
  organizationId: string,
  input: { contactChannelId: string; purpose: string; at?: Date },
): EligibilityDecision {
  return {
    organizationId,
    contactId: null,
    contactChannelId: input.contactChannelId,
    channel: null,
    purpose: input.purpose,
    result: 'unknown',
    reason: 'evaluation_failed',
    evaluatedAt: (input.at ?? new Date()).toISOString(),
    rulesVersion: ELIGIBILITY_RULES_VERSION,
  };
}

/**
 * Avaliação dentro de uma transação existente do chamador — para quem
 * precisa decidir e registrar sob a mesma trava (ex.: reserva do passo
 * da cadência WhatsApp), sem abrir janela entre decisão e registro.
 * Falha fechada igual às variantes com transação própria.
 */
export async function evaluateContactEligibilityInTx(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: { contactChannelId: string; purpose: string; at?: Date },
): Promise<EligibilityDecision> {
  try {
    return await evaluateInTx(tx, organizationId, keyring, input);
  } catch (e) {
    if (e instanceof SuppressionError) {
      return {
        ...failedDecision(organizationId, input),
        reason: e.code === 'keys_unavailable' ? 'keyring_unavailable' : 'evaluation_failed',
      };
    }
    return failedDecision(organizationId, input);
  }
}

/** Avaliação em contexto de membro (web). organizationId vem do contexto. */
export async function evaluateContactEligibility(
  db: Database,
  ctx: MemberCtx,
  keyring: SuppressionKeyring | null,
  input: { contactChannelId: string; purpose: string; at?: Date },
): Promise<EligibilityDecision> {
  try {
    return await withMember(db, ctx, (tx) => evaluateInTx(tx, ctx.organizationId, keyring, input));
  } catch (e) {
    if (e instanceof SuppressionError) {
      return {
        ...failedDecision(ctx.organizationId, input),
        reason: e.code === 'keys_unavailable' ? 'keyring_unavailable' : 'evaluation_failed',
      };
    }
    return failedDecision(ctx.organizationId, input);
  }
}

/** Avaliação em contexto de sistema (worker e futuros consumidores). */
export async function evaluateContactEligibilitySystem(
  db: Database,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: { contactChannelId: string; purpose: string; at?: Date },
): Promise<EligibilityDecision> {
  try {
    return await withTenant(db, organizationId, (tx) =>
      evaluateInTx(tx, organizationId, keyring, input),
    );
  } catch (e) {
    if (e instanceof SuppressionError) {
      return {
        ...failedDecision(organizationId, input),
        reason: e.code === 'keys_unavailable' ? 'keyring_unavailable' : 'evaluation_failed',
      };
    }
    return failedDecision(organizationId, input);
  }
}

// ---------------------------------------------------------------------------
// Avaliação em lote (Etapa 2.9, D-6): mesma semântica do motor individual,
// leituras em massa e a MESMA função pura `decideEligibility` — divergência
// entre lote e individual é defeito, provado por teste de equivalência.
// A estabilidade é verificada por impressão digital do conjunto (maior seq
// das cadeias de permissão dos destinos + assinatura das caudas de
// supressão dos tipos/escopos envolvidos), antes e depois das leituras;
// mudou → relê uma vez; mudou de novo → todos `unknown`/`inconsistent_data`
// (falha fechada, nunca decisão sobre estado misto).
// ---------------------------------------------------------------------------

export interface EligibilityBatchDestination {
  contactChannelId: string;
  contactId: string;
  channel: string;
  valueNormalized: string;
  isValid: boolean;
}

function uuidList(ids: string[]) {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

async function batchFingerprint(
  tx: Tx,
  destinations: EligibilityBatchDestination[],
  purpose: string,
): Promise<string> {
  const ids = destinations.map((d) => d.contactChannelId);
  const kinds = [...new Set(destinations.map((d) => valueKindForChannel(d.channel)))];
  const channels = [...new Set(destinations.map((d) => d.channel))];
  const { rows } = await tx.execute<{ fp: string }>(sql`
    select (
      coalesce((select max(p.seq) from app.communication_permissions p
                 where p.contact_channel_id in (${uuidList(ids)})
                   and p.purpose = ${purpose}), 0)::text
      || ':' ||
      coalesce((select string_agg(e.id::text, ',' order by e.id)
                  from app.suppression_entries e
                 where e.value_kind in (${sql.join(
                   kinds.map((k) => sql`${k}`),
                   sql`, `,
                 )})
                   and (e.channel in (${sql.join(
                     channels.map((c) => sql`${c}`),
                     sql`, `,
                   )}) or e.channel = 'all')
                   and (e.purpose = ${purpose} or e.purpose = 'all')
                   and not exists (select 1 from app.suppression_entries s
                                    where s.supersedes_id = e.id)), '')
    ) as fp`);
  return rows[0]!.fp;
}

interface BatchState {
  tailsByDestination: Map<string, PermissionTail[]>;
  coveringByDestination: Map<string, string | null>;
  unverifiableByCombo: Map<string, boolean>;
}

async function readBatchState(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring,
  destinations: EligibilityBatchDestination[],
  purpose: string,
): Promise<BatchState> {
  const ids = destinations.map((d) => d.contactChannelId);

  // Caudas de permissão de todos os destinos numa leitura.
  const { rows: tailRows } = await tx.execute<{
    contactChannelId: string;
    id: string;
    status: 'granted' | 'revoked';
    capturedAt: string | null;
    expiresAt: string | null;
  }>(sql`
    select p.contact_channel_id as "contactChannelId", p.id, p.status,
           p.captured_at::text as "capturedAt", p.expires_at::text as "expiresAt"
      from app.communication_permissions p
     where p.contact_channel_id in (${uuidList(ids)}) and p.purpose = ${purpose}
       and not exists (select 1 from app.communication_permissions s
                        where s.supersedes_id = p.id)`);
  const tailsByDestination = new Map<string, PermissionTail[]>();
  for (const r of tailRows) {
    const list = tailsByDestination.get(r.contactChannelId) ?? [];
    list.push({ id: r.id, status: r.status, capturedAt: r.capturedAt, expiresAt: r.expiresAt });
    tailsByDestination.set(r.contactChannelId, list);
  }

  // Sonda de versão não verificável por (tipo, canal) — no máximo 3 combos.
  const unverifiableByCombo = new Map<string, boolean>();
  for (const d of destinations) {
    const kind = valueKindForChannel(d.channel);
    const combo = `${kind}:${d.channel}`;
    if (!unverifiableByCombo.has(combo)) {
      unverifiableByCombo.set(
        combo,
        await hasUnverifiableCoveringBlock(tx, keyring, kind, d.channel, purpose),
      );
    }
  }

  // Supressões ativas de todos os destinos numa leitura: HMACs de todas as
  // versões do keyring para cada valor, casados pelo hex no banco. O mapa
  // hex → destinos devolve cada entrada só a quem ela pertence.
  const hexToDestinations = new Map<string, string[]>();
  for (const d of destinations) {
    const kind = valueKindForChannel(d.channel);
    for (const c of suppressionHmacsAllVersions(keyring, organizationId, kind, d.valueNormalized)) {
      const hex = c.hmac.toString('hex');
      const list = hexToDestinations.get(hex) ?? [];
      list.push(d.contactChannelId);
      hexToDestinations.set(hex, list);
    }
  }
  const entriesByDestination = new Map<string, SuppressionEntry[]>();
  if (hexToDestinations.size > 0) {
    const kinds = [...new Set(destinations.map((d) => valueKindForChannel(d.channel)))];
    const { rows } = await tx.execute<{
      id: string;
      effect: 'block' | 'release';
      channel: string;
      purpose: string;
      reason: string;
      keyVersion: string;
      pendingReview: boolean;
      createdAt: string;
      valueHex: string;
    }>(sql`
      select e.id, e.effect, e.channel, e.purpose, e.reason,
             e.key_version as "keyVersion", e.pending_review as "pendingReview",
             e.created_at::text as "createdAt",
             encode(e.value_hmac, 'hex') as "valueHex"
        from app.suppression_entries e
       where e.value_kind in (${sql.join(
         kinds.map((k) => sql`${k}`),
         sql`, `,
       )})
         and encode(e.value_hmac, 'hex') in (${sql.join(
           [...hexToDestinations.keys()].map((h) => sql`${h}`),
           sql`, `,
         )})
         and not exists (select 1 from app.suppression_entries s
                          where s.supersedes_id = e.id)
       order by e.created_at asc, e.id asc`);
    for (const r of rows) {
      for (const destId of hexToDestinations.get(r.valueHex) ?? []) {
        const list = entriesByDestination.get(destId) ?? [];
        list.push({
          id: r.id,
          effect: r.effect,
          channel: r.channel,
          purpose: r.purpose,
          reason: r.reason,
          keyVersion: r.keyVersion,
          pendingReview: r.pendingReview,
          createdAt: r.createdAt,
        });
        entriesByDestination.set(destId, list);
      }
    }
  }
  const coveringByDestination = new Map<string, string | null>();
  for (const d of destinations) {
    coveringByDestination.set(
      d.contactChannelId,
      coveringBlock(entriesByDestination.get(d.contactChannelId) ?? [], d.channel, purpose)?.id ??
        null,
    );
  }
  return { tailsByDestination, coveringByDestination, unverifiableByCombo };
}

/**
 * Avalia muitos destinos na transação recebida (já restrita à organização).
 * Destino inexistente não é responsabilidade do lote: o chamador lê os
 * destinos do banco; aqui todo destino declarado existe. Sem keyring, todos
 * `unknown`/`keyring_unavailable` — falha fechada, como no individual.
 */
export async function evaluateEligibilityBatchInTx(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: { destinations: EligibilityBatchDestination[]; purpose: string; at: Date },
): Promise<Map<string, EligibilityDecision>> {
  const evaluatedAt = input.at.toISOString();
  const base = (d: EligibilityBatchDestination) => ({
    organizationId,
    contactId: d.contactId,
    contactChannelId: d.contactChannelId,
    channel: d.channel,
    purpose: input.purpose,
    evaluatedAt,
    rulesVersion: ELIGIBILITY_RULES_VERSION,
  });
  const out = new Map<string, EligibilityDecision>();
  if (input.destinations.length === 0) return out;
  if (!keyring) {
    for (const d of input.destinations) {
      out.set(d.contactChannelId, {
        ...base(d),
        result: 'unknown',
        reason: 'keyring_unavailable',
      });
    }
    return out;
  }
  const stable = await readStableState(
    () => readBatchState(tx, organizationId, keyring, input.destinations, input.purpose),
    () => batchFingerprint(tx, input.destinations, input.purpose),
  );
  if (!stable.stable) {
    for (const d of input.destinations) {
      out.set(d.contactChannelId, { ...base(d), result: 'unknown', reason: 'inconsistent_data' });
    }
    return out;
  }
  const state = stable.state;
  for (const d of input.destinations) {
    const kind = valueKindForChannel(d.channel);
    const decided = decideEligibility({
      channelFound: true,
      channelValid: d.isValid,
      keyringOk: true,
      unverifiableBlockPossible: state.unverifiableByCombo.get(`${kind}:${d.channel}`) ?? false,
      coveringSuppressionId: state.coveringByDestination.get(d.contactChannelId) ?? null,
      tails: state.tailsByDestination.get(d.contactChannelId) ?? [],
      at: input.at,
    });
    out.set(d.contactChannelId, { ...base(d), ...decided });
  }
  return out;
}
