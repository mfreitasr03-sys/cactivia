import { PendingLink } from '../../../../components/app/pending-link';
import { listRecoveryLists, RECOVERY_WRITE_ROLES } from '@retorna/core/recovery';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { CreateRecoveryListForm } from '../../../../components/app/recovery-actions';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';
import {
  CHANNEL_LABELS,
  friendlyDate,
  labelOrRaw,
  PURPOSE_LABELS,
  UNIVERSE_LABELS,
} from '../../../../lib/contacts-ui';

export const dynamic = 'force-dynamic';

/**
 * Reativação (Etapa 2.9): listas em rascunho, estilo conversas. A lista
 * prioriza quem pode ser abordado e explica por quê — nada é enviado a
 * partir dela.
 */
export default async function ReativacaoPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, role, organization } = await requireMemberPage(orgId, `/o/${orgId}/reativacao`);
  const lists = await listRecoveryLists(getDb(), { organizationId: orgId, userId: user.id });
  const canWrite = (RECOVERY_WRITE_ROLES as readonly string[]).includes(role);
  const now = new Date();

  return (
    <AppShell email={user.email} org={organization} active="reativacao">
      <PageTitle
        title="Reativação"
        intro="Listas de quem parou no CRM, ordenadas por prioridade — com o motivo de cada posição e de cada bloqueio. Nada é enviado a partir destas listas."
      />
      <div className="grid gap-5">
        {canWrite ? (
          <div>
            <CreateRecoveryListForm orgId={orgId} />
          </div>
        ) : null}
        {lists.length === 0 ? (
          <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6 text-center">
            <p className="font-semibold">Nenhuma lista ainda.</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-tinta-suave">
              {canWrite
                ? 'Crie a primeira lista para ver quem pode ser abordado, em que ordem e por quê — e quem não pode, com o motivo.'
                : 'Quando uma lista for criada nesta organização, ela aparece aqui.'}
            </p>
          </section>
        ) : (
          <ul className="grid gap-3">
            {lists.map((list) => (
              <li key={list.id}>
                <PendingLink
                  href={`/o/${orgId}/reativacao/${list.id}`}
                  className="grid min-h-11 gap-2 rounded-[var(--radius-painel)] border border-linha bg-superficie p-4 hover:border-petroleo"
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-bold" title={list.name}>
                      {list.name}
                    </span>
                    <span className="rounded-full border border-linha bg-papel px-2.5 py-0.5 text-xs font-semibold text-tinta-suave">
                      Rascunho
                    </span>
                  </span>
                  <span className="text-sm text-tinta-suave">
                    {labelOrRaw(UNIVERSE_LABELS, list.universe)}s ·{' '}
                    {labelOrRaw(PURPOSE_LABELS, list.purpose)} ·{' '}
                    {list.channels.map((c) => labelOrRaw(CHANNEL_LABELS, c)).join(', ')}
                  </span>
                  <span className="text-sm">
                    {list.lastCalculatedAt
                      ? `${list.counts.eligible} pode(m) ser abordado(s) de ${list.counts.total} · calculada em ${friendlyDate(list.lastCalculatedAt, now, organization.timezone)}`
                      : 'Ainda não calculada.'}
                  </span>
                </PendingLink>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppShell>
  );
}
