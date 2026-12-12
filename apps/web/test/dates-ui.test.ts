import { describe, expect, it } from 'vitest';
import { formatDateTime, friendlyDate } from '../lib/dates-ui';

describe('dates-ui: fuso da organização', () => {
  it('formata no fuso dado, nunca no UTC do servidor (regressão 14:51 × 17:51)', () => {
    const iso = '2026-12-12T17:51:00.000Z';
    expect(formatDateTime(iso, 'America/Sao_Paulo')).toContain('14:51');
    expect(formatDateTime(iso, 'UTC')).toContain('17:51');
    // Sem fuso informado, o padrão é São Paulo — não o fuso do servidor.
    expect(formatDateTime(iso)).toContain('14:51');
    expect(formatDateTime(iso, 'Fuso/Invalido')).toContain('14:51');
    expect(formatDateTime(null, 'America/Sao_Paulo')).toBe('—');
    expect(formatDateTime('não é data', 'America/Sao_Paulo')).toBe('—');
  });

  it('data amigável compara dias no fuso da organização', () => {
    const now = new Date('2026-12-12T18:30:00.000Z'); // 15:30 em São Paulo
    // 02:30 UTC do dia 12 ainda é 23:30 do dia 11 em São Paulo: ontem.
    expect(friendlyDate('2026-12-12T02:30:00.000Z', now, 'America/Sao_Paulo')).toBe('ontem');
    expect(friendlyDate('2026-12-12T12:05:00.000Z', now, 'America/Sao_Paulo')).toBe('09:05');
    expect(friendlyDate('2026-01-05T13:00:00.000Z', now, 'America/Sao_Paulo')).toBe('05/01');
    expect(friendlyDate('2025-01-05T13:00:00.000Z', now, 'America/Sao_Paulo')).toBe('05/01/2025');
  });
});
