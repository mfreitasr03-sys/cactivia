import { describe, expect, it } from 'vitest';
import {
  maskChannelValue,
  maskEmail,
  maskPhone,
  summarizePermission,
  tailDisplayState,
} from '../lib/contacts-ui';

describe('contacts-ui: mascaramento', () => {
  it('e-mail mantém só a inicial e o domínio', () => {
    expect(maskEmail('ana.silva@empresa.com.br')).toBe('a•••@empresa.com.br');
    expect(maskEmail('a@x.com')).toBe('a•••@x.com');
    expect(maskEmail('invalido')).toBe('•••');
  });

  it('telefone mantém só os 4 últimos dígitos', () => {
    expect(maskPhone('+5511987654321')).toBe('••• 4321');
    expect(maskPhone('123')).toBe('•••');
    expect(maskChannelValue('whatsapp', '+5511987654321')).toBe('••• 4321');
    expect(maskChannelValue('email', 'ana@x.com')).toBe('a•••@x.com');
  });
});

describe('contacts-ui: derivação dos estados de permissão', () => {
  const now = new Date('2026-12-07T00:00:00Z');

  it('cauda: vigente, revogada e expirada', () => {
    expect(tailDisplayState({ status: 'granted', expiresAt: null }, now)).toBe('granted');
    expect(tailDisplayState({ status: 'granted', expiresAt: '2027-01-01T00:00:00Z' }, now)).toBe(
      'granted',
    );
    expect(tailDisplayState({ status: 'granted', expiresAt: '2026-01-01T00:00:00Z' }, now)).toBe(
      'expired',
    );
    expect(tailDisplayState({ status: 'revoked', expiresAt: null }, now)).toBe('revoked');
    // Revogação vence expiração: o estado real da cauda é revogada.
    expect(tailDisplayState({ status: 'revoked', expiresAt: '2026-01-01T00:00:00Z' }, now)).toBe(
      'revoked',
    );
  });

  it('resumo: sem canal ≠ sem evidência ≠ revogada', () => {
    expect(summarizePermission(0, [], now)).toBe('no_channel');
    expect(summarizePermission(2, [], now)).toBe('no_evidence');
    expect(summarizePermission(1, [{ status: 'revoked', expiresAt: null }], now)).toBe('revoked');
    expect(
      summarizePermission(1, [{ status: 'granted', expiresAt: '2020-01-01T00:00:00Z' }], now),
    ).toBe('expired');
    // Uma vigente em qualquer canal vence o resumo.
    expect(
      summarizePermission(
        2,
        [
          { status: 'revoked', expiresAt: null },
          { status: 'granted', expiresAt: null },
        ],
        now,
      ),
    ).toBe('granted');
  });
});
