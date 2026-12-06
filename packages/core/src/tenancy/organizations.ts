// Uso aprovado de withTenant: na criação ainda não existe membership (ver
// WITH_TENANT_ALLOWED em eslint.config.mjs e docs/architecture/security.md §1.1).
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant, type Database } from '@retorna/db';
import { recordAudit } from '../audit';
import { mapDbConflicts, TenancyError } from './errors';
import { normalizeUser, parse, type AuthenticatedUser } from './identity';

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const createOrganizationInput = z.object({
  name: z.string().trim().min(1).max(200),
  timezone: z.string().refine(isTimeZone),
});

export interface OrganizationCreationPolicy {
  /** E-mails autorizados a criar organizações (lista permitida). Vazia: ninguém. */
  allowedEmails: readonly string[];
}

/**
 * Cria a organização com o usuário como `owner`, na mesma transação da auditoria.
 * O id é gerado no servidor; o cliente não escolhe a organização.
 */
export async function createOrganization(
  db: Database,
  actor: AuthenticatedUser,
  input: { name: string; timezone: string },
  policy: OrganizationCreationPolicy,
): Promise<{ organizationId: string }> {
  const user = normalizeUser(actor);
  const data = parse(createOrganizationInput, input);
  const allowed = new Set(policy.allowedEmails.map((e) => e.trim().toLowerCase()));
  if (!allowed.has(user.email)) throw new TenancyError('org_creation_not_allowed');

  const organizationId = randomUUID();
  await mapDbConflicts(
    withTenant(
      db,
      organizationId,
      async (tx) => {
        await tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                             values (${organizationId}, ${data.name}, ${data.timezone}, ${user.id})`);
        await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                             values (${organizationId}, ${user.id}, ${user.email}, 'owner')`);
        await recordAudit(tx, {
          organizationId,
          actor: { type: 'user', id: user.id },
          action: 'organization.created',
          entityType: 'organization',
          entityId: organizationId,
        });
      },
      { userId: user.id },
    ),
  );
  return { organizationId };
}
