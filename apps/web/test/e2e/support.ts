// Apoio ao teste de ponta a ponta: cliente HTTP com jar de cookies e leitura do
// servidor de e-mail local do Supabase. Sem chave de serviço.

function required(name: string): string {
  const v = process.env[name];
  if (!v)
    throw new Error(`Variável ${name} ausente (teste e2e roda no workflow do Supabase local).`);
  return v;
}
export const BASE = required('E2E_BASE_URL');
const MAIL = required('E2E_MAIL_URL');

export interface SetCookie {
  name: string;
  value: string;
  attrs: string;
}

export function parseSetCookies(res: Response): SetCookie[] {
  return res.headers.getSetCookie().map((raw) => {
    const [pair = '', ...rest] = raw.split(';');
    const i = pair.indexOf('=');
    return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1), attrs: rest.join(';') };
  });
}

/** Navegador mínimo: guarda cookies recebidos e envia Origin em alterações. */
export class Browser {
  cookies = new Map<string, string>();
  last: SetCookie[] = [];

  async fetch(path: string, init: RequestInit = {}) {
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    if (method !== 'GET') headers.set('origin', BASE);
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(`${BASE}${path}`, { ...init, method, headers, redirect: 'manual' });
    this.last = parseSetCookies(res);
    for (const c of this.last) {
      if (/max-age=0/i.test(c.attrs) || c.value === '') this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
    return res;
  }

  /** Confirma link de e-mail pelo intersticial: POST de formulário, como o botão. */
  confirm(hash: string, type: 'signup' | 'magiclink', next?: string) {
    const body = new URLSearchParams({
      token_hash: hash,
      type: 'email',
      flow: type,
      ...(next ? { next } : {}),
    });
    return this.fetch('/auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  post(path: string, body: unknown, method = 'POST') {
    return this.fetch(path, { method, body: JSON.stringify(body) });
  }

  clone() {
    const b = new Browser();
    b.cookies = new Map(this.cookies);
    return b;
  }
}

/** Espera o e-mail mais recente para `to` e devolve o token_hash do link. */
export async function tokenHashFromEmail(
  to: string,
  after = 0,
  timeoutMs = 20_000,
): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const text = await latestBody(to, after);
    const m = text?.match(/token_hash=([A-Za-z0-9_-]+)/);
    if (m) return m[1]!;
    if (Date.now() > until) throw new Error(`E-mail para ${to} não chegou`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function latestBody(to: string, after: number): Promise<string | null> {
  // Mailpit
  const s = await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
  if (s.ok) {
    const data = (await s.json()) as { messages?: { ID: string; Created: string }[] };
    const msg = (data.messages ?? [])
      .filter((m) => new Date(m.Created).getTime() >= after)
      .sort((a, b) => b.Created.localeCompare(a.Created))[0];
    if (!msg) return null;
    const full = (await (await fetch(`${MAIL}/api/v1/message/${msg.ID}`)).json()) as {
      HTML?: string;
      Text?: string;
    };
    return `${full.HTML ?? ''}\n${full.Text ?? ''}`;
  }
  // Inbucket
  const box = to.split('@')[0]!;
  const list = await fetch(`${MAIL}/api/v1/mailbox/${box}`);
  if (!list.ok) return null;
  const items = ((await list.json()) as { id: string; date: string }[]).filter(
    (m) => new Date(m.date).getTime() >= after,
  );
  const last = items.sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!last) return null;
  const full = (await (await fetch(`${MAIL}/api/v1/mailbox/${box}/${last.id}`)).json()) as {
    body?: { html?: string; text?: string };
  };
  return `${full.body?.html ?? ''}\n${full.body?.text ?? ''}`;
}

// --- Cookie de sessão do @supabase/ssr ("base64-" + base64url(JSON), em pedaços .0, .1, ...)

const AUTH = /^sb-.+-auth-token(\.\d+)?$/;

export function readSession(b: Browser): {
  access_token: string;
  refresh_token: string;
  expires_at: number;
} {
  const parts = [...b.cookies]
    .filter(([k]) => AUTH.test(k))
    .sort(([a], [c]) => a.localeCompare(c, undefined, { numeric: true }))
    .map(([, v]) => decodeURIComponent(v));
  const raw = parts.join('');
  const json = raw.startsWith('base64-')
    ? Buffer.from(raw.slice(7), 'base64url').toString('utf8')
    : raw;
  return JSON.parse(json);
}

export function writeSession(b: Browser, session: object) {
  const names = [...b.cookies.keys()].filter((k) => AUTH.test(k));
  const base = names[0]!.replace(/\.\d+$/, '');
  for (const n of names) b.cookies.delete(n);
  b.cookies.set(base, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
}

export function authCookies(list: SetCookie[]) {
  return list.filter((c) => AUTH.test(c.name));
}
