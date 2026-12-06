import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  MembershipError,
  withMember,
  withUser,
  type MemberRole,
} from '@retorna/db';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createOrganization,
  hashInvitationToken,
  INVITATION_TTL_MS,
  listMembers,
  removeMember,
  TenancyError,
  type AuthenticatedUser,
} from '../src/tenancy';
import { urls } from './env';

const db = createDatabase(urls.app, 'test-core-tenancy');
const migrator = new pg.Client({ connectionString: urls.migrator });
afterAll(async () => {
  await db.$client.end();
  await migrator.end();
});
beforeAll(() => migrator.connect());

const newUser = (): AuthenticatedUser => {
  const id = randomUUID();
  return { id, email: `${id}@x.test` };
};
const policyFor = (...users: AuthenticatedUser[]) => ({ allowedEmails: users.map((u) => u.email) });

async function expectCode(p: Promise<unknown>, code: string) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, `esperado TenancyError(${code})`).toBeInstanceOf(TenancyError);
  expect((e as TenancyError).code).toBe(code);
}

async function newOrg(owner = newUser()) {
  const { organizationId } = await createOrganization(
    db,
    owner,
    { name: 'Org teste', timezone: 'America/Sao_Paulo' },
    policyFor(owner),
  );
  return { org: organizationId, owner };
}

/** Convida e aceita: devolve o novo membro. */
async function addMember(org: string, by: AuthenticatedUser, role: MemberRole) {
  const u = newUser();
  const { token } = await createInvitation(db, by, { organizationId: org, email: u.email, role });
  await acceptInvitation(db, u, { organizationId: org, token });
  return u;
}

async function audit(org: string, reader: AuthenticatedUser) {
  return withMember(db, { organizationId: org, userId: reader.id }, async (tx) => {
    const r = await tx.execute<{
      action: string;
      actor_type: string;
      actor_id: string;
      entity_id: string;
      metadata: Record<string, unknown>;
    }>(sql`select action, actor_type, actor_id::text, entity_id, metadata
           from app.audit_log order by id`);
    return r.rows;
  });
}

async function roleOf(org: string, reader: AuthenticatedUser, userId: string) {
  return withMember(db, { organizationId: org, userId: reader.id }, async (tx) => {
    const r = await tx.execute<{ role: string }>(
      sql`select role from app.memberships where user_id = ${userId}`,
    );
    return r.rows[0]?.role ?? null;
  });
}

describe('criação de organização', () => {
  it('e-mail na lista permitida (sem diferenciar maiúsculas) cria org, owner e auditoria', async () => {
    const owner = newUser();
    const { organizationId } = await createOrganization(
      db,
      { id: owner.id, email: owner.email.toUpperCase() },
      { name: '  ACME  ', timezone: 'America/Sao_Paulo' },
      policyFor(owner),
    );
    expect(await roleOf(organizationId, owner, owner.id)).toBe('owner');
    const log = await audit(organizationId, owner);
    expect(log).toEqual([
      expect.objectContaining({
        action: 'organization.created',
        actor_type: 'user',
        actor_id: owner.id,
        entity_id: organizationId,
      }),
    ]);
  });

  it('e-mail fora da lista é recusado e nada é criado', async () => {
    const u = newUser();
    await expectCode(
      createOrganization(
        db,
        u,
        { name: 'X', timezone: 'UTC' },
        { allowedEmails: ['outro@x.test'] },
      ),
      'org_creation_not_allowed',
    );
    const mine = await withUser(db, u.id, (tx) => tx.execute(sql`select 1 from app.memberships`));
    expect(mine.rows).toHaveLength(0);
  });

  it('entrada inválida é recusada', async () => {
    const u = newUser();
    for (const input of [
      { name: '', timezone: 'UTC' },
      { name: 'X', timezone: 'Marte/Base' },
    ]) {
      await expectCode(createOrganization(db, u, input, policyFor(u)), 'invalid_input');
    }
  });
});

describe('convites', () => {
  it('guarda só o hash do token, com validade e auditoria', async () => {
    const { org, owner } = await newOrg();
    const now = new Date();
    const invitee = newUser();
    const inv = await createInvitation(
      db,
      owner,
      { organizationId: org, email: invitee.email, role: 'operator' },
      { now },
    );
    expect(inv.token.length).toBeGreaterThanOrEqual(43);
    expect(inv.expiresAt.getTime()).toBe(now.getTime() + INVITATION_TTL_MS);
    const stored = await withMember(db, { organizationId: org, userId: owner.id }, (tx) =>
      tx.execute<{ token_hash: string }>(
        sql`select token_hash from app.invitations where id = ${inv.invitationId}`,
      ),
    );
    expect(stored.rows[0]!.token_hash).toBe(hashInvitationToken(inv.token));
    expect(stored.rows[0]!.token_hash).not.toContain(inv.token);
    const log = await audit(org, owner);
    expect(log.at(-1)).toMatchObject({
      action: 'invitation.created',
      actor_id: owner.id,
      entity_id: inv.invitationId,
    });
    expect(JSON.stringify(log)).not.toContain(inv.token);
  });

  it.each(['operator', 'sales', 'viewer'] as const)('%s não convida', async (role) => {
    const { org, owner } = await newOrg();
    const m = await addMember(org, owner, role);
    await expectCode(
      createInvitation(db, m, { organizationId: org, email: newUser().email, role: 'viewer' }),
      'forbidden',
    );
  });

  it('admin convida admin, mas não owner', async () => {
    const { org, owner } = await newOrg();
    const admin = await addMember(org, owner, 'admin');
    await createInvitation(db, admin, {
      organizationId: org,
      email: newUser().email,
      role: 'admin',
    });
    await expectCode(
      createInvitation(db, admin, { organizationId: org, email: newUser().email, role: 'owner' }),
      'forbidden',
    );
  });

  it('papel desconhecido é recusado', async () => {
    const { org, owner } = await newOrg();
    await expectCode(
      createInvitation(db, owner, {
        organizationId: org,
        email: newUser().email,
        role: 'root' as MemberRole,
      }),
      'invalid_input',
    );
  });

  it('não convida quem já é membro', async () => {
    const { org, owner } = await newOrg();
    const m = await addMember(org, owner, 'viewer');
    await expectCode(
      createInvitation(db, owner, { organizationId: org, email: m.email, role: 'admin' }),
      'already_member',
    );
  });

  it('aceite cria membership com o papel do convite e auditoria do aceitante', async () => {
    const { org, owner } = await newOrg();
    const u = newUser();
    const inv = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'sales',
    });
    const r = await acceptInvitation(db, u, { organizationId: org, token: inv.token });
    expect(r).toEqual({ organizationId: org, role: 'sales', status: 'accepted' });
    expect(await roleOf(org, owner, u.id)).toBe('sales');
    expect((await audit(org, owner)).at(-1)).toMatchObject({
      action: 'invitation.accepted',
      actor_type: 'user',
      actor_id: u.id,
      entity_id: inv.invitationId,
    });
  });

  it('e-mail diferente do convite é recusado', async () => {
    const { org, owner } = await newOrg();
    const inv = await createInvitation(db, owner, {
      organizationId: org,
      email: newUser().email,
      role: 'viewer',
    });
    const other = newUser();
    await expectCode(
      acceptInvitation(db, other, { organizationId: org, token: inv.token }),
      'invitation_email_mismatch',
    );
    await expect(
      withMember(db, { organizationId: org, userId: other.id }, async () => 1),
    ).rejects.toBeInstanceOf(MembershipError);
  });

  it('convite expirado é recusado', async () => {
    const { org, owner } = await newOrg();
    const u = newUser();
    const inv = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'viewer',
    });
    await expectCode(
      acceptInvitation(
        db,
        u,
        { organizationId: org, token: inv.token },
        { now: new Date(inv.expiresAt.getTime() + 1) },
      ),
      'invitation_expired',
    );
  });

  it('uso único: outro usuário não reutiliza; o mesmo usuário repete sem efeito', async () => {
    const { org, owner } = await newOrg();
    const u = newUser();
    const inv = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'viewer',
    });
    await acceptInvitation(db, u, { organizationId: org, token: inv.token });
    const before = (await audit(org, owner)).length;
    expect((await acceptInvitation(db, u, { organizationId: org, token: inv.token })).status).toBe(
      'already_accepted',
    );
    await expectCode(
      acceptInvitation(
        db,
        { id: randomUUID(), email: u.email },
        { organizationId: org, token: inv.token },
      ),
      'invitation_used',
    );
    expect((await audit(org, owner)).length).toBe(before);
  });

  it('token inválido, de outra organização ou malformado é recusado', async () => {
    const a = await newOrg();
    const b = await newOrg();
    const u = newUser();
    const inv = await createInvitation(db, a.owner, {
      organizationId: a.org,
      email: u.email,
      role: 'viewer',
    });
    await expectCode(
      acceptInvitation(db, u, { organizationId: a.org, token: 'x'.repeat(43) }),
      'invitation_invalid',
    );
    await expectCode(
      acceptInvitation(db, u, { organizationId: b.org, token: inv.token }),
      'invitation_invalid',
    );
    await expectCode(
      acceptInvitation(db, u, { organizationId: 'nao-e-uuid', token: inv.token }),
      'invitation_invalid',
    );
  });

  it('novo convite para o mesmo e-mail revoga o anterior', async () => {
    const { org, owner } = await newOrg();
    const u = newUser();
    const first = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'viewer',
    });
    const second = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'sales',
    });
    await expectCode(
      acceptInvitation(db, u, { organizationId: org, token: first.token }),
      'invitation_revoked',
    );
    expect((await acceptInvitation(db, u, { organizationId: org, token: second.token })).role).toBe(
      'sales',
    );
  });

  it('aceites concorrentes do mesmo convite geram uma única membership', async () => {
    const { org, owner } = await newOrg();
    const u = newUser();
    const inv = await createInvitation(db, owner, {
      organizationId: org,
      email: u.email,
      role: 'viewer',
    });
    const results = await Promise.all(
      [1, 2, 3].map(() => acceptInvitation(db, u, { organizationId: org, token: inv.token })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([
      'accepted',
      'already_accepted',
      'already_accepted',
    ]);
    const n = await withMember(db, { organizationId: org, userId: owner.id }, (tx) =>
      tx.execute<{ n: number }>(
        sql`select count(*)::int as n from app.memberships where user_id = ${u.id}`,
      ),
    );
    expect(n.rows[0]!.n).toBe(1);
  });
});

describe('alteração de papel e remoção', () => {
  it('owner altera papel, com auditoria de origem e destino', async () => {
    const { org, owner } = await newOrg();
    const m = await addMember(org, owner, 'viewer');
    expect(
      await changeMemberRole(db, owner, { organizationId: org, targetUserId: m.id, role: 'admin' }),
    ).toEqual({ changed: true });
    expect(await roleOf(org, owner, m.id)).toBe('admin');
    expect((await audit(org, owner)).at(-1)).toMatchObject({
      action: 'member.role_changed',
      actor_id: owner.id,
      entity_id: m.id,
      metadata: { from: 'viewer', to: 'admin' },
    });
  });

  it('admin não promove a owner nem mexe em owner', async () => {
    const { org, owner } = await newOrg();
    const admin = await addMember(org, owner, 'admin');
    const v = await addMember(org, owner, 'viewer');
    await expectCode(
      changeMemberRole(db, admin, { organizationId: org, targetUserId: v.id, role: 'owner' }),
      'forbidden',
    );
    await expectCode(
      changeMemberRole(db, admin, { organizationId: org, targetUserId: owner.id, role: 'viewer' }),
      'forbidden',
    );
    await expectCode(
      removeMember(db, admin, { organizationId: org, targetUserId: owner.id }),
      'forbidden',
    );
    await changeMemberRole(db, admin, { organizationId: org, targetUserId: v.id, role: 'sales' });
  });

  it.each(['operator', 'sales', 'viewer'] as const)('%s não altera nem remove', async (role) => {
    const { org, owner } = await newOrg();
    const actor = await addMember(org, owner, role);
    const v = await addMember(org, owner, 'viewer');
    await expectCode(
      changeMemberRole(db, actor, { organizationId: org, targetUserId: v.id, role: 'sales' }),
      'forbidden',
    );
    await expectCode(
      removeMember(db, actor, { organizationId: org, targetUserId: v.id }),
      'forbidden',
    );
  });

  it('remoção tira o acesso e é auditada', async () => {
    const { org, owner } = await newOrg();
    const m = await addMember(org, owner, 'operator');
    await removeMember(db, owner, { organizationId: org, targetUserId: m.id });
    await expect(
      withMember(db, { organizationId: org, userId: m.id }, async () => 1),
    ).rejects.toBeInstanceOf(MembershipError);
    expect((await audit(org, owner)).at(-1)).toMatchObject({
      action: 'member.removed',
      entity_id: m.id,
      metadata: { role: 'operator' },
    });
  });

  it('último owner não é rebaixado nem removido, e nada é auditado', async () => {
    const { org, owner } = await newOrg();
    const before = (await audit(org, owner)).length;
    await expectCode(
      changeMemberRole(db, owner, { organizationId: org, targetUserId: owner.id, role: 'admin' }),
      'last_owner',
    );
    await expectCode(
      removeMember(db, owner, { organizationId: org, targetUserId: owner.id }),
      'last_owner',
    );
    expect(await roleOf(org, owner, owner.id)).toBe('owner');
    expect((await audit(org, owner)).length).toBe(before);
  });

  it('com dois owners, um pode rebaixar o outro', async () => {
    const { org, owner } = await newOrg();
    const owner2 = await addMember(org, owner, 'owner');
    await changeMemberRole(db, owner, {
      organizationId: org,
      targetUserId: owner2.id,
      role: 'admin',
    });
    expect(await roleOf(org, owner, owner2.id)).toBe('admin');
  });

  it('acesso entre organizações é recusado', async () => {
    const a = await newOrg();
    const b = await newOrg();
    const memberB = await addMember(b.org, b.owner, 'viewer');
    // owner de B agindo em A
    await expect(
      changeMemberRole(db, b.owner, {
        organizationId: a.org,
        targetUserId: a.owner.id,
        role: 'viewer',
      }),
    ).rejects.toBeInstanceOf(MembershipError);
    await expect(
      createInvitation(db, b.owner, {
        organizationId: a.org,
        email: newUser().email,
        role: 'viewer',
      }),
    ).rejects.toBeInstanceOf(MembershipError);
    // owner de A mirando usuário que só existe em B
    await expectCode(
      removeMember(db, a.owner, { organizationId: a.org, targetUserId: memberB.id }),
      'member_not_found',
    );
    expect(await roleOf(b.org, b.owner, memberB.id)).toBe('viewer');
  });
});

describe('atomicidade com a auditoria', () => {
  it('se a gravação da auditoria falhar, a operação é desfeita', async () => {
    const { org, owner } = await newOrg();
    const m = await addMember(org, owner, 'viewer');
    // Falha injetada no banco (papel de migração, dono da tabela) só para este teste.
    await migrator.query(`
      create or replace function app.test_fail_audit() returns trigger language plpgsql as $$
      begin raise exception 'falha injetada'; end $$;
      create trigger test_fail_audit before insert on app.audit_log for each row
        when (new.action = 'member.removed') execute function app.test_fail_audit();`);
    try {
      await expect(
        removeMember(db, owner, { organizationId: org, targetUserId: m.id }),
      ).rejects.toThrow();
      expect(await roleOf(org, owner, m.id)).toBe('viewer');
    } finally {
      await migrator.query(`drop trigger test_fail_audit on app.audit_log;
                            drop function app.test_fail_audit();`);
    }
  });
});

describe('concorrência do último owner', () => {
  const settle = (ps: Promise<unknown>[]) => Promise.allSettled(ps);
  const activeOwners = (org: string, reader: AuthenticatedUser) =>
    withMember(db, { organizationId: org, userId: reader.id }, async (tx) => {
      const r = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from app.memberships where role = 'owner' and status = 'active'`,
      );
      return r.rows[0]!.n;
    });

  it('dois owners rebaixando um ao outro ao mesmo tempo: sempre resta um owner', async () => {
    for (let i = 0; i < 3; i++) {
      const { org, owner: a } = await newOrg();
      const b = await addMember(org, a, 'owner');
      const results = await settle([
        changeMemberRole(db, a, { organizationId: org, targetUserId: b.id, role: 'admin' }),
        changeMemberRole(db, b, { organizationId: org, targetUserId: a.id, role: 'admin' }),
      ]);
      const failed = results.filter((r) => r.status === 'rejected');
      expect(failed.length).toBeGreaterThanOrEqual(1);
      for (const f of failed) {
        expect(((f as PromiseRejectedResult).reason as TenancyError).code).toMatch(
          /last_owner|concurrent_modification|forbidden/,
        );
      }
      const survivor = results[0]!.status === 'fulfilled' ? a : b;
      expect(await activeOwners(org, survivor)).toBe(1);
    }
  });

  it('dois owners se removendo/rebaixando a si mesmos ao mesmo tempo: sempre resta um owner', async () => {
    for (let i = 0; i < 3; i++) {
      const { org, owner: a } = await newOrg();
      const b = await addMember(org, a, 'owner');
      const results = await settle([
        changeMemberRole(db, a, { organizationId: org, targetUserId: a.id, role: 'viewer' }),
        removeMember(db, b, { organizationId: org, targetUserId: b.id }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(1);
      const reader = results[1]!.status === 'fulfilled' ? a : b;
      expect(await activeOwners(org, reader)).toBe(1);
    }
  });
});

describe('listagem de membros', () => {
  it('todos os papéis ativos veem a lista, com o próprio papel', async () => {
    const { org, owner } = await newOrg();
    for (const role of ['admin', 'operator', 'sales', 'viewer'] as const) {
      const m = await addMember(org, owner, role);
      const r = await listMembers(db, m, { organizationId: org });
      expect(r.viewerRole).toBe(role);
      expect(r.members.map((x) => x.userId)).toContain(owner.id);
      expect(r.members[0]).toMatchObject({ userId: owner.id, role: 'owner', status: 'active' });
    }
  });

  it('não membro e membro de outra organização não listam', async () => {
    const a = await newOrg();
    const b = await newOrg();
    await expect(listMembers(db, newUser(), { organizationId: a.org })).rejects.toBeInstanceOf(
      MembershipError,
    );
    await expect(listMembers(db, b.owner, { organizationId: a.org })).rejects.toBeInstanceOf(
      MembershipError,
    );
  });
});
