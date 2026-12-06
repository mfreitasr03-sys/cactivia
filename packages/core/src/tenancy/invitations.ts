// Uso aprovado de withTenant: no aceite, o usuário ainda não é membro (ver
// WITH_TENANT_ALLOWED em eslint.config.mjs e docs/architecture/security.md §1.1).
// A criação de convite usa withMember normalmente.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { MEMBER_ROLES, withMember, withTenant, type Database, type MemberRole } from '@retorna/db';
import { recordAudit } from '../audit';
import { mapDbConflicts, TenancyError } from './errors';
import { normalizeUser, parse, type AuthenticatedUser } from './identity';
import { can, canAssignRole } from './permissions';

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Token de alta entropia (256 bits): SHA-256 sem sal é suficiente para guardar. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const createInvitationInput = z.object({
  organizationId: z.uuid(),
  email: z.email().transform((e) => e.trim().toLowerCase()),
  role: z.enum(MEMBER_ROLES),
});

/**
 * Cria convite. O token só é devolvido aqui (uma vez); o banco guarda o hash.
 * Convite pendente anterior para o mesmo e-mail é revogado.
 */
export async function createInvitation(
  db: Database,
  actor: AuthenticatedUser,
  input: { organizationId: string; email: string; role: MemberRole },
  opts: { now?: Date } = {},
): Promise<{ invitationId: string; token: string; expiresAt: Date }> {
  const user = normalizeUser(actor);
  const data = parse(createInvitationInput, input);
  const now = opts.now ?? new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
  const token = randomBytes(32).toString('base64url');

  return mapDbConflicts(
    withMember(db, { organizationId: data.organizationId, userId: user.id }, async (tx, m) => {
      if (!can(m.role, 'member.invite') || !canAssignRole(m.role, data.role)) {
        throw new TenancyError('forbidden');
      }
      const member = await tx.execute(
        sql`select 1 from app.memberships where organization_id = ${data.organizationId} and email = ${data.email}`,
      );
      if (member.rows.length > 0) throw new TenancyError('already_member');

      const revoked = await tx.execute(sql`
        update app.invitations set revoked_at = ${now}
        where organization_id = ${data.organizationId} and email = ${data.email}
          and accepted_at is null and revoked_at is null`);

      const inserted = await tx.execute<{ id: string }>(sql`
        insert into app.invitations (organization_id, email, role, token_hash, expires_at, invited_by)
        values (${data.organizationId}, ${data.email}, ${data.role}, ${hashInvitationToken(token)},
                ${expiresAt}, ${user.id})
        returning id`);
      const invitationId = inserted.rows[0]!.id;

      await recordAudit(tx, {
        organizationId: data.organizationId,
        actor: { type: 'user', id: user.id },
        action: 'invitation.created',
        entityType: 'invitation',
        entityId: invitationId,
        metadata: { role: data.role, replacedPending: revoked.rowCount ?? 0 },
      });
      return { invitationId, token, expiresAt };
    }),
  );
}

const acceptInvitationInput = z.object({
  organizationId: z.uuid(),
  token: z.string().min(16).max(200),
});

/**
 * Aceita convite com o usuário autenticado. O e-mail da sessão precisa ser o do
 * convite. A linha do convite fica travada até o fim da transação (uso único).
 * Repetir o aceite pelo mesmo usuário não tem efeito adicional.
 */
export async function acceptInvitation(
  db: Database,
  actor: AuthenticatedUser,
  input: { organizationId: string; token: string },
  opts: { now?: Date } = {},
): Promise<{ organizationId: string; role: MemberRole; status: 'accepted' | 'already_accepted' }> {
  const user = normalizeUser(actor);
  const parsed = acceptInvitationInput.safeParse(input);
  if (!parsed.success) throw new TenancyError('invitation_invalid');
  const { organizationId, token } = parsed.data;
  const now = opts.now ?? new Date();

  return mapDbConflicts(
    withTenant(
      db,
      organizationId,
      async (tx) => {
        const org = await tx.execute<{ status: string }>(
          sql`select status from app.organizations where id = ${organizationId}`,
        );
        if (org.rows[0]?.status !== 'active') throw new TenancyError('invitation_invalid');

        const found = await tx.execute<{
          id: string;
          email: string;
          role: MemberRole;
          expires_at: Date;
          accepted_at: Date | null;
          accepted_by: string | null;
          revoked_at: Date | null;
        }>(sql`
          select id, email, role, expires_at, accepted_at, accepted_by, revoked_at
          from app.invitations where token_hash = ${hashInvitationToken(token)}
          for update`);
        const inv = found.rows[0];
        if (!inv) throw new TenancyError('invitation_invalid');
        if (inv.revoked_at) throw new TenancyError('invitation_revoked');
        if (inv.accepted_at) {
          if (inv.accepted_by === user.id) {
            return { organizationId, role: inv.role, status: 'already_accepted' as const };
          }
          throw new TenancyError('invitation_used');
        }
        if (new Date(inv.expires_at).getTime() <= now.getTime()) {
          throw new TenancyError('invitation_expired');
        }
        if (inv.email !== user.email) throw new TenancyError('invitation_email_mismatch');

        await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                             values (${organizationId}, ${user.id}, ${user.email}, ${inv.role})`);
        await tx.execute(sql`update app.invitations set accepted_at = ${now}, accepted_by = ${user.id}
                             where id = ${inv.id}`);
        await recordAudit(tx, {
          organizationId,
          actor: { type: 'user', id: user.id },
          action: 'invitation.accepted',
          entityType: 'invitation',
          entityId: inv.id,
          metadata: { role: inv.role },
        });
        return { organizationId, role: inv.role, status: 'accepted' as const };
      },
      { userId: user.id },
    ),
  );
}
