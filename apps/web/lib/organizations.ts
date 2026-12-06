import { sql } from 'drizzle-orm';
import { withUser, type Database, type MemberRole } from '@retorna/db';

export type MyOrganization = {
  id: string;
  name: string;
  status: string;
  role: MemberRole;
  membership_status: string;
};

/** Organizações do usuário (withUser: só as próprias memberships). Usado por /api/me e pela página. */
export function listMyOrganizations(db: Database, userId: string): Promise<MyOrganization[]> {
  return withUser(db, userId, async (tx) => {
    const r = await tx.execute<MyOrganization>(
      sql`select o.id, o.name, o.status, m.role, m.status as membership_status
          from app.memberships m join app.organizations o on o.id = m.organization_id
          where m.user_id = ${userId}
          order by o.name`,
    );
    return r.rows;
  });
}
