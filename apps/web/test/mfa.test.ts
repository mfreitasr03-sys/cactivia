import { describe, expect, it, vi } from 'vitest';
import { enrollMfa, getMfaState, normalizeTotpCode, verifyMfa } from '../lib/auth/mfa';
import type { MfaError } from '../lib/auth/mfa';
import type { AuthClient } from '../lib/supabase/server';

function fakeClient(overrides: Record<string, unknown> = {}): AuthClient {
  const mfa = {
    getAuthenticatorAssuranceLevel: vi.fn(async () => ({
      data: { currentLevel: 'aal1', nextLevel: 'aal2' },
      error: null,
    })),
    listFactors: vi.fn(async () => ({
      data: {
        totp: [
          {
            id: 'f1',
            status: 'verified',
            friendly_name: 'CactivIA',
            created_at: '2026-12-13T00:00:00Z',
          },
        ],
      },
      error: null,
    })),
    enroll: vi.fn(async () => ({
      data: { id: 'f2', type: 'totp', totp: { qr_code: 'data:image/svg+xml,x', secret: 'ABC' } },
      error: null,
    })),
    unenroll: vi.fn(async () => ({ data: { id: 'f1' }, error: null })),
    challenge: vi.fn(async () => ({ data: { id: 'c1' }, error: null })),
    verify: vi.fn(async () => ({ data: {}, error: null })),
    ...overrides,
  };
  return { auth: { mfa } } as unknown as AuthClient;
}

describe('normalizeTotpCode', () => {
  it('aceita 6 dígitos com espaços e recusa o resto', () => {
    expect(normalizeTotpCode('123 456')).toBe('123456');
    expect(normalizeTotpCode('12345')).toBeNull();
    expect(normalizeTotpCode('abcdef')).toBeNull();
    expect(normalizeTotpCode(123456)).toBeNull();
  });
});

describe('getMfaState', () => {
  it('fator verificado com sessão aal1 exige step-up', async () => {
    const state = await getMfaState(fakeClient());
    expect(state.aal).toBe('aal1');
    expect(state.stepUpRequired).toBe(true);
    expect(state.factors).toHaveLength(1);
  });
});

describe('enrollMfa', () => {
  it('recusa quando já existe fator verificado', async () => {
    await expect(enrollMfa(fakeClient())).rejects.toMatchObject({
      code: 'already_enrolled',
    } satisfies Partial<MfaError>);
  });

  it('remove cadastro abandonado e inicia um novo', async () => {
    const unenroll = vi.fn(async () => ({ data: { id: 'old' }, error: null }));
    const client = fakeClient({
      listFactors: vi.fn(async () => ({
        data: { totp: [{ id: 'old', status: 'unverified', created_at: '2026-12-13T00:00:00Z' }] },
        error: null,
      })),
      unenroll,
    });
    const result = await enrollMfa(client);
    expect(unenroll).toHaveBeenCalledWith({ factorId: 'old' });
    expect(result.factorId).toBe('f2');
    expect(result.secret).toBe('ABC');
  });
});

describe('verifyMfa', () => {
  it('código errado vira invalid_code', async () => {
    const client = fakeClient({
      verify: vi.fn(async () => ({ data: null, error: { message: 'invalid' } })),
    });
    await expect(verifyMfa(client, 'f1', '000000')).rejects.toMatchObject({
      code: 'invalid_code',
    });
  });
});
