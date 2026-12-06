import type { NextRequest } from 'next/server';
import { emailOnly, parseBody } from '../../../lib/auth/inputs';
import { handle, json, readJson } from '../../../lib/http';

/** Envia magic link (e-mail do próprio Supabase Auth). Resposta sempre igual. */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, env }) => {
    const { email } = parseBody(emailOnly, await readJson(request));
    await supabase.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: true, emailRedirectTo: `${env.APP_BASE_URL}/auth/confirm` },
    });
    return json({ status: 'link_sent' }, 202);
  });
}
