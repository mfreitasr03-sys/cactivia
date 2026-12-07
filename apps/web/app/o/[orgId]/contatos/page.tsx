import Link from 'next/link';
import { listContacts } from '@retorna/core/records';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { Alert } from '../../../../components/ui/alert';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';
import {
  maskChannelValue,
  PERMISSION_STATE_LABELS,
  summarizePermission,
} from '../../../../lib/contacts-ui';

export const dynamic = 'force-dynamic';

function fmtDate(iso: string | null): string {
  return iso
    ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
}

/**
 * Lista de contatos importados (PR 2.6c): paginada, com canais mascarados —
 * valores completos só existem no detalhe, nunca nesta resposta visual.
 */
export default async function ContatosPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{ page?: string; universe?: string }>;
}) {
  const { orgId } = await params;
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? '1') || 1);
  const universe = sp.universe === 'customer' || sp.universe === 'lead' ? sp.universe : undefined;
  const { user, organization } = await requireMemberPage(orgId, `/o/${orgId}/contatos`);
  const result = await listContacts(
    getDb(),
    { organizationId: orgId, userId: user.id },
    {
      page,
      pageSize: 20,
      universe,
    },
  );
  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
  const now = new Date();
  const qs = (p: number) =>
    `/o/${orgId}/contatos?page=${p}${universe ? `&universe=${universe}` : ''}`;

  return (
    <AppShell email={user.email} org={organization} active="contatos">
      <PageTitle
        title="Contatos"
        intro="Contatos incorporados pelas importações. Canal presente não é autorização: o estado exibido é o da permissão registrada, e a elegibilidade para abordagem é decidida na Etapa 2.7."
      />
      <div className="mb-4 flex gap-3 text-sm">
        <Link
          className={!universe ? 'font-bold text-petroleo underline' : 'text-petroleo underline'}
          href={`/o/${orgId}/contatos`}
        >
          Todos
        </Link>
        <Link
          className={
            universe === 'customer'
              ? 'font-bold text-petroleo underline'
              : 'text-petroleo underline'
          }
          href={`/o/${orgId}/contatos?universe=customer`}
        >
          Clientes
        </Link>
        <Link
          className={
            universe === 'lead' ? 'font-bold text-petroleo underline' : 'text-petroleo underline'
          }
          href={`/o/${orgId}/contatos?universe=lead`}
        >
          Leads
        </Link>
        <span className="text-tinta-suave">{result.total} contato(s)</span>
      </div>

      {result.contacts.length === 0 ? (
        <Alert tone="aviso">
          Nenhum contato encontrado. Contatos aparecem aqui depois que uma importação é processada.
        </Alert>
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-campo)] border border-linha bg-superficie">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-linha text-tinta-suave">
                <th className="px-4 py-3 font-semibold">Contato</th>
                <th className="px-4 py-3 font-semibold">Empresa</th>
                <th className="px-4 py-3 font-semibold">Canais</th>
                <th className="px-4 py-3 font-semibold">Permissão registrada</th>
                <th className="px-4 py-3 font-semibold">Última interação</th>
                <th className="px-4 py-3 font-semibold">Origem recente</th>
              </tr>
            </thead>
            <tbody>
              {result.contacts.map((c) => (
                <tr key={c.contactId} className="border-b border-linha/60 last:border-0">
                  <td className="px-4 py-3">
                    <Link
                      className="font-medium text-petroleo underline"
                      href={`/o/${orgId}/contatos/${c.contactId}`}
                    >
                      {c.fullName ?? 'Sem nome'}
                    </Link>
                    <span className="block text-xs text-tinta-suave">
                      {c.universe === 'customer' ? 'Cliente' : 'Lead'}
                    </span>
                  </td>
                  <td className="px-4 py-3">{c.companyName ?? '—'}</td>
                  <td className="px-4 py-3">
                    {c.channels.length === 0
                      ? '—'
                      : c.channels.map((ch) => (
                          <span key={ch.channel} className="block">
                            {ch.channel}: {maskChannelValue(ch.channel, ch.value)}
                            {ch.isValid ? '' : ' (inválido)'}
                          </span>
                        ))}
                  </td>
                  <td className="px-4 py-3">
                    {
                      PERMISSION_STATE_LABELS[
                        summarizePermission(c.channels.length, c.permissionTails, now)
                      ]
                    }
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{fmtDate(c.lastInteractionAt)}</td>
                  <td className="px-4 py-3">
                    {c.latestOrigin ? (
                      <Link
                        className="text-petroleo underline"
                        href={`/o/${orgId}/importacoes/${c.latestOrigin.jobId}`}
                      >
                        {c.latestOrigin.sourceName}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 ? (
        <nav className="mt-3 flex gap-3 text-sm" aria-label="Paginação">
          {page > 1 ? (
            <Link className="text-petroleo underline" href={qs(page - 1)}>
              ← Anterior
            </Link>
          ) : null}
          <span>
            Página {page} de {totalPages}
          </span>
          {page < totalPages ? (
            <Link className="text-petroleo underline" href={qs(page + 1)}>
              Próxima →
            </Link>
          ) : null}
        </nav>
      ) : null}
    </AppShell>
  );
}
