import type { NextRequest } from 'next/server';
import { getMfaState, MfaError, unenrollMfa } from '../../../../../lib/auth/mfa';
import { assertRecentAuthentication, requireUser } from '../../../../../lib/auth/session';
import { handle, isUuid, json, readJson } from '../../../../../lib/http';
import { checkRateLimit } from '../../../../../lib/rate-limit';

/** Remove o fator TOTP. Fator verificado exige sessão aal2 (Supabase). */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const user = await requireUser(supabase, { revalidate: true });
    if (user.aal !== 'aal2') return json({ error: 'mfa_required' }, 403);
    // Remover fator exige autenticação recente (amr ≤ 10 min).
    assertRecentAuthentication(user);
    const retry = checkRateLimit('mfa', request, user.email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const body = await readJson(request);
    if (!isUuid(body.factorId)) return json({ error: 'factor_not_found' }, 404);
    try {
      await unenrollMfa(supabase, body.factorId);
      return json(await getMfaState(supabase));
    } catch (e) {
      if (e instanceof MfaError) return json({ error: e.code }, 503);
      throw e;
    }
  });
}
