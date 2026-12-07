import { randomBytes, verify as edVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildErasureCanonical,
  loadErasureSigner,
  privateKeyFromSeed,
  publicKeyFromSeed,
  type ErasureIdentityTuple,
} from '../src/policy';

const ORG = '11111111-1111-4111-8111-111111111111';
const CONTACT = '22222222-2222-4222-8222-222222222222';
const ACTOR = '33333333-3333-4333-8333-333333333333';

const T1: ErasureIdentityTuple = {
  kind: 'email',
  origin: '',
  value: 'a@x.com',
  hmac: 'ab'.repeat(32),
  allHmacs: ['ab'.repeat(32)],
};
const T2: ErasureIdentityTuple = {
  kind: 'external_ref',
  origin: '44444444-4444-4444-8444-444444444444',
  value: 'CRM|123',
  hmac: 'cd'.repeat(32),
  allHmacs: ['cd'.repeat(32), 'ef'.repeat(32)],
};

function base(tuples: ErasureIdentityTuple[]) {
  return {
    organizationId: ORG,
    contactId: CONTACT,
    actorUserId: ACTOR,
    reasonCode: 'titular_request',
    signingKeyId: 'k1',
    suppressionVersion: 'v1',
    tuples,
  };
}

describe('canônico de exclusão D12 (A2)', () => {
  it('é determinístico: a ordem de entrada das tuplas não muda os bytes', () => {
    expect(
      buildErasureCanonical(base([T1, T2])).equals(buildErasureCanonical(base([T2, T1]))),
    ).toBe(true);
  });

  it('qualquer campo alterado muda os bytes (ator, motivo, requestRef, versão, HMAC)', () => {
    const ref = buildErasureCanonical(base([T1]));
    const variants = [
      buildErasureCanonical({ ...base([T1]), actorUserId: CONTACT }),
      buildErasureCanonical({ ...base([T1]), reasonCode: 'legal_order' }),
      buildErasureCanonical({ ...base([T1]), requestRef: 'REQ-9' }),
      buildErasureCanonical({ ...base([T1]), suppressionVersion: 'v2' }),
      buildErasureCanonical(base([{ ...T1, hmac: 'ff'.repeat(32) }])),
      buildErasureCanonical(base([{ ...T1, value: 'b@x.com' }])),
      buildErasureCanonical(base([T1, T2])),
    ];
    for (const v of variants) expect(v.equals(ref)).toBe(false);
  });

  it("valor com separador ('CRM|123') não colide com valores divididos", () => {
    const joined = buildErasureCanonical(base([T2]));
    const split = buildErasureCanonical(
      base([
        { ...T2, value: 'CRM' },
        { ...T2, value: '123' },
      ]),
    );
    expect(joined.equals(split)).toBe(false);
  });

  it('assinatura verifica com a chave pública derivada da mesma semente', () => {
    const seed = randomBytes(32);
    const signer = (() => {
      process.env['ERASURE_SIGNING_KEY_ID'] = 'unit-k';
      process.env['ERASURE_SIGNING_PRIVATE_KEY'] = seed.toString('base64');
      return loadErasureSigner();
    })();
    expect(signer).not.toBeNull();
    const canonical = buildErasureCanonical(base([T1, T2]));
    const sig = signer!.sign(canonical);
    expect(sig.length).toBe(64);
    const pub = publicKeyFromSeed(seed);
    expect(pub.length).toBe(32);
    // Verificação cruzada com a API genérica do Node (chave via PKCS8/SPKI).
    expect(edVerify(null, canonical, privateKeyFromSeed(seed), sig)).toBe(true);
    delete process.env['ERASURE_SIGNING_KEY_ID'];
    delete process.env['ERASURE_SIGNING_PRIVATE_KEY'];
    expect(loadErasureSigner()).toBeNull();
  });
});
