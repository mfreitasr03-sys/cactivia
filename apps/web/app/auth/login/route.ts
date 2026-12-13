import type { NextRequest } from 'next/server';
import { credentials, parseBody } from '../../../lib/auth/inputs';
import { getMfaState } from '../../../lib/auth/mfa';
import { handle, json, readJson } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';

/**
 * Login com senha. Erro genérico: não revela se a conta existe ou está
 * confirmada. Com fator TOTP verificado, a sessão nasce aal1 e a
 * resposta pede o código (step-up em /api/me/mfa/verify) antes de
 * entrar — ações sensíveis de owner/admin exigem aal2 quando a
 * política está ligada.
 */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const { email, password } = parseBody(credentials, await readJson(request));
    const retry = checkRateLimit('login', request, email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error?.status === 429) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
    if (error || !data.user) return json({ error: 'invalid_credentials' }, 401);
    // Fail-closed: sem saber se há fator verificado, não entrega sessão
    // aal1 utilizável — encerra e pede nova tentativa.
    const mfa = await getMfaState(supabase).catch(() => null);
    if (!mfa) {
      await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
      return json({ error: 'mfa_unavailable' }, 503);
    }
    const factor = mfa.factors.find((f) => f.status === 'verified');
    if (mfa.stepUpRequired && factor) {
      return json({ status: 'mfa_required', factorId: factor.id });
    }
    return json({ status: 'signed_in' });
  });
}
