import type { NextRequest } from 'next/server';
import { getMfaState, MfaError, normalizeTotpCode, verifyMfa } from '../../../../../lib/auth/mfa';
import { requireUser } from '../../../../../lib/auth/session';
import { handle, isUuid, json, readJson } from '../../../../../lib/http';
import { checkRateLimit } from '../../../../../lib/rate-limit';

/**
 * Confirma o cadastro TOTP ou faz step-up (sessão vira aal2; cookies
 * novos aplicados pelo handle). Rate limit próprio por IP+e-mail.
 */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const user = await requireUser(supabase, { revalidate: true });
    const retry = checkRateLimit('mfa', request, user.email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const body = await readJson(request);
    const code = normalizeTotpCode(body.code);
    if (!isUuid(body.factorId) || !code) return json({ error: 'invalid_code' }, 400);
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
