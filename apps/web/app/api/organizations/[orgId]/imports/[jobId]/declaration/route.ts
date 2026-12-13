import type { NextRequest } from 'next/server';
import { resolveDeclarationTextVersions } from '@retorna/config';
import { declareImport } from '@retorna/core/imports';
import { requireUser } from '../../../../../../../lib/auth/session';
import {
  assertUuidParams,
  handle,
  json,
  JSON_BODY_LARGE_MAX_BYTES,
  readJson,
} from '../../../../../../../lib/http';
import { getImportPublisher } from '../../../../../../../lib/queue';

/**
 * Registra a declaração do responsável e enfileira o job. A versão do texto
 * precisa estar na lista de aprovadas do ambiente (fail-closed); o hash
 * gravado é o da lista, nunca o do cliente.
 */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string }> },
) {
  return handle(request, async ({ supabase, db, env }) => {
    const { orgId, jobId } = await ctx.params;
    assertUuidParams(orgId, jobId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request, JSON_BODY_LARGE_MAX_BYTES);
    if (body.mappingProfileId !== undefined) assertUuidParams(body.mappingProfileId);
    const result = await declareImport(
      db,
      getImportPublisher(),
      { organizationId: orgId, userId: user.id },
      jobId,
      {
        declarationTextVersion: body.declarationTextVersion as string,
        columnMap: body.columnMap,
        mappingProfileId: body.mappingProfileId as string | undefined,
      },
      resolveDeclarationTextVersions(env.APP_ENV),
    );
    return json({ jobId, ...result });
  });
}
