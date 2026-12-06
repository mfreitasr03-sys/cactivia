export type ApiResult<T> =
  { ok: true; status: number; data: T } | { ok: false; status: number; error: string };

/**
 * Chamada às rotas de API existentes. Os cookies de sessão (httpOnly) e o Origin
 * vão automaticamente. Sem cache. 401 leva a /entrar com retorno à página atual.
 */
export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; redirectOn401?: boolean } = {},
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    return { ok: false, status: 0, error: 'network_error' };
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.ok) return { ok: true, status: res.status, data };
  if (res.status === 401 && init.redirectOn401 !== false) {
    window.location.assign(`/entrar?next=${encodeURIComponent(window.location.pathname)}`);
  }
  return { ok: false, status: res.status, error: data.error ?? 'internal_error' };
}
