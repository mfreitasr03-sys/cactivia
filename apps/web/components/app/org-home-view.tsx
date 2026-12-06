import type { MemberRole } from '@retorna/db';
import { ROLE_HINT, ROLE_LABEL } from '../../lib/ui/roles';
import { buttonClasses } from '../ui/button';

export function OrgHomeView({
  orgId,
  role,
  memberCount,
}: {
  orgId: string;
  role: MemberRole;
  memberCount: number;
}) {
  const manager = role === 'owner' || role === 'admin';
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6">
        <h2 className="text-lg font-bold">Equipe</h2>
        <p className="mt-1 text-tinta-suave">
          {memberCount === 1
            ? 'Só você por enquanto.'
            : `${memberCount} pessoas nesta organização.`}{' '}
          {manager ? 'Convide quem vai operar a reativação e receber as oportunidades.' : null}
        </p>
        <a
          href={`/o/${orgId}/membros`}
          className={buttonClasses(manager ? 'primario' : 'secundario', 'mt-5')}
        >
          {manager ? 'Convidar e gerenciar membros' : 'Ver membros'}
        </a>
      </section>
      <section className="border-l-2 border-ambar pl-5">
        <h2 className="text-lg font-bold">Seu papel: {ROLE_LABEL[role]}</h2>
        <p className="mt-1 text-tinta-suave">{ROLE_HINT[role]}</p>
        <p className="mt-6 text-tinta-suave">
          A organização está pronta. A importação da base de clientes e as campanhas de reativação
          chegam nas próximas etapas.
        </p>
      </section>
    </div>
  );
}
