import { describe, expect, it } from 'vitest';
import { parseSuppressionKeyring, SuppressionKeysError } from '../src/suppression-keys';

const k1 = Buffer.alloc(32, 1).toString('base64');
const k2 = Buffer.alloc(32, 2).toString('base64');

describe('parseSuppressionKeyring (PR 2.7a)', () => {
  it('ausente nos dois campos → null (serviço falha fechado, sem padrão)', () => {
    expect(parseSuppressionKeyring(undefined, undefined)).toBeNull();
  });

  it('válido: versões e atual', () => {
    const ring = parseSuppressionKeyring(`v1:${k1},v2:${k2}`, 'v2');
    expect(ring?.currentVersion).toBe('v2');
    expect(ring?.versions.get('v1')).toHaveLength(32);
    expect(ring?.versions.get('v2')).toHaveLength(32);
  });

  it('rejeita: só um dos campos, duplicada, tamanho errado, atual inexistente', () => {
    expect(() => parseSuppressionKeyring(`v1:${k1}`, undefined)).toThrow(SuppressionKeysError);
    expect(() => parseSuppressionKeyring(undefined, 'v1')).toThrow(SuppressionKeysError);
    expect(() => parseSuppressionKeyring(`v1:${k1},v1:${k2}`, 'v1')).toThrow(/duplicada/);
    expect(() =>
      parseSuppressionKeyring(`v1:${Buffer.alloc(16, 1).toString('base64')}`, 'v1'),
    ).toThrow(/32 bytes/);
    expect(() => parseSuppressionKeyring(`v1:${k1}`, 'v9')).toThrow(/ausente no mapa/);
    expect(() => parseSuppressionKeyring(`x1:${k1}`, 'x1')).toThrow(/inválida/);
  });

  it('erros nunca contêm o material da chave', () => {
    try {
      parseSuppressionKeyring(`v1:${k1},v1:${k2}`, 'v1');
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain(k1);
      expect((e as Error).message).not.toContain(k2);
    }
  });
});
