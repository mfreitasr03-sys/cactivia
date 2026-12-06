import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { authCookies, Browser, readSession, tokenHashFromEmail, writeSession } from './support';

/**
 * Fluxo real: servidor Next (next start) + Supabase local (Auth e e-mail).
 * O e-mail do owner precisa estar em ORG_CREATION_ALLOWED_EMAILS do servidor.
 */
const OWNER = process.env.E2E_OWNER_EMAIL!;
const PASSWORD = 'senha-e2e-segura-123';

async function signUpAndConfirm(email: string): Promise<Browser> {
  const b = new Browser();
  const t0 = Date.now() - 1000;
  expect((await b.post('/auth/signup', { email, password: PASSWORD })).status).toBe(202);
  // Antes de confirmar, o login é recusado.
  expect((await new Browser().post('/auth/login', { email, password: PASSWORD })).status).toBe(401);
  const hash = await tokenHashFromEmail(email, t0);
  const res = await b.fetch(`/auth/confirm?token_hash=${hash}&type=email&next=/api/me`);
  expect(res.status).toBe(303);
  expect(res.headers.get('location')).toMatch(/\/api\/me$/);
  return b;
}

describe('autenticação real (Supabase local)', () => {
  const memberEmail = `membro-${randomUUID()}@retorna.test`;
  let owner: Browser;
  let member: Browser;
  let org: string;

  it('cadastro → confirmação por e-mail grava cookies endurecidos', async () => {
    expect(OWNER).toBeTruthy();
    owner = await signUpAndConfirm(OWNER);
    const set = authCookies(owner.last);
    expect(set.length).toBeGreaterThan(0);
    for (const c of set) {
      expect(c.attrs).toMatch(/HttpOnly/i);
      expect(c.attrs).toMatch(/SameSite=lax/i);
      expect(c.attrs).toMatch(/Path=\//i);
      expect(c.attrs).not.toMatch(/Secure/i); // http local; https em produção
    }
    const me = await owner.fetch('/api/me');
    expect(me.status).toBe(200);
    expect(me.headers.get('cache-control')).toBe('private, no-store');
    expect((await me.json()).user.email).toBe(OWNER);
  });

  it('login com senha após confirmação', async () => {
    const b = new Browser();
    expect((await b.post('/auth/login', { email: OWNER, password: PASSWORD })).status).toBe(200);
    expect(authCookies(b.last).length).toBeGreaterThan(0);
    expect((await b.fetch('/api/me')).status).toBe(200);
  });

  it('cria organização, convida, aceita; e-mail diferente é recusado', async () => {
    const created = await owner.post('/api/organizations', {
      name: 'E2E',
      timezone: 'America/Sao_Paulo',
    });
    expect(created.status).toBe(201);
    org = (await created.json()).organizationId;

    const inv = await owner.post(`/api/organizations/${org}/invitations`, {
      email: memberEmail,
      role: 'viewer',
    });
    expect(inv.status).toBe(201);
    const { token } = await inv.json();

    const intruder = await signUpAndConfirm(`intruso-${randomUUID()}@retorna.test`);
    const denied = await intruder.post('/api/invitations/accept', { organizationId: org, token });
    expect(denied.status).toBe(409);
    expect((await denied.json()).error).toBe('invitation_email_mismatch');

    member = await signUpAndConfirm(memberEmail);
    const ok = await member.post('/api/invitations/accept', { organizationId: org, token });
    expect(ok.status).toBe(200);
    expect((await ok.json()).role).toBe('viewer');

    const patch = await owner.post(
      `/api/organizations/${org}/members/${(await (await member.fetch('/api/me')).json()).user.id}`,
      { role: 'sales' },
      'PATCH',
    );
    expect(patch.status).toBe(200);
  });

  it('renovação: sessão expirada é renovada pelo proxy e os cookies novos são propagados', async () => {
    const before = readSession(owner);
    writeSession(owner, { ...before, expires_at: Math.floor(Date.now() / 1000) - 60 });
    const res = await owner.fetch('/api/me');
    expect(res.status).toBe(200);
    const renewed = authCookies(owner.last);
    expect(renewed.length).toBeGreaterThan(0);
    for (const c of renewed) expect(c.attrs).toMatch(/HttpOnly/i);
    const after = readSession(owner);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(after.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
    // Os cookies renovados continuam válidos numa alteração (getUser).
    const inv = await owner.post(`/api/organizations/${org}/invitations`, {
      email: `x-${randomUUID()}@retorna.test`,
      role: 'viewer',
    });
    expect(inv.status).toBe(201);
  });

  it('token adulterado → 401', async () => {
    const forged = owner.clone();
    const s = readSession(forged);
    const [h, p] = s.access_token.split('.');
    writeSession(forged, {
      ...s,
      access_token: `${h}.${p}.assinatura-falsa`,
      refresh_token: 'invalido',
    });
    expect((await forged.fetch('/api/me')).status).toBe(401);
  });

  it('logout limpa os cookies; os cookies antigos não autorizam alterações', async () => {
    const stolen = owner.clone();
    const out = await owner.post('/auth/logout', {});
    expect(out.status).toBe(200);
    expect(authCookies(owner.last).every((c) => /max-age=0/i.test(c.attrs) || c.value === '')).toBe(
      true,
    );
    expect([...owner.cookies.keys()].some((k) => /auth-token/.test(k))).toBe(false);
    const reuse = await stolen.post(`/api/organizations/${org}/invitations`, {
      email: `y-${randomUUID()}@retorna.test`,
      role: 'viewer',
    });
    expect(reuse.status).toBe(401);
  });

  it('magic link: entra pelo link do e-mail', async () => {
    const b = new Browser();
    const t0 = Date.now() - 1000;
    await new Promise((r) => setTimeout(r, 1500)); // intervalo mínimo entre e-mails
    expect((await b.post('/auth/magic-link', { email: memberEmail })).status).toBe(202);
    const hash = await tokenHashFromEmail(memberEmail, t0);
    expect((await b.fetch(`/auth/confirm?token_hash=${hash}&type=email`)).status).toBe(303);
    const me = await b.fetch('/api/me');
    expect(me.status).toBe(200);
    expect((await me.json()).organizations).toEqual([
      expect.objectContaining({ id: org, role: 'sales' }),
    ]);
  });
});
