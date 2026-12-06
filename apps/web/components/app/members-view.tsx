import type { MemberRole } from '@retorna/db';
import { MANAGER_ROLES } from '../../lib/ui/roles';
import { InviteForm } from './invite-form';
import { MemberRow, type MemberRowData } from './member-row';

/** Espelha a matriz do servidor só para exibir controles; o servidor valida toda ação. */
function assignable(viewer: MemberRole): MemberRole[] {
  if (viewer === 'owner') return ['owner', 'admin', 'operator', 'sales', 'viewer'];
  if (viewer === 'admin') return ['admin', 'operator', 'sales', 'viewer'];
  return [];
}
function manages(viewer: MemberRole, target: MemberRole) {
  return viewer === 'owner' || (viewer === 'admin' && target !== 'owner');
}

export function MembersView({
  orgId,
  viewerId,
  viewerRole,
  members,
  initialInviteLink,
}: {
  orgId: string;
  viewerId: string;
  viewerRole: MemberRole;
  members: MemberRowData[];
  initialInviteLink?: string;
}) {
  const isManager = MANAGER_ROLES.includes(viewerRole);
  const roles = assignable(viewerRole);
  return (
    <div className={isManager ? 'grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : ''}>
      {isManager ? (
        <section
          aria-labelledby="convidar"
          className="order-first rounded-[var(--radius-painel)] border border-linha bg-superficie p-5 lg:order-last lg:self-start"
        >
          <h2 id="convidar" className="mb-4 text-lg font-bold">
            Convidar pessoa
          </h2>
          <InviteForm orgId={orgId} assignableRoles={roles} initialLink={initialInviteLink} />
        </section>
      ) : null}
      <section aria-labelledby="lista">
        <h2 id="lista" className="mb-3 text-lg font-bold">
          {members.length} {members.length === 1 ? 'membro' : 'membros'}
        </h2>
        <ul className="divide-y divide-linha rounded-[var(--radius-painel)] border border-linha bg-superficie">
          {members.map((m) => (
            <MemberRow
              key={m.userId}
              orgId={orgId}
              member={m}
              isSelf={m.userId === viewerId}
              canManage={manages(viewerRole, m.role)}
              assignableRoles={roles}
            />
          ))}
        </ul>
        {!isManager ? (
          <p className="mt-4 text-sm text-tinta-suave">
            Só proprietários e administradores convidam e gerenciam membros.
          </p>
        ) : null}
      </section>
    </div>
  );
}
