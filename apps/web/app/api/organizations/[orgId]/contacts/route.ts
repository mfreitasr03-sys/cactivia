import type { NextRequest } from 'next/server';
import { listContacts } from '@retorna/core/records';
import { requireUser } from '../../../../../lib/auth/session';
import { assertUuidParams, handle, json } from '../../../../../lib/http';
import { maskChannelValue, summarizePermission } from '../../../../../lib/contacts-ui';

/**
 * Lista de contatos (PR 2.6c). A resposta da listagem NUNCA contém e-mail ou
 * telefone completos: os valores saem mascarados daqui.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId } = await ctx.params;
    assertUuidParams(orgId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const member = { organizationId: orgId, userId: user.id };
    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') ?? '1');
    const pageSize = Number(url.searchParams.get('pageSize') ?? '20');
    const universe = url.searchParams.get('universe') ?? undefined;
    const result = await listContacts(db, member, {
      page: Number.isFinite(page) ? page : 1,
      pageSize: Number.isFinite(pageSize) ? pageSize : 20,
      universe,
    });
    const now = new Date();
    return json({
      ...result,
      contacts: result.contacts.map((c) => ({
        contactId: c.contactId,
        fullName: c.fullName,
        universe: c.universe,
        companyName: c.companyName,
        lastInteractionAt: c.lastInteractionAt,
        createdAt: c.createdAt,
        channels: c.channels.map((ch) => ({
          channel: ch.channel,
          maskedValue: maskChannelValue(ch.channel, ch.value),
          isValid: ch.isValid,
        })),
        permissionState: summarizePermission(c.channels.length, c.permissionTails, now),
        latestOrigin: c.latestOrigin,
      })),
    });
  });
}
