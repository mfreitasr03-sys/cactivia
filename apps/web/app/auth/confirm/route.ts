import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { handle, json, safeNextPath } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';

/**
 * Só os fluxos que existem: confirmação de cadastro e magic link.
 * O verifyOtp com token_hash exige type=email nos dois fluxos
 * (signup/magiclink são recusados pelo servidor de Auth); quem
 * distingue o fluxo é o parâmetro próprio `flow`, definido no
 * template de cada e-mail. Recovery/invite/email_change não existem
 * no produto e são recusados.
 */
const ALLOWED_FLOWS: ReadonlySet<string> = new Set(['signup', 'magiclink']);

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Destino dos links de e-mail. O GET NÃO autentica (auditoria de telas):
 * scanner de e-mail e pré-busca do navegador consumiriam o token de uso
 * único, e link em GET é login-CSRF. O GET mostra a página intersticial;
 * só o POST (com Origin conferida pelo handle) chama verifyOtp.
 */
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const tokenHash = url.searchParams.get('token_hash');
  const type = url.searchParams.get('type');
  const flow = url.searchParams.get('flow');
  if (!tokenHash || type !== 'email' || !flow || !ALLOWED_FLOWS.has(flow)) {
    return json({ error: 'invalid_link' }, 400);
  }
  const next = safeNextPath(url.searchParams.get('next'));
  const html = `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirmar acesso — CactivIA</title></head>
<body style="font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100dvh;background:#08130f;color:#e8f1ee">
<main style="max-width:22rem;padding:2rem;text-align:center">
<h1 style="font-size:1.5rem">Confirmar acesso</h1>
<p>Toque no botão para concluir a confirmação do seu e-mail e entrar na CactivIA.</p>
<form method="post" action="/auth/confirm">
<input type="hidden" name="token_hash" value="${escapeHtml(tokenHash)}">
<input type="hidden" name="type" value="email">
<input type="hidden" name="flow" value="${escapeHtml(flow)}">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<button type="submit" style="min-height:48px;padding:0 2rem;border:0;border-radius:999px;background:#3ecf9f;color:#052e21;font-size:1rem;font-weight:700;cursor:pointer">Confirmar e entrar</button>
</form>
</main>
</body>
</html>`;
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' },
  });
}

export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, env }) => {
    const form = await request.formData().catch(() => null);
    const tokenHash = form?.get('token_hash');
    const type = form?.get('type');
    const flow = form?.get('flow');
    if (
      typeof tokenHash !== 'string' ||
      !tokenHash ||
      type !== 'email' ||
      typeof flow !== 'string' ||
      !ALLOWED_FLOWS.has(flow)
    ) {
      return json({ error: 'invalid_link' }, 400);
    }
    const retry = checkRateLimit('confirm', request, '');
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'email' });
    if (error || !data.user) return json({ error: 'invalid_link' }, 400);

    // Pré-sequestro: se foi ESTE link que confirmou o e-mail (conta criada
    // antes, ainda não confirmada, entrando por magic link), a senha que
    // existia foi definida sem prova de posse do e-mail — pode ser de um
    // terceiro que cadastrou o endereço da vítima. Invalida a senha; a
    // pessoa entra pelo link e define uma nova quando existir esse fluxo.
    const confirmedAt = data.user.email_confirmed_at
      ? new Date(data.user.email_confirmed_at).getTime()
      : 0;
    const justConfirmed = Date.now() - confirmedAt < 120_000;
    if (flow === 'magiclink' && justConfirmed) {
      const { error: rotateError } = await supabase.auth.updateUser({
        password: randomBytes(32).toString('base64url'),
      });
      if (rotateError) {
        await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
        return json({ error: 'invalid_link' }, 400);
      }
    }
    const next = form?.get('next');
    return NextResponse.redirect(
      new URL(safeNextPath(typeof next === 'string' ? next : null), env.APP_BASE_URL),
      303,
    );
  });
}
