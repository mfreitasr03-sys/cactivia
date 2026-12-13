import { PendingLink } from './pending-link';
import type { MemberRole } from '@retorna/db';
import { ROLE_LABEL } from '../../lib/ui/roles';
import { Alert } from '../ui/alert';
import { CreateOrganizationForm } from './create-organization-form';

export interface OrgItem {
  id: string;
  name: string;
  status: string;
  role: MemberRole;
  membership_status: string;
}

export function OrganizationsView({
  organizations,
  canCreate,
}: {
  organizations: OrgItem[];
  canCreate: boolean;
}) {
  return (
    <div className="grid gap-10 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <section aria-labelledby="minhas">
        <h2 id="minhas" className="mb-3 text-lg font-bold">
          Suas organizações
        </h2>
        {organizations.length === 0 ? (
          <div className="rounded-[var(--radius-painel)] border border-dashed border-linha px-5 py-8">
            <p className="font-semibold">Você ainda não participa de nenhuma organização.</p>
            <p className="mt-1 text-tinta-suave">
              {canCreate
                ? 'Crie a primeira ao lado.'
                : 'Peça a um administrador da sua empresa um link de convite.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-linha rounded-[var(--radius-painel)] border border-linha bg-superficie">
            {organizations.map((o) => {
              const blocked = o.status !== 'active' || o.membership_status !== 'active';
              return (
                <li key={o.id}>
                  {blocked ? (
                    <div className="flex items-center justify-between gap-4 px-5 py-4 text-tinta-suave">
                      <span className="truncate font-semibold">{o.name}</span>
                      <span className="shrink-0 text-sm">Acesso suspenso</span>
                    </div>
                  ) : (
                    <PendingLink
                      href={`/o/${o.id}`}
                      className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-petroleo-claro/60"
                    >
                      <span className="truncate font-semibold">{o.name}</span>
                      <span className="shrink-0 text-sm text-tinta-suave">
                        {ROLE_LABEL[o.role]}
                      </span>
                    </PendingLink>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section aria-labelledby="nova">
        <h2 id="nova" className="mb-3 text-lg font-bold">
          Nova organização
        </h2>
        {canCreate ? (
          <div className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-5">
            <CreateOrganizationForm />
          </div>
        ) : (
          <Alert tone="info">
            A criação de organizações está liberada só para e-mails autorizados. Para entrar em uma
            existente, use um convite.
          </Alert>
        )}
      </section>
    </div>
  );
}
