import { NextResponse, type NextRequest } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { handle, json, safeNextPath } from '../../../lib/http';

const ALLOWED: ReadonlySet<EmailOtpType> = new Set<EmailOtpType>(['email', 'signup', 'magiclink']);

/**
 * Destino dos links de e-mail (confirmação de cadastro e magic link):
 * verifyOtp(token_hash) grava a sessão em cookies e redireciona só para caminho
 * interno.
 */
export async function GET(request: NextRequest) {
  return handle(request, async ({ supabase, env }) => {
    const url = request.nextUrl;
    const tokenHash = url.searchParams.get('token_hash');
    const type = url.searchParams.get('type') as EmailOtpType | null;
    if (!tokenHash || !type || !ALLOWED.has(type)) return json({ error: 'invalid_link' }, 400);
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error) return json({ error: 'invalid_link' }, 400);
    return NextResponse.redirect(
      new URL(safeNextPath(url.searchParams.get('next')), env.APP_BASE_URL),
      303,
    );
  });
}
