import { bigserial, jsonb, pgSchema, text, timestamp } from 'drizzle-orm/pg-core';

/** Dados de negócio multi-tenant. Toda tabela aqui exige RLS + FORCE (teste-guarda). */
export const appSchema = pgSchema('app');

/** Infraestrutura interna, sem dados de clientes. */
export const opsSchema = pgSchema('ops');

/** Chaves de idempotência persistidas na camada de negócio (ADR-011). */
export const idempotencyKeys = opsSchema.table('idempotency_keys', {
  key: text('key').primaryKey(),
  scope: text('scope').notNull(),
  result: jsonb('result'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/**
 * Efeito do job de exemplo da Etapa 0. Sem restrição de unicidade de propósito:
 * a garantia de efeito único vem da camada de idempotência, não do banco.
 */
export const exampleEffects = opsSchema.table('example_effects', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  key: text('key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
