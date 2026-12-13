import type { NextRequest } from 'next/server';
import { createRecoveryList, listRecoveryLists } from '@retorna/core/recovery';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../lib/http';

/** Listas de reativação da organização (Etapa 2.9, rascunho). */
export async function GET(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const lists = await listRecoveryLists(db, { organizationId: orgId, userId: user.id });
    return json({ lists });
  });
}

/** Cria a lista em rascunho; montar (calcular) é a chamada seguinte. */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const list = await createRecoveryList(
      db,
      { organizationId: orgId, userId: user.id },
      {
        name: body.name as string,
        universe: body.universe as string,
        channels: Array.isArray(body.channels) ? (body.channels as string[]) : [],
      },
    );
    return json({ list }, 201);
  });
}
