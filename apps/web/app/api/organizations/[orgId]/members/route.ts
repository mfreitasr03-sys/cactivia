import type { NextRequest } from 'next/server';
import { listMembers } from '@retorna/core/tenancy';
import { requireUser } from '../../../../../lib/auth/session';
import { handle, json } from '../../../../../lib/http';

/** Lista os membros da organização (qualquer membro ativo). */
export async function GET(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    const user = await requireUser(supabase);
    return json(await listMembers(db, user, { organizationId: orgId }));
  });
}
