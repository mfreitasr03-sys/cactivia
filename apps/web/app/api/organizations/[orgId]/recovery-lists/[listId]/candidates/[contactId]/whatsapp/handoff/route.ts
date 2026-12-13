import type { NextRequest } from 'next/server';
import { handOffWhatsAppApproach } from '@retorna/core/messaging';
import { requireUser } from '../../../../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../../../../lib/http';

type Params = { params: Promise<{ orgId: string; listId: string; contactId: string }> };

/** Entrega ao vendedor — o serviço recusa sem interesse demonstrado. */
export async function POST(request: NextRequest, ctx: Params) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId, contactId } = await ctx.params;
    assertUuidParams(orgId, listId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const approach = await handOffWhatsAppApproach(
      db,
      { organizationId: orgId, userId: user.id },
      listId,
      contactId,
    );
    return json({ approach });
  });
}
