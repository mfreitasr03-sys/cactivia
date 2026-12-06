// Módulo `audit` — registro de auditoria na mesma transação da operação.
import { sql } from 'drizzle-orm';
import type { Tx } from '@retorna/db';

export type AuditActor = { type: 'user'; id: string } | { type: 'system' };

export interface AuditEvent {
  organizationId: string;
  actor: AuditActor;
  /** Formato `entidade.verbo`, ex.: `member.removed`. */
  action: string;
  entityType?: string;
  entityId?: string;
  /** Somente o necessário; nunca tokens, senhas ou dados pessoais além de ids. */
  metadata?: Record<string, unknown>;
  requestId?: string;
}

/**
 * Grava um evento de auditoria na transação recebida: se a operação falhar, o
 * registro é desfeito junto. A tabela é somente inserção para os papéis de
 * execução, e o RLS exige que o ator 'user' seja o usuário da transação.
 */
export async function recordAudit(tx: Tx, e: AuditEvent): Promise<void> {
  const actorId = e.actor.type === 'user' ? e.actor.id : null;
  await tx.execute(sql`
    insert into app.audit_log
      (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata, request_id)
    values
      (${e.organizationId}, ${e.actor.type}, ${actorId}, ${e.action}, ${e.entityType ?? null},
       ${e.entityId ?? null}, ${JSON.stringify(e.metadata ?? {})}::jsonb, ${e.requestId ?? null})`);
}
