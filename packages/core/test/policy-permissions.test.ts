import { describe, expect, it } from 'vitest';
import { attestationCoversRow } from '../src/policy';

describe('attestationCoversRow (§10.2 row_scope)', () => {
  it('all cobre qualquer linha', () => {
    expect(attestationCoversRow({ type: 'all' }, 1)).toBe(true);
    expect(attestationCoversRow({ type: 'all' }, 9999)).toBe(true);
  });

  it('rows cobre só a faixa, inclusive nas bordas', () => {
    const scope = { type: 'rows', from: 3, to: 5 };
    expect(attestationCoversRow(scope, 2)).toBe(false);
    expect(attestationCoversRow(scope, 3)).toBe(true);
    expect(attestationCoversRow(scope, 5)).toBe(true);
    expect(attestationCoversRow(scope, 6)).toBe(false);
  });

  it('escopo malformado não cobre nada (fail-closed)', () => {
    expect(attestationCoversRow(null, 1)).toBe(false);
    expect(attestationCoversRow('all', 1)).toBe(false);
    expect(attestationCoversRow({ type: 'rows', from: '3', to: 5 }, 4)).toBe(false);
    expect(attestationCoversRow({ type: 'other' }, 1)).toBe(false);
  });
});
