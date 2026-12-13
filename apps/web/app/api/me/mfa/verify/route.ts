import type { NextRequest } from 'next/server';
import { getMfaState, MfaError, normalizeTotpCode, verifyMfa } from '../../../../../lib/auth/mfa';
import { assertRecentAuthentication, requireUser } from '../../../../../lib/auth/session';
import { handle, isUuid, json, readJson } from '../../../../../lib/http';
import { checkRateLimit } from '../../../../../lib/rate-limit';

/**
 * Confirma o cadastro TOTP ou faz step-up (sessão vira aal2; cookies
 * novos aplicados pelo handle). Rate limit próprio por IP+e-mail.
 */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const user = await requireUser(supabase, { revalidate: true, allowMfaStepUp: true });
    const retry = checkRateLimit('mfa', request, user.email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const body = await readJson(request);
    const code = normalizeTotpCode(body.code);
    if (!isUuid(body.factorId) || !code) return json({ error: 'invalid_code' }, 400);
    // Confirmar cadastro NOVO (fator não verificado) exige autenticação
    // recente; step-up de fator já verificado é a própria prova e não
    // exige (sessão de magic link chega aqui para verificar).
    const state = await getMfaState(supabase).catch(() => null);
    if (!state) return json({ error: 'mfa_unavailable' }, 503);
    const factor = state.factors.find((f) => f.id === body.factorId);
    if (!factor) return json({ error: 'factor_not_found' }, 404);
    if (factor.status !== 'verified') assertRecentAuthentication(user);
    try {
      await verifyMfa(supabase, body.factorId, code);
      return json(await getMfaState(supabase));
    } catch (e) {
      if (e instanceof MfaError)
        return json({ error: e.code }, e.code === 'invalid_code' ? 401 : 404);
      throw e;
    }
  });
}
