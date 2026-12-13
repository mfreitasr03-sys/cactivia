import type { NextRequest } from 'next/server';
import { ensureImportEnqueued, getImportStatus } from '@retorna/core/imports';
import { requireUser } from '../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../lib/http';
import { getImportPublisher } from '../../../../../../lib/queue';

/**
 * Status do job. Se ele está `queued`, a leitura tenta curar uma publicação
 * perdida entre o commit da declaração e o envio (ensureImportEnqueued,
 * idempotente) — sem transformar a leitura em erro quando a fila falha.
 */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    const status = await getImportStatus(db, member, jobId);
    let enqueueOutcome: string | undefined;
    if (status.status === 'queued') {
      const ensured = await ensureImportEnqueued(db, getImportPublisher(), member, jobId).catch(
        () => undefined,
      );
      enqueueOutcome = ensured?.outcome;
    }
    return json({ ...status, enqueueOutcome });
  });
}
