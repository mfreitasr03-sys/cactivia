import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Dados de negócio multi-tenant. Toda tabela aqui exige RLS + FORCE (teste-guarda). */
export const appSchema = pgSchema('app');

/** Infraestrutura interna, sem dados de clientes. */
export const opsSchema = pgSchema('ops');

/**
 * Chaves de idempotência persistidas na camada de negócio (ADR-011).
 * Unicidade por (scope, key): `scope` é a operação (ex.: fila ou caso de uso) e
 * `key` é a chave de negócio dentro dela. A mesma `key` em escopos diferentes
 * representa operações independentes.
 */
export const idempotencyKeys = opsSchema.table(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    result: jsonb('result'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ name: 'idempotency_keys_pkey', columns: [t.scope, t.key] })],
);

/**
 * Efeito do job de exemplo da Etapa 0. Sem restrição de unicidade de propósito:
 * a garantia de efeito único vem da camada de idempotência, não do banco.
 */
export const exampleEffects = opsSchema.table('example_effects', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  key: text('key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Registro derivado de organizações com intenções de expurgo pendentes
 * (Etapa 2.7c-3, B1/X1 — D-B1-2, alternativa C). Só ids, timestamps e
 * contagens — nenhuma PII, nenhum `erased_contact_id`, nenhum `request_ref`,
 * nenhum `file_sha256`. É a única fonte que o varredor lê sem contexto de
 * tenant (via `app.list_pending_purge_orgs()`); as intenções continuam sob
 * RLS + FORCE em `app`, lidas por org com GUC. A manutenção é por recompute
 * (`app.refresh_pending_purge_org()`), na mesma transação que cria ou
 * resolve a intenção — nunca por ajuste incremental. Vive em `ops` (não em
 * `app`) para não tocar o guarda global de RLS (opção (ii) de §5.6.8):
 * RLS ENABLE sem FORCE + policy como defesa em profundidade; nenhum DML
 * direto a app/worker (só EXECUTE nas funções controladas).
 */
export const pendingPurgeOrgs = opsSchema.table(
  'pending_purge_orgs',
  {
    organizationId: uuid('organization_id').primaryKey(),
    oldestPendingAt: timestamp('oldest_pending_at', { withTimezone: true }).notNull(),
    pendingJobs: integer('pending_jobs').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('pending_purge_orgs_pending_jobs', sql`${t.pendingJobs} >= 0`)],
);

/**
 * Registro derivado de organizações com solicitações de exclusão assíncrona
 * pendentes/em processamento (Etapa 2.7c-5, D-3 — mesmo padrão D-B1-2 da
 * 0023). Só ids, timestamps e contagens — nenhuma PII. É a única fonte que
 * o executor lê sem contexto de tenant (via
 * `app.list_pending_erasure_orgs()`); as solicitações continuam sob RLS +
 * FORCE em `app`, lidas por org com GUC. A manutenção é por recompute
 * (`app.refresh_pending_erasure_org()`), na mesma transação que cria ou
 * resolve a solicitação. RLS ENABLE sem FORCE + policy como defesa em
 * profundidade; nenhum DML direto a app/worker.
 */
export const pendingErasureOrgs = opsSchema.table(
  'pending_erasure_orgs',
  {
    organizationId: uuid('organization_id').primaryKey(),
    oldestPendingAt: timestamp('oldest_pending_at', { withTimezone: true }).notNull(),
    pendingRequests: integer('pending_requests').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('pending_erasure_orgs_pending_requests', sql`${t.pendingRequests} >= 0`)],
);

/**
 * Linha de estado de cada execução do monitor (Etapa 2.7c-3, G-21/G-22 —
 * D-3, alternativa A; fechamento de precisão §1.2A/§1.3). Uma linha por
 * execução: veredito global + vereditos por check (jsonb) + decisão de
 * alerta (`alert_due`: registra a DECISÃO de sinalizar breach — transição
 * ok→breach ou lembrete de 60 min — não a emissão do sinal, nem o
 * processamento da notificação, nem a entrega do e-mail) + resultado do
 * ping de heartbeat (`heartbeat_pinged`: NULL = resultado não registrado;
 * true = ping confirmado enviado; false = ping tentado e falho).
 * Vive em `ops` (não em `app`) para não tocar o guarda global de RLS:
 * RLS ENABLE sem FORCE + policy como defesa em profundidade; o único
 * write do papel `retorna_monitor` é aqui (SELECT/INSERT/DELETE +
 * UPDATE só de `heartbeat_pinged`). Retenção 90 dias (D-3); a purga é
 * feita pelo próprio executor (DELETE das linhas com mais de 90 dias).
 */
export const monitorCheckRuns = opsSchema.table(
  'monitor_check_runs',
  {
    runId: uuid('run_id').primaryKey().defaultRandom(),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
    verdict: text('verdict').notNull(),
    checks: jsonb('checks').notNull(),
    heartbeatPinged: boolean('heartbeat_pinged'),
    alertDue: boolean('alert_due').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('monitor_check_runs_verdict', sql`${t.verdict} in ('ok', 'breach', 'error')`),
    index('monitor_check_runs_checked_at_idx').on(t.checkedAt.desc()),
  ],
);

// ---------------------------------------------------------------------------
// Tenancy e auditoria (Etapa 1). RLS, políticas e grants: migração 0004.
// ---------------------------------------------------------------------------

/** Papéis de membro (PD-10, adotados provisoriamente). */
export const MEMBER_ROLES = ['owner', 'admin', 'operator', 'sales', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
const roleCheck = sql.raw(MEMBER_ROLES.map((r) => `'${r}'`).join(', '));

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

/** Empresa cliente (tenant). O id é gerado pelo servidor antes da criação. */
export const organizations = appSchema.table(
  'organizations',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull(),
    status: text('status').notNull().default('active'),
    createdBy: uuid('created_by').notNull(),
    ...timestamps,
  },
  (t) => [
    check('organizations_name_len', sql`char_length(${t.name}) between 1 and 200`),
    check('organizations_status', sql`${t.status} in ('active', 'suspended')`),
  ],
);

/** Vínculo usuário (Supabase Auth) ↔ organização. Sem FK para auth.users (ver plano da Etapa 1). */
export const memberships = appSchema.table(
  'memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    email: text('email').notNull(),
    role: text('role').notNull(),
    status: text('status').notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('memberships_org_user').on(t.organizationId, t.userId),
    index('memberships_user_idx').on(t.userId),
    check('memberships_role', sql`${t.role} in (${roleCheck})`),
    check('memberships_status', sql`${t.status} in ('active', 'suspended')`),
    check('memberships_email_lower', sql`${t.email} = lower(${t.email})`),
  ],
);

/** Convite de membro. Só o hash do token é guardado. */
export const invitations = appSchema.table(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').notNull(),
    tokenHash: text('token_hash').notNull().unique('invitations_token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedBy: uuid('accepted_by'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    invitedBy: uuid('invited_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('invitations_org_idx').on(t.organizationId),
    check('invitations_role', sql`${t.role} in (${roleCheck})`),
    check('invitations_email_lower', sql`${t.email} = lower(${t.email})`),
  ],
);

/** Trilha de auditoria. Somente inserção para os papéis de execução. */
export const auditLog = appSchema.table(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    metadata: jsonb('metadata').notNull().default({}),
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_log_org_created_idx').on(t.organizationId, t.createdAt),
    check('audit_log_actor_type', sql`${t.actorType} in ('user', 'system')`),
    check(
      'audit_log_actor_id',
      sql`(${t.actorType} = 'user' and ${t.actorId} is not null) or ${t.actorType} = 'system'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Etapa 2 — importação e modelo canônico (PR 2.2). Especificação:
// docs/development/etapa-2.md e docs/architecture/data-model.md §2–3.
//
// - Toda relação entre registros da organização usa FK composta
//   (organization_id, x_id) → (organization_id, id): a verificação de FK ignora a
//   RLS, então a FK simples permitiria apontar para o registro de outra organização.
// - RLS, políticas, privilégios e as FKs com `ON DELETE SET NULL (coluna)` ficam na
//   migração 0007 (o Drizzle não expressa a lista de colunas do SET NULL):
//     timeline_events_row_fk, field_observations_row_fk      → import_rows
//     import_rows_contact_fk, import_rows_company_fk, import_rows_deal_fk
//   O teste canonical.int.test.ts confere essas FKs no catálogo.
// - Sem DELETE para os papéis de execução nesta etapa.
// ---------------------------------------------------------------------------

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const orgRef = () =>
  uuid('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const IMPORT_KINDS = ['contacts', 'activities'] as const;
export const IMPORT_JOB_STATUSES = [
  'uploading',
  'queued',
  'processing',
  'completed',
  'failed',
  'canceled',
] as const;
export const IMPORT_ROW_STATUSES = [
  'pending',
  'committed',
  'skipped',
  'invalid',
  'conflict',
  'duplicate_in_file',
  'erasure_suppressed',
] as const;
export const CHANNELS = ['email', 'whatsapp', 'phone'] as const;
export const TIMELINE_EVENT_TYPES = [
  'call',
  'email',
  'message',
  'meeting',
  'proposal',
  'note',
  'stage_change',
  'purchase',
  'other',
] as const;
/** Tamanho máximo de cada parte do arquivo (não é o limite do arquivo inteiro). */
export const IMPORT_FILE_PART_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Teto de partes por arquivo (auditoria Pacote B): sem ele, partes de 1 byte
 * transformam o limite de 20 MiB em milhões de linhas (DoS autenticado). O
 * cliente envia partes de 4 MiB (≤6); 64 dá folga ampla sem abrir a torneira.
 */
export const IMPORT_FILE_MAX_PARTS = 64;

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

export const dataSources = appSchema.table(
  'data_sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    config: jsonb('config').notNull().default({}),
    createdBy: uuid('created_by').notNull(),
    ...timestamps,
  },
  (t) => [
    unique('data_sources_org_id').on(t.organizationId, t.id),
    unique('data_sources_org_name').on(t.organizationId, t.name),
    check('data_sources_type', sql`${t.type} in ('csv')`),
    check('data_sources_name_len', sql`char_length(${t.name}) between 1 and 200`),
  ],
);

export const mappingProfiles = appSchema.table(
  'mapping_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    dataSourceId: uuid('data_source_id').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    columnMap: jsonb('column_map').notNull().default({}),
    ...timestamps,
  },
  (t) => [
    unique('mapping_profiles_org_id').on(t.organizationId, t.id),
    foreignKey({
      name: 'mapping_profiles_source_fk',
      columns: [t.organizationId, t.dataSourceId],
      foreignColumns: [dataSources.organizationId, dataSources.id],
    }),
    check('mapping_profiles_kind', sql`${t.kind} in (${list(IMPORT_KINDS)})`),
    check('mapping_profiles_name_len', sql`char_length(${t.name}) between 1 and 200`),
  ],
);

export const importJobs = appSchema.table(
  'import_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    dataSourceId: uuid('data_source_id').notNull(),
    mappingProfileId: uuid('mapping_profile_id'),
    kind: text('kind').notNull(),
    fileSha256: text('file_sha256'),
    byteSize: bigint('byte_size', { mode: 'number' }),
    rowCount: integer('row_count'),
    referenceDate: date('reference_date'),
    status: text('status').notNull().default('uploading'),
    stats: jsonb('stats').notNull().default({}),
    createdBy: uuid('created_by').notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique('import_jobs_org_id').on(t.organizationId, t.id),
    // PR 2.3 (I7): alvo da FK do atestado, que amarra o atestado ao hash do arquivo.
    unique('import_jobs_org_id_sha').on(t.organizationId, t.id, t.fileSha256),
    foreignKey({
      name: 'import_jobs_source_fk',
      columns: [t.organizationId, t.dataSourceId],
      foreignColumns: [dataSources.organizationId, dataSources.id],
    }),
    foreignKey({
      name: 'import_jobs_profile_fk',
      columns: [t.organizationId, t.mappingProfileId],
      foreignColumns: [mappingProfiles.organizationId, mappingProfiles.id],
    }),
    index('import_jobs_org_sha_idx').on(t.organizationId, t.fileSha256),
    check('import_jobs_kind', sql`${t.kind} in (${list(IMPORT_KINDS)})`),
    check('import_jobs_status', sql`${t.status} in (${list(IMPORT_JOB_STATUSES)})`),
    check('import_jobs_sha256', sql`${t.fileSha256} is null or ${t.fileSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      'import_jobs_sha_after_upload',
      sql`${t.status} in ('uploading', 'canceled', 'failed') or ${t.fileSha256} is not null`,
    ),
    check('import_jobs_byte_size', sql`${t.byteSize} is null or ${t.byteSize} > 0`),
    check('import_jobs_row_count', sql`${t.rowCount} is null or ${t.rowCount} >= 0`),
  ],
);

export const importFiles = appSchema.table(
  'import_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    importJobId: uuid('import_job_id').notNull(),
    partNumber: integer('part_number').notNull(),
    content: bytea('content').notNull(),
    byteSize: integer('byte_size').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('import_files_job_part').on(t.organizationId, t.importJobId, t.partNumber),
    foreignKey({
      name: 'import_files_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }).onDelete('cascade'),
    check(
      'import_files_part_number',
      sql`${t.partNumber} between 1 and ${sql.raw(String(IMPORT_FILE_MAX_PARTS))}`,
    ),
    check(
      'import_files_part_size',
      sql`${t.byteSize} between 1 and ${sql.raw(String(IMPORT_FILE_PART_MAX_BYTES))}`,
    ),
    check('import_files_size_matches', sql`octet_length(${t.content}) = ${t.byteSize}`),
  ],
);

/**
 * Intenções de expurgo de arquivos por exclusão (Etapa 2.7c-3, M1).
 * Fonte única da verdade do caminho de expurgo: W1 insere a intenção na mesma
 * transação que D12; S1/B1/X1 a executam. Uma intenção por par (exclusão, job)
 * e uma por (gate, job); sem PII em claro — só ids e contagens.
 */
export const filePurgeIntents = appSchema.table(
  'file_purge_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    importJobId: uuid('import_job_id').notNull(),
    erasedContactId: uuid('erased_contact_id'),
    requestRef: text('request_ref'),
    source: text('source').notNull(),
    status: text('status').notNull().default('pending'),
    stagingRowsMatched: integer('staging_rows_matched').notNull(),
    filesPresent: integer('files_present').notNull(),
    inconclusive: boolean('inconclusive').notNull().default(false),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    completedFilesDeleted: integer('completed_files_deleted'),
    completedRowsDeleted: integer('completed_rows_deleted'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    ...timestamps,
  },
  (t) => [
    unique('file_purge_intents_org_job_source_contact')
      .on(t.organizationId, t.importJobId, t.source, t.erasedContactId)
      .nullsNotDistinct(),
    foreignKey({
      name: 'file_purge_intents_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }).onDelete('cascade'),
    index('file_purge_intents_org_status_created_idx').on(t.organizationId, t.status, t.createdAt),
    index('file_purge_intents_org_job_status_idx').on(t.organizationId, t.importJobId, t.status),
    check('file_purge_intents_source', sql`${t.source} in ('erasure', 'gate')`),
    check(
      'file_purge_intents_status',
      sql`${t.status} in ('pending', 'completed', 'not_applicable')`,
    ),
    check('file_purge_intents_staging_rows', sql`${t.stagingRowsMatched} >= 0`),
    check('file_purge_intents_files_present', sql`${t.filesPresent} >= 0`),
    check(
      'file_purge_intents_completed_files',
      sql`${t.completedFilesDeleted} is null or ${t.completedFilesDeleted} >= 0`,
    ),
    check(
      'file_purge_intents_completed_rows',
      sql`${t.completedRowsDeleted} is null or ${t.completedRowsDeleted} >= 0`,
    ),
    check('file_purge_intents_attempts', sql`${t.attempts} >= 0`),
  ],
);

/**
 * Solicitação durável de exclusão assíncrona (Etapa 2.7c-5, D-1–D-9).
 * Criada por `eraseContact` (papel app) na mesma chamada em que o caminho
 * síncrono devolve `erasure_requires_async`; é a autorização que o executor
 * (worker) executa em fases via funções controladas (D-5 opção (c): sem
 * assinatura — solicitação durável + função controlada + grants mínimos).
 *
 * `contact_id` SEM FK de propósito (§2.2.2 da especificação): a FK seria
 * destruída pela própria conclusão (o DELETE do contato apagaria o
 * registro da operação) ou perderia a chave da operação (SET NULL). A
 * integridade é do protocolo: a conclusão só transita a solicitação que ela
 * mesma executou.
 *
 * `identities` guarda o snapshot de identidades + tuplas HMAC do pedido
 * (§2.1: contagens, identidades e jobs): as fases derivam predicados e
 * blocks dele sem depender dos canais (apagados na fase `records`) e sem a
 * chave HMAC no banco. É limpo (`'{}'`) na transação de fechamento — a
 * solicitação concluída não retém PII do titular. `purge_jobs` guarda, por
 * job, as contagens da descoberta (a lista `purge_job_ids` é a forma
 * indexável/legível da mesma informação) para a criação das intenções no
 * fechamento, quando o staging já foi apagado.
 */
export const erasureRequests = appSchema.table(
  'erasure_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    reasonCode: text('reason_code').notNull(),
    requestRef: text('request_ref'),
    counts: jsonb('counts').notNull(),
    purgeJobIds: uuid('purge_job_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    purgeJobs: jsonb('purge_jobs').notNull().default([]),
    identities: jsonb('identities').notNull().default({}),
    deletedCounts: jsonb('deleted_counts').notNull().default({}),
    suppressionsEnsured: integer('suppressions_ensured').notNull().default(0),
    status: text('status').notNull().default('pending'),
    phase: text('phase').notNull().default('suppressions'),
    closingRounds: integer('closing_rounds').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('erasure_requests_org_status_created_idx').on(t.organizationId, t.status, t.createdAt),
    uniqueIndex('erasure_requests_org_contact_active_idx')
      .on(t.organizationId, t.contactId)
      .where(sql`${t.status} in ('pending', 'processing')`),
    check(
      'erasure_requests_reason_code',
      sql`${t.reasonCode} in ('titular_request', 'legal_order', 'internal_review')`,
    ),
    check(
      'erasure_requests_request_ref',
      sql`${t.requestRef} is null or ${t.requestRef} ~ '^[A-Za-z0-9._:-]{1,100}$'`,
    ),
    check(
      'erasure_requests_status',
      sql`${t.status} in ('pending', 'processing', 'completed', 'failed')`,
    ),
    check(
      'erasure_requests_phase',
      sql`${t.phase} in ('suppressions', 'staging', 'deals', 'records', 'closing', 'finalize')`,
    ),
    check('erasure_requests_suppressions_ensured', sql`${t.suppressionsEnsured} >= 0`),
    check('erasure_requests_closing_rounds', sql`${t.closingRounds} >= 0`),
    check('erasure_requests_attempts', sql`${t.attempts} >= 0`),
  ],
);

export const companies = appSchema.table(
  'companies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    name: text('name').notNull(),
    nameNormalized: text('name_normalized').notNull(),
    document: text('document'),
    segment: text('segment'),
    raw: jsonb('raw').notNull().default({}),
    ...timestamps,
  },
  (t) => [
    unique('companies_org_id').on(t.organizationId, t.id),
    uniqueIndex('companies_org_document')
      .on(t.organizationId, t.document)
      .where(sql`${t.document} is not null`),
    index('companies_org_name_idx').on(t.organizationId, t.nameNormalized),
    check('companies_document', sql`${t.document} is null or ${t.document} ~ '^[0-9]{14}$'`),
  ],
);

export const contacts = appSchema.table(
  'contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    fullName: text('full_name'),
    firstName: text('first_name'),
    companyId: uuid('company_id'),
    universe: text('universe').notNull(),
    lifecycleStage: text('lifecycle_stage'),
    ownerName: text('owner_name'),
    lastInteractionAt: timestamp('last_interaction_at', { withTimezone: true }),
    hasSensitiveData: boolean('has_sensitive_data').notNull().default(false),
    raw: jsonb('raw').notNull().default({}),
    ...timestamps,
  },
  (t) => [
    unique('contacts_org_id').on(t.organizationId, t.id),
    foreignKey({
      name: 'contacts_company_fk',
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
    check('contacts_universe', sql`${t.universe} in ('customer', 'lead')`),
  ],
);

export const contactChannels = appSchema.table(
  'contact_channels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id').notNull(),
    channel: text('channel').notNull(),
    valueNormalized: text('value_normalized').notNull(),
    isValid: boolean('is_valid').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    unique('contact_channels_org_value').on(t.organizationId, t.channel, t.valueNormalized),
    // PR 2.3 (I7): alvo da FK que garante o canal da permissão igual ao do destino.
    unique('contact_channels_org_id_channel').on(t.organizationId, t.id, t.channel),
    // Etapa 2.9: alvo da FK que amarra o destino escolhido ao próprio contato.
    unique('contact_channels_org_contact_id_channel').on(
      t.organizationId,
      t.contactId,
      t.id,
      t.channel,
    ),
    index('contact_channels_contact_idx').on(t.organizationId, t.contactId),
    foreignKey({
      name: 'contact_channels_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    check('contact_channels_channel', sql`${t.channel} in (${list(CHANNELS)})`),
    check(
      'contact_channels_format',
      sql`(${t.channel} = 'email' and ${t.valueNormalized} = lower(${t.valueNormalized}) and ${t.valueNormalized} ~ '^[^@[:space:]]+@[^@[:space:]]+$')
          or (${t.channel} in ('whatsapp', 'phone') and ${t.valueNormalized} ~ '^\\+[1-9][0-9]{7,14}$')`,
    ),
  ],
);

export const deals = appSchema.table(
  'deals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    title: text('title'),
    stage: text('stage'),
    status: text('status'),
    amount: numeric('amount', { precision: 14, scale: 2 }),
    currency: char('currency', { length: 3 }),
    productNames: text('product_names')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lossReasonRaw: text('loss_reason_raw'),
    lossReasonCode: text('loss_reason_code'),
    // Marca técnica D12 (PR 2.7c-1): histórico anonimizado pela exclusão do
    // titular. Sem PII; só o fluxo autorizado de exclusão a define.
    anonymizedByErasure: boolean('anonymized_by_erasure').notNull().default(false),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    raw: jsonb('raw').notNull().default({}),
    ...timestamps,
  },
  (t) => [
    unique('deals_org_id').on(t.organizationId, t.id),
    index('deals_contact_idx').on(t.organizationId, t.contactId),
    // NO ACTION (C4): o PR 2.7 define exclusão/anonimização sem apagar negócio em cascata.
    foreignKey({
      name: 'deals_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }),
    foreignKey({
      name: 'deals_company_fk',
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
    check('deals_status', sql`${t.status} is null or ${t.status} in ('open', 'won', 'lost')`),
    // Negócio comum exige contato ou empresa; sem ambos, só como histórico
    // anonimizado D12 — e a marca implica contato já removido.
    check(
      'deals_owner',
      sql`(${t.contactId} is not null or ${t.companyId} is not null or ${t.anonymizedByErasure}) and (not ${t.anonymizedByErasure} or ${t.contactId} is null)`,
    ),
    // Moeda nunca assumida pelo banco: valor exige moeda explícita (regra auditável na importação).
    check('deals_currency_required', sql`${t.amount} is null or ${t.currency} is not null`),
    check('deals_currency_format', sql`${t.currency} is null or ${t.currency} ~ '^[A-Z]{3}$'`),
  ],
);

export const importRows = appSchema.table(
  'import_rows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    importJobId: uuid('import_job_id').notNull(),
    rowNumber: integer('row_number').notNull(),
    raw: jsonb('raw').notNull(),
    normalized: jsonb('normalized'),
    status: text('status').notNull().default('pending'),
    errors: jsonb('errors').notNull().default([]),
    // FKs com ON DELETE SET NULL (coluna): migração 0007.
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    dealId: uuid('deal_id'),
    ...timestamps,
  },
  (t) => [
    unique('import_rows_org_id').on(t.organizationId, t.id),
    unique('import_rows_job_row').on(t.organizationId, t.importJobId, t.rowNumber),
    index('import_rows_job_status_idx').on(t.organizationId, t.importJobId, t.status),
    foreignKey({
      name: 'import_rows_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }).onDelete('cascade'),
    check('import_rows_row_number', sql`${t.rowNumber} >= 1`),
    check('import_rows_status', sql`${t.status} in (${list(IMPORT_ROW_STATUSES)})`),
  ],
);

/** Papéis que podem importar e, portanto, declarar (D6). */
export const IMPORT_ROLES = ['owner', 'admin', 'operator'] as const;

/**
 * Declaração do responsável pela importação (PR 2.5, §12.9): registro auditável de
 * que quem importa classificou as colunas e respondeu aos alertas. Independente do
 * atestado de permissão (§10.2): não concede permissão de contato e não exige
 * reautenticação. Somente inserção; RLS, política e grants na migração 0011.
 */
export const importDeclarations = appSchema.table(
  'import_declarations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    importJobId: uuid('import_job_id').notNull(),
    fileSha256: text('file_sha256').notNull(),
    mappingProfileId: uuid('mapping_profile_id'),
    columnMap: jsonb('column_map').notNull(),
    declaredBy: uuid('declared_by').notNull(),
    declarantRole: text('declarant_role').notNull(),
    declarationTextVersion: text('declaration_text_version').notNull(),
    declarationTextSha256: text('declaration_text_sha256').notNull(),
    declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('import_declarations_org_id').on(t.organizationId, t.id),
    // Hash divergente do job é recusado pelo banco (mesmo padrão do atestado).
    foreignKey({
      name: 'import_declarations_job_sha_fk',
      columns: [t.organizationId, t.importJobId, t.fileSha256],
      foreignColumns: [importJobs.organizationId, importJobs.id, importJobs.fileSha256],
    }),
    foreignKey({
      name: 'import_declarations_profile_fk',
      columns: [t.organizationId, t.mappingProfileId],
      foreignColumns: [mappingProfiles.organizationId, mappingProfiles.id],
    }),
    index('import_declarations_org_job_idx').on(t.organizationId, t.importJobId),
    check('import_declarations_sha256', sql`${t.fileSha256} ~ '^[0-9a-f]{64}$'`),
    check('import_declarations_column_map', sql`jsonb_typeof(${t.columnMap}) = 'object'`),
    check('import_declarations_role', sql`${t.declarantRole} in (${list(IMPORT_ROLES)})`),
    check(
      'import_declarations_text_version',
      sql`coalesce(btrim(${t.declarationTextVersion}), '') <> ''`,
    ),
    check('import_declarations_text_sha256', sql`${t.declarationTextSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const externalRefs = appSchema.table(
  'external_refs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    dataSourceId: uuid('data_source_id').notNull(),
    entityType: text('entity_type').notNull(),
    externalId: text('external_id').notNull(),
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    dealId: uuid('deal_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('external_refs_source_key').on(
      t.organizationId,
      t.dataSourceId,
      t.entityType,
      t.externalId,
    ),
    foreignKey({
      name: 'external_refs_source_fk',
      columns: [t.organizationId, t.dataSourceId],
      foreignColumns: [dataSources.organizationId, dataSources.id],
    }),
    foreignKey({
      name: 'external_refs_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'external_refs_company_fk',
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'external_refs_deal_fk',
      columns: [t.organizationId, t.dealId],
      foreignColumns: [deals.organizationId, deals.id],
    }).onDelete('cascade'),
    check(
      'external_refs_entity',
      sql`(${t.entityType} = 'contact' and ${t.contactId} is not null and ${t.companyId} is null and ${t.dealId} is null)
          or (${t.entityType} = 'company' and ${t.companyId} is not null and ${t.contactId} is null and ${t.dealId} is null)
          or (${t.entityType} = 'deal' and ${t.dealId} is not null and ${t.contactId} is null and ${t.companyId} is null)`,
    ),
    check('external_refs_external_id_len', sql`char_length(${t.externalId}) between 1 and 500`),
  ],
);

/** Fatos da linha do tempo. Somente inserção (privilégios e políticas na 0007). */
export const timelineEvents = appSchema.table(
  'timeline_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id').notNull(),
    dealId: uuid('deal_id'),
    type: text('type').notNull(),
    direction: text('direction'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    occurredAtAssumedTz: boolean('occurred_at_assumed_tz').notNull().default(false),
    author: text('author'),
    summary: text('summary'),
    body: text('body'),
    sensitivity: text('sensitivity').notNull().default('normal'),
    source: text('source').notNull(),
    sourceRef: text('source_ref'),
    // Origem permanente (sobrevive ao expurgo do staging, sem dados pessoais da linha).
    importJobId: uuid('import_job_id'),
    sourceRowNumber: integer('source_row_number'),
    // FK com ON DELETE SET NULL (import_row_id): migração 0007.
    importRowId: uuid('import_row_id'),
    dedupKey: text('dedup_key').notNull(),
    raw: jsonb('raw').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    unique('timeline_events_dedup').on(t.organizationId, t.dedupKey),
    index('timeline_events_contact_idx').on(t.organizationId, t.contactId, t.occurredAt),
    foreignKey({
      name: 'timeline_events_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'timeline_events_deal_fk',
      columns: [t.organizationId, t.dealId],
      foreignColumns: [deals.organizationId, deals.id],
    }),
    foreignKey({
      name: 'timeline_events_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }),
    check('timeline_events_type', sql`${t.type} in (${list(TIMELINE_EVENT_TYPES)})`),
    check(
      'timeline_events_direction',
      sql`${t.direction} is null or ${t.direction} in ('inbound', 'outbound')`,
    ),
    check('timeline_events_sensitivity', sql`${t.sensitivity} in ('normal', 'sensitive')`),
    check(
      'timeline_events_row_origin',
      sql`${t.sourceRowNumber} is null or (${t.sourceRowNumber} >= 1 and ${t.importJobId} is not null)`,
    ),
  ],
);

/** Histórico de cada valor recebido (D5). Somente inserção (privilégios e políticas na 0007). */
export const fieldObservations = appSchema.table(
  'field_observations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    dealId: uuid('deal_id'),
    field: text('field').notNull(),
    value: jsonb('value'),
    source: text('source').notNull(),
    importJobId: uuid('import_job_id'),
    sourceRowNumber: integer('source_row_number'),
    // FK com ON DELETE SET NULL (import_row_id): migração 0007.
    importRowId: uuid('import_row_id'),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    assumptions: jsonb('assumptions').notNull().default({}),
    applied: boolean('applied').notNull().default(false),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('field_observations_contact_idx').on(
      t.organizationId,
      t.contactId,
      t.field,
      t.observedAt,
    ),
    index('field_observations_company_idx').on(
      t.organizationId,
      t.companyId,
      t.field,
      t.observedAt,
    ),
    index('field_observations_deal_idx').on(t.organizationId, t.dealId, t.field, t.observedAt),
    foreignKey({
      name: 'field_observations_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'field_observations_company_fk',
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'field_observations_deal_fk',
      columns: [t.organizationId, t.dealId],
      foreignColumns: [deals.organizationId, deals.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'field_observations_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }),
    check(
      'field_observations_one_entity',
      sql`num_nonnulls(${t.contactId}, ${t.companyId}, ${t.dealId}) = 1`,
    ),
    check(
      'field_observations_row_origin',
      sql`${t.sourceRowNumber} is null or (${t.sourceRowNumber} >= 1 and ${t.importJobId} is not null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Etapa 2 — esquema de política (PR 2.3). Especificação: docs/development/etapa-2.md §10.
//
// - Três tabelas imutáveis: só SELECT e INSERT (privilégios e políticas na 0009).
// - Web grava atestados; worker grava permissões e supressões.
// - FK manual na 0009: communication_permissions_row_fk → import_rows,
//   ON DELETE SET NULL (import_row_id).
// - Segredo, cálculo e rotação da HMAC: PR 2.7. O banco só guarda o identificador.
// - O banco valida a presença e a consistência estrutural da revisão; a autenticidade e a
//   autorização do revisor são da aplicação (I6).
// ---------------------------------------------------------------------------

export const PURPOSES = ['commercial_reactivation', 'service_followup'] as const;
export const LEGAL_BASES = ['consent', 'legitimate_interest', 'contract'] as const;
export const PERMISSION_SOURCES = [
  'csv_import',
  'crm_sync',
  'whatsapp_inbound',
  'web_form',
  'manual',
] as const;
export const SUPPRESSION_REASONS = [
  'opt_out',
  'bounce',
  'complaint',
  'manual',
  'legal',
  'erasure',
] as const;
/** Janela máxima entre a reautenticação e o atestado (D6). */
export const ATTESTATION_REAUTH_MAX_MINUTES = 10;

const hasText = (c: unknown) => sql`coalesce(btrim(${c}), '') <> ''`;

export const permissionAttestations = appSchema.table(
  'permission_attestations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    importJobId: uuid('import_job_id').notNull(),
    fileSha256: text('file_sha256').notNull(),
    rowScope: jsonb('row_scope').notNull(),
    channels: text('channels').array().notNull(),
    purpose: text('purpose').notNull(),
    legalBasis: text('legal_basis').notNull(),
    sourceDescription: text('source_description').notNull(),
    evidenceRefs: jsonb('evidence_refs').notNull(),
    declarationTextVersion: text('declaration_text_version').notNull(),
    declarationTextSha256: text('declaration_text_sha256').notNull(),
    attestedBy: uuid('attested_by').notNull(),
    attesterRole: text('attester_role').notNull(),
    reauthenticatedAt: timestamp('reauthenticated_at', { withTimezone: true }).notNull(),
    attestedAt: timestamp('attested_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('permission_attestations_org_id').on(t.organizationId, t.id),
    // Hash divergente do job é recusado pelo banco (R3).
    foreignKey({
      name: 'permission_attestations_job_sha_fk',
      columns: [t.organizationId, t.importJobId, t.fileSha256],
      foreignColumns: [importJobs.organizationId, importJobs.id, importJobs.fileSha256],
    }),
    check('permission_attestations_sha256', sql`${t.fileSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      'permission_attestations_row_scope',
      sql`(${t.rowScope} = '{"type":"all"}'::jsonb)
          or coalesce(
               ${t.rowScope} ->> 'type' = 'rows'
               and jsonb_typeof(${t.rowScope} -> 'from') = 'number'
               and jsonb_typeof(${t.rowScope} -> 'to') = 'number'
               and (${t.rowScope} ->> 'from')::numeric >= 1
               and (${t.rowScope} ->> 'to')::numeric >= (${t.rowScope} ->> 'from')::numeric
               and (${t.rowScope} - 'type' - 'from' - 'to') = '{}'::jsonb,
             false)`,
    ),
    check(
      'permission_attestations_channels',
      sql`cardinality(${t.channels}) >= 1 and ${t.channels} <@ array[${list(CHANNELS)}]::text[]`,
    ),
    check('permission_attestations_purpose', sql`${t.purpose} in (${list(PURPOSES)})`),
    check('permission_attestations_legal_basis', sql`${t.legalBasis} in (${list(LEGAL_BASES)})`),
    check('permission_attestations_source_description', hasText(t.sourceDescription)),
    check(
      'permission_attestations_evidence',
      sql`jsonb_typeof(${t.evidenceRefs}) = 'array' and jsonb_array_length(${t.evidenceRefs}) >= 1`,
    ),
    check('permission_attestations_declaration_version', hasText(t.declarationTextVersion)),
    check(
      'permission_attestations_declaration_sha256',
      sql`${t.declarationTextSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check('permission_attestations_role', sql`${t.attesterRole} in ('owner', 'admin')`),
    check(
      'permission_attestations_reauth_window',
      sql`${t.reauthenticatedAt} <= ${t.attestedAt}
          and ${t.reauthenticatedAt} >= ${t.attestedAt} - interval '${sql.raw(String(ATTESTATION_REAUTH_MAX_MINUTES))} minutes'`,
    ),
  ],
);

/** Histórico de permissões por destino e finalidade (cadeia; vigente = não substituído). */
export const communicationPermissions = appSchema.table(
  'communication_permissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    contactChannelId: uuid('contact_channel_id').notNull(),
    channel: text('channel').notNull(),
    purpose: text('purpose').notNull(),
    legalBasis: text('legal_basis'),
    status: text('status').notNull(),
    source: text('source').notNull(),
    evidence: jsonb('evidence').notNull().default({}),
    attestationId: uuid('attestation_id'),
    importJobId: uuid('import_job_id'),
    sourceRowNumber: integer('source_row_number'),
    // FK com ON DELETE SET NULL (import_row_id): migração 0009.
    importRowId: uuid('import_row_id'),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revocationSource: text('revocation_source'),
    recordedBy: uuid('recorded_by'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    supersedesId: uuid('supersedes_id'),
  },
  (t) => [
    unique('communication_permissions_org_id').on(t.organizationId, t.id),
    unique('communication_permissions_chain_key').on(
      t.organizationId,
      t.contactChannelId,
      t.purpose,
      t.id,
    ),
    // Um único registro raiz por destino e finalidade.
    uniqueIndex('communication_permissions_one_root')
      .on(t.organizationId, t.contactChannelId, t.purpose)
      .where(sql`${t.supersedesId} is null`),
    // No máximo um sucessor por registro.
    uniqueIndex('communication_permissions_one_successor')
      .on(t.organizationId, t.supersedesId)
      .where(sql`${t.supersedesId} is not null`),
    index('communication_permissions_chain_idx').on(
      t.organizationId,
      t.contactChannelId,
      t.purpose,
      t.seq,
    ),
    // Canal da permissão igual ao canal do destino; exclusão do destino leva o histórico (P8).
    foreignKey({
      name: 'communication_permissions_channel_fk',
      columns: [t.organizationId, t.contactChannelId, t.channel],
      foreignColumns: [contactChannels.organizationId, contactChannels.id, contactChannels.channel],
    }).onDelete('cascade'),
    // Substituto na mesma organização, mesmo destino e mesma finalidade (refinamento A).
    foreignKey({
      name: 'communication_permissions_supersedes_fk',
      columns: [t.organizationId, t.contactChannelId, t.purpose, t.supersedesId],
      foreignColumns: [t.organizationId, t.contactChannelId, t.purpose, t.id],
    }),
    foreignKey({
      name: 'communication_permissions_attestation_fk',
      columns: [t.organizationId, t.attestationId],
      foreignColumns: [permissionAttestations.organizationId, permissionAttestations.id],
    }),
    foreignKey({
      name: 'communication_permissions_job_fk',
      columns: [t.organizationId, t.importJobId],
      foreignColumns: [importJobs.organizationId, importJobs.id],
    }),
    check('communication_permissions_no_self', sql`${t.supersedesId} <> ${t.id}`),
    check('communication_permissions_channel', sql`${t.channel} in (${list(CHANNELS)})`),
    check('communication_permissions_purpose', sql`${t.purpose} in (${list(PURPOSES)})`),
    check(
      'communication_permissions_legal_basis',
      sql`${t.legalBasis} is null or ${t.legalBasis} in (${list(LEGAL_BASES)})`,
    ),
    check('communication_permissions_status', sql`${t.status} in ('granted', 'revoked')`),
    check('communication_permissions_source', sql`${t.source} in (${list(PERMISSION_SOURCES)})`),
    check(
      'communication_permissions_granted',
      sql`${t.status} <> 'granted' or (
            ${t.legalBasis} is not null
            and ${t.evidence} not in ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb)
            and ${t.capturedAt} is not null
            and ${t.capturedAt} <= ${t.recordedAt}
            and ${t.revocationSource} is null)`,
    ),
    check(
      'communication_permissions_revoked',
      sql`${t.status} <> 'revoked' or ${hasText(t.revocationSource)}`,
    ),
    // Mensagem recebida não autoriza campanha: só autorização explícita da mesma finalidade.
    // coalesce: em CHECK, resultado NULL aceita a linha; campo ausente precisa dar falso.
    check(
      'communication_permissions_whatsapp_inbound',
      sql`${t.source} <> 'whatsapp_inbound' or ${t.status} = 'revoked' or (
            coalesce(${t.evidence} ->> 'kind', '') = 'explicit_opt_in'
            and coalesce(${t.evidence} ->> 'provider_message_id', '') <> ''
            and coalesce(${t.evidence} ->> 'purpose', '') = ${t.purpose})`,
    ),
    check(
      'communication_permissions_expires',
      sql`${t.expiresAt} is null or ${t.capturedAt} is null or ${t.expiresAt} > ${t.capturedAt}`,
    ),
    check(
      'communication_permissions_row_origin',
      sql`${t.sourceRowNumber} is null or (${t.sourceRowNumber} >= 1 and ${t.importJobId} is not null)`,
    ),
  ],
);

/** Supressões imutáveis por identificador (HMAC do PR 2.7), alcance e cadeia revisada. */
export const suppressionEntries = appSchema.table(
  'suppression_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    channel: text('channel').notNull(),
    purpose: text('purpose').notNull(),
    valueKind: text('value_kind').notNull(),
    valueHmac: bytea('value_hmac').notNull(),
    keyVersion: text('key_version').notNull(),
    effect: text('effect').notNull().default('block'),
    reason: text('reason').notNull(),
    scopeJustification: text('scope_justification'),
    pendingReview: boolean('pending_review').notNull().default(false),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewJustification: text('review_justification'),
    supersedesId: uuid('supersedes_id'),
    supersedesPendingReview: boolean('supersedes_pending_review'),
    // Só têm valor em `release`: base da FK de igualdade exata de alcance (refinamento B).
    releaseTargetId: uuid('release_target_id').generatedAlwaysAs(
      sql`case when effect = 'release' then supersedes_id end`,
    ),
    releaseTargetEffect: text('release_target_effect').generatedAlwaysAs(
      sql`case when effect = 'release' then 'block' end`,
    ),
    source: text('source').notNull(),
    createdBy: uuid('created_by'),
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('suppression_entries_org_id').on(t.organizationId, t.id),
    unique('suppression_entries_identity_key').on(
      t.organizationId,
      t.id,
      t.valueKind,
      t.valueHmac,
      t.keyVersion,
      t.pendingReview,
    ),
    unique('suppression_entries_scope_key').on(
      t.organizationId,
      t.id,
      t.channel,
      t.purpose,
      t.effect,
    ),
    uniqueIndex('suppression_entries_one_successor')
      .on(t.organizationId, t.supersedesId)
      .where(sql`${t.supersedesId} is not null`),
    index('suppression_entries_lookup_idx').on(t.organizationId, t.valueHmac, t.keyVersion),
    // Mesma organização, mesma identidade do valor e cópia verificada da revisão do original (C, N3).
    foreignKey({
      name: 'suppression_entries_supersedes_fk',
      columns: [
        t.organizationId,
        t.supersedesId,
        t.valueKind,
        t.valueHmac,
        t.keyVersion,
        t.supersedesPendingReview,
      ],
      foreignColumns: [
        t.organizationId,
        t.id,
        t.valueKind,
        t.valueHmac,
        t.keyVersion,
        t.pendingReview,
      ],
    }),
    // release: alvo `block` com channel e purpose exatamente iguais (sem release parcial).
    foreignKey({
      name: 'suppression_entries_release_scope_fk',
      columns: [t.organizationId, t.releaseTargetId, t.channel, t.purpose, t.releaseTargetEffect],
      foreignColumns: [t.organizationId, t.id, t.channel, t.purpose, t.effect],
    }),
    check('suppression_entries_no_self', sql`${t.supersedesId} <> ${t.id}`),
    check('suppression_entries_channel', sql`${t.channel} in (${list(CHANNELS)}, 'all')`),
    check('suppression_entries_purpose', sql`${t.purpose} in (${list(PURPOSES)}, 'all')`),
    check(
      'suppression_entries_value_kind',
      sql`${t.valueKind} in ('email', 'phone', 'external_ref')`,
    ),
    check(
      'suppression_entries_kind_channel',
      // PR 2.7c-1 (D12/B1): external_ref é identidade pré-canal (só 'all');
      // email/phone mantêm a compatibilidade original.
      sql`(${t.valueKind} = 'external_ref' and ${t.channel} = 'all') or (${t.valueKind} <> 'external_ref' and (${t.channel} = 'all' or (${t.channel} = 'email') = (${t.valueKind} = 'email')))`,
    ),
    check('suppression_entries_hmac_len', sql`octet_length(${t.valueHmac}) = 32`),
    check('suppression_entries_key_version', sql`${t.keyVersion} ~ '^v[0-9]+$'`),
    check('suppression_entries_effect', sql`${t.effect} in ('block', 'release')`),
    check('suppression_entries_reason', sql`${t.reason} in (${list(SUPPRESSION_REASONS)})`),
    check('suppression_entries_source', hasText(t.source)),
    check(
      'suppression_entries_scope_justification',
      sql`(${t.channel} <> 'all' and ${t.purpose} <> 'all') or ${hasText(t.scopeJustification)}`,
    ),
    check(
      'suppression_entries_supersedes_review_flag',
      sql`(${t.supersedesId} is null) = (${t.supersedesPendingReview} is null)`,
    ),
    // Toda substituição exige revisão registrada (estrutura; autenticidade é da aplicação, I6).
    check(
      'suppression_entries_review_required',
      sql`${t.supersedesId} is null or (
            ${t.reviewedBy} is not null
            and ${t.reviewedAt} is not null
            and ${t.reviewedAt} <= ${t.createdAt}
            and ${hasText(t.reviewJustification)})`,
    ),
    check(
      'suppression_entries_release_requires_target',
      sql`${t.effect} <> 'release' or ${t.supersedesId} is not null`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Etapa 2.8 — Context Engine v1 determinístico (decisões D-1–D-9 aprovadas
// por Marlon em 2026-12-12). Snapshot imutável ancorado em (organização,
// contato) — D-1; a 2.9 referencia o snapshot usado por cada candidato.
// Somente SELECT/INSERT para app/worker (RLS, políticas e grants na 0026);
// nenhum UPDATE/DELETE de papel de execução. FK composta com ON DELETE
// CASCADE: a exclusão do contato (D12) remove os snapshots junto, nos
// caminhos síncrono e assíncrono, sem tocar nas funções de exclusão (D-8:
// pré-contagem do teto não soma snapshots — follow-up registrado).
// ---------------------------------------------------------------------------

export const CONTEXT_SUFFICIENCY_LEVELS = ['sufficient', 'partial', 'insufficient'] as const;
export const CONTEXT_STRATEGIES = ['contextual', 'partial_contextual', 'neutral'] as const;

export const contextSnapshots = appSchema.table(
  'context_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    contactId: uuid('contact_id').notNull(),
    engineVersion: text('engine_version').notNull(),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    inputFingerprint: text('input_fingerprint').notNull(),
    universe: text('universe').notNull(),
    stage: text('stage').notNull(),
    interruption: text('interruption').notNull(),
    sufficiencyLevel: text('sufficiency_level').notNull(),
    sufficiencyScore: integer('sufficiency_score').notNull(),
    strategy: text('strategy').notNull(),
    requiresHumanReview: boolean('requires_human_review').notNull(),
    package: jsonb('package').notNull(),
    supersedesId: uuid('supersedes_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('context_snapshots_org_id').on(t.organizationId, t.id),
    // Etapa 2.9: alvo da FK que amarra o snapshot ao próprio contato.
    unique('context_snapshots_org_contact_id').on(t.organizationId, t.contactId, t.id),
    // Dedupe idempotente (D-6): mesma entrada + mesma versão = mesma linha.
    unique('context_snapshots_dedupe').on(
      t.organizationId,
      t.contactId,
      t.engineVersion,
      t.inputFingerprint,
    ),
    index('context_snapshots_contact_latest_idx').on(
      t.organizationId,
      t.contactId,
      t.createdAt.desc(),
    ),
    foreignKey({
      name: 'context_snapshots_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'context_snapshots_supersedes_fk',
      columns: [t.organizationId, t.supersedesId],
      foreignColumns: [t.organizationId, t.id],
    }),
    check('context_snapshots_universe', sql`${t.universe} in ('customer', 'lead')`),
    check(
      'context_snapshots_sufficiency_level',
      sql`${t.sufficiencyLevel} in (${list(CONTEXT_SUFFICIENCY_LEVELS)})`,
    ),
    check('context_snapshots_sufficiency_score', sql`${t.sufficiencyScore} between 0 and 100`),
    check('context_snapshots_strategy', sql`${t.strategy} in (${list(CONTEXT_STRATEGIES)})`),
    check('context_snapshots_fingerprint', sql`${t.inputFingerprint} ~ '^[0-9a-f]{64}$'`),
    check('context_snapshots_no_self_supersedes', sql`${t.supersedesId} <> ${t.id}`),
    // Endurecimento pós-2.8 (migration 0027): forma mínima + coerência do
    // `package` no banco. Checks de forma, não de rubrica — chaves extras de
    // versões futuras passam; a validação completa é o schema do serviço.
    check('context_snapshots_package_object', sql`jsonb_typeof(${t.package}) = 'object'`),
    check(
      'context_snapshots_package_shape',
      sql`${t.package} ?& ARRAY['engineVersion','contactId','universe','asOf','inputFingerprint','timeline','timelineTotal','facts','inferences','unknowns','conflicts','stage','interruption','sufficiency','strategy','strategyReason','requiresHumanReview','usableForMessage']
        AND jsonb_typeof(${t.package} -> 'timeline') = 'array'
        AND jsonb_typeof(${t.package} -> 'timelineTotal') = 'number'
        AND jsonb_typeof(${t.package} -> 'facts') = 'array'
        AND jsonb_typeof(${t.package} -> 'inferences') = 'array'
        AND jsonb_typeof(${t.package} -> 'unknowns') = 'array'
        AND jsonb_typeof(${t.package} -> 'conflicts') = 'array'
        AND jsonb_typeof(${t.package} -> 'sufficiency') = 'object'
        AND jsonb_typeof(${t.package} -> 'requiresHumanReview') = 'boolean'
        AND jsonb_typeof(${t.package} -> 'usableForMessage') = 'object'`,
    ),
    check(
      'context_snapshots_package_coherence',
      sql`${t.package} ->> 'engineVersion' = ${t.engineVersion}
        AND ${t.package} ->> 'contactId' = ${t.contactId}::text
        AND ${t.package} ->> 'universe' = ${t.universe}
        AND ${t.package} ->> 'inputFingerprint' = ${t.inputFingerprint}
        AND ${t.package} ->> 'stage' = ${t.stage}
        AND ${t.package} ->> 'interruption' = ${t.interruption}
        AND ${t.package} ->> 'strategy' = ${t.strategy}
        AND ${t.package} -> 'sufficiency' ->> 'level' = ${t.sufficiencyLevel}
        AND CASE WHEN ${t.package} -> 'sufficiency' ->> 'score' ~ '^[0-9]+$'
                 THEN (${t.package} -> 'sufficiency' ->> 'score')::int = ${t.sufficiencyScore}
                 ELSE false END
        AND ${t.package} -> 'requiresHumanReview' = to_jsonb(${t.requiresHumanReview})
        AND CASE WHEN ${t.package} ->> 'asOf' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$'
                 THEN (${t.package} ->> 'asOf')::timestamptz = ${t.asOf}
                 ELSE false END`,
    ),
    // D-2 no banco: fato/inferência sem evidência não persiste nem por
    // INSERT direto — evidência presente, não vazia, tipo do catálogo, id uuid.
    check(
      'context_snapshots_package_evidence',
      sql`NOT jsonb_path_exists(${t.package}, '$.facts[*] ? (!exists(@.evidence) || @.evidence.type() != "array" || @.evidence.size() == 0)')
        AND NOT jsonb_path_exists(${t.package}, '$.inferences[*] ? (!exists(@.evidence) || @.evidence.type() != "array" || @.evidence.size() == 0)')
        AND NOT jsonb_path_exists(${t.package}, '$.facts[*].evidence[*] ? (!exists(@.type) || (@.type != "timeline_event" && @.type != "deal" && @.type != "field_observation" && @.type != "contact" && @.type != "company"))')
        AND NOT jsonb_path_exists(${t.package}, '$.inferences[*].evidence[*] ? (!exists(@.type) || (@.type != "timeline_event" && @.type != "deal" && @.type != "field_observation" && @.type != "contact" && @.type != "company"))')
        AND NOT jsonb_path_exists(${t.package}, '$.facts[*].evidence[*] ? (!exists(@.id) || !(@.id like_regex "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))')
        AND NOT jsonb_path_exists(${t.package}, '$.inferences[*].evidence[*] ? (!exists(@.id) || !(@.id like_regex "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Etapa 2.9 — Lista de reativação, candidatos e prioridade (decisões D-1–D-9
// aprovadas por Marlon em 2026-12-12). Lista mínima em rascunho (D-1/D11):
// sem ativação, cadência, janela, limites ou templates — campanha nasce nas
// Etapas 3–7. Candidato único por (lista, contato) é a foto da avaliação
// (D-2); nota/fatores/versão/destino escolhido só existem em `eligible`,
// garantido por CHECK — bloqueado sem prioridade é regra de esquema, não
// convenção. FK composta com ON DELETE CASCADE: a exclusão do contato (D12)
// remove o candidato junto, sem tocar nas funções de exclusão. RLS,
// políticas e grants na migration 0028: retorna_app SELECT/INSERT/UPDATE
// (recalcular atualiza), DELETE só para remover quem saiu do universo;
// worker e monitor sem acesso (montagem síncrona pela web — D-6).
// ---------------------------------------------------------------------------

export const RECOVERY_ELIGIBILITY_RESULTS = [
  'eligible',
  'ineligible',
  'blocked',
  'unknown',
] as const;

export const recoveryLists = appSchema.table(
  'recovery_lists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    name: text('name').notNull(),
    universe: text('universe').notNull(),
    purpose: text('purpose').notNull(),
    channels: text('channels').array().notNull(),
    status: text('status').notNull().default('draft'),
    createdBy: uuid('created_by').notNull(),
    lastCalculatedAt: timestamp('last_calculated_at', { withTimezone: true }),
    calculationVersion: text('calculation_version'),
    ...timestamps,
  },
  (t) => [
    unique('recovery_lists_org_id').on(t.organizationId, t.id),
    index('recovery_lists_org_created_idx').on(t.organizationId, t.createdAt.desc()),
    check('recovery_lists_name_len', sql`char_length(btrim(${t.name})) between 1 and 120`),
    check('recovery_lists_universe', sql`${t.universe} in ('customer', 'lead')`),
    check('recovery_lists_purpose', sql`${t.purpose} in (${list(PURPOSES)})`),
    check(
      'recovery_lists_channels',
      sql`cardinality(${t.channels}) between 1 and 3
        AND ${t.channels} <@ ARRAY[${list(CHANNELS)}]::text[]`,
    ),
    // D11: na Etapa 2 a lista só existe em rascunho — sem ativação.
    check('recovery_lists_status', sql`${t.status} = 'draft'`),
    check(
      'recovery_lists_calculation',
      sql`(${t.lastCalculatedAt} is null) = (${t.calculationVersion} is null)`,
    ),
  ],
);

export const recoveryCandidates = appSchema.table(
  'recovery_candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    listId: uuid('list_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    eligibilityResult: text('eligibility_result').notNull(),
    eligibilityReason: text('eligibility_reason').notNull(),
    chosenChannelId: uuid('chosen_channel_id'),
    chosenChannel: text('chosen_channel'),
    eligibilityRefs: jsonb('eligibility_refs').notNull().default([]),
    contextSnapshotId: uuid('context_snapshot_id'),
    strategy: text('strategy'),
    requiresHumanReview: boolean('requires_human_review').notNull().default(false),
    priorityScore: integer('priority_score'),
    priorityFactors: jsonb('priority_factors'),
    priorityVersion: text('priority_version'),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [
    unique('recovery_candidates_org_id').on(t.organizationId, t.id),
    // Candidato único por (lista, contato) — etapa-2.md §7.
    unique('recovery_candidates_list_contact').on(t.organizationId, t.listId, t.contactId),
    index('recovery_candidates_order_idx').on(
      t.organizationId,
      t.listId,
      t.priorityScore.desc().nullsLast(),
      t.contactId,
    ),
    foreignKey({
      name: 'recovery_candidates_list_fk',
      columns: [t.organizationId, t.listId],
      foreignColumns: [recoveryLists.organizationId, recoveryLists.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'recovery_candidates_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    // Destino escolhido é canal do próprio contato, na mesma organização:
    // a FK composta inclui contact_id, então o banco recusa apontar para o
    // canal de outra pessoa. ON DELETE CASCADE: a exclusão assíncrona
    // (2.7c-5) apaga canais em lotes antes do contato — canal apagado
    // remove a foto do candidato (recálculo recria), nunca trava a
    // exclusão do titular.
    foreignKey({
      name: 'recovery_candidates_chosen_channel_fk',
      columns: [t.organizationId, t.contactId, t.chosenChannelId, t.chosenChannel],
      foreignColumns: [
        contactChannels.organizationId,
        contactChannels.contactId,
        contactChannels.id,
        contactChannels.channel,
      ],
    }).onDelete('cascade'),
    // Snapshot também é do próprio contato (FK com contact_id). CASCADE
    // pelo mesmo princípio: snapshot apagado (exclusão do contato ou
    // expurgo futuro) remove a foto, nunca trava a exclusão.
    foreignKey({
      name: 'recovery_candidates_snapshot_fk',
      columns: [t.organizationId, t.contactId, t.contextSnapshotId],
      foreignColumns: [
        contextSnapshots.organizationId,
        contextSnapshots.contactId,
        contextSnapshots.id,
      ],
    }).onDelete('cascade'),
    check(
      'recovery_candidates_result',
      sql`${t.eligibilityResult} in (${list(RECOVERY_ELIGIBILITY_RESULTS)})`,
    ),
    check('recovery_candidates_reason', sql`btrim(${t.eligibilityReason}) <> ''`),
    check(
      'recovery_candidates_strategy',
      sql`${t.strategy} is null or ${t.strategy} in (${list(CONTEXT_STRATEGIES)})`,
    ),
    check(
      'recovery_candidates_chosen_channel',
      sql`${t.chosenChannel} is null or ${t.chosenChannel} in (${list(CHANNELS)})`,
    ),
    // Bloqueado/inelegível/unknown sem prioridade — e elegível sempre com
    // nota, fatores, versão e destino. A regra central da etapa no banco.
    check(
      'recovery_candidates_priority_coherence',
      sql`(${t.eligibilityResult} = 'eligible') = (${t.priorityScore} is not null)
        AND (${t.eligibilityResult} = 'eligible') = (${t.priorityFactors} is not null)
        AND (${t.eligibilityResult} = 'eligible') = (${t.priorityVersion} is not null)
        AND (${t.eligibilityResult} = 'eligible') = (${t.chosenChannelId} is not null)
        AND (${t.chosenChannelId} is null) = (${t.chosenChannel} is null)`,
    ),
    check(
      'recovery_candidates_score_range',
      sql`${t.priorityScore} is null or ${t.priorityScore} between 0 and 1000`,
    ),
    check(
      'recovery_candidates_factors_array',
      sql`${t.priorityFactors} is null or jsonb_typeof(${t.priorityFactors}) = 'array'`,
    ),
    check('recovery_candidates_refs_array', sql`jsonb_typeof(${t.eligibilityRefs}) = 'array'`),
  ],
);

// ---------------------------------------------------------------------------
// Abordagem WhatsApp (fase WhatsApp): conversa por candidato da lista
// priorizada, cadência de até 3 mensagens, sinais de interesse, portão de
// qualificação e handoff só com interesse demonstrado. Envio desligado por
// padrão (flag de ambiente); elegibilidade é revalidada no portão de envio,
// nunca herdada da foto da lista. Mensagem guarda a decisão de elegibilidade
// da tentativa (auditoria da tentativa) sem o destino completo.
// ---------------------------------------------------------------------------

export const WHATSAPP_APPROACH_STATUSES = [
  'ready',
  'blocked',
  'sending',
  'awaiting_reply',
  'replied',
  'handoff_ready',
  'handed_off',
  'not_interested',
  'opted_out',
  'cadence_exhausted',
  'failed',
] as const;

export const WHATSAPP_QUALIFICATIONS = [
  'unknown',
  'interested',
  'not_interested',
  'opted_out',
] as const;

export const whatsappApproaches = appSchema.table(
  'whatsapp_approaches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    listId: uuid('list_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    contactChannelId: uuid('contact_channel_id').notNull(),
    channel: text('channel').notNull().default('whatsapp'),
    status: text('status').notNull().default('ready'),
    qualification: text('qualification').notNull().default('unknown'),
    cadenceStep: integer('cadence_step').notNull().default(0),
    createdBy: uuid('created_by').notNull(),
    handedOffBy: uuid('handed_off_by'),
    handedOffAt: timestamp('handed_off_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique('whatsapp_approaches_org_id').on(t.organizationId, t.id),
    // Cadência é por LEAD (contato + canal), não por lista: nova lista não
    // reinicia as 3 mensagens do mesmo contato (Pacote C).
    unique('whatsapp_approaches_lead').on(t.organizationId, t.contactId, t.contactChannelId),
    index('whatsapp_approaches_org_status_idx').on(t.organizationId, t.status, t.updatedAt.desc()),
    foreignKey({
      name: 'whatsapp_approaches_list_fk',
      columns: [t.organizationId, t.listId],
      foreignColumns: [recoveryLists.organizationId, recoveryLists.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'whatsapp_approaches_contact_fk',
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete('cascade'),
    // Canal é do próprio contato e é whatsapp: FK composta com o canal e
    // check do literal — o banco recusa abordagem sobre e-mail/telefone.
    foreignKey({
      name: 'whatsapp_approaches_channel_fk',
      columns: [t.organizationId, t.contactId, t.contactChannelId, t.channel],
      foreignColumns: [
        contactChannels.organizationId,
        contactChannels.contactId,
        contactChannels.id,
        contactChannels.channel,
      ],
    }).onDelete('cascade'),
    check('whatsapp_approaches_channel', sql`${t.channel} = 'whatsapp'`),
    check('whatsapp_approaches_status', sql`${t.status} in (${list(WHATSAPP_APPROACH_STATUSES)})`),
    check(
      'whatsapp_approaches_qualification',
      sql`${t.qualification} in (${list(WHATSAPP_QUALIFICATIONS)})`,
    ),
    check('whatsapp_approaches_cadence_step', sql`${t.cadenceStep} between 0 and 3`),
    // Handoff só existe com interesse demonstrado (portão de qualificação).
    check(
      'whatsapp_approaches_handoff_gate',
      sql`(${t.status} in ('handoff_ready', 'handed_off')) = (${t.qualification} = 'interested')
        AND (${t.handedOffAt} is null) = (${t.handedOffBy} is null)
        AND (${t.status} = 'handed_off') = (${t.handedOffAt} is not null)`,
    ),
  ],
);

export const WHATSAPP_MESSAGE_STATUSES = [
  'blocked',
  'queued',
  'sent',
  'delivered',
  'read',
  'received',
  'failed',
] as const;

export const whatsappMessages = appSchema.table(
  'whatsapp_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    approachId: uuid('approach_id').notNull(),
    direction: text('direction').notNull(),
    cadenceStep: integer('cadence_step'),
    body: text('body').notNull(),
    status: text('status').notNull(),
    provider: text('provider'),
    providerMessageId: text('provider_message_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    eligibility: jsonb('eligibility'),
    interestSignal: text('interest_signal'),
    failureReason: text('failure_reason'),
    createdBy: uuid('created_by'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique('whatsapp_messages_org_id').on(t.organizationId, t.id),
    unique('whatsapp_messages_idempotency').on(t.organizationId, t.idempotencyKey),
    index('whatsapp_messages_approach_idx').on(t.organizationId, t.approachId, t.createdAt),
    uniqueIndex('whatsapp_messages_provider_id')
      .on(t.organizationId, t.provider, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    foreignKey({
      name: 'whatsapp_messages_approach_fk',
      columns: [t.organizationId, t.approachId],
      foreignColumns: [whatsappApproaches.organizationId, whatsappApproaches.id],
    }).onDelete('cascade'),
    check('whatsapp_messages_direction', sql`${t.direction} in ('outbound', 'inbound')`),
    check('whatsapp_messages_status', sql`${t.status} in (${list(WHATSAPP_MESSAGE_STATUSES)})`),
    check('whatsapp_messages_body_len', sql`char_length(btrim(${t.body})) between 1 and 4096`),
    check(
      'whatsapp_messages_cadence_step',
      sql`${t.cadenceStep} is null or ${t.cadenceStep} between 1 and 3`,
    ),
    check(
      'whatsapp_messages_signal',
      sql`${t.interestSignal} is null or ${t.interestSignal} in ('interested', 'not_interested', 'opted_out', 'unknown')`,
    ),
    check(
      'whatsapp_messages_direction_shape',
      sql`(${t.direction} = 'outbound') = (${t.cadenceStep} is not null)
        AND (${t.direction} = 'inbound') = (${t.receivedAt} is not null)`,
    ),
  ],
);

/**
 * Evento inbound do WhatsApp aguardando processamento (Pacote C): o webhook
 * autenticado grava telefone/corpo AQUI, sob RLS da organização, e a fila
 * pg-boss carrega só { organizationId, inboundEventId } — PII fora da fila
 * (sem RLS). O worker processa e apaga a linha (DELETE só do worker):
 * retenção mínima, replay protegido pela idempotência de whatsapp_messages.
 */
export const whatsappInboundEvents = appSchema.table(
  'whatsapp_inbound_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    provider: text('provider').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    phone: text('phone').notNull(),
    body: text('body').notNull(),
    ...timestamps,
  },
  (t) => [
    unique('whatsapp_inbound_events_org_id').on(t.organizationId, t.id),
    unique('whatsapp_inbound_events_provider_id').on(
      t.organizationId,
      t.provider,
      t.providerMessageId,
    ),
    check(
      'whatsapp_inbound_events_body_len',
      sql`char_length(btrim(${t.body})) between 1 and 4096`,
    ),
    check('whatsapp_inbound_events_phone_len', sql`char_length(${t.phone}) between 8 and 32`),
    check(
      'whatsapp_inbound_events_provider_len',
      sql`char_length(${t.provider}) between 1 and 32 and char_length(${t.providerMessageId}) between 1 and 200`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Plano de diagnóstico + bot: seleção dos melhores elegíveis e cadência de
// 3 preparada a partir do contexto, aguardando aprovação humana da seleção
// e das mensagens. Envio desligado nesta fatia — aprovado não dispara.
// Payload guarda a foto (diagnóstico com evidência citada + mensagens);
// RLS/grants na migration 0033: só retorna_app, sem DELETE.
// ---------------------------------------------------------------------------

export const DIAGNOSIS_PLAN_STATUSES = ['pending_approval', 'approved', 'rejected'] as const;

export const diagnosisPlans = appSchema.table(
  'diagnosis_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: orgRef(),
    listId: uuid('list_id').notNull(),
    status: text('status').notNull().default('pending_approval'),
    payload: jsonb('payload').notNull(),
    createdBy: uuid('created_by').notNull(),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique('diagnosis_plans_org_id').on(t.organizationId, t.id),
    index('diagnosis_plans_list_idx').on(t.organizationId, t.listId, t.createdAt.desc()),
    foreignKey({
      name: 'diagnosis_plans_list_fk',
      columns: [t.organizationId, t.listId],
      foreignColumns: [recoveryLists.organizationId, recoveryLists.id],
    }).onDelete('cascade'),
    check('diagnosis_plans_status', sql`${t.status} in (${list(DIAGNOSIS_PLAN_STATUSES)})`),
    check('diagnosis_plans_payload_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
    check(
      'diagnosis_plans_approval_coherence',
      sql`(${t.status} = 'approved') = (${t.approvedAt} is not null)
        AND (${t.approvedAt} is null) = (${t.approvedBy} is null)`,
    ),
  ],
);
