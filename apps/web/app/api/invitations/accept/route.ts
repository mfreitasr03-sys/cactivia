import type { NextRequest } from 'next/server';
import { acceptInvitation } from '@retorna/core/tenancy';
import { requireUser } from '../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../lib/http';

/** Aceita convite com o usuário da sessão (e-mail confirmado e igual ao do convite). */
export async function POST(request: NextRequest) {
  return handle(request, async ({ supabase, db }) => {
    const user = await requireUser(supabase, { requireConfirmedEmail: true });
    const body = await readJson(request);
    assertUuidParams(body.organizationId);
    const result = await acceptInvitation(db, user, {
      organizationId: body.organizationId as string,
      token: body.token as string,
    });
    return json(result);
  });
}
