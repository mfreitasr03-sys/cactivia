import type { NextRequest } from 'next/server';
import { rejectDiagnosisPlan } from '@retorna/core/diagnosis';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; planId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, planId } = await ctx.params;
    assertUuidParams(orgId, planId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const plan = await rejectDiagnosisPlan(db, { organizationId: orgId, userId: user.id }, planId);
    return json({ plan });
  });
}
