import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkRateLimit, clientIp, resetRateLimitForTests } from '../lib/rate-limit';
import { assertUuidParams, HttpError, isUuid } from '../lib/http';

const req = (headers: Record<string, string> = {}) =>
  new NextRequest('http://127.0.0.1:3000/auth/login', { method: 'POST', headers });

beforeEach(() => resetRateLimitForTests());

describe('rate limit de autenticação', () => {
  it('IP vem do primeiro x-forwarded-for; sem cabeçalho, balde desconhecido', () => {
    expect(clientIp(req({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }))).toBe('203.0.113.9');
    expect(clientIp(req())).toBe('desconhecido');
  });

  it('limite por IP+e-mail: outro e-mail ou outro IP não é bloqueado', () => {
    const now = 1_000_000;
    for (let i = 0; i < 10; i++)
      expect(
        checkRateLimit('login', req({ 'x-forwarded-for': '1.1.1.1' }), 'a@x.test', now),
      ).toBeNull();
    const retry = checkRateLimit('login', req({ 'x-forwarded-for': '1.1.1.1' }), 'a@x.test', now);
    expect(retry).toBeGreaterThan(0);
    expect(
      checkRateLimit('login', req({ 'x-forwarded-for': '1.1.1.1' }), 'b@x.test', now),
    ).toBeNull();
    expect(
      checkRateLimit('login', req({ 'x-forwarded-for': '2.2.2.2' }), 'a@x.test', now),
    ).toBeNull();
    // Janela vencida libera de novo.
    expect(
      checkRateLimit('login', req({ 'x-forwarded-for': '1.1.1.1' }), 'a@x.test', now + 16 * 60_000),
    ).toBeNull();
  });
});

describe('UUID na borda', () => {
  it('aceita UUID e recusa o resto com 404 not_found', () => {
    expect(isUuid('7b1d3c4e-1111-4abc-8def-0123456789ab')).toBe(true);
    for (const bad of ['nao-uuid', '', 42, null, undefined, '7b1d3c4e11114abc8def0123456789ab']) {
      expect(isUuid(bad)).toBe(false);
      try {
        assertUuidParams(bad);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(HttpError);
        expect((e as HttpError).status).toBe(404);
        expect((e as HttpError).code).toBe('not_found');
      }
    }
  });
});
