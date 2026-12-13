import type { NextRequest } from 'next/server';
import { getContactDetail } from '@retorna/core/records';
import { requireUser } from '../../../../../../lib/auth/session';
import { maskChannelValue } from '../../../../../../lib/contacts-ui';
import { assertUuidParams, handle, json } from '../../../../../../lib/http';

/**
 * Detalhe do contato: canais SEMPRE mascarados, igual à tela e à lista
 * (auditoria de telas). Nenhum papel — nem owner — recebe e-mail/telefone
 * completos por esta rota; revelar canal exige fluxo próprio com
 * auditoria, que não existe ainda (decisão de produto pendente).
 */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; contactId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, contactId } = await ctx.params;
    assertUuidParams(orgId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    const detail = await getContactDetail(db, member, contactId);
    return json({
      ...detail,
      channels: detail.channels.map((ch) => ({
        id: ch.id,
        channel: ch.channel,
        maskedValue: maskChannelValue(ch.channel, ch.value),
        isValid: ch.isValid,
      })),
    });
  });
}
