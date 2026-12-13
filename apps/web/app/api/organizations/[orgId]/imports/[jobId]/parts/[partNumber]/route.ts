import type { NextRequest } from 'next/server';
import { appendPart } from '@retorna/core/imports';
import { schema } from '@retorna/db';

const PART_MAX_BYTES = schema.IMPORT_FILE_PART_MAX_BYTES;
import { requireUser } from '../../../../../../../../lib/auth/session';
import { assertUuidParams, handle, HttpError, json } from '../../../../../../../../lib/http';

/**
 * Recebe uma parte do arquivo (corpo binário cru). A leitura é em fluxo, com
 * guarda de tamanho: parte maior que o máximo é recusada antes de gravar.
 * O arquivo inteiro nunca é montado em memória — cada parte é limitada.
 */
export async function PUT(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; jobId: string; partNumber: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, jobId, partNumber } = await ctx.params;
    assertUuidParams(orgId, jobId);
    if (!/^\d+$/.test(partNumber)) throw new HttpError(404, 'not_found');
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const n = Number(partNumber);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'invalid_input');

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = request.body?.getReader();
    if (!reader) throw new HttpError(400, 'invalid_input');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PART_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'part_too_large');
      }
      chunks.push(value);
    }
    const content = Buffer.concat(chunks, total);
    const result = await appendPart(
      db,
      { organizationId: orgId, userId: user.id },
      jobId,
      n,
      content,
    );
    return json(result, result.duplicate ? 200 : 201);
  });
}
