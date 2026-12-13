import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkRateLimit, clientIp, resetRateLimitForTests } from '../lib/rate-limit';
import { assertUuidParams, HttpError, isUuid } from '../lib/http';

const req = (headers: Record<string, string> = {}) =>
  new NextRequest('http://127.0.0.1:3000/auth/login', { method: 'POST', headers });

beforeEach(() => resetRateLimitForTests());

describe('rate limit de autenticação', () => {
  it('IP vem do cabeçalho da plataforma; primeiro x-forwarded-for é forjável', () => {
    // x-real-ip (definido/sobrescrito pelo proxy) vence a cadeia declarada.
    expect(
      clientIp(req({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '1.2.3.4, 10.0.0.1' })),
    ).toBe('203.0.113.9');
    // Sem x-real-ip, vale o último da cadeia (par que o proxy enxergou),
    // nunca o primeiro, que o cliente declara.
    expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }))).toBe('203.0.113.9');
    expect(clientIp(req())).toBe('desconhecido');
  });

  it('baldes separados: variar o e-mail não fura o IP; variar o IP não fura o e-mail', () => {
    const now = 1_000_000;
    // Balde de e-mail: 10 tentativas contra o mesmo e-mail, IPs variados.
    for (let i = 0; i < 10; i++)
      expect(
        checkRateLimit('login', req({ 'x-real-ip': `1.1.1.${i}` }), 'a@x.test', now),
      ).toBeNull();
    expect(
      checkRateLimit('login', req({ 'x-real-ip': '9.9.9.9' }), 'a@x.test', now),
    ).toBeGreaterThan(0);
    // Outro e-mail de IP limpo segue livre.
    expect(checkRateLimit('login', req({ 'x-real-ip': '9.9.9.9' }), 'b@x.test', now)).toBeNull();
    // Balde de IP: rajada contra muitos e-mails do mesmo IP estoura
    // (limite de IP = 5x o de e-mail, para IP compartilhado legítimo).
    resetRateLimitForTests();
    for (let i = 0; i < 50; i++)
      expect(
        checkRateLimit('login', req({ 'x-real-ip': '5.5.5.5' }), `u${i}@x.test`, now),
      ).toBeNull();
    expect(
      checkRateLimit('login', req({ 'x-real-ip': '5.5.5.5' }), 'novo@x.test', now),
    ).toBeGreaterThan(0);
    // Janela vencida libera de novo.
    expect(
      checkRateLimit('login', req({ 'x-real-ip': '5.5.5.5' }), 'novo@x.test', now + 16 * 60_000),
    ).toBeNull();
  });

  it('confirm sem e-mail: só balde de IP, no limite cheio', () => {
    const now = 2_000_000;
    for (let i = 0; i < 20; i++)
      expect(checkRateLimit('confirm', req({ 'x-real-ip': '7.7.7.7' }), '', now)).toBeNull();
    expect(checkRateLimit('confirm', req({ 'x-real-ip': '7.7.7.7' }), '', now)).toBeGreaterThan(0);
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
