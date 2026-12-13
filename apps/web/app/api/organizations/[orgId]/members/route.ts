import type { NextRequest } from 'next/server';
import { listMembers } from '@retorna/core/tenancy';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../lib/http';

/** Lista os membros da organização (qualquer membro ativo). */
export async function GET(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    // E-mails da equipe são PII: sessão revalidada e e-mail confirmado.
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    return json(await listMembers(db, user, { organizationId: orgId }));
  });
}
