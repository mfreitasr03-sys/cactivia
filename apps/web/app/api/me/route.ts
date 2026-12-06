import { sql } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { withUser } from '@retorna/db';
import { requireUser } from '../../../lib/auth/session';
import { handle, json } from '../../../lib/http';

/** Usuário da sessão e as organizações em que ele tem membership. */
export async function GET(request: NextRequest) {
  return handle(request, async ({ supabase, db, env }) => {
    const user = await requireUser(supabase);
    const organizations = await withUser(db, user.id, async (tx) => {
      const r = await tx.execute<{
        id: string;
        name: string;
        status: string;
        role: string;
        membership_status: string;
      }>(sql`select o.id, o.name, o.status, m.role, m.status as membership_status
             from app.memberships m join app.organizations o on o.id = m.organization_id
             where m.user_id = ${user.id}
             order by o.name`);
      return r.rows;
    });
    // Só o resultado vai ao cliente; a lista permitida fica no servidor.
    const canCreateOrganization = env.ORG_CREATION_ALLOWED_EMAILS.includes(user.email);
    return json({
      user: { id: user.id, email: user.email, aal: user.aal },
      organizations,
      canCreateOrganization,
    });
  });
}
