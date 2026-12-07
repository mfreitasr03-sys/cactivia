import { describe, expect, it } from 'vitest';
import { parseSuppressionKeyring } from '@retorna/config';
import {
  normalizeSuppressionValue,
  suppressionHmac,
  suppressionHmacExternalRef,
} from '../src/policy';

const KEY = Buffer.alloc(32, 9).toString('base64');
const ring = parseSuppressionKeyring(`v1:${KEY}`, 'v1')!;
const ORG = '11111111-1111-4111-8111-111111111111';
const SRC_A = '22222222-2222-4222-8222-222222222222';
const SRC_B = '33333333-3333-4333-8333-333333333333';

describe('HMAC de referência externa (D12/B1)', () => {
  it('domínio próprio: difere do HMAC de e-mail/telefone do mesmo texto', () => {
    const ext = suppressionHmacExternalRef(ring, ORG, SRC_A, 'abc-123', 'v1');
    const email = suppressionHmac(ring, ORG, 'email', 'abc-123', 'v1');
    expect(ext.equals(email)).toBe(false);
    expect(ext.length).toBe(32);
  });

  it('origens diferentes não colidem para o mesmo external_id', () => {
    const a = suppressionHmacExternalRef(ring, ORG, SRC_A, 'same-id', 'v1');
    const b = suppressionHmacExternalRef(ring, ORG, SRC_B, 'same-id', 'v1');
    expect(a.equals(b)).toBe(false);
  });

  it("external_id contendo '|' é inequívoco: 'a|b' difere de 'a' e de 'b'", () => {
    const ab = suppressionHmacExternalRef(ring, ORG, SRC_A, 'a|b', 'v1');
    const a = suppressionHmacExternalRef(ring, ORG, SRC_A, 'a', 'v1');
    const b = suppressionHmacExternalRef(ring, ORG, SRC_A, 'b', 'v1');
    expect(ab.equals(a)).toBe(false);
    expect(ab.equals(b)).toBe(false);
  });

  it('comprimento é em bytes UTF-8: ids que diferem só em caractere multibyte diferem', () => {
    const x = suppressionHmacExternalRef(ring, ORG, SRC_A, 'é', 'v1'); // 2 bytes
    const y = suppressionHmacExternalRef(ring, ORG, SRC_A, 'e', 'v1'); // 1 byte
    expect(x.equals(y)).toBe(false);
    // E o mesmo id produz sempre o mesmo HMAC (determinístico).
    expect(suppressionHmacExternalRef(ring, ORG, SRC_A, 'é', 'v1').equals(x)).toBe(true);
  });

  it('normalização opaca: sem dobra de caixa nem transformação', () => {
    expect(normalizeSuppressionValue('external_ref', 'AbC| X ')).toBe('AbC| X ');
    expect(normalizeSuppressionValue('external_ref', 'ABC')).not.toBe(
      normalizeSuppressionValue('external_ref', 'abc'),
    );
  });

  it('suppressionHmac genérico recusa external_ref (domínio dedicado obrigatório)', () => {
    expect(() => suppressionHmac(ring, ORG, 'external_ref', 'x', 'v1')).toThrow();
  });
});
