import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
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
