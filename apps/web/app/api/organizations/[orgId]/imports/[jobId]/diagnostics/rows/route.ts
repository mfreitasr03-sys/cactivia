import type { NextRequest } from 'next/server';
import { listImportProblemRows } from '@retorna/core/imports';
import { requireUser } from '../../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../../lib/http';

/** Linhas com problema do diagnóstico, paginadas (PR 2.6b). */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') ?? '1');
    const pageSize = Number(url.searchParams.get('pageSize') ?? '20');
    return json(
      await listImportProblemRows(db, member, jobId, {
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 20,
      }),
    );
  });
}
