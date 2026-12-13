import { createServerClient } from '@supabase/ssr';
import { sql } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { MembershipError, TenantContextError, withMember, type MemberRole } from '@retorna/db';
import { getDb } from '../db';
import { getEnv } from '../env';
import { isUuid, safeNextPath } from '../http';
import { AuthError } from './errors';
import { requireUser, type SessionUser } from './session';

/**
 * Cliente Auth para páginas (Server Components): só lê cookies. A renovação e a
 * gravação de cookies ficam no proxy.ts, que roda antes de cada página.
 */
async function pageAuthClient() {
  const env = getEnv();
  const store = await cookies();
  return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => store.getAll().map(({ name, value }) => ({ name, value })),
      setAll: () => undefined,
    },
  });
}

/**
 * Sessão obrigatória na própria página (não só no layout). Sem sessão válida,
 * redireciona para /entrar com retorno para o caminho atual.
 */
export async function requireSessionPage(
  currentPath: string,
  opts: { allowMfaStepUp?: boolean } = {},
): Promise<SessionUser> {
  let user: SessionUser | null;
  try {
    user = await requireUser(await pageAuthClient(), {
      revalidate: true,
      allowMfaStepUp: opts.allowMfaStepUp,
    });
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    // aal1 com fator verificado: só a Conta (verificar a sessão) abre.
    if (e.code === 'mfa_required') redirect('/conta');
    user = null;
  }
  if (!user) redirect(`/entrar?next=${encodeURIComponent(safeNextPath(currentPath))}`);
  return user;
}

/** Sessão da página, se houver — sem redirecionar (raiz "/" decide o destino). */
export async function optionalSessionPage(): Promise<SessionUser | null> {
  try {
    // Páginas exibem PII: revalidar no Auth (sessão revogada não lê até o JWT expirar).
    // Raiz decide o destino: step-up pendente vai para a Conta, não some.
    return await requireUser(await pageAuthClient(), { revalidate: true, allowMfaStepUp: true });
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    return null;
  }
}

export interface OrgPageContext {
  user: SessionUser;
  role: MemberRole;
  organization: { id: string; name: string; timezone: string };
}

/**
 * Sessão + membership ativa (organização ativa) na própria página. O orgId vem
 * só da URL e é revalidado a cada requisição. Sem acesso: 404.
 */
export async function requireMemberPage(
  orgId: string,
  currentPath: string,
): Promise<OrgPageContext> {
  if (!isUuid(orgId)) notFound();
  const user = await requireSessionPage(currentPath);
  let ctx: OrgPageContext | null = null;
  try {
    ctx = await withMember(getDb(), { organizationId: orgId, userId: user.id }, async (tx, m) => {
      const r = await tx.execute<{ id: string; name: string; timezone: string }>(
        sql`select id, name, timezone from app.organizations where id = ${orgId}`,
      );
      return { user, role: m.role, organization: r.rows[0]! };
    });
  } catch (e) {
    if (!(e instanceof MembershipError || e instanceof TenantContextError)) throw e;
  }
  if (!ctx) notFound();
  return ctx;
}
