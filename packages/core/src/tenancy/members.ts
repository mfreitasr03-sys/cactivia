import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { MEMBER_ROLES, withMember, type Database, type MemberRole, type Tx } from '@retorna/db';
import { recordAudit } from '../audit';
import { mapDbConflicts, TenancyError } from './errors';
import { normalizeUser, parse, type AuthenticatedUser } from './identity';
import { can, canAssignRole, canManageMember } from './permissions';

/**
 * Trava as memberships `owner` ativas da organização (FOR UPDATE) antes de
 * qualquer alteração que possa reduzir o número de owners. Operações
 * concorrentes ficam serializadas; se duas se bloquearem mutuamente, o Postgres
 * cancela uma (→ `concurrent_modification`).
 */
async function lockActiveOwners(tx: Tx, organizationId: string): Promise<string[]> {
  const r = await tx.execute<{ user_id: string }>(sql`
    select user_id from app.memberships
    where organization_id = ${organizationId} and role = 'owner' and status = 'active'
    order by id
    for update`);
  return r.rows.map((x) => x.user_id);
}

async function lockTarget(tx: Tx, organizationId: string, userId: string) {
  const r = await tx.execute<{ role: MemberRole; status: string }>(sql`
    select role, status from app.memberships
    where organization_id = ${organizationId} and user_id = ${userId}
    for update`);
  const target = r.rows[0];
  if (!target) throw new TenancyError('member_not_found');
  return target;
}

const changeRoleInput = z.object({
  organizationId: z.uuid(),
  targetUserId: z.uuid(),
  role: z.enum(MEMBER_ROLES),
});

export async function changeMemberRole(
  db: Database,
  actor: AuthenticatedUser,
  input: { organizationId: string; targetUserId: string; role: MemberRole },
): Promise<{ changed: boolean }> {
  const user = normalizeUser(actor);
  const data = parse(changeRoleInput, input);
  return mapDbConflicts(
    withMember(db, { organizationId: data.organizationId, userId: user.id }, async (tx, m) => {
      if (!can(m.role, 'member.change_role') || !canAssignRole(m.role, data.role)) {
        throw new TenancyError('forbidden');
      }
      const owners = await lockActiveOwners(tx, data.organizationId);
      const target = await lockTarget(tx, data.organizationId, data.targetUserId);
      if (!canManageMember(m.role, target.role)) throw new TenancyError('forbidden');
      if (target.role === data.role) return { changed: false };
      if (target.role === 'owner' && target.status === 'active' && owners.length <= 1) {
        throw new TenancyError('last_owner');
      }
      await tx.execute(sql`update app.memberships set role = ${data.role}, updated_at = now()
                           where organization_id = ${data.organizationId} and user_id = ${data.targetUserId}`);
      await recordAudit(tx, {
        organizationId: data.organizationId,
        actor: { type: 'user', id: user.id },
        action: 'member.role_changed',
        entityType: 'member',
        entityId: data.targetUserId,
        metadata: { from: target.role, to: data.role },
      });
      return { changed: true };
    }),
  );
}

const removeInput = z.object({ organizationId: z.uuid(), targetUserId: z.uuid() });

export async function removeMember(
  db: Database,
  actor: AuthenticatedUser,
  input: { organizationId: string; targetUserId: string },
): Promise<void> {
  const user = normalizeUser(actor);
  const data = parse(removeInput, input);
  await mapDbConflicts(
    withMember(db, { organizationId: data.organizationId, userId: user.id }, async (tx, m) => {
      if (!can(m.role, 'member.remove')) throw new TenancyError('forbidden');
      const owners = await lockActiveOwners(tx, data.organizationId);
      const target = await lockTarget(tx, data.organizationId, data.targetUserId);
      if (!canManageMember(m.role, target.role)) throw new TenancyError('forbidden');
      if (target.role === 'owner' && target.status === 'active' && owners.length <= 1) {
        throw new TenancyError('last_owner');
      }
      await tx.execute(sql`delete from app.memberships
                           where organization_id = ${data.organizationId} and user_id = ${data.targetUserId}`);
      await recordAudit(tx, {
        organizationId: data.organizationId,
        actor: { type: 'user', id: user.id },
        action: 'member.removed',
        entityType: 'member',
        entityId: data.targetUserId,
        metadata: { role: target.role },
      });
    }),
  );
}
