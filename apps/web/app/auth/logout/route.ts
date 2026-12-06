import type { NextRequest } from 'next/server';
import { handle, json } from '../../../lib/http';

/** Encerra a sessão atual: revoga o refresh token no Supabase e limpa os cookies. */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase }) => {
    await supabase.auth.signOut({ scope: 'local' });
    return json({ status: 'signed_out' });
  });
}
