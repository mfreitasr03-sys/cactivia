import type { NextRequest } from 'next/server';
import { createInvitation } from '@retorna/core/tenancy';
import type { MemberRole } from '@retorna/db';
import { requireMember } from '../../../../../lib/auth/member';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../lib/http';

/**
 * Cria convite. Devolve o token uma única vez (o link é copiado; sem e-mail).
 * A organização vem da URL e é revalidada; campos de organização no corpo são ignorados.
 */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db, env }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { revalidate: true });
    await requireMember(db, user, orgId, { requireMfaForAdmins: env.AUTH_REQUIRE_MFA_FOR_ADMINS });
    const body = await readJson(request);
    const inv = await createInvitation(db, user, {
      organizationId: orgId,
      email: body.email as string,
      role: body.role as MemberRole,
    });
    return json(inv, 201);
  });
}
