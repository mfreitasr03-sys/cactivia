import type { NextRequest } from 'next/server';
import { updateSession } from './lib/supabase/proxy';

export async function proxy(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  // Tudo, exceto arquivos estáticos e a verificação de vida.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/health).*)'],
};
