import type { NextRequest } from 'next/server';
import { resolveDeclarationTextVersions } from '@retorna/config';
import { createImport, listImports } from '@retorna/core/imports';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../lib/http';

/**
 * Lista as importações da organização (PR 2.6a) e informa quais versões do
 * texto da declaração este ambiente aceita — lista vazia significa bloqueio
 * fail-closed: a tela mostra o bloqueio em vez de oferecer a declaração.
 * Só os identificadores de versão são expostos; o hash permanece no servidor.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db, env }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const jobs = await listImports(db, { organizationId: orgId, userId: user.id });
    const declarationVersions = resolveDeclarationTextVersions(env.APP_ENV).map((v) => v.version);
    return json({ jobs, declarationVersions });
  });
}

/** Cria um job de importação (upload em partes vem em seguida). */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    if (body.dataSourceId !== undefined) assertUuidParams(body.dataSourceId);
    if (body.mappingProfileId !== undefined) assertUuidParams(body.mappingProfileId);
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
