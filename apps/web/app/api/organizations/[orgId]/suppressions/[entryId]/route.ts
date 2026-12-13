import { z } from 'zod';
import type { NextRequest } from 'next/server';
import { releaseSuppressionBlock, SuppressionError } from '@retorna/core/policy';
import { requireUser } from '../../../../../../lib/auth/session';
import { assertUuidParams, handle, HttpError, json, readJson } from '../../../../../../lib/http';

const bodySchema = z.object({ justification: z.string().min(1).max(500) });

/**
 * Release de supressão (PR 2.7a): encerra somente o block do caminho, com o
 * revisor sendo o usuário autenticado — o payload só traz a justificativa.
 */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; entryId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, entryId } = await ctx.params;
    assertUuidParams(orgId, entryId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    // readJson: teto de corpo + Content-Type (Pacote A) — request.json()
    // direto lia corpo sem limite em memória.
    const parsed = bodySchema.safeParse(
      await readJson(request).catch((e: unknown) => {
        if (e instanceof HttpError && (e.status === 413 || e.status === 415)) throw e;
        return null;
      }),
    );
    if (!parsed.success) throw new HttpError(400, 'invalid_input');
    try {
      const result = await releaseSuppressionBlock(
        db,
        { organizationId: orgId, userId: user.id },
        entryId,
        parsed.data.justification,
        { reauthenticatedAt: user.authenticatedAt },
      );
      return json(result, 201);
    } catch (e) {
      if (e instanceof SuppressionError) {
        if (e.code === 'entry_not_found') throw new HttpError(404, 'entry_not_found');
        if (e.code === 'forbidden') throw new HttpError(403, 'forbidden');
        if (e.code === 'reauth_required') throw new HttpError(403, 'reauth_required');
        throw new HttpError(400, e.code);
      }
      throw e;
    }
  });
}
