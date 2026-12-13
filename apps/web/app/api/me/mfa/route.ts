import type { NextRequest } from 'next/server';
import { getMfaState, MfaError } from '../../../../lib/auth/mfa';
import { requireUser } from '../../../../lib/auth/session';
import { handle, json } from '../../../../lib/http';

/** Estado do MFA da própria conta: fatores TOTP e nível da sessão. */
export async function GET(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    await requireUser(supabase, { revalidate: true, allowMfaStepUp: true });
    try {
      return json(await getMfaState(supabase));
    } catch (e) {
      if (e instanceof MfaError) return json({ error: e.code }, 503);
      throw e;
    }
  });
}
