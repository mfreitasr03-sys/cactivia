import { describe, expect, it } from 'vitest';
import {
  normalizeAmount,
  normalizeCnpj,
  normalizeCompanyName,
  normalizeCurrency,
  normalizeDate,
  normalizeEmail,
  normalizePhone,
  normalizeText,
} from '../../src/ingestion';

const TZ = 'America/Sao_Paulo';
// Mesmas regras dos CHECKs do banco (PR 2.2).
const DB_EMAIL = /^[^@\s]+@[^@\s]+$/;
const DB_PHONE = /^\+[1-9][0-9]{7,14}$/;

describe('e-mail', () => {
  it.each([
    ['  Ana.Souza@Exemplo.TEST ', 'ana.souza@exemplo.test'],
    ['joao+crm@sub.exemplo.com.br', 'joao+crm@sub.exemplo.com.br'],
  ])('%s', (input, out) => {
    const r = normalizeEmail(input);
    expect(r).toEqual({ ok: true, value: out });
    if (r.ok) {
      expect(r.value).toMatch(DB_EMAIL);
      expect(r.value).toBe(r.value.toLowerCase());
      expect(normalizeEmail(r.value)).toEqual(r); // idempotente
    }
  });
  it.each(['ana', 'ana@', '@x.com', 'a b@x.com', 'ana@exemplo'])('inválido: %s', (v) => {
    expect(normalizeEmail(v).ok).toBe(false);
  });
});

describe('telefone (D7)', () => {
  it.each([
    ['(11) 98765-4321', '+5511987654321', true],
    ['11 3456-7890', '+551134567890', true],
    ['+55 21 99876-5432', '+5521998765432', false],
    ['0044 20 7946 0958', '+442079460958', false],
  ])('%s → %s (DDI suposto: %s)', (input, out, assumed) => {
    const r = normalizePhone(input);
    expect(r).toEqual({ ok: true, value: out, assumedCountry: assumed });
    if (r.ok) {
      expect(r.value).toMatch(DB_PHONE);
      expect(normalizePhone(r.value)).toEqual({ ok: true, value: out, assumedCountry: false });
    }
  });
  it.each(['123', '0000-0000', 'abc', '+55 11 1234'])('inválido: %s', (v) => {
    expect(normalizePhone(v).ok).toBe(false);
  });
});

describe('datas (A4, D7)', () => {
  it.each([
    ['10/03/2026', 'dmy', '2026-03-10T03:00:00.000Z', true],
    ['10/03/2026 14:30', 'dmy', '2026-03-10T17:30:00.000Z', true],
    ['10-03-2026 14:30:15', 'dmy', '2026-03-10T17:30:15.000Z', true],
    ['03/10/2026', 'mdy', '2026-03-10T03:00:00.000Z', true],
    ['2026/03/10', 'ymd', '2026-03-10T03:00:00.000Z', true],
    ['2026-03-10', 'dmy', '2026-03-10T03:00:00.000Z', true],
    ['2026-03-10T14:30:00Z', 'dmy', '2026-03-10T14:30:00.000Z', false],
    ['2026-03-10T14:30:00-05:00', 'dmy', '2026-03-10T19:30:00.000Z', false],
    ['2026-03-10 14:30:00.250+0100', 'dmy', '2026-03-10T13:30:00.250Z', false],
  ] as const)('%s (%s)', (input, fmt, out, assumed) => {
    expect(normalizeDate(input, fmt, TZ)).toEqual({
      ok: true,
      value: out,
      assumedTimezone: assumed,
    });
  });
  it.each([
    ['31/02/2026', 'dmy'],
    ['10/03/26', 'dmy'],
    ['45000', 'dmy'],
    ['13/25/2026', 'mdy'],
    ['2026-13-01', 'dmy'],
    ['10/03/2026 25:00', 'dmy'],
    ['ontem', 'dmy'],
  ] as const)('recusada, nunca adivinhada: %s (%s)', (input, fmt) => {
    expect(normalizeDate(input, fmt, TZ).ok).toBe(false);
  });
  it('fuso da organização é aplicado (outro fuso, outro instante)', () => {
    expect(normalizeDate('10/03/2026 12:00', 'dmy', 'Europe/Lisbon')).toEqual({
      ok: true,
      value: '2026-03-10T12:00:00.000Z',
      assumedTimezone: true,
    });
  });
});

describe('valores e moeda (A5, C3)', () => {
  it.each([
    ['R$ 1.234,56', 'comma', '1234.56', 'BRL'],
    ['1234,5', 'comma', '1234.50', null],
    ['1.234', 'comma', '1234.00', null],
    ['1.234.567,89', 'comma', '1234567.89', null],
    ['1,234.56', 'dot', '1234.56', null],
    ['US$ 99.9', 'dot', '99.90', 'USD'],
    ['0', 'comma', '0.00', null],
  ] as const)('%s (%s)', (input, style, value, cur) => {
    expect(normalizeAmount(input, style)).toEqual({ ok: true, value, currencyFromSymbol: cur });
  });
  it.each([
    ['12.34', 'comma'],
    ['1.234,567', 'comma'],
    ['-10', 'comma'],
    ['1,23,4', 'dot'],
    ['abc', 'comma'],
  ] as const)('ambíguo ou inválido → erro: %s (%s)', (input, style) => {
    expect(normalizeAmount(input, style).ok).toBe(false);
  });
  it('acima de numeric(14,2) → erro', () => {
    expect(normalizeAmount('1.000.000.000.000,00', 'comma')).toEqual({
      ok: false,
      code: 'amount_out_of_range',
    });
  });
  it('moeda', () => {
    expect(normalizeCurrency(' brl ')).toEqual({ ok: true, value: 'BRL' });
    expect(normalizeCurrency('R$')).toEqual({ ok: true, value: 'BRL' });
    expect(normalizeCurrency('reais').ok).toBe(false);
  });
});

describe('CNPJ, texto e nome de empresa', () => {
  it('CNPJ com dígitos verificadores', () => {
    expect(normalizeCnpj('11.222.333/0001-81')).toEqual({ ok: true, value: '11222333000181' });
    expect(normalizeCnpj('11.222.333/0001-82').ok).toBe(false);
    expect(normalizeCnpj('00000000000000').ok).toBe(false);
    expect(normalizeCnpj('123.456.789-09').ok).toBe(false); // CPF não é aceito
  });
  it('nome de empresa: sem acentos, minúsculas, pontuação e espaços colapsados; sufixo mantido (A11)', () => {
    expect(normalizeCompanyName('  Comércio  São João LTDA. ')).toBe('comercio sao joao ltda');
    expect(normalizeCompanyName(normalizeCompanyName('Comércio São João'))).toBe(
      'comercio sao joao',
    );
  });
  it('texto: espaços colapsados; multilinha preserva quebras; limite de 10 mil caracteres', () => {
    expect(normalizeText('  a   b ')).toEqual({ ok: true, value: 'a b' });
    expect(normalizeText(' l1 \r\n  l2 ', true)).toEqual({ ok: true, value: 'l1\nl2' });
    expect(normalizeText('   ')).toEqual({ ok: true, value: null });
    expect(normalizeText('x'.repeat(10_001))).toEqual({ ok: false, code: 'field_too_long' });
  });
});
