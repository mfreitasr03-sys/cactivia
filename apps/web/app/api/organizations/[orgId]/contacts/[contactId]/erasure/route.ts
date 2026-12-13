import { z } from 'zod';
import type { NextRequest } from 'next/server';
import {
  ERASURE_REASON_CODES,
  ErasureError,
  ErasureSigningError,
  ErasureTimeoutError,
  SuppressionError,
  eraseContact,
  hasErasureRecord,
} from '@retorna/core/policy';
import { assertRecentAuthentication, requireUser } from '../../../../../../../lib/auth/session';
import { assertUuidParams, handle, HttpError, json, readJson } from '../../../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../../../lib/suppression';

const bodySchema = z
  .object({
    reasonCode: z.enum(ERASURE_REASON_CODES).default('titular_request'),
    requestRef: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,100}$/)
      .optional(),
  })
  .strict();

/**
 * Solicitação de exclusão de um contato (porta do titular, 2.7c-4):
 * somente owner/admin (papel revalidado no núcleo), autenticação recente
 * e e-mail confirmado. Reusa a cadeia existente `eraseContact` (D12:
 * supressões anti-ressurreição, auditoria, expurgo de arquivos e
 * executor assíncrono acima do teto síncrono). Idempotente: repetir
 * após a exclusão responde `already_erased`; solicitação assíncrona já
 * ativa responde o mesmo `requestId`, sem criar outra.
 *
 * Status: 200 excluído/já excluído · 202 assíncrono (registrado ou já
 * pendente) · 403 sem papel ou sem reauth · 404 contato inexistente
 * nesta organização · 409 ocupado/instável (tentar de novo) · 503
 * chave de supressão/assinatura indisponível no servidor (fail-closed).
 */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; contactId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, contactId } = await ctx.params;
    assertUuidParams(orgId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    assertRecentAuthentication(user);
    const parsed = bodySchema.safeParse(
      await readJson(request).catch((e: unknown) => {
        if (e instanceof HttpError && (e.status === 413 || e.status === 415)) throw e;
        return null;
      }),
    );
    if (!parsed.success) throw new HttpError(400, 'invalid_input');
    const member = { organizationId: orgId, userId: user.id };
    try {
      const outcome = await eraseContact(db, member, getSuppressionKeyring(), {
        contactId,
        reasonCode: parsed.data.reasonCode,
        requestRef: parsed.data.requestRef,
      });
      switch (outcome.status) {
        case 'erased':
          return json(outcome, 200);
        case 'erasure_requires_async':
        case 'erasure_async_pending':
          return json(outcome, 202);
        case 'erasure_busy':
        case 'erasure_unstable':
          return json({ error: outcome.status, retry: true }, 409);
        case 'contact_not_found':
          if (await hasErasureRecord(db, member, contactId)) {
            return json({ status: 'already_erased' }, 200);
          }
          throw new HttpError(404, 'contact_not_found');
      }
    } catch (e) {
      if (e instanceof ErasureError) {
        throw new HttpError(e.code === 'forbidden' ? 403 : 400, e.code);
      }
      if (e instanceof SuppressionError || e instanceof ErasureSigningError) {
        throw new HttpError(503, 'erasure_unavailable');
      }
      if (e instanceof ErasureTimeoutError) {
        return json({ error: 'erasure_timeout', retry: true }, 503);
      }
      throw e;
    }
  });
}
