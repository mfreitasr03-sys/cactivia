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
    check('import_files_part_number', sql`${t.partNumber} >= 1`),
    check(
      'import_files_part_size',
      sql`${t.byteSize} between 1 and ${sql.raw(String(IMPORT_FILE_PART_MAX_BYTES))}`,
    ),
    check('import_files_size_matches', sql`octet_length(${t.content}) = ${t.byteSize}`),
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
    check('deals_owner', sql`${t.contactId} is not null or ${t.companyId} is not null`),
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
