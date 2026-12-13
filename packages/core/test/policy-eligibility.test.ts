import { describe, expect, it } from 'vitest';
import { decideEligibility, readStableState, type PermissionTail } from '../src/policy';

const AT = new Date('2026-06-01T12:00:00Z');
const tail = (over: Partial<PermissionTail>): PermissionTail => ({
  id: 'perm-1',
  status: 'granted',
  capturedAt: '2026-01-01T00:00:00Z',
  expiresAt: null,
  ...over,
});
const base = {
  channelFound: true,
  channelValid: true,
  keyringOk: true,
  unverifiableBlockPossible: false,
  coveringSuppressionId: null,
  tails: [tail({})],
  at: AT,
};

describe('decideEligibility (PR 2.7b)', () => {
  it('precedência técnica: sem keyring → unknown, antes de tudo', () => {
    expect(decideEligibility({ ...base, keyringOk: false })).toEqual({
      result: 'unknown',
      reason: 'keyring_unavailable',
    });
    expect(
      decideEligibility({ ...base, keyringOk: false, coveringSuppressionId: 's1' }).reason,
    ).toBe('keyring_unavailable');
  });

  it('versão inverificável precede supressão e permissão', () => {
    expect(decideEligibility({ ...base, unverifiableBlockPossible: true })).toEqual({
      result: 'unknown',
      reason: 'key_version_unavailable',
    });
  });

  it('supressão aplicável bloqueia mesmo com permissão vigente', () => {
    expect(decideEligibility({ ...base, coveringSuppressionId: 'sup-9' })).toEqual({
      result: 'blocked',
      reason: 'suppressed',
      suppressionRef: 'sup-9',
    });
  });

  it('sem destino → ineligible/no_channel; sem cauda → no_evidence', () => {
    expect(decideEligibility({ ...base, channelFound: false, tails: [] })).toEqual({
      result: 'ineligible',
      reason: 'no_channel',
    });
    expect(decideEligibility({ ...base, tails: [] })).toEqual({
      result: 'ineligible',
      reason: 'no_evidence',
    });
  });

  it('revogada → blocked; expirada → ineligible; vigente → eligible', () => {
    expect(decideEligibility({ ...base, tails: [tail({ status: 'revoked' })] })).toEqual({
      result: 'blocked',
      reason: 'permission_revoked',
      permissionRef: 'perm-1',
    });
    expect(
      decideEligibility({ ...base, tails: [tail({ expiresAt: '2026-05-01T00:00:00Z' })] }),
    ).toEqual({ result: 'ineligible', reason: 'permission_expired', permissionRef: 'perm-1' });
    expect(decideEligibility({ ...base })).toEqual({
      result: 'eligible',
      reason: 'permission_granted',
      permissionRef: 'perm-1',
    });
  });

  it('fronteira temporal: expires_at == at é expirada; 1ms depois é vigente', () => {
    expect(
      decideEligibility({ ...base, tails: [tail({ expiresAt: AT.toISOString() })] }).reason,
    ).toBe('permission_expired');
    expect(
      decideEligibility({
        ...base,
        tails: [tail({ expiresAt: new Date(AT.getTime() + 1).toISOString() })],
      }).result,
    ).toBe('eligible');
  });

  it('canal inválido → ineligible/channel_invalid mesmo com permissão vigente (M13)', () => {
    expect(decideEligibility({ ...base, channelValid: false })).toEqual({
      result: 'ineligible',
      reason: 'channel_invalid',
    });
  });

  it('captured_at futuro → ineligible/permission_not_yet_valid (M13)', () => {
    expect(
      decideEligibility({ ...base, tails: [tail({ capturedAt: '2026-07-01T00:00:00Z' })] }),
    ).toEqual({
      result: 'ineligible',
      reason: 'permission_not_yet_valid',
      permissionRef: 'perm-1',
    });
    expect(
      decideEligibility({ ...base, tails: [tail({ capturedAt: AT.toISOString() })] }).result,
    ).toBe('eligible');
  });

  it('mais de uma cauda é inconsistência → unknown', () => {
    expect(decideEligibility({ ...base, tails: [tail({}), tail({ id: 'perm-2' })] })).toEqual({
      result: 'unknown',
      reason: 'inconsistent_data',
    });
  });
});

describe('readStableState (correção B1, PR #21)', () => {
  it('leitura estável de primeira: usa o estado lido', async () => {
    const fps = ['a', 'a'];
    const r = await readStableState(
      async () => 'estado-1',
      async () => fps.shift()!,
    );
    expect(r).toEqual({ stable: true, state: 'estado-1' });
  });

  it('primeira instável, segunda estável: usa a decisão da segunda', async () => {
    const fps = ['a', 'b', 'c', 'c'];
    let reads = 0;
    const r = await readStableState(
      async () => `estado-${++reads}`,
      async () => fps.shift()!,
    );
    expect(r).toEqual({ stable: true, state: 'estado-2' });
    expect(reads).toBe(2);
  });

  it('duas leituras instáveis: sem estado utilizável (unknown no chamador)', async () => {
    const fps = ['a', 'b', 'c', 'd'];
    let reads = 0;
    const r = await readStableState(
      async () => `estado-${++reads}`,
      async () => fps.shift()!,
    );
    expect(r).toEqual({ stable: false });
    expect(reads).toBe(2); // tentativas limitadas: nunca um loop infinito
  });
});
