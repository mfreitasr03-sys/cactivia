import type { NextRequest } from 'next/server';
import { cancelImport } from '@retorna/core/imports';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';

/** Cancela o job durante o upload (antes da declaração/enfileiramento). */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    await cancelImport(db, { organizationId: orgId, userId: user.id }, jobId);
    return json({ jobId, status: 'canceled' });
  });
}
