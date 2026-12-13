import { describe, expect, it } from 'vitest';
import { assertAuditMetadata, AuditMetadataError } from '../src/audit';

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

  it('recusa metadata acima do teto de tamanho', () => {
    expect(() =>
      assertAuditMetadata('suppression.block_released', { justification: 'x'.repeat(9000) }),
    ).toThrow(AuditMetadataError);
  });
});
