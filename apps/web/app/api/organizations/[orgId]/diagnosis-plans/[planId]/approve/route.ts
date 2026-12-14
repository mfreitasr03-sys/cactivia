import type { NextRequest } from 'next/server';
import { approveDiagnosisPlan } from '@retorna/core/diagnosis';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../../../lib/suppression';

/** Aprovação humana da seleção e das mensagens. Envio continua desligado. */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; planId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, planId } = await ctx.params;
    assertUuidParams(orgId, planId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const plan = await approveDiagnosisPlan(
      db,
      { organizationId: orgId, userId: user.id },
      planId,
      {
        contactIds: Array.isArray(body.contactIds) ? (body.contactIds as string[]) : [],
        messagesApproved: body.messagesApproved === true,
      },
      getSuppressionKeyring(),
    );
    return json({ plan });
  });
}
