import type { NextRequest } from 'next/server';
import { getImportDiagnostics } from '@retorna/core/imports';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';

/** Diagnóstico A10 da importação (PR 2.6b): resumo + problemas agregados. */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    return json(await getImportDiagnostics(db, member, jobId));
  });
}
