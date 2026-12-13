import type { NextRequest } from 'next/server';
import { credentials, parseBody } from '../../../lib/auth/inputs';
import { handle, json, readJson } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';

/** Login com senha. Erro genérico: não revela se a conta existe ou está confirmada. */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const { email, password } = parseBody(credentials, await readJson(request));
    const retry = checkRateLimit('login', request, email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error?.status === 429) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
    if (error || !data.user) return json({ error: 'invalid_credentials' }, 401);
    return json({ status: 'signed_in' });
  });
}
