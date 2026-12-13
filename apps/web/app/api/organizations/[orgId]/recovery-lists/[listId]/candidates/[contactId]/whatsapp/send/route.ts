import type { NextRequest } from 'next/server';
import { sendNextWhatsAppMessage } from '@retorna/core/messaging';
import { requireUser } from '../../../../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../../../../../../lib/suppression';
import { getEnv } from '../../../../../../../../../../lib/env';
import { getWhatsAppProvider } from '../../../../../../../../../../lib/whatsapp';

type Params = { params: Promise<{ orgId: string; listId: string; contactId: string }> };

/**
 * Próxima mensagem da cadência. O portão decide: flag desligada, provedor
 * ausente ou elegibilidade não revalidada = tentativa bloqueada e
 * registrada, nenhuma mensagem sai.
 */
export async function POST(request: NextRequest, ctx: Params) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId, contactId } = await ctx.params;
    assertUuidParams(orgId, listId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    const result = await sendNextWhatsAppMessage(
      db,
      { organizationId: orgId, userId: user.id },
      getSuppressionKeyring(),
      getWhatsAppProvider(),
      { sendingEnabled: getEnv().WHATSAPP_SENDING_ENABLED },
      {
        listId,
        contactId,
        body: typeof body.body === 'string' ? body.body : '',
        idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '',
      },
    );
    return json({ result }, result.outcome === 'sent' ? 201 : 200);
  });
}
