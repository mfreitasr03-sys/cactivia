import { sql } from 'drizzle-orm';
import { withMember, withTenant, type Database, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import { recordAudit } from '../audit';
import type { MemberCtx } from '../imports';
import {
  normalizeSuppressionValue,
  requireKeyring,
  suppressionHmac,
  suppressionHmacExternalRef,
  suppressionHmacsAllVersions,
  suppressionHmacsExternalRefAllVersions,
  valueKindForChannel,
  SuppressionError,
  type SuppressionValueKind,
} from './suppression-hmac';

export { SuppressionError } from './suppression-hmac';
export type { SuppressionValueKind } from './suppression-hmac';

/**
 * Serviço de supressão (Etapa 2.7a). Cadeias imutáveis de block/release
 * (§10.4): block vigente que cubra o alcance bloqueia mesmo com permissão
 * vigente; release encerra SOMENTE o block referenciado, com igualdade
 * exata de alcance; toda substituição exige revisor, data e justificativa
 * (o banco valida a estrutura; a autenticidade do revisor vem do contexto
 * autenticado — I6 — e, para a web, da política de INSERT da migração 0013).
 *
 * Rotação de chaves: NÃO se recalcula HMAC de registros históricos —
 * value_hmac e key_version são a identidade da cadeia (FK composta). A
 * estratégia é convivência de versões: entradas novas usam a versão atual;
 * a resolução calcula o HMAC em todas as versões configuradas e reconhece
 * entradas antigas enquanto a versão delas estiver configurada. Aposentar
 * uma versão só é seguro quando nenhuma entrada vigente a usa ou quando
 * todas expiraram (retain_until); migrar a identidade de uma cadeia
 * existente exigirá desenho próprio (nova raiz vinculada por auditoria),
 * fora desta entrega. Uma rotação nunca faz um bloqueado parecer liberado:
 * sem a versão da entrada, a resolução falha fechada no consumidor.
 */

const SUPPRESSION_ROLES = ['owner', 'admin', 'operator'] as const;
/** Release é mais sensível que block: só owner/admin (Pacote B). */
const SUPPRESSION_RELEASE_ROLES = ['owner', 'admin'] as const;
/** Janela de reautenticação do release: 10 minutos (mesma do atestado D6). */
export const SUPPRESSION_RELEASE_REAUTH_MAX_MS = 10 * 60 * 1000;
const REASONS = ['opt_out', 'bounce', 'complaint', 'manual', 'legal', 'erasure'] as const;
const CHANNELS = ['email', 'whatsapp', 'phone', 'all'] as const;
const PURPOSES = ['commercial_reactivation', 'service_followup', 'all'] as const;

export interface SuppressionEntry {
  id: string;
  effect: 'block' | 'release';
  channel: string;
  purpose: string;
  reason: string;
  keyVersion: string;
  pendingReview: boolean;
  createdAt: string;
}

export interface CreateBlockInput {
  valueKind: SuppressionValueKind;
  /** Valor bruto do destino; normalizado e hasheado no serviço. */
  value: string;
  channel: string;
  purpose: string;
  reason: string;
  source: string;
  scopeJustification?: string;
  pendingReview?: boolean;
  /** Substituição com escopo revisado: exige revisão registrada (ator). */
  supersedesEntryId?: string;
  reviewJustification?: string;
}

function assertBlockInput(input: CreateBlockInput): void {
  if (!(CHANNELS as readonly string[]).includes(input.channel)) {
    throw new SuppressionError('invalid_input');
  }
  if (!(PURPOSES as readonly string[]).includes(input.purpose)) {
    throw new SuppressionError('invalid_input');
  }
  if (!(REASONS as readonly string[]).includes(input.reason)) {
    throw new SuppressionError('invalid_input');
  }
  if (input.valueKind === 'external_ref') {
    // Referência externa é identidade pré-canal: só existe com alcance total.
    if (input.channel !== 'all' || input.purpose !== 'all') {
      throw new SuppressionError('invalid_input');
    }
  } else if (
    input.channel !== 'all' &&
    (input.channel === 'email') !== (input.valueKind === 'email')
  ) {
    throw new SuppressionError('invalid_input');
  }
  if ((input.channel === 'all' || input.purpose === 'all') && !input.scopeJustification?.trim()) {
    throw new SuppressionError('invalid_input');
  }
  if (!input.source?.trim()) throw new SuppressionError('invalid_input');
}

interface EntryRow {
  id: string;
  effect: 'block' | 'release';
  channel: string;
  purpose: string;
  reason: string;
  keyVersion: string;
  pendingReview: boolean;
  supersedesPendingReview: boolean | null;
  createdAt: string;
}

async function loadEntry(tx: Tx, entryId: string): Promise<EntryRow | null> {
  const { rows } = await tx.execute<{
    id: string;
    effect: 'block' | 'release';
    channel: string;
    purpose: string;
    reason: string;
    keyVersion: string;
    pendingReview: boolean;
    supersedesPendingReview: boolean | null;
    createdAt: string;
  }>(sql`
    select id, effect, channel, purpose, reason, key_version as "keyVersion",
           pending_review as "pendingReview",
           supersedes_pending_review as "supersedesPendingReview",
           created_at::text as "createdAt"
      from app.suppression_entries where id = ${entryId}`);
  return rows[0] ?? null;
}

async function hasSuccessor(tx: Tx, entryId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ ok: boolean }>(sql`
    select exists(select 1 from app.suppression_entries where supersedes_id = ${entryId}) as ok`);
  return rows[0]?.ok ?? false;
}

async function insertEntry(
  tx: Tx,
  args: {
    organizationId: string;
    valueKind: SuppressionValueKind;
    hmac: Buffer;
    keyVersion: string;
    effect: 'block' | 'release';
    channel: string;
    purpose: string;
    reason: string;
    source: string;
    scopeJustification?: string;
    pendingReview?: boolean;
    supersedesId?: string;
    supersedesPendingReview?: boolean;
    createdBy?: string;
    reviewedBy?: string;
    reviewJustification?: string;
  },
): Promise<string> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    insert into app.suppression_entries
      (organization_id, channel, purpose, value_kind, value_hmac, key_version,
       effect, reason, scope_justification, pending_review, reviewed_by,
       reviewed_at, review_justification, supersedes_id, supersedes_pending_review,
       source, created_by)
    values (${args.organizationId}, ${args.channel}, ${args.purpose}, ${args.valueKind},
            ${args.hmac}, ${args.keyVersion}, ${args.effect}, ${args.reason},
            ${args.scopeJustification ?? null}, ${args.pendingReview ?? false},
            ${args.reviewedBy ?? null},
            ${args.reviewedBy ? sql`now()` : null},
            ${args.reviewJustification ?? null},
            ${args.supersedesId ?? null}, ${args.supersedesPendingReview ?? null},
            ${args.source}, ${args.createdBy ?? null})
    returning id`);
  return rows[0]!.id;
}

export interface ErasureIdentities {
  emails: string[];
  phones: string[];
  externalRefs: { dataSourceId: string; externalId: string }[];
}

/**
 * Garante, DENTRO da transação do chamador, um block vigente de exclusão
 * (reason='erasure', alcance all/all) para cada identificador informado
 * (D12). Idempotente: identificador que já tem block vigente all/all não
 * ganha outro. Retorna quantos identificadores ficaram protegidos.
 * Nenhum valor em claro é persistido — só HMACs.
 */
export async function ensureErasureSuppressions(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  createdBy: string,
  identities: ErasureIdentities,
): Promise<number> {
  const ring = requireKeyring(keyring);
  let ensured = 0;
  const ensureOne = async (
    valueKind: SuppressionValueKind,
    hmacsAll: Buffer[],
    hmacCurrent: Buffer,
  ): Promise<void> => {
    const hexes = hmacsAll.map((h) => h.toString('hex'));
    // Só um block VIGENTE com reason='erasure' satisfaz a garantia D12:
    // um block de outro motivo (opt_out, legal etc.) não protege a
    // exclusão — ele pode ser liberado por outro fluxo e a proteção sumiria
    // sem que nenhum block 'erasure' jamais tenha existido.
    const { rows } = await tx.execute<{ id: string }>(sql`
      select e.id from app.suppression_entries e
       where e.value_kind = ${valueKind}
         and e.effect = 'block' and e.channel = 'all' and e.purpose = 'all'
         and e.reason = 'erasure'
         and encode(e.value_hmac, 'hex') in (${sql.join(
           hexes.map((h) => sql`${h}`),
           sql`, `,
         )})
         and not exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id)
       limit 1`);
    if (rows.length > 0) {
      ensured++;
      return;
    }
    await insertEntry(tx, {
      organizationId,
      valueKind,
      hmac: hmacCurrent,
      keyVersion: ring.currentVersion,
      effect: 'block',
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'contact_erasure',
      scopeJustification: 'Exclusão de contato (D12): alcance total do identificador.',
      createdBy,
    });
    ensured++;
  };
  for (const email of identities.emails) {
    await ensureOne(
      'email',
      suppressionHmacsAllVersions(ring, organizationId, 'email', email).map((c) => c.hmac),
      suppressionHmac(ring, organizationId, 'email', email, ring.currentVersion),
    );
  }
  for (const phone of identities.phones) {
    await ensureOne(
      'phone',
      suppressionHmacsAllVersions(ring, organizationId, 'phone', phone).map((c) => c.hmac),
      suppressionHmac(ring, organizationId, 'phone', phone, ring.currentVersion),
    );
  }
  for (const ref of identities.externalRefs) {
    await ensureOne(
      'external_ref',
      suppressionHmacsExternalRefAllVersions(
        ring,
        organizationId,
        ref.dataSourceId,
        ref.externalId,
      ),
      suppressionHmacExternalRef(
        ring,
        organizationId,
        ref.dataSourceId,
        ref.externalId,
        ring.currentVersion,
      ),
    );
  }
  return ensured;
}

/**
 * Gate anti-ressurreição (Etapa 2.7c-2): retorna `true` se QUALQUER
 * identificador informado estiver coberto por um block VIGENTE de exclusão
 * (reason='erasure', alcance all/all) em `app.suppression_entries`, em
 * qualquer versão configurada do keyring. Roda DENTRO da transação do
 * chamador (consolidação), DEPOIS dos locks consultivos compartilhados com
 * D12 — o lock é o ponto de linearização; a releitura pós-lock vê toda
 * supressão confirmada antes dela (READ COMMITTED).
 *
 * Fail-closed: sem keyring → `SuppressionError('keys_unavailable')`;
 * qualquer erro de banco propaga (nunca capturar e continuar). Guard de
 * contexto: se `app.current_organization_id()` divergir da organização
 * informada, a leitura RLS retornaria zero linhas = fail-open silencioso;
 * o guard transforma isso em `SuppressionError('invalid_state')`.
 *
 * Entradas são os valores JÁ normalizados de `candidate.identity` /
 * `activity.contactRef`. Nunca re-normalizar valores crus (a normalização
 * de supressão recusa telefone sem DDI explícito; a ingestão o aceita com
 * suposição registrada).
 */
export async function isErasureSuppressed(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  identities: ErasureIdentities,
): Promise<boolean> {
  const ring = requireKeyring(keyring);
  const { rows: ctxRows } = await tx.execute<{ current: string | null }>(sql`
    select app.current_organization_id() as "current"`);
  if (ctxRows[0]?.current !== organizationId) throw new SuppressionError('invalid_state');
  const checkOne = async (valueKind: SuppressionValueKind, hexes: string[]): Promise<boolean> => {
    if (hexes.length === 0) return false;
    const { rows } = await tx.execute<{ id: string }>(sql`
      select e.id from app.suppression_entries e
       where e.organization_id = ${organizationId}
         and e.value_kind = ${valueKind}
         and e.effect = 'block' and e.channel = 'all' and e.purpose = 'all'
         and e.reason = 'erasure'
         and encode(e.value_hmac, 'hex') in (${sql.join(
           hexes.map((h) => sql`${h}`),
           sql`, `,
         )})
         and not exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id)
       limit 1`);
    return rows.length > 0;
  };
  for (const email of identities.emails) {
    if (
      await checkOne(
        'email',
        suppressionHmacsAllVersions(ring, organizationId, 'email', email).map((c) =>
          c.hmac.toString('hex'),
        ),
      )
    )
      return true;
  }
  for (const phone of identities.phones) {
    if (
      await checkOne(
        'phone',
        suppressionHmacsAllVersions(ring, organizationId, 'phone', phone).map((c) =>
          c.hmac.toString('hex'),
        ),
      )
    )
      return true;
  }
  for (const ref of identities.externalRefs) {
    if (
      await checkOne(
        'external_ref',
        suppressionHmacsExternalRefAllVersions(
          ring,
          organizationId,
          ref.dataSourceId,
          ref.externalId,
        ).map((h) => h.toString('hex')),
      )
    )
      return true;
  }
  return false;
}

/**
 * Entradas VIGENTES (caudas das cadeias) de um destino, em qualquer versão
 * de chave configurada. Sem keyring, falha fechada: não é possível provar
 * que não há supressão.
 */
export async function findActiveSuppressions(
  tx: Tx,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  valueKind: SuppressionValueKind,
  normalizedValue: string,
): Promise<SuppressionEntry[]> {
  const ring = requireKeyring(keyring);
  const candidates = suppressionHmacsAllVersions(ring, organizationId, valueKind, normalizedValue);
  const hexes = candidates.map((c) => c.hmac.toString('hex'));
  const { rows } = await tx.execute<{
    id: string;
    effect: 'block' | 'release';
    channel: string;
    purpose: string;
    reason: string;
    keyVersion: string;
    pendingReview: boolean;
    createdAt: string;
  }>(sql`
    select e.id, e.effect, e.channel, e.purpose, e.reason,
           e.key_version as "keyVersion", e.pending_review as "pendingReview",
           e.created_at::text as "createdAt"
      from app.suppression_entries e
     where e.value_kind = ${valueKind}
       and encode(e.value_hmac, 'hex') in (${sql.join(
         hexes.map((h) => sql`${h}`),
         sql`, `,
       )})
       and not exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id)
     order by e.created_at asc, e.id asc`);
  return rows;
}

/** Resolução em contexto de sistema (worker/consumidores internos, 2.7b). */
export async function resolveActiveSuppressions(
  db: Database,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  valueKind: SuppressionValueKind,
  rawValue: string,
): Promise<SuppressionEntry[]> {
  const normalized = normalizeSuppressionValue(valueKind, rawValue);
  return withTenant(db, organizationId, (tx) =>
    findActiveSuppressions(tx, organizationId, keyring, valueKind, normalized),
  );
}

/** O block vigente que cobre (canal, finalidade), se houver — prevalência §10.4. */
export function coveringBlock(
  entries: SuppressionEntry[],
  channel: string,
  purpose: string,
): SuppressionEntry | null {
  return (
    entries.find(
      (e) =>
        e.effect === 'block' &&
        (e.channel === channel || e.channel === 'all') &&
        (e.purpose === purpose || e.purpose === 'all'),
    ) ?? null
  );
}

async function assertSuppressionRole(
  tx: Tx,
  userId: string,
  roles: readonly string[] = SUPPRESSION_ROLES,
): Promise<void> {
  const { rows } = await tx.execute<{ role: string }>(sql`
    select role from app.memberships where user_id = ${userId} and status = 'active'`);
  const role = rows[0]?.role;
  if (!role || !roles.includes(role)) {
    throw new SuppressionError('forbidden');
  }
}

/** Cria um block a partir de ação autenticada na web (ator = membro). */
export async function createSuppressionBlock(
  db: Database,
  ctx: MemberCtx,
  keyring: SuppressionKeyring | null,
  input: CreateBlockInput,
): Promise<{ entryId: string }> {
  const ring = requireKeyring(keyring);
  assertBlockInput(input);
  // `erasure` é motivo exclusivo da exclusão do titular (D12): criação
  // manual com esse motivo forjaria a proteção anti-ressurreição — e um
  // block manual assim poderia depois ser tratado como liberável.
  if (input.reason === 'erasure') throw new SuppressionError('forbidden');
  const normalized = normalizeSuppressionValue(input.valueKind, input.value);
  return withMember(db, ctx, async (tx) => {
    await assertSuppressionRole(tx, ctx.userId);
    const hmac = suppressionHmac(
      ring,
      ctx.organizationId,
      input.valueKind,
      normalized,
      ring.currentVersion,
    );
    let supersedesPendingReview: boolean | undefined;
    let identityHmac = hmac;
    let identityVersion = ring.currentVersion;
    if (input.supersedesEntryId) {
      if (!input.reviewJustification?.trim()) throw new SuppressionError('invalid_input');
      const target = await loadEntry(tx, input.supersedesEntryId);
      if (!target) throw new SuppressionError('entry_not_found');
      // Substituir um block `erasure` estreitaria a proteção D12 pela
      // porta dos fundos (ex.: all/all → só e-mail): proibido, como o
      // release genérico abaixo.
      if (target.reason === 'erasure') throw new SuppressionError('forbidden');
      supersedesPendingReview = target.pendingReview;
      // A identidade da cadeia é imutável: o sucessor herda HMAC e versão
      // do alvo, mesmo que a versão atual do keyring seja outra.
      const { rows: idRows } = await tx.execute<{ hmacHex: string; keyVersion: string }>(sql`
        select encode(value_hmac, 'hex') as "hmacHex", key_version as "keyVersion"
          from app.suppression_entries where id = ${input.supersedesEntryId}`);
      identityHmac = Buffer.from(idRows[0]!.hmacHex, 'hex');
      identityVersion = idRows[0]!.keyVersion;
    }
    const entryId = await insertEntry(tx, {
      organizationId: ctx.organizationId,
      valueKind: input.valueKind,
      hmac: identityHmac,
      keyVersion: identityVersion,
      effect: 'block',
      channel: input.channel,
      purpose: input.purpose,
      reason: input.reason,
      source: input.source,
      scopeJustification: input.scopeJustification,
      pendingReview: input.pendingReview,
      supersedesId: input.supersedesEntryId,
      supersedesPendingReview,
      createdBy: ctx.userId,
      reviewedBy: input.supersedesEntryId ? ctx.userId : undefined,
      reviewJustification: input.supersedesEntryId ? input.reviewJustification : undefined,
    });
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'suppression.block_created',
      entityType: 'suppression_entry',
      entityId: entryId,
      metadata: {
        channel: input.channel,
        purpose: input.purpose,
        reason: input.reason,
        keyVersion: ring.currentVersion,
      },
    });
    return { entryId };
  });
}

/** Cria um block em contexto de sistema (worker/fluxos internos, ator system). */
export async function createSuppressionBlockSystem(
  db: Database,
  organizationId: string,
  keyring: SuppressionKeyring | null,
  input: CreateBlockInput & { createdBy?: string },
): Promise<{ entryId: string }> {
  const ring = requireKeyring(keyring);
  assertBlockInput(input);
  const normalized = normalizeSuppressionValue(input.valueKind, input.value);
  return withTenant(db, organizationId, async (tx) => {
    const hmac = suppressionHmac(
      ring,
      organizationId,
      input.valueKind,
      normalized,
      ring.currentVersion,
    );
    const entryId = await insertEntry(tx, {
      organizationId,
      valueKind: input.valueKind,
      hmac,
      keyVersion: ring.currentVersion,
      effect: 'block',
      channel: input.channel,
      purpose: input.purpose,
      reason: input.reason,
      source: input.source,
      scopeJustification: input.scopeJustification,
      pendingReview: input.pendingReview,
      createdBy: input.createdBy,
    });
    await recordAudit(tx, {
      organizationId,
      actor: { type: 'system' },
      action: 'suppression.block_created',
      entityType: 'suppression_entry',
      entityId: entryId,
      metadata: {
        channel: input.channel,
        purpose: input.purpose,
        reason: input.reason,
        keyVersion: ring.currentVersion,
      },
    });
    return { entryId };
  });
}

/**
 * Release: encerra SOMENTE o block referenciado, copiando canal e
 * finalidade dele (igualdade exata garantida também pela FK do banco). O
 * revisor é o usuário autenticado do contexto — nunca vem do payload.
 */
export async function releaseSuppressionBlock(
  db: Database,
  ctx: MemberCtx,
  entryId: string,
  justification: string,
  opts: { reauthenticatedAt: Date | null },
): Promise<{ entryId: string }> {
  if (!justification?.trim()) throw new SuppressionError('invalid_input');
  // Reautenticação recente obrigatória (Pacote B): liberar supressão reabre
  // canal de contato — sessão antiga/roubada não basta. Sem carimbo ou fora
  // da janela de 10 min (tolerância de relógio de 60 s), falha fechado.
  const ageMs = opts.reauthenticatedAt ? Date.now() - opts.reauthenticatedAt.getTime() : null;
  if (ageMs === null || ageMs < -60_000 || ageMs > SUPPRESSION_RELEASE_REAUTH_MAX_MS) {
    throw new SuppressionError('reauth_required');
  }
  return withMember(db, ctx, async (tx) => {
    await assertSuppressionRole(tx, ctx.userId, SUPPRESSION_RELEASE_ROLES);
    const target = await loadEntry(tx, entryId);
    if (!target) throw new SuppressionError('entry_not_found');
    if (target.effect !== 'block') throw new SuppressionError('invalid_state');
    // Block `erasure` é a garantia anti-ressurreição D12: liberá-lo pela
    // rota genérica faria a reimportação ressuscitar o contato excluído
    // (auditoria minuciosa 2026-12-13, item 3.1). Não há release manual
    // dele; qualquer exceção futura exige fluxo próprio aprovado.
    if (target.reason === 'erasure') throw new SuppressionError('forbidden');
    if (await hasSuccessor(tx, entryId)) throw new SuppressionError('invalid_state');
    const { rows } = await tx.execute<{
      valueKind: SuppressionValueKind;
      hmacHex: string;
      keyVersion: string;
      scopeJustification: string | null;
    }>(sql`
      select value_kind as "valueKind", encode(value_hmac, 'hex') as "hmacHex",
             key_version as "keyVersion", scope_justification as "scopeJustification"
        from app.suppression_entries where id = ${entryId}`);
    const identity = rows[0]!;
    const releaseId = await insertEntry(tx, {
      organizationId: ctx.organizationId,
      valueKind: identity.valueKind,
      hmac: Buffer.from(identity.hmacHex, 'hex'),
      keyVersion: identity.keyVersion,
      effect: 'release',
      channel: target.channel,
      purpose: target.purpose,
      reason: target.reason,
      source: 'manual',
      // O release herda a justificativa de alcance do block: o CHECK
      // suppression_entries_scope_justification exige justificativa sempre
      // que channel='all' ou purpose='all' — sem ela, liberar qualquer
      // block all/all (incl. todo block D12) falhava com CHECK violation.
      scopeJustification: identity.scopeJustification ?? undefined,
      supersedesId: entryId,
      supersedesPendingReview: target.pendingReview,
      createdBy: ctx.userId,
      reviewedBy: ctx.userId,
      reviewJustification: justification,
    });
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'suppression.block_released',
      entityType: 'suppression_entry',
      entityId: releaseId,
      metadata: { releasedEntryId: entryId, justification },
    });
    return { entryId: releaseId };
  });
}

/**
 * Integração revogação → supressão (§4.1), ATÔMICA e em contexto de sistema:
 * na mesma transação, anexa a revogação à cadeia de permissões do destino,
 * cria o block correspondente ao alcance pedido e grava as auditorias. Se
 * qualquer passo falhar, nada é gravado. Evidência anterior nunca anula a
 * revogação: a revogação vira a cauda da cadeia de permissões.
 */
export type RevokePermissionInput = {
  organizationId: string;
  contactChannelId: string;
  purpose: string;
  revocationSource: string;
  suppressionChannel: string;
  suppressionReason: string;
  scopeJustification?: string;
};

export async function revokePermissionWithSuppression(
  db: Database,
  keyring: SuppressionKeyring | null,
  input: RevokePermissionInput,
): Promise<{ revoked: boolean; suppressionEntryId: string | null; alreadySuppressed: boolean }> {
  return withTenant(db, input.organizationId, (tx) =>
    revokePermissionWithSuppressionInTx(tx, keyring, input),
  );
}

/**
 * Mesma revogação + supressão dentro da transação do chamador — para o
 * opt-out do WhatsApp gravar mensagem, revogação e supressão atomicamente:
 * se qualquer passo falhar, nada fica gravado e o retry reprocessa.
 */
export async function revokePermissionWithSuppressionInTx(
  tx: Tx,
  keyring: SuppressionKeyring | null,
  input: RevokePermissionInput,
): Promise<{ revoked: boolean; suppressionEntryId: string | null; alreadySuppressed: boolean }> {
  const ring = requireKeyring(keyring);
  if (!['commercial_reactivation', 'service_followup'].includes(input.purpose)) {
    throw new SuppressionError('invalid_input');
  }
  if (!input.revocationSource?.trim()) throw new SuppressionError('invalid_input');
  if (
    !(CHANNELS as readonly string[]).includes(input.suppressionChannel) ||
    !(REASONS as readonly string[]).includes(input.suppressionReason) ||
    (input.suppressionChannel === 'all' && !input.scopeJustification?.trim())
  ) {
    throw new SuppressionError('invalid_input');
  }
  const { rows: channelRows } = await tx.execute<{
    channel: string;
    valueNormalized: string;
  }>(sql`
    select channel, value_normalized as "valueNormalized"
      from app.contact_channels where id = ${input.contactChannelId}`);
  const channel = channelRows[0];
  if (!channel) throw new SuppressionError('entry_not_found');
  const valueKind = valueKindForChannel(channel.channel);

  // Cauda atual da cadeia de permissões (destino, finalidade).
  const { rows: tailRows } = await tx.execute<{ id: string; status: string }>(sql`
    select p.id, p.status from app.communication_permissions p
     where p.contact_channel_id = ${input.contactChannelId} and p.purpose = ${input.purpose}
       and not exists (select 1 from app.communication_permissions s
                        where s.supersedes_id = p.id)`);
  const tail = tailRows[0];
  let revoked = false;
  if (tail && tail.status === 'granted') {
    await tx.execute(sql`
      insert into app.communication_permissions
        (organization_id, contact_channel_id, channel, purpose, status, source,
         evidence, revocation_source, supersedes_id)
      values (${input.organizationId}, ${input.contactChannelId}, ${channel.channel},
              ${input.purpose}, 'revoked', 'manual', '{}'::jsonb,
              ${input.revocationSource}, ${tail.id})`);
    revoked = true;
    await recordAudit(tx, {
      organizationId: input.organizationId,
      actor: { type: 'system' },
      action: 'permission.revoked',
      entityType: 'contact_channel',
      entityId: input.contactChannelId,
      metadata: { purpose: input.purpose, revocationSource: input.revocationSource },
    });
  }

  // Supressão correspondente ao alcance pedido — sem duplicar block vigente.
  const active = await findActiveSuppressions(
    tx,
    input.organizationId,
    ring,
    valueKind,
    channel.valueNormalized,
  );
  const existing = coveringBlock(active, input.suppressionChannel, input.purpose);
  if (existing) return { revoked, suppressionEntryId: existing.id, alreadySuppressed: true };
  const entryId = await insertEntry(tx, {
    organizationId: input.organizationId,
    valueKind,
    hmac: suppressionHmac(
      ring,
      input.organizationId,
      valueKind,
      channel.valueNormalized,
      ring.currentVersion,
    ),
    keyVersion: ring.currentVersion,
    effect: 'block',
    channel: input.suppressionChannel,
    purpose: input.purpose,
    reason: input.suppressionReason,
    source: 'manual',
    scopeJustification: input.scopeJustification,
  });
  await recordAudit(tx, {
    organizationId: input.organizationId,
    actor: { type: 'system' },
    action: 'suppression.block_created',
    entityType: 'suppression_entry',
    entityId: entryId,
    metadata: {
      channel: input.suppressionChannel,
      purpose: input.purpose,
      reason: input.suppressionReason,
      keyVersion: ring.currentVersion,
      origin: 'revocation',
    },
  });
  return { revoked, suppressionEntryId: entryId, alreadySuppressed: false };
}
