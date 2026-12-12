import { describe, expect, it } from 'vitest';
import {
  contactInitials,
  DIRECTION_LABELS,
  friendlyDate,
  labelOrRaw,
  LEGAL_BASIS_LABELS,
  maskChannelValue,
  maskEmail,
  maskPhone,
  normalizeSearchParam,
  PERMISSION_SOURCE_LABELS,
  PURPOSE_LABELS,
  summarizePermission,
  tailDisplayState,
  TIMELINE_TYPE_LABELS,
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

describe('contacts-ui: apresentação modelo conversa (F2)', () => {
  it('iniciais do avatar: primeiro e último nome; sem nome, null', () => {
    expect(contactInitials('Ana Silva')).toBe('AS');
    expect(contactInitials('ana maria de souza')).toBe('AS');
    expect(contactInitials('Gabi')).toBe('G');
    expect(contactInitials('  ')).toBeNull();
    expect(contactInitials(null)).toBeNull();
  });

  it('data amigável: hoje é hora, ontem, mesmo ano dd/mm, outro ano com ano', () => {
    const now = new Date(2026, 11, 12, 15, 30);
    const iso = (d: Date) => d.toISOString();
    expect(friendlyDate(iso(new Date(2026, 11, 12, 9, 5)), now)).toBe('09:05');
    expect(friendlyDate(iso(new Date(2026, 11, 11, 23, 59)), now)).toBe('ontem');
    expect(friendlyDate(iso(new Date(2026, 0, 5, 10, 0)), now)).toBe('05/01');
    expect(friendlyDate(iso(new Date(2025, 0, 5, 10, 0)), now)).toBe('05/01/2025');
    expect(friendlyDate(null, now)).toBe('—');
    expect(friendlyDate('não é data', now)).toBe('—');
  });

  it('parâmetro da URL: só string vale; repetido (array) vira ausente, sem erro', () => {
    expect(normalizeSearchParam('ana')).toBe('ana');
    expect(normalizeSearchParam('  ana  ')).toBe('ana');
    expect(normalizeSearchParam('')).toBeUndefined();
    expect(normalizeSearchParam('   ')).toBeUndefined();
    expect(normalizeSearchParam(undefined)).toBeUndefined();
    // ?q=a&q=b chega como string[] no searchParams do Next: nunca lança.
    expect(normalizeSearchParam(['a', 'b'])).toBeUndefined();
    expect(normalizeSearchParam([])).toBeUndefined();
  });

  it('traduções conhecidas; código desconhecido volta como veio', () => {
    expect(labelOrRaw(PURPOSE_LABELS, 'commercial_reactivation')).toBe('Reativação comercial');
    expect(labelOrRaw(PURPOSE_LABELS, 'service_followup')).toBe('Acompanhamento de serviço');
    expect(labelOrRaw(LEGAL_BASIS_LABELS, 'consent')).toBe('Consentimento');
    expect(labelOrRaw(PERMISSION_SOURCE_LABELS, 'csv_import')).toBe('Importação');
    expect(labelOrRaw(TIMELINE_TYPE_LABELS, 'stage_change')).toBe('Mudança de etapa');
    expect(labelOrRaw(DIRECTION_LABELS, 'outbound')).toBe('Enviada');
    expect(labelOrRaw(PURPOSE_LABELS, 'outra_finalidade')).toBe('outra_finalidade');
  });
});
