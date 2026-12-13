import type { NextRequest } from 'next/server';
import { calculateRecoveryList } from '@retorna/core/recovery';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../../../lib/suppression';

/**
 * Monta ou recalcula a lista (síncrono, D-6). Sem keyring de supressão o
 * cálculo falha fechado: candidatos `unknown`, nenhuma nota. Nada é enviado.
 */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; listId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId } = await ctx.params;
    assertUuidParams(orgId, listId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const summary = await calculateRecoveryList(
      db,
      { organizationId: orgId, userId: user.id },
      getSuppressionKeyring(),
      listId,
    );
    return json({ summary });
  });
}
