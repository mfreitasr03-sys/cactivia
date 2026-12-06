/**
 * Convite pendente na aba (sessionStorage): sobrevive a navegações na mesma aba
 * (inclusive /auth/confirm → /), some ao fechar a aba. Nunca em localStorage,
 * cookie, query string ou log.
 */
export const INVITE_KEY = 'retorna.convite';
export const INVITE_TTL_MS = 30 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{32,200}$/;

export interface PendingInvite {
  o: string;
  t: string;
  expira: number;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function buildInviteLink(baseUrl: string, organizationId: string, token: string): string {
  const url = new URL('/convite', baseUrl);
  url.hash = new URLSearchParams({ o: organizationId, t: token }).toString();
  return url.toString();
}

export function parseInviteFragment(hash: string): { o: string; t: string } | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const o = p.get('o') ?? '';
  const t = p.get('t') ?? '';
  return UUID.test(o) && TOKEN.test(t) ? { o, t } : null;
}

export function savePendingInvite(
  store: Store,
  invite: { o: string; t: string },
  now = Date.now(),
) {
  store.setItem(INVITE_KEY, JSON.stringify({ ...invite, expira: now + INVITE_TTL_MS }));
}

/** Lê e valida; remove se inválido ou expirado. */
export function readPendingInvite(store: Store, now = Date.now()): PendingInvite | null {
  const raw = store.getItem(INVITE_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as PendingInvite;
    if (UUID.test(v.o) && TOKEN.test(v.t) && typeof v.expira === 'number' && v.expira > now)
      return v;
  } catch {
    // conteúdo inválido
  }
  store.removeItem(INVITE_KEY);
  return null;
}

export function clearPendingInvite(store: Store) {
  store.removeItem(INVITE_KEY);
}

/** Erros que encerram o convite (o token não serve mais). */
export const FINAL_INVITE_ERRORS = new Set([
  'invitation_invalid',
  'invitation_expired',
  'invitation_used',
  'invitation_revoked',
]);
