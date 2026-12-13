import type { NextRequest } from 'next/server';
import { contentSecurityPolicy, HSTS_VALUE, PERMISSIONS_POLICY } from './lib/security-headers';
import { updateSession } from './lib/supabase/proxy';

export async function proxy(request: NextRequest) {
  // Nonce por requisição: o Next o aplica aos próprios scripts a partir
  // do cabeçalho CSP da requisição; o layout o lê para o script do tema.
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development');
  request.headers.set('x-nonce', nonce);
  request.headers.set('content-security-policy', csp);
  const response = await updateSession(request);
  response.headers.set('content-security-policy', csp);
  response.headers.set('permissions-policy', PERMISSIONS_POLICY);
  const proto =
    request.headers.get('x-forwarded-proto') ?? request.nextUrl.protocol.replace(':', '');
  if (proto === 'https') response.headers.set('strict-transport-security', HSTS_VALUE);
  return response;
}

export const config = {
  // Tudo, exceto arquivos estáticos e a verificação de vida.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/health).*)'],
};
