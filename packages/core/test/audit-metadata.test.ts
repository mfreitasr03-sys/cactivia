import { describe, expect, it } from 'vitest';
import {
  assertAuditMetadata,
  AuditMetadataError,
  erasurePurgedMetadata,
  PURGE_PRESERVED,
} from '../src/audit';

describe('allowlist de metadata de auditoria (Pacote B)', () => {
  it('aceita chaves permitidas da ação', () => {
    expect(() =>
      assertAuditMetadata('import.completed', { committed: 3, erasure_suppressed: 1 }),
    ).not.toThrow();
    expect(() => assertAuditMetadata('organization.created', {})).not.toThrow();
  });

  it('recusa chave fora da lista (canal de PII para o log)', () => {
    expect(() => assertAuditMetadata('import.created', { email: 'a@b.test' })).toThrow(
      AuditMetadataError,
    );
  });

  it('recusa ação desconhecida', () => {
    expect(() => assertAuditMetadata('import.inventado', {})).toThrow(AuditMetadataError);
  });

  it('aceita as ações da fase WhatsApp só com as chaves declaradas', () => {
    expect(() =>
      assertAuditMetadata('whatsapp_approach.started', { listId: 'l', contactId: 'c' }),
    ).not.toThrow();
    expect(() =>
      assertAuditMetadata('whatsapp_message.attempted', {
        cadenceStep: 1,
        provider: 'fake',
        eligibilityResult: 'eligible',
        eligibilityReason: null,
        rulesVersion: 'eligibility-v2',
      }),
    ).not.toThrow();
    expect(() =>
      assertAuditMetadata('whatsapp_message.received', { provider: 'zapi', signal: 'interested' }),
    ).not.toThrow();
    expect(() =>
      assertAuditMetadata('whatsapp_message.sent', { cadenceStep: 1, phone: '+5500' }),
    ).toThrow(AuditMetadataError);
  });

  it('construtor de import.erasure_purged mantém a forma V4 e a justificativa condicional', () => {
    // L-3 (SLOP-02.1): lista esperada literal, escrita no teste — se
    // PURGE_PRESERVED mudar no código, este teste quebra de propósito e
    // exige decisão consciente, em vez de acompanhar a constante.
    const expectedPreserved = [
      'import_jobs',
      'import_declarations',
      'permission_attestations',
      'audit_log',
      'canonicals',
      'idempotency_keys',
    ];
    expect([...PURGE_PRESERVED]).toEqual(expectedPreserved);
    const purged = erasurePurgedMetadata({
      filesDeleted: 2,
      rowsDeleted: 5,
      intentsCompleted: 1,
      intentsNotApplicable: 0,
      purgedAt: '2026-12-14T00:00:00.000Z',
    });
    expect(purged).toEqual({
      filesDeleted: 2,
      rowsDeleted: 5,
      intentsCompleted: 1,
      intentsNotApplicable: 0,
      purgedAt: '2026-12-14T00:00:00.000Z',
      preserved: expectedPreserved,
      justification:
        'expurgo por exclusão (D12 §5): job terminal com intenção pending; bytes eliminados',
    });
    expect(() => assertAuditMetadata('import.erasure_purged', purged)).not.toThrow();

    const nothing = erasurePurgedMetadata({
      filesDeleted: 0,
      rowsDeleted: 0,
      intentsCompleted: 0,
      intentsNotApplicable: 1,
      purgedAt: '2026-12-14T00:00:00.000Z',
    });
    expect(nothing.justification).toBe(
      'job sem partes nem staging no momento da execução (not_applicable): nada a eliminar; registros preservados',
    );
    expect(Object.keys(nothing)).toEqual(Object.keys(purged));
  });

  it('recusa metadata acima do teto de tamanho', () => {
    expect(() =>
      assertAuditMetadata('suppression.block_released', { justification: 'x'.repeat(9000) }),
    ).toThrow(AuditMetadataError);
  });
});
