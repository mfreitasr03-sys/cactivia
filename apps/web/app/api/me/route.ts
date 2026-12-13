import type { NextRequest } from 'next/server';
import { requireUser } from '../../../lib/auth/session';
import { handle, json } from '../../../lib/http';
import { listMyOrganizations } from '../../../lib/organizations';

/** Usuário da sessão e as organizações em que ele tem membership. */
export async function GET(request: NextRequest) {
  return handle(request, async ({ supabase, db, env }) => {
    const user = await requireUser(supabase, { revalidate: true });
    const organizations = await listMyOrganizations(db, user.id);
    // Só o resultado vai ao cliente; a lista permitida fica no servidor.
    const canCreateOrganization = env.ORG_CREATION_ALLOWED_EMAILS.includes(user.email);
    return json({
      user: { id: user.id, email: user.email, aal: user.aal },
      organizations,
      canCreateOrganization,
    });
  });
}
