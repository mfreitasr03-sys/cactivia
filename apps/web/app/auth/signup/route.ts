import type { NextRequest } from 'next/server';
import { credentials, parseBody } from '../../../lib/auth/inputs';
import { handle, json, readJson } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';

/** Cadastro com senha. Exige confirmação por e-mail antes do primeiro login. */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, env }) => {
    const { email, password } = parseBody(credentials, await readJson(request));
    const retry = checkRateLimit('signup', request, email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${env.APP_BASE_URL}/auth/confirm` },
    });
    if (error?.code === 'weak_password') return json({ error: 'weak_password' }, 400);
    // Resposta igual para e-mail novo ou existente (sem enumeração de contas).
    return json({ status: 'confirmation_sent' }, 202);
  });
}
