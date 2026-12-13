import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { withMember, type Database, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import type { MemberCtx } from '../imports';
import { normalizeEmail, normalizePhone, normalizeText } from '../ingestion';
import { recordAudit } from '../audit';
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
 *
 * Etapa 2.7c-3b (W1/S1): a exclusão torna durável, NA MESMA TRANSAÇÃO de
 * D12, o registro dos jobs que ainda guardam bytes/staging do titular
 * (intenções `pending` em app.file_purge_intents) — pré-leitura (passo 0 +
 * rede SQL do passo 1 + passo 1 em TS) sob os locks consultivos de
 * identidade, INSERT condicional a outcome 'erased', COMMIT único. Após o
 * COMMIT, a tentativa síncrona (S1) expurga os jobs terminais com
 * orçamento próprio (FILE_PURGE_S1_LIMITS), sem nunca desfazer a exclusão.
 * O agregado filePurge é computado DAS INTENÇÕES PERSISTIDAS após S1,
 * nunca do sinal transitório v_files da 0019 (refinamento §4.6).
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

/**
 * Agregado do expurgo de arquivos (2.7c-3b, W1 §4.6 do refinamento):
 * computado DAS INTENÇÕES PERSISTIDAS após S1, nunca do sinal transitório
 * v_files da 0019. Regras: ≥1 intenção `pending` ⇒ 'pending'; sem `pending`
 * mas ≥1 `inconclusive` ⇒ 'inconclusive'; sem `pending`/inconclusivo e ≥1
 * intenção (`completed` ou `not_applicable`) ⇒ 'completed'; nenhuma intenção
 * ⇒ 'not_applicable'. `not_applicable` conta como resolvido: F1 só marca
 * assim quando não havia nada a expurgar.
 */
export type FilePurgeAggregate = 'completed' | 'pending' | 'not_applicable' | 'inconclusive';

export type ErasureOutcome =
  | {
      status: 'erased';
      counts: ErasureCounts;
      suppressionsEnsured: number;
      /** Agregado 2.7c-3b (das intenções persistidas após S1). */
      filePurge: FilePurgeAggregate;
    }
  | { status: 'contact_not_found' }
  | { status: 'erasure_busy' }
  | { status: 'erasure_unstable' }
  /**
   * Etapa 2.7c-5 (D-2 opção (a)): acima do teto síncrono, a solicitação
   * durável já foi registrada nesta mesma chamada — `requestId` é o id da
   * solicitação em `app.erasure_requests` que o executor assíncrono vai
   * processar. Nunca devolvido sem solicitação registrada (fail-closed).
   */
  | { status: 'erasure_requires_async'; counts: ErasureCounts; requestId: string }
  /**
   * Etapa 2.7c-5 (D-8 opção (a)): já existe solicitação
   * `pending`/`processing` para o contato; nenhuma segunda solicitação é
   * criada e nada é executado em paralelo com o executor.
   */
  | { status: 'erasure_async_pending'; counts: ErasureCounts; requestId: string };

export interface IdentitySnapshot {
  companyId: string | null;
  fullName: string | null;
  channels: { channel: string; value: string }[];
  externalRefs: { dataSourceId: string; externalId: string }[];
}

export async function readIdentity(tx: Tx, contactId: string): Promise<IdentitySnapshot | null> {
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

export function identitiesOf(snap: IdentitySnapshot): ErasureIdentities {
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
/**
 * Já existe exclusão concluída deste contato nesta organização? (2.7c-4:
 * idempotência da porta do titular — repetir a solicitação após a
 * exclusão responde `already_erased`, sem novo efeito.) Exige o mesmo
 * papel da exclusão (owner/admin); outra organização não enxerga o
 * evento (RLS) e recebe `false`, sem vazar existência.
 */
export async function hasErasureRecord(
  db: Database,
  ctx: MemberCtx,
  contactId: string,
): Promise<boolean> {
  return withMember(db, ctx, async (tx) => {
    await assertErasureRole(tx, ctx.userId);
    const { rows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.audit_log
       where action = 'contact.erased' and entity_type = 'contact'
         and entity_id = ${contactId}`);
    return (rows[0]?.n ?? 0) > 0;
  });
}

export function tuplesOf(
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
  /**
   * Somente testes: chamado após o COMMIT de D12 e antes de S1 (simula a
   * queda do processo entre as fases: lançar aqui aborta o fluxo como a
   * morte do processo — as intenções ficam `pending` para o reconciliador).
   */
  afterErasureCommit?: (attempt: number) => Promise<void>;
  /** Somente testes: substitui os tetos da tentativa síncrona S1. */
  s1LimitsOverride?: FilePurgeS1Limits;
  /**
   * Somente testes (2.7c-5, T3): chamado imediatamente antes da transação
   * que registra a solicitação assíncrona; lançar aqui simula a falha da
   * criação — a chamada deve falhar (fail-closed), nunca devolver
   * `erasure_requires_async` sem solicitação.
   */
  beforeAsyncRequestCreate?: () => Promise<void>;
}

interface FunctionResult {
  outcome: string;
  counts?: ErasureCounts;
  suppressionsEnsured?: number;
  filePurge?: 'pending' | 'not_applicable';
}

// ---------------------------------------------------------------------------
// Etapa 2.7c-3b — W1/S1: intenções de expurgo + tentativa síncrona.
// ---------------------------------------------------------------------------

/**
 * Colunas de identidade por tipo de normalização — espelho de
 * `CONTACT_IDENTITY_FIELDS` / `ACTIVITY_IDENTITY_FIELDS`
 * (packages/core/src/ingestion/catalog.ts). Usadas para inverter o
 * column_map (campo canônico → coluna CSV) na pré-leitura. Teste em
 * erasure.int.test.ts confere a igualdade com o catálogo (deriva é
 * detectada; não duplicar a lista sem atualizar o teste).
 */
export const IDENTITY_COLUMNS_BY_KIND = {
  email: ['email', 'email_secondary', 'contact_email'],
  phone: ['phone', 'phone_secondary', 'whatsapp', 'contact_phone'],
  external: ['external_id', 'contact_external_id'],
} as const;

/** Mapa efetivo de um job: colunas CSV de identidade por tipo. */
interface JobColumnMap {
  jobId: string;
  dataSourceId: string;
  emailCols: string[];
  phoneCols: string[];
  extCols: string[];
}

function columnMapOf(raw: unknown): JobColumnMap {
  const fields =
    raw &&
    typeof raw === 'object' &&
    (raw as { fields?: unknown }).fields &&
    typeof (raw as { fields: unknown }).fields === 'object'
      ? ((raw as { fields: Record<string, unknown> }).fields ?? {})
      : {};
  const pick = (names: readonly string[]): string[] => {
    const out: string[] = [];
    for (const n of names) {
      const v = fields[n];
      if (typeof v === 'string' && v.length > 0) out.push(v);
    }
    return [...new Set(out)];
  };
  return {
    jobId: '',
    dataSourceId: '',
    emailCols: pick(IDENTITY_COLUMNS_BY_KIND.email),
    phoneCols: pick(IDENTITY_COLUMNS_BY_KIND.phone),
    extCols: pick(IDENTITY_COLUMNS_BY_KIND.external),
  };
}

/** Chaves dos locks consultivos de identidade (mesmo formato da 0019/B2). */
function lockKeysOf(ids: ErasureIdentities): Set<string> {
  const keys = new Set<string>();
  for (const e of ids.emails) keys.add(`email:${e}`);
  for (const p of ids.phones) keys.add(`phone:${p}`);
  for (const r of ids.externalRefs) keys.add(`ext:${r.dataSourceId}:${r.externalId}`);
  return keys;
}

export interface RawMatchDiscovery {
  /** Ids de linhas casadas pelo passo 1 em TS (fora da transação). */
  matchedRowIds: string[];
  /** Mapas por job (entrada da rede SQL do passo 1). */
  jobMaps: JobColumnMap[];
}

/**
 * Passo 1 em TS (refinamento §3.6): lê as linhas não suprimidas da org e
 * casa os valores de `raw` nas colunas de identidade do mapa efetivo de
 * cada job com as normalizações da ingestão (email: NFC+trim+lowercase;
 * telefone: E.164, assume BR; texto: NFC, espaços colapsados). Job sem
 * mapa (sem declaração nem perfil) não tem busca em `raw` — o passo 0
 * continua valendo. Roda ANTES do hook afterPreRead: linhas inseridas
 * pelo hook depois daqui só são vistas pela rede SQL dentro da transação.
 */
/**
 * Variante por executor de transação: o caminho síncrono roda com
 * `withMember` (web) e o executor assíncrono (2.7c-5, re-scan de
 * fechamento) com `withTenant` (worker) — mesma descoberta, mesmo
 * predicado, sem deriva entre os caminhos.
 */
export async function discoverRawMatchesWith(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  ids: ErasureIdentities,
): Promise<RawMatchDiscovery> {
  const emails = new Set(ids.emails);
  const phones = new Set(ids.phones);
  const refs = ids.externalRefs;
  return run(async (tx) => {
    const jobs = await tx.execute<{
      id: string;
      dataSourceId: string;
      mappingProfileId: string | null;
    }>(sql`
      select id, data_source_id as "dataSourceId", mapping_profile_id as "mappingProfileId"
        from app.import_jobs`);
    const declarations = await tx.execute<{ jobId: string; columnMap: unknown }>(sql`
      select import_job_id as "jobId", column_map as "columnMap"
        from app.import_declarations
       order by declared_at desc, id desc`);
    const profiles = await tx.execute<{ id: string; columnMap: unknown }>(sql`
      select id, column_map as "columnMap" from app.mapping_profiles`);
    const declByJob = new Map<string, unknown>();
    for (const d of declarations.rows) {
      if (!declByJob.has(d.jobId)) declByJob.set(d.jobId, d.columnMap);
    }
    const profileById = new Map(profiles.rows.map((p) => [p.id, p.columnMap]));
    const jobMaps: JobColumnMap[] = jobs.rows.map((j) => {
      const rawMap = declByJob.has(j.id)
        ? declByJob.get(j.id)
        : j.mappingProfileId
          ? profileById.get(j.mappingProfileId)
          : undefined;
      const m = columnMapOf(rawMap);
      m.jobId = j.id;
      m.dataSourceId = j.dataSourceId;
      return m;
    });
    const mapByJob = new Map(jobMaps.map((m) => [m.jobId, m]));
    // Só jobs com ao menos uma coluna de identidade podem casar em TS:
    // restringe a varredura a eles (o passo 0 e a rede SQL continuam
    // valendo para todos os jobs — ver preReadPurgeJobs).
    const mappedJobIds = jobMaps
      .filter((m) => m.emailCols.length + m.phoneCols.length + m.extCols.length > 0)
      .map((m) => m.jobId);
    if (mappedJobIds.length === 0) return { matchedRowIds: [], jobMaps };
    const rows = await tx.execute<{
      id: string;
      jobId: string;
      raw: Record<string, unknown> | null;
    }>(sql`
      select id, import_job_id as "jobId", raw
        from app.import_rows
       where status <> 'erasure_suppressed'
         and import_job_id = any(${uuidArray(mappedJobIds)})`);
    const matched: string[] = [];
    for (const row of rows.rows) {
      const m = mapByJob.get(row.jobId);
      if (!m || !row.raw || typeof row.raw !== 'object') continue;
      const raw = row.raw as Record<string, unknown>;
      const cell = (cols: string[]): string[] =>
        cols.map((c) => raw[c]).filter((v): v is string => typeof v === 'string');
      let hit = false;
      for (const v of cell(m.emailCols)) {
        const r = normalizeEmail(v);
        if (r.ok && emails.has(r.value)) {
          hit = true;
          break;
        }
      }
      if (!hit) {
        for (const v of cell(m.phoneCols)) {
          const r = normalizePhone(v);
          if (r.ok && phones.has(r.value)) {
            hit = true;
            break;
          }
        }
      }
      if (!hit) {
        for (const v of cell(m.extCols)) {
          const n = normalizeText(v);
          if (
            n.ok &&
            n.value !== null &&
            refs.some((r) => r.dataSourceId === m.dataSourceId && r.externalId === n.value)
          ) {
            hit = true;
            break;
          }
        }
      }
      if (hit) matched.push(row.id);
    }
    return { matchedRowIds: matched, jobMaps };
  });
}

async function discoverRawMatches(
  db: Database,
  ctx: MemberCtx,
  ids: ErasureIdentities,
): Promise<RawMatchDiscovery> {
  return discoverRawMatchesWith((fn) => withMember(db, ctx, fn), ids);
}

export type PreReadPurgeJob = {
  importJobId: string;
  stagingRowsMatched: number;
  filesPresent: number;
  inconclusive: boolean;
};

/** Códigos de erro de linha que tornam um job inconclusivo (refinamento §3.6). */
const INCONCLUSIVE_ERROR_CODES = [
  'invalid_email',
  'invalid_phone',
  'external_id_too_long',
  'identity_missing',
  'occurred_at_missing',
] as const;

/**
 * Fragmentos ARRAY[...] parametrizados: o driver interpola um array JS
 * vazio como `()` (lista vazia, sintaxe inválida em unnest), então os
 * arrays são construídos elemento a elemento; vazio ⇒ ARRAY[] tipado.
 */
function uuidArray(ids: readonly string[]): ReturnType<typeof sql> {
  return ids.length === 0
    ? sql`ARRAY[]::uuid[]`
    : sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]`;
}

function textArray(items: readonly string[]): ReturnType<typeof sql> {
  return items.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        items.map((i) => sql`${i}`),
        sql`, `,
      )}]::text[]`;
}

/**
 * Pré-leitura DENTRO da transação (passo 0 + rede SQL do passo 1,
 * refinamento §3.6): uma única query agrega, por job candidato, as linhas
 * casadas (união deduplicada por id de linha), os arquivos presentes e o
 * sinal de inconclusividade. A rede SQL aproxima o passo 1 em TS com
 * operações de string (lower/btrim para e-mail e external_id; dígitos
 * para telefone, com e sem o prefixo 55). `id IN (tsMatched)` inclui as
 * linhas casadas fora da transação.
 */
export async function preReadPurgeJobs(
  tx: Tx,
  organizationId: string,
  contactId: string,
  ids: ErasureIdentities,
  tsMatchedRowIds: string[],
  jobMaps: JobColumnMap[],
): Promise<PreReadPurgeJob[]> {
  const emails = ids.emails;
  const phones = ids.phones;
  const refDs = ids.externalRefs.map((r) => r.dataSourceId);
  const refIds = ids.externalRefs.map((r) => r.externalId);
  const { rows } = await tx.execute<PreReadPurgeJob>(sql`
    with ts_matched(row_id) as (
      select unnest(${uuidArray(tsMatchedRowIds)})
    ),
    job_maps as (
      select (m->>'jobId')::uuid as job_id,
             (m->>'dataSourceId')::uuid as data_source_id,
             m->'emailCols' as email_cols,
             m->'phoneCols' as phone_cols,
             m->'extCols' as ext_cols
        from jsonb_array_elements(${JSON.stringify(jobMaps)}::jsonb) as m
    ),
    matched as (
      select r.id, r.import_job_id
        from app.import_rows r
       where r.organization_id = ${organizationId}
         and r.status <> 'erasure_suppressed'
         and (
           r.contact_id = ${contactId}
           or (r.normalized is not null and (
             exists (select 1 from unnest(${textArray(emails)}) as e
                      where (r.normalized->'identity'->'emails') @> jsonb_build_array(e)
                         or (r.normalized->'activity'->'contactRef'->'emails') @> jsonb_build_array(e))
             or exists (select 1 from unnest(${textArray(phones)}) as p
                         where (r.normalized->'identity'->'phones') @> jsonb_build_array(p)
                            or (r.normalized->'activity'->'contactRef'->'phones') @> jsonb_build_array(p))
             or exists (select 1
                          from unnest(${uuidArray(refDs)}, ${textArray(refIds)}) as x(ds, eid)
                          join app.import_jobs j
                            on j.id = r.import_job_id and j.data_source_id = x.ds
                         where (r.normalized->'identity'->>'externalId') = x.eid
                            or (r.normalized->'activity'->'contactRef'->>'externalId') = x.eid)
           ))
           or exists (
             select 1 from job_maps m
              where m.job_id = r.import_job_id
                and (
                  exists (select 1 from jsonb_array_elements_text(m.email_cols) as c
                           where lower(btrim(r.raw ->> c)) = any(${textArray(emails)}))
                  or exists (select 1 from jsonb_array_elements_text(m.phone_cols) as c
                              where regexp_replace(coalesce(r.raw ->> c, ''), '\\D', '', 'g')
                                 in (select regexp_replace(p, '\\D', '', 'g')
                                       from unnest(${textArray(phones)}) as p
                                     union
                                     select substring(regexp_replace(p, '\\D', '', 'g') from 3)
                                       from unnest(${textArray(phones)}) as p
                                      where regexp_replace(p, '\\D', '', 'g') like '55%'))
                  or exists (select 1
                               from jsonb_array_elements_text(m.ext_cols) as c,
                                    unnest(${uuidArray(refDs)}, ${textArray(refIds)}) as x(ds, eid)
                              where m.data_source_id = x.ds
                                and btrim(regexp_replace(coalesce(r.raw ->> c, ''), '\\s+', ' ', 'g')) = x.eid)
                )
           )
           or r.id in (select row_id from ts_matched)
         )
    )
    select m.import_job_id as "importJobId",
           count(*)::int as "stagingRowsMatched",
           (select count(*)::int from app.import_files f
             where f.import_job_id = m.import_job_id) as "filesPresent",
           exists (
             select 1 from app.import_rows r2
              where r2.import_job_id = m.import_job_id
                and r2.status <> 'erasure_suppressed'
                and r2.id not in (select id from matched where matched.import_job_id = m.import_job_id)
                and exists (select 1 from jsonb_array_elements(coalesce(r2.errors, '[]'::jsonb)) e
                             where e->>'code' in (${sql.join(
                               INCONCLUSIVE_ERROR_CODES.map((c) => sql`${c}`),
                               sql`, `,
                             )}))
           ) as "inconclusive"
      from matched m
     group by m.import_job_id
     order by m.import_job_id`);
  return rows;
}

/**
 * Tetos da tentativa síncrona S1 (plano §6.1; valores iniciais, a fixar
 * por medição no benchmark §9.4 — ver docs/development/etapa-2-7c-3.md).
 */
export interface FilePurgeS1Limits {
  /** Orçamento total da fase síncrona (ms). */
  totalBudgetMs: number;
  /** statement_timeout de cada chamada a F1 (ms). */
  perJobStatementTimeoutMs: number;
  /** Teto de jobs por requisição. */
  maxJobsPerRequest: number;
}

export const FILE_PURGE_S1_LIMITS: FilePurgeS1Limits = {
  totalBudgetMs: 10_000,
  perJobStatementTimeoutMs: 10_000,
  maxJobsPerRequest: 10,
};

export interface SynchronousPurgeResult {
  attempted: number;
  purged: { importJobId: string; filesDeleted: number; rowsDeleted: number }[];
  leftPending: number;
  eventsRecorded: number;
}

/** Registros que F1 nunca apaga (a operação preserva por desenho). */
const PURGE_PRESERVED = [
  'import_jobs',
  'import_declarations',
  'permission_attestations',
  'audit_log',
  'canonicals',
  'idempotency_keys',
] as const;

/**
 * Metadados V4 do evento `import.erasure_purged` (plano §8; mesma forma em
 * S1 e no reconciliador — a duplicação é intencional: o construtor vive
 * aqui para o fluxo do usuário e em imports/purge.ts para o fluxo do
 * worker, sem ciclo entre os módulos policy/imports).
 */
function erasurePurgedMetadata(input: {
  filesDeleted: number;
  rowsDeleted: number;
  intentsCompleted: number;
  intentsNotApplicable: number;
  purgedAt: string;
}): Record<string, unknown> {
  const nothingToPurge =
    input.filesDeleted === 0 && input.rowsDeleted === 0 && input.intentsCompleted === 0;
  return {
    filesDeleted: input.filesDeleted,
    rowsDeleted: input.rowsDeleted,
    intentsCompleted: input.intentsCompleted,
    intentsNotApplicable: input.intentsNotApplicable,
    purgedAt: input.purgedAt,
    preserved: [...PURGE_PRESERVED],
    justification: nothingToPurge
      ? 'job sem partes nem staging no momento da execução (not_applicable): nada a eliminar; registros preservados'
      : 'expurgo por exclusão (D12 §5): job terminal com intenção pending; bytes eliminados',
  };
}

/**
 * Tentativa síncrona S1 (plano §6): expurga os jobs terminais com
 * intenção `pending` desta exclusão, com orçamento próprio. Cada job roda
 * em transação própria (F1 + registro do evento em transação SEPARADA: se
 * o evento falhar, o expurgo NÃO desfaz — o reconciliador completa
 * depois). Recusa/timeout ⇒ a intenção fica `pending` e a fase segue.
 * Nunca lança para o chamador: a exclusão já foi commitada e S1 não pode
 * desfazê-la. Log JSON por requisição (só ids/contagens, sem PII).
 */
export async function attemptSynchronousFilePurge(
  db: Database,
  ctx: MemberCtx,
  erasedContactId: string,
  limits: FilePurgeS1Limits = FILE_PURGE_S1_LIMITS,
): Promise<SynchronousPurgeResult> {
  const startedAt = performance.now();
  const candidates = await withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{
      importJobId: string;
      status: string;
      completedAt: string | null;
    }>(sql`
      select i.import_job_id as "importJobId", j.status, j.completed_at as "completedAt"
        from app.file_purge_intents i
        join app.import_jobs j on j.id = i.import_job_id
       where i.organization_id = ${ctx.organizationId}
         and i.erased_contact_id = ${erasedContactId}
         and i.source = 'erasure'
         and i.status = 'pending'
       order by i.import_job_id
       limit ${limits.maxJobsPerRequest}`);
    return rows;
  });
  const terminal = candidates.filter(
    (c) => c.status === 'completed' || (c.status === 'failed' && c.completedAt !== null),
  );
  const result: SynchronousPurgeResult = {
    attempted: 0,
    purged: [],
    leftPending: candidates.length,
    eventsRecorded: 0,
  };
  for (const job of terminal) {
    if (performance.now() - startedAt > limits.totalBudgetMs) break;
    result.attempted += 1;
    let outcome: {
      outcome?: string;
      filesDeleted?: number;
      rowsDeleted?: number;
      intentsCompleted?: number;
      intentsNotApplicable?: number;
    } | null = null;
    try {
      outcome = await withMember(db, ctx, async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(limits.perJobStatementTimeoutMs)}, true)`,
        );
        const { rows } = await tx.execute<{ outcome: unknown }>(sql`
          select app.purge_import_job_files(${job.importJobId}::uuid) as outcome`);
        return rows[0]?.outcome as typeof outcome;
      });
    } catch (e) {
      console.error(
        JSON.stringify({
          event: 'erasure.synchronous_purge_failed',
          organizationId: ctx.organizationId,
          importJobId: job.importJobId,
          code: pgCode(e),
        }),
      );
      continue;
    }
    if (!outcome || outcome.outcome !== 'purged') continue;
    const purged = {
      importJobId: job.importJobId,
      filesDeleted: outcome.filesDeleted ?? 0,
      rowsDeleted: outcome.rowsDeleted ?? 0,
    };
    result.purged.push(purged);
    result.leftPending -= 1;
    try {
      await withMember(db, ctx, async (tx) => {
        await recordAudit(tx, {
          organizationId: ctx.organizationId,
          actor: { type: 'user', id: ctx.userId },
          action: 'import.erasure_purged',
          entityType: 'import_job',
          entityId: job.importJobId,
          metadata: erasurePurgedMetadata({
            filesDeleted: purged.filesDeleted,
            rowsDeleted: purged.rowsDeleted,
            intentsCompleted: outcome.intentsCompleted ?? 0,
            intentsNotApplicable: outcome.intentsNotApplicable ?? 0,
            purgedAt: new Date().toISOString(),
          }),
        });
      });
      result.eventsRecorded += 1;
    } catch (e) {
      console.error(
        JSON.stringify({
          event: 'erasure.erasure_purged_event_failed',
          organizationId: ctx.organizationId,
          importJobId: job.importJobId,
          code: pgCode(e),
        }),
      );
    }
  }
  console.info(
    JSON.stringify({
      event: 'erasure.synchronous_purge',
      organizationId: ctx.organizationId,
      erasedContactId,
      attempted: result.attempted,
      purged: result.purged.length,
      leftPending: result.leftPending,
      eventsRecorded: result.eventsRecorded,
      ms: Math.round(performance.now() - startedAt),
    }),
  );
  return result;
}

/**
 * Agregado 2.7c-3b (W1 §4.6): computado DAS INTENÇÕES PERSISTIDAS
 * (source='erasure') desta exclusão, após S1.
 */
export async function computeFilePurgeAggregate(
  db: Database,
  ctx: MemberCtx,
  erasedContactId: string,
): Promise<FilePurgeAggregate> {
  const intents = await withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{ status: string; inconclusive: boolean }>(sql`
      select status, inconclusive
        from app.file_purge_intents
       where organization_id = ${ctx.organizationId}
         and erased_contact_id = ${erasedContactId}
         and source = 'erasure'`);
    return rows;
  });
  if (intents.some((i) => i.status === 'pending')) return 'pending';
  if (intents.some((i) => i.inconclusive)) return 'inconclusive';
  if (intents.length > 0) return 'completed';
  return 'not_applicable';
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
  // Desfecho requires_async aguardando o registro da solicitação (2.7c-5),
  // feito fora do try/watchdog da tentativa, em transação separada.
  let asyncPending: {
    counts: ErasureCounts;
    purgeJobs: PreReadPurgeJob[];
    ids: ErasureIdentities;
    tuples: ErasureIdentityTuple[];
  } | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    // Pré-leitura FORA da transação da tentativa (leitura própria).
    const preRead = await withMember(db, ctx, async (tx) => {
      await assertErasureRole(tx, ctx.userId);
      const identity = await readIdentity(tx, input.contactId);
      // Dedupe 2.7c-5 (D-8): solicitação ativa para o contato ⇒ a
      // exclusão já está em andamento; nunca executar em paralelo com o
      // executor (nem mesmo se o volume tiver caído abaixo do teto).
      const active = await tx.execute<{ id: string; counts: ErasureCounts }>(sql`
        select id, counts from app.erasure_requests
         where organization_id = ${ctx.organizationId}
           and contact_id = ${input.contactId}
           and status in ('pending', 'processing')
         order by created_at limit 1`);
      return { identity, active: active.rows[0] ?? null };
    });
    if (preRead.active) {
      return {
        status: 'erasure_async_pending',
        counts: preRead.active.counts,
        requestId: preRead.active.id,
      };
    }
    const pre = preRead.identity;
    if (!pre) return { status: 'contact_not_found' };
    const ids = identitiesOf(pre);
    // Passo 1 em TS (W1): antes do hook — linhas inseridas pelo hook só
    // são vistas pela rede SQL dentro da transação.
    const rawMatches = await discoverRawMatches(db, ctx, ids);
    await hooks.afterPreRead?.(attempt);

    const tuples = tuplesOf(ctx.organizationId, ring, ids);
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
      const { result, purgeJobs } = await withMember(db, ctx, async (tx) => {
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
        // W1: locks consultivos de identidade (ordem lexicográfica) e
        // pré-leitura dos jobs de expurgo, ANTES de D12 apagar o staging.
        for (const key of [...lockKeysOf(ids)].sort()) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'import:' + key}))`);
        }
        const purgeJobs = await preReadPurgeJobs(
          tx,
          ctx.organizationId,
          input.contactId,
          ids,
          rawMatches.matchedRowIds,
          rawMatches.jobMaps,
        );
        const rows = await tx.execute<{ result: FunctionResult }>(sql`
          select app.erase_contact(
            ${input.contactId}::uuid, ${input.reasonCode}, ${input.requestRef ?? null},
            ${signer.keyId}, ${ring.currentVersion},
            ${JSON.stringify(tuples)}::jsonb, ${'\\x' + signature.toString('hex')}::bytea,
            ${hooks.maxAffectedRowsOverride ?? ERASURE_LIMITS.maxAffectedRows}) as result`);
        const fnResult = rows.rows[0]!.result;
        // W1: INSERT condicional das intenções na MESMA transação de D12 —
        // só quando D12 apagou ('erased'); outcome diferente ⇒ nada.
        if (fnResult.outcome === 'erased') {
          for (const job of purgeJobs) {
            await tx.execute(sql`
              insert into app.file_purge_intents
                (organization_id, import_job_id, erased_contact_id, request_ref,
                 source, status, staging_rows_matched, files_present, inconclusive)
              values (${ctx.organizationId}, ${job.importJobId}, ${input.contactId},
                      ${input.requestRef ?? null}, 'erasure', 'pending',
                      ${job.stagingRowsMatched}, ${job.filesPresent}, ${job.inconclusive})
              on conflict do nothing`);
          }
          // B1/X1 (0023, D-B1-2 C1): manutenção do registro de descoberta
          // na MESMA transação do INSERT das intenções — recompute do
          // agregado da org. Se a manutenção falhar, a transação inteira
          // sofre rollback, incluindo a exclusão (fail-closed): o contato
          // não é apagado e nenhuma intenção fica sem registro.
          if (purgeJobs.length > 0) {
            await tx.execute(sql`select app.refresh_pending_purge_org()`);
          }
        }
        // purgeJobs sai da transação para o registro da solicitação
        // assíncrona (2.7c-5): no desfecho requires_async a transação não
        // escreveu nada, e a lista descoberta seria perdida no rollback.
        return { result: fnResult, purgeJobs };
      });
      if (result.outcome === 'erased') {
        // S1 roda APÓS o COMMIT de D12 (as intenções já são duráveis). O
        // hook de teste simula a queda do processo entre as fases.
        await hooks.afterErasureCommit?.(attempt);
        await attemptSynchronousFilePurge(db, ctx, input.contactId, hooks.s1LimitsOverride);
        const filePurge = await computeFilePurgeAggregate(db, ctx, input.contactId);
        return {
          status: 'erased',
          counts: result.counts!,
          suppressionsEnsured: result.suppressionsEnsured!,
          filePurge,
        };
      }
      if (result.outcome === 'contact_not_found') return { status: 'contact_not_found' };
      if (result.outcome === 'erasure_requires_async') {
        asyncPending = { counts: result.counts!, purgeJobs, ids, tuples };
        break;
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
  if (asyncPending) {
    // Etapa 2.7c-5 (D-2 opção (a)): registra a solicitação durável na
    // mesma chamada, em transação separada após o rollback/encerramento da
    // tentativa síncrona (que nada escreveu). Reutiliza a descoberta de
    // jobs da tentativa (purgeJobs) — na conclusão o staging já terá sido
    // apagado pelas fases e a descoberta não funcionaria mais (§2.2.3).
    // Falha na criação é exceção operacional (fail-closed): nunca devolver
    // requires_async sem solicitação registrada.
    await hooks.beforeAsyncRequestCreate?.();
    const identities = {
      emails: asyncPending.ids.emails,
      phones: asyncPending.ids.phones,
      externalRefs: asyncPending.ids.externalRefs,
      tuples: asyncPending.tuples,
      suppressionVersion: ring.currentVersion,
    };
    const created = await withMember(db, ctx, async (tx) => {
      await assertErasureRole(tx, ctx.userId);
      const inserted = await tx.execute<{ id: string }>(sql`
        insert into app.erasure_requests
          (organization_id, contact_id, requested_by, reason_code, request_ref,
           counts, purge_job_ids, purge_jobs, identities, status, phase)
        values (${ctx.organizationId}, ${input.contactId}, ${ctx.userId},
                ${input.reasonCode}, ${input.requestRef ?? null},
                ${JSON.stringify(asyncPending!.counts)}::jsonb,
                ${uuidArray(asyncPending!.purgeJobs.map((j) => j.importJobId))},
                ${JSON.stringify(asyncPending!.purgeJobs)}::jsonb,
                ${JSON.stringify(identities)}::jsonb, 'pending', 'suppressions')
        on conflict do nothing
        returning id`);
      if (inserted.rows[0]) {
        // Registro de descoberta na mesma transação (padrão 0023):
        // solicitação sem registro seria invisível ao executor.
        await tx.execute(sql`select app.refresh_pending_erasure_org()`);
        return { requestId: inserted.rows[0].id, deduplicated: false };
      }
      // Dedupe (D-8): corrida com outra chamada — a UNIQUE parcial já
      // garantiu uma única solicitação ativa; devolve a existente.
      const existing = await tx.execute<{ id: string; counts: ErasureCounts }>(sql`
        select id, counts from app.erasure_requests
         where organization_id = ${ctx.organizationId}
           and contact_id = ${input.contactId}
           and status in ('pending', 'processing')
         order by created_at limit 1`);
      if (!existing.rows[0]) {
        throw new Error('erasure: async request creation conflict without active request');
      }
      return {
        requestId: existing.rows[0].id,
        deduplicated: true,
        counts: existing.rows[0].counts,
      };
    });
    if (created.deduplicated) {
      return {
        status: 'erasure_async_pending',
        counts: created.counts ?? asyncPending.counts,
        requestId: created.requestId,
      };
    }
    return {
      status: 'erasure_requires_async',
      counts: asyncPending.counts,
      requestId: created.requestId,
    };
  }
  return { status: 'erasure_unstable' };
}

export { SuppressionError };
