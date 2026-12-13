import type { NextRequest } from 'next/server';
import { emailOnly, parseBody } from '../../../lib/auth/inputs';
import { handle, json, readJson } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';

/**
 * Envia magic link (e-mail do próprio Supabase Auth). Resposta sempre igual.
 * shouldCreateUser segue true porque o convite entra por link sem conta
 * prévia; o pré-sequestro (senha criada por terceiro antes da confirmação)
 * é fechado no /auth/confirm, que invalida a senha quando a confirmação
 * do e-mail acontece pelo link.
 */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, env }) => {
    const { email } = parseBody(emailOnly, await readJson(request));
    const retry = checkRateLimit('magic-link', request, email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    await supabase.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: true, emailRedirectTo: `${env.APP_BASE_URL}/auth/confirm` },
    });
    return json({ status: 'link_sent' }, 202);
  });
}
