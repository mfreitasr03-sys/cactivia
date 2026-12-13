import { NextRequest } from 'next/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { MembershipError } from '@retorna/db';
import { TenancyError } from '@retorna/core/tenancy';
import { AuthError } from '../lib/auth/errors';
import { assertSameOrigin, HttpError, readJson, safeNextPath, toErrorResponse } from '../lib/http';
import { hardenCookieOptions } from '../lib/supabase/cookies';
import { useTestEnv } from './setup-env';

beforeAll(() => useTestEnv());

const req = (method: string, origin?: string) =>
  new NextRequest('http://127.0.0.1:3000/api/x', {
    method,
    headers: origin ? { origin } : {},
  });

describe('Origin (CSRF)', () => {
  const base = 'http://127.0.0.1:3000';
  it('GET não exige Origin', () => expect(() => assertSameOrigin(req('GET'), base)).not.toThrow());
  it.each(['POST', 'PATCH', 'DELETE'])('%s exige Origin igual', (m) => {
    expect(() => assertSameOrigin(req(m, base), base)).not.toThrow();
    expect(() => assertSameOrigin(req(m), base)).toThrow(HttpError);
    expect(() => assertSameOrigin(req(m, 'https://evil.test'), base)).toThrow(HttpError);
  });
});

describe('redirecionamento seguro', () => {
  it.each([
    [null, '/'],
    ['/painel', '/painel'],
    ['https://evil.test', '/'],
    ['//evil.test', '/'],
    ['/\\evil.test', '/'],
    ['painel', '/'],
    ['/\t/evil.test', '/'],
    ['/\n/evil.test', '/'],
    ['/\r/evil.test', '/'],
    ['/painel com espaco', '/'],
  ])('%s → %s', (input, out) => expect(safeNextPath(input)).toBe(out));
});

describe('mapeamento de erros', () => {
  it.each([
    [new AuthError('unauthenticated'), 401, 'unauthenticated'],
    [new AuthError('email_not_confirmed'), 403, 'email_not_confirmed'],
    [new AuthError('mfa_required'), 403, 'mfa_required'],
    [new MembershipError(), 404, 'not_found'],
    [new TenancyError('forbidden'), 403, 'forbidden'],
    [new TenancyError('last_owner'), 409, 'last_owner'],
    [new TenancyError('concurrent_modification'), 409, 'concurrent_modification'],
    [new TenancyError('invalid_input'), 400, 'invalid_input'],
    [new Error('detalhe interno sensível'), 500, 'internal_error'],
  ])('%s', async (err, status, codeOut) => {
    const res = toErrorResponse(err);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.error).toBe(codeOut);
    expect(JSON.stringify(body)).not.toContain('sensível');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('cookies de sessão', () => {
  it('sempre httpOnly, SameSite=Lax e path /; Secure só sob https', () => {
    const weak = {
      httpOnly: false,
      sameSite: 'none' as const,
      secure: false,
      path: '/x',
      maxAge: 10,
    };
    expect(hardenCookieOptions(weak, 'http://127.0.0.1:3000')).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      path: '/',
      maxAge: 10,
    });
    expect(hardenCookieOptions(weak, 'https://app.retorna.com').secure).toBe(true);
  });
});

describe('readJson (teto e Content-Type, auditoria M5)', () => {
  const jsonReq = (body: string, type = 'application/json') =>
    new NextRequest('http://127.0.0.1:3000/api/x', {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    });
  it('aceita JSON dentro do teto, com charset', async () => {
    await expect(readJson(jsonReq('{"a":1}', 'application/json; charset=utf-8'))).resolves.toEqual({
      a: 1,
    });
  });
  it('recusa Content-Type não JSON com 415', async () => {
    await expect(readJson(jsonReq('{"a":1}', 'text/plain'))).rejects.toMatchObject({ status: 415 });
  });
  it('recusa corpo acima do teto com 413 mesmo sem Content-Length confiável', async () => {
    const big = JSON.stringify({ a: 'x'.repeat(5000) });
    await expect(readJson(jsonReq(big), 1024)).rejects.toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
  });
});
