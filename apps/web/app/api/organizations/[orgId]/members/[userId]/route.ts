import type { NextRequest } from 'next/server';
import { changeMemberRole, removeMember } from '@retorna/core/tenancy';
import type { MemberRole } from '@retorna/db';
import { requireMember } from '../../../../../../lib/auth/member';
import { requireUser } from '../../../../../../lib/auth/session';
import { assertUuidParams, handle, json, readJson } from '../../../../../../lib/http';

type Ctx = { params: Promise<{ orgId: string; userId: string }> };

/** Altera o papel de um membro. */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  return handle(request, async ({ supabase, db, env }) => {
    const { orgId, userId } = await ctx.params;
    assertUuidParams(orgId, userId);
    const user = await requireUser(supabase, { revalidate: true });
    await requireMember(db, user, orgId, { requireMfaForAdmins: env.AUTH_REQUIRE_MFA_FOR_ADMINS });
    const body = await readJson(request);
    const result = await changeMemberRole(db, user, {
      organizationId: orgId,
      targetUserId: userId,
      role: body.role as MemberRole,
    });
    return json(result);
  });
}

/** Remove um membro. */
export async function DELETE(request: NextRequest, ctx: Ctx) {
  return handle(request, async ({ supabase, db, env }) => {
    const { orgId, userId } = await ctx.params;
    assertUuidParams(orgId, userId);
    const user = await requireUser(supabase, { revalidate: true });
    await requireMember(db, user, orgId, { requireMfaForAdmins: env.AUTH_REQUIRE_MFA_FOR_ADMINS });
    await removeMember(db, user, { organizationId: orgId, targetUserId: userId });
    return json({ status: 'removed' });
  });
}
