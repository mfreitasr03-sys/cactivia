import type { NextRequest } from 'next/server';
import { enrollMfa, MfaError } from '../../../../../lib/auth/mfa';
import { assertRecentAuthentication, requireUser } from '../../../../../lib/auth/session';
import { handle, json } from '../../../../../lib/http';
import { checkRateLimit } from '../../../../../lib/rate-limit';

/**
 * Inicia o cadastro TOTP: devolve QR + segredo UMA vez, só ao próprio
 * usuário autenticado, para cadastrar no autenticador. Nada é guardado
 * por nós; a confirmação é o verify com o código de 6 dígitos.
 */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    const user = await requireUser(supabase, { revalidate: true, allowMfaStepUp: true });
    // Cadastrar fator novo exige autenticação recente (amr ≤ 10 min).
    assertRecentAuthentication(user);
    const retry = checkRateLimit('mfa', request, user.email);
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    try {
      return json(await enrollMfa(supabase));
    } catch (e) {
      if (e instanceof MfaError)
        return json({ error: e.code }, e.code === 'already_enrolled' ? 409 : 503);
      throw e;
    }
  });
}
