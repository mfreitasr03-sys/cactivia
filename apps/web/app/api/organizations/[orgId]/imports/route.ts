import type { NextRequest } from 'next/server';
import { createImport } from '@retorna/core/imports';
import { requireUser } from '../../../../../lib/auth/session';
import { handle, json, readJson } from '../../../../../lib/http';

/** Cria um job de importação (upload em partes vem em seguida). */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const result = await createImport(
      db,
      { organizationId: orgId, userId: user.id },
      {
        kind: body.kind as string,
        dataSourceId: body.dataSourceId as string | undefined,
        sourceName: body.sourceName as string | undefined,
        mappingProfileId: body.mappingProfileId as string | undefined,
      },
    );
    return json({ jobId: result.jobId, status: 'uploading' }, 201);
  });
}
