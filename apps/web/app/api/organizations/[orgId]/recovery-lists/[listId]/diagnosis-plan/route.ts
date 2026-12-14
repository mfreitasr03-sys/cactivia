import type { NextRequest } from 'next/server';
import { prepareDiagnosisPlan } from '@retorna/core/diagnosis';
import { requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../../../lib/http';

/** Bot prepara diagnóstico + cadência; para na aprovação humana, sem envio. */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; listId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId } = await ctx.params;
    assertUuidParams(orgId, listId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const plan = await prepareDiagnosisPlan(
      db,
      { organizationId: orgId, userId: user.id },
      listId,
      { limit: typeof body.limit === 'number' ? body.limit : undefined },
    );
    return json({ plan }, 201);
  });
}
