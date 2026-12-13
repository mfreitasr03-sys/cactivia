import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { handle, json, safeNextPath } from '../../../lib/http';
import { checkRateLimit } from '../../../lib/rate-limit';
import { getMfaState } from '../../../lib/auth/mfa';

/**
 * Só os fluxos que existem: confirmação de cadastro e magic link.
 * O verifyOtp com token_hash exige type=email nos dois fluxos
 * (signup/magiclink são recusados pelo servidor de Auth); quem
 * distingue o fluxo é o parâmetro próprio `flow`, definido no
 * template de cada e-mail. Recovery/invite/email_change não existem
 * no produto e são recusados.
 */
const ALLOWED_FLOWS: ReadonlySet<string> = new Set(['signup', 'magiclink']);

/**
 * Link legado (template hospedado antigo) não traz `flow`: trata como
 * magiclink, o fluxo fail-safe — é o que invalida senha pré-sequestro
 * quando confirma o e-mail. Recusar o link legado trancaria quem já
 * recebeu o e-mail; tratar como signup manteria a senha do terceiro.
 */
function resolveFlow(flow: string | null): string | null {
  if (flow === null) return 'magiclink';
  return ALLOWED_FLOWS.has(flow) ? flow : null;
}

/**
 * Só invalida a senha quando a conta foi criada MUITO antes da
 * confirmação: cadastro recente confirmado por magic link é o próprio
 * dono trocando de caminho, e a senha dele não pode ser apagada. Conta
 * antiga não confirmada é o desenho do pré-sequestro (terceiro cadastra
 * e espera a vítima entrar pelo link).
 */
const PRE_HIJACK_MIN_AGE_MS = 24 * 60 * 60_000;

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
  const flow = resolveFlow(url.searchParams.get('flow'));
  if (!tokenHash || type !== 'email' || !flow) {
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
    const rawFlow = form?.get('flow');
    const flow = resolveFlow(typeof rawFlow === 'string' ? rawFlow : null);
    if (typeof tokenHash !== 'string' || !tokenHash || type !== 'email' || !flow) {
      return json({ error: 'invalid_link' }, 400);
    }
    const retry = checkRateLimit('confirm', request, '');
    if (retry !== null)
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retry) });
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'email' });
    if (error || !data.user) return json({ error: 'invalid_link' }, 400);

    // Pré-sequestro: se foi ESTE link que confirmou o e-mail de uma conta
    // criada muito antes (ainda não confirmada, entrando por magic link),
    // a senha que existia foi definida sem prova de posse do e-mail —
    // pode ser de um terceiro que cadastrou o endereço da vítima.
    // Invalida a senha; a pessoa entra pelo link e define uma nova quando
    // existir esse fluxo. Cadastro recente não é tocado (é o dono).
    // Resíduo declarado: pré-sequestro confirmado dentro da janela de
    // 24h mantém a senha do terceiro; fechar isso exige fluxo de
    // definição de senha pós-confirmação (decisão de produto).
    const confirmedAt = data.user.email_confirmed_at
      ? new Date(data.user.email_confirmed_at).getTime()
      : 0;
    const justConfirmed = Date.now() - confirmedAt < 120_000;
    const createdAt = data.user.created_at ? new Date(data.user.created_at).getTime() : NaN;
    const oldAccount =
      !Number.isFinite(createdAt) || confirmedAt - createdAt > PRE_HIJACK_MIN_AGE_MS;
    if (flow === 'magiclink' && justConfirmed && oldAccount) {
      const { error: rotateError } = await supabase.auth.updateUser({
        password: randomBytes(32).toString('base64url'),
      });
      if (rotateError) {
        await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
        return json({ error: 'invalid_link' }, 400);
      }
    }
    const next = form?.get('next');
    // Magic link nasce aal1: com fator verificado (ou sem conseguir
    // confirmar), o destino é a Conta para verificar a sessão — página e
    // API de organização recusam aal1 com fator (requireUser).
    const mfa = await getMfaState(supabase).catch(() => null);
    const destination =
      !mfa || mfa.stepUpRequired ? '/conta' : safeNextPath(typeof next === 'string' ? next : null);
    return NextResponse.redirect(new URL(destination, env.APP_BASE_URL), 303);
  });
}
