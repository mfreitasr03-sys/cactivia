import type { NextRequest } from 'next/server';
import { getContactDetail } from '@retorna/core/records';
import { requireUser } from '../../../../../../lib/auth/session';
import { handle, json } from '../../../../../../lib/http';

/** Detalhe do contato (PR 2.6c): valores completos só aqui, para membros. */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; contactId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, contactId } = await ctx.params;
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    return json(await getContactDetail(db, member, contactId));
  });
}
