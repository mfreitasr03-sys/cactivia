import type { NextRequest } from 'next/server';
import { exportContactData } from '@retorna/core/records';
import { assertRecentAuthentication, requireUser } from '../../../../../../../lib/auth/session';
import { maskChannelValue } from '../../../../../../../lib/contacts-ui';
import { assertUuidParams, handle, json } from '../../../../../../../lib/http';

/**
 * Exportação de dados de um contato (porta do titular, 2.7c-4): somente
 * owner/admin, com autenticação recente (amr ≤ 10 min, mesmo padrão das
 * ações sensíveis) e e-mail confirmado. JSON para download, canais
 * MASCARADOS conforme a política vigente (PD-10: nenhum papel recebe
 * canal completo; revelar exige fluxo próprio ainda pendente). A
 * exportação é auditada sem dados pessoais (`contact.exported`).
 * Contato de outra organização responde 404, sem vazar existência.
 */
export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ orgId: string; contactId: string }> },
) {
  return handle(request, async ({ supabase, db }) => {
    const { orgId, contactId } = await ctx.params;
    assertUuidParams(orgId, contactId);
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    assertRecentAuthentication(user);
    const detail = await exportContactData(
      db,
      { organizationId: orgId, userId: user.id },
      contactId,
    );
    return json(
      {
        exportedAt: new Date().toISOString(),
        organizationId: orgId,
        contact: {
          ...detail,
          channels: detail.channels.map((ch) => ({
            id: ch.id,
            channel: ch.channel,
            maskedValue: maskChannelValue(ch.channel, ch.value),
            isValid: ch.isValid,
          })),
        },
      },
      200,
      { 'Content-Disposition': 'attachment; filename="contact-export.json"' },
    );
  });
}
