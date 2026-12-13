import type { NextRequest } from 'next/server';
import { getWhatsAppConversation, startWhatsAppApproach } from '@retorna/core/messaging';
import { requireUser } from '../../../../../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../../../../../lib/http';
import { whatsappConfig } from '../../../../../../../../../lib/whatsapp';

type Params = { params: Promise<{ orgId: string; listId: string; contactId: string }> };

/** Conversa de abordagem WhatsApp do candidato (cadência, sinais, handoff). */
export async function GET(request: NextRequest, ctx: Params) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId, contactId } = await ctx.params;
    assertUuidParams(orgId, listId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const conversation = await getWhatsAppConversation(
      db,
      { organizationId: orgId, userId: user.id },
      listId,
      contactId,
      whatsappConfig(),
    );
    return json({ conversation });
  });
}

/** Inicia a abordagem (idempotente). Iniciar não envia nada. */
export async function POST(request: NextRequest, ctx: Params) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, listId, contactId } = await ctx.params;
    assertUuidParams(orgId, listId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const approach = await startWhatsAppApproach(
      db,
      { organizationId: orgId, userId: user.id },
      listId,
      contactId,
    );
    return json({ approach }, 201);
  });
}
