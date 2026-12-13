import { z } from 'zod';
import type { NextRequest } from 'next/server';
import { createSuppressionBlock, SuppressionError } from '@retorna/core/policy';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, HttpError, json } from '../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../lib/suppression';

const bodySchema = z.object({
  valueKind: z.enum(['email', 'phone']),
  value: z.string().min(1).max(320),
  channel: z.enum(['email', 'whatsapp', 'phone', 'all']),
  purpose: z.enum(['commercial_reactivation', 'service_followup', 'all']),
  reason: z.enum(['opt_out', 'bounce', 'complaint', 'manual', 'legal', 'erasure']),
  scopeJustification: z.string().min(1).max(500).optional(),
  pendingReview: z.boolean().optional(),
});

/**
 * Criação manual de supressão (PR 2.7a): o ator é o usuário autenticado do
 * contexto — organization_id, created_by e revisor nunca vêm do payload.
 * A resposta contém só o id da entrada: nem o destino nem o HMAC saem daqui.
 */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, 'invalid_input');
    try {
      const { entryId } = await createSuppressionBlock(
        db,
        { organizationId: orgId, userId: user.id },
        getSuppressionKeyring(),
        { ...parsed.data, source: 'manual' },
      );
      return json({ entryId }, 201);
    } catch (e) {
      if (e instanceof SuppressionError) {
        if (e.code === 'forbidden') throw new HttpError(403, 'forbidden');
        if (e.code === 'keys_unavailable') throw new HttpError(503, 'suppression_unavailable');
        throw new HttpError(400, e.code);
      }
      throw e;
    }
  });
}
