import { describe, expect, it } from 'vitest';
import {
  contactInitials,
  contactsHref,
  formatMoney,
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

  it('data amigável no fuso da organização: hoje é hora, ontem, dd/mm, ano', () => {
    const now = new Date('2026-12-12T18:30:00.000Z'); // 15:30 em São Paulo
    const tz = 'America/Sao_Paulo';
    expect(friendlyDate('2026-12-12T12:05:00.000Z', now, tz)).toBe('09:05');
    expect(friendlyDate('2026-12-12T02:59:00.000Z', now, tz)).toBe('ontem');
    expect(friendlyDate('2026-01-05T13:00:00.000Z', now, tz)).toBe('05/01');
    expect(friendlyDate('2025-01-05T13:00:00.000Z', now, tz)).toBe('05/01/2025');
    expect(friendlyDate(null, now, tz)).toBe('—');
    expect(friendlyDate('não é data', now, tz)).toBe('—');
  });

  it('chip "Todos" não carrega o filtro atual (regressão da demo)', () => {
    const base = '/o/org/contatos';
    expect(contactsHref(base, { universe: undefined, query: 'ana' })).toBe('/o/org/contatos?q=ana');
    expect(contactsHref(base, {})).toBe(base);
    expect(contactsHref(base, { universe: 'lead', query: 'ana' })).toBe(
      '/o/org/contatos?universe=lead&q=ana',
    );
    expect(contactsHref(base, { page: 2, universe: 'customer' })).toBe(
      '/o/org/contatos?page=2&universe=customer',
    );
    expect(contactsHref(base, { page: 1 })).toBe(base);
  });

  it('valor do negócio em pt-BR, sem código cru', () => {
    expect(formatMoney('12900.00', 'BRL')).toBe('R$\u00a012.900,00');
    expect(formatMoney('1490', 'BRL')).toBe('R$\u00a01.490,00');
    expect(formatMoney('10.5', null)).toBe('10,50');
    expect(formatMoney('abc', 'BRL')).toBe('abc BRL');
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
