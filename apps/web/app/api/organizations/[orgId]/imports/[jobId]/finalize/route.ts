import type { NextRequest } from 'next/server';
import { finalizeImport } from '@retorna/core/imports';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';

/** Finaliza o upload: hash do servidor, tamanho e total de linhas. */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const result = await finalizeImport(db, { organizationId: orgId, userId: user.id }, jobId);
    return json({ jobId, status: 'uploading', ...result });
  });
}
