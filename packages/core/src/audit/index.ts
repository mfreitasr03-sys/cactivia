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
 * Allowlist de chaves de metadata por ação (auditoria Pacote B). Espelho do
 * trigger `audit_log_metadata_guard` (migrations 0029/0030): chave fora da lista
 * ou ação desconhecida falha ANTES do INSERT — metadata livre era canal de
 * vazamento de PII para o log permanente. Ação nova exige entrada aqui e na
 * migration, na mesma PR.
 */
export const AUDIT_METADATA_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  'organization.created': [],
  'member.role_changed': ['from', 'to'],
  'member.removed': ['role'],
  'invitation.created': ['role', 'replacedPending'],
  'invitation.accepted': ['role'],
  'import.created': ['kind'],
  'import.finalized': ['byteSize', 'rowCount'],
  'import.canceled': [],
  'import.declared': ['declarationTextVersion'],
  'import.enqueued': ['messageId'],
  'import.enqueue_failed': ['reason'],
  'import.enqueue_inconsistent': ['reason'],
  'import.failed': ['failure_stage', 'failureStage', 'reason'],
  'import.completed': [
    'committed',
    'invalid',
    'conflict',
    'duplicate_in_file',
    'skipped',
    'erasure_suppressed',
  ],
  'import.data_purged': ['filesDeleted', 'rowsDeleted', 'retentionDays', 'purgedAt'],
  'import.erasure_purged': [
    'filesDeleted',
    'rowsDeleted',
    'intentsCompleted',
    'intentsNotApplicable',
    'purgedAt',
    'preserved',
    'justification',
  ],
  'suppression.block_created': ['channel', 'purpose', 'reason', 'keyVersion', 'origin'],
  'suppression.block_released': ['releasedEntryId', 'justification'],
  'permission.revoked': ['purpose', 'revocationSource'],
  'recovery_list.created': ['universe', 'purpose', 'channels'],
  'recovery_list.calculated': ['counts', 'calculationVersion'],
  'contact.exported': ['channelCount', 'permissionCount'],
  'contact.erased': [
    'reasonCode',
    'counts',
    'suppressionsEnsured',
    'requestRef',
    'requestedBy',
    'asyncRequestId',
  ],
  'whatsapp_approach.started': ['listId', 'contactId'],
  'whatsapp_message.blocked': ['block', 'eligibilityResult', 'eligibilityReason'],
  'whatsapp_message.attempted': [
    'cadenceStep',
    'provider',
    'eligibilityResult',
    'eligibilityReason',
    'rulesVersion',
  ],
  'whatsapp_message.sent': ['cadenceStep', 'provider'],
  'whatsapp_message.failed': ['cadenceStep', 'provider', 'failureReason'],
  'whatsapp_approach.handed_off': ['listId', 'contactId'],
  'whatsapp_message.received': ['provider', 'signal'],
  'diagnosis_plan.prepared': ['listId', 'candidateCount'],
  'diagnosis_plan.approved': ['listId', 'candidateCount'],
  'diagnosis_plan.rejected': ['listId', 'candidateCount'],
};

export class AuditMetadataError extends Error {
  constructor(action: string, key?: string) {
    super(
      key
        ? `audit: chave de metadata não permitida (${action}: ${key})`
        : `audit: ação sem allowlist de metadata (${action})`,
    );
    this.name = 'AuditMetadataError';
  }
}

export function assertAuditMetadata(action: string, metadata: Record<string, unknown>): void {
  const allowed = AUDIT_METADATA_ALLOWLIST[action];
  if (!allowed) throw new AuditMetadataError(action);
  for (const key of Object.keys(metadata)) {
    if (!allowed.includes(key)) throw new AuditMetadataError(action, key);
  }
  if (JSON.stringify(metadata).length > 8192) throw new AuditMetadataError(action, '<tamanho>');
}

/** Registros que F1 nunca apaga (a operação preserva por desenho). */
export const PURGE_PRESERVED = [
  'import_jobs',
  'import_declarations',
  'permission_attestations',
  'audit_log',
  'canonicals',
  'idempotency_keys',
] as const;

/**
 * Metadados V4 do evento `import.erasure_purged` (plano §8): mesma forma
 * no S1 síncrono, no S1 pós-fechamento assíncrono e no reconciliador —
 * construtor único aqui, onde já vive a allowlist do evento.
 */
export function erasurePurgedMetadata(input: {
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
 * Grava um evento de auditoria na transação recebida: se a operação falhar, o
 * registro é desfeito junto. A tabela é somente inserção para os papéis de
 * execução, e o RLS exige que o ator 'user' seja o usuário da transação.
 */
export async function recordAudit(tx: Tx, e: AuditEvent): Promise<void> {
  assertAuditMetadata(e.action, e.metadata ?? {});
  const actorId = e.actor.type === 'user' ? e.actor.id : null;
  await tx.execute(sql`
    insert into app.audit_log
      (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata, request_id)
    values
      (${e.organizationId}, ${e.actor.type}, ${actorId}, ${e.action}, ${e.entityType ?? null},
       ${e.entityId ?? null}, ${JSON.stringify(e.metadata ?? {})}::jsonb, ${e.requestId ?? null})`);
}
