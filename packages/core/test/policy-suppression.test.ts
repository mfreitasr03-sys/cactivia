import { describe, expect, it } from 'vitest';
import { parseSuppressionKeyring } from '@retorna/config';
import {
  coveringBlock,
  hmacEquals,
  normalizeSuppressionValue,
  suppressionHmac,
  suppressionHmacsAllVersions,
  SuppressionError,
  type SuppressionEntry,
} from '../src/policy';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ring = parseSuppressionKeyring(
  `v1:${Buffer.alloc(32, 1).toString('base64')},v2:${Buffer.alloc(32, 2).toString('base64')}`,
  'v2',
)!;

describe('suppression hmac (PR 2.7a)', () => {
  it('determinístico, 32 bytes, isolado por organização e por tipo', () => {
    const a1 = suppressionHmac(ring, ORG_A, 'phone', '+5511987654321', 'v2');
    const a2 = suppressionHmac(ring, ORG_A, 'phone', '+5511987654321', 'v2');
    expect(a1).toHaveLength(32);
    expect(hmacEquals(a1, a2)).toBe(true);
    const otherOrg = suppressionHmac(ring, ORG_B, 'phone', '+5511987654321', 'v2');
    expect(hmacEquals(a1, otherOrg)).toBe(false);
    const otherKind = suppressionHmac(ring, ORG_A, 'email', '+5511987654321', 'v2');
    expect(hmacEquals(a1, otherKind)).toBe(false);
    const otherVersion = suppressionHmac(ring, ORG_A, 'phone', '+5511987654321', 'v1');
    expect(hmacEquals(a1, otherVersion)).toBe(false);
  });

  it('todas as versões: entradas antigas continuam localizáveis', () => {
    const all = suppressionHmacsAllVersions(ring, ORG_A, 'email', 'ana@x.com');
    expect(all.map((c) => c.version).sort()).toEqual(['v1', 'v2']);
  });

  it('versão desconhecida falha fechada', () => {
    expect(() => suppressionHmac(ring, ORG_A, 'email', 'ana@x.com', 'v9')).toThrow(
      SuppressionError,
    );
  });
});

describe('normalizeSuppressionValue (PR 2.7a)', () => {
  it('e-mail: minúsculas e sem espaços; pontos e aliases preservados', () => {
    expect(normalizeSuppressionValue('email', '  Ana.Silva+tag@EMPRESA.com ')).toBe(
      'ana.silva+tag@empresa.com',
    );
    expect(() => normalizeSuppressionValue('email', 'sem-arroba')).toThrow(SuppressionError);
  });

  it('telefone: internacional canônico; formatos equivalentes convergem', () => {
    expect(normalizeSuppressionValue('phone', '+55 11 98765-4321')).toBe('+5511987654321');
    expect(normalizeSuppressionValue('phone', '005511987654321')).toBe('+5511987654321');
  });

  it('telefone sem código de país é RECUSADO (nada de país presumido)', () => {
    expect(() => normalizeSuppressionValue('phone', '11987654321')).toThrow(SuppressionError);
    expect(() => normalizeSuppressionValue('phone', '(11) 98765-4321')).toThrow(SuppressionError);
    expect(() => normalizeSuppressionValue('phone', '+5511abc')).toThrow(SuppressionError);
  });
});

describe('coveringBlock (PR 2.7a)', () => {
  const entry = (over: Partial<SuppressionEntry>): SuppressionEntry => ({
    id: 'e1',
    effect: 'block',
    channel: 'whatsapp',
    purpose: 'commercial_reactivation',
    reason: 'opt_out',
    keyVersion: 'v2',
    pendingReview: false,
    createdAt: '2026-12-07T00:00:00Z',
    ...over,
  });

  it('escopo exato, all e não cobertura', () => {
    const exact = entry({});
    expect(coveringBlock([exact], 'whatsapp', 'commercial_reactivation')?.id).toBe('e1');
    expect(coveringBlock([exact], 'phone', 'commercial_reactivation')).toBeNull();
    expect(coveringBlock([exact], 'whatsapp', 'service_followup')).toBeNull();
    const all = entry({ id: 'e2', channel: 'all', purpose: 'all' });
    expect(coveringBlock([all], 'phone', 'service_followup')?.id).toBe('e2');
    const release = entry({ id: 'e3', effect: 'release' });
    expect(coveringBlock([release], 'whatsapp', 'commercial_reactivation')).toBeNull();
  });
});
