import { describe, expect, it } from 'vitest';
import { ErasureSigningKeyError, parseErasureSigningKey } from '../src/erasure-signing';

const SEED = Buffer.alloc(32, 7).toString('base64');

describe('parseErasureSigningKey', () => {
  it('sem variáveis, retorna null (falha fechada a jusante)', () => {
    expect(parseErasureSigningKey(undefined, undefined)).toBeNull();
  });

  it('só uma das variáveis é erro de configuração', () => {
    expect(() => parseErasureSigningKey('k1', undefined)).toThrow(ErasureSigningKeyError);
    expect(() => parseErasureSigningKey(undefined, SEED)).toThrow(ErasureSigningKeyError);
  });

  it('semente deve ser base64 de exatamente 32 bytes', () => {
    expect(() => parseErasureSigningKey('k1', Buffer.alloc(16).toString('base64'))).toThrow(
      ErasureSigningKeyError,
    );
    const ok = parseErasureSigningKey('k1', SEED);
    expect(ok?.keyId).toBe('k1');
    expect(ok?.seed.length).toBe(32);
  });

  it('keyId fora do padrão é recusado', () => {
    expect(() => parseErasureSigningKey('k 1', SEED)).toThrow(ErasureSigningKeyError);
  });
});
