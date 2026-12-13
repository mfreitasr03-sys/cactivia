import { PendingLink } from '../../../../components/app/pending-link';
import { SearchForm } from '../../../../components/app/search-form';
import { listContacts } from '@retorna/core/records';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { Alert } from '../../../../components/ui/alert';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';
import {
  CHANNEL_LABELS,
  contactsHref,
  contactInitials,
  friendlyDate,
  labelOrRaw,
  maskChannelValue,
  normalizeSearchParam,
  PERMISSION_STATE_LABELS,
  summarizePermission,
  UNIVERSE_LABELS,
  type PermissionDisplayState,
} from '../../../../lib/contacts-ui';

export const dynamic = 'force-dynamic';

/** Selo de permissão: cores só por token, legíveis nos dois temas. */
const BADGE_CLASSES: Record<PermissionDisplayState, string> = {
  granted: 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  revoked: 'bg-erro-claro text-erro',
  expired: 'bg-ambar-claro text-tinta',
  no_evidence: 'bg-ambar-claro text-tinta',
  no_channel: 'border border-linha bg-papel text-tinta-suave',
};

function Avatar({ fullName }: { fullName: string | null }) {
  const initials = contactInitials(fullName);
  return (
    <span
      aria-hidden="true"
      className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-petroleo-claro text-base font-bold text-petroleo-escuro dark:text-petroleo"
    >
      {initials ?? (
        <svg
          viewBox="0 0 24 24"
          className="h-6 w-6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
        >
          <circle cx="12" cy="8" r="3.5" />
          <path d="M5 20c1.2-3.2 3.8-4.8 7-4.8s5.8 1.6 7 4.8" strokeLinecap="round" />
        </svg>
      )}
    </span>
  );
}

/**
 * Lista de contatos importados (PR 2.6c; F2: lista estilo conversas):
 * paginada, com busca por nome/empresa e canais mascarados — valores
 * completos só existem no detalhe, nunca nesta resposta visual.
 */
export default async function ContatosPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{
    page?: string | string[];
    universe?: string | string[];
    q?: string | string[];
  }>;
}) {
  const { orgId } = await params;
  const sp = await searchParams;
  // Parâmetro repetido na URL chega como array: normalizeSearchParam o trata
  // como ausente (nunca erro) para page, universe e q.
  const page = Math.max(1, Number(normalizeSearchParam(sp.page) ?? '1') || 1);
  const universeParam = normalizeSearchParam(sp.universe);
  const universe =
    universeParam === 'customer' || universeParam === 'lead' ? universeParam : undefined;
  const query = normalizeSearchParam(sp.q)?.slice(0, 100);
  const { user, organization } = await requireMemberPage(orgId, `/o/${orgId}/contatos`);
  const result = await listContacts(
    getDb(),
    { organizationId: orgId, userId: user.id },
    {
      page,
      pageSize: 20,
      universe,
      query,
    },
  );
  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
  const now = new Date();
  const base = `/o/${orgId}/contatos`;
  // "Todos" é universe ausente de verdade (contactsHref não carrega filtro).
  const chip = (label: string, u: string | undefined) => {
    const active = universe === u;
    return (
      <PendingLink
        href={contactsHref(base, { universe: u, query })}
        ariaCurrent={active ? 'page' : undefined}
        className={`inline-flex min-h-12 items-center rounded-full px-4 text-sm font-semibold ${
          active
            ? 'bg-petroleo text-sobre-acento'
            : 'border border-linha bg-superficie text-tinta-suave hover:text-tinta'
        }`}
      >
        {label}
      </PendingLink>
    );
  };

  return (
    <AppShell email={user.email} org={organization} active="contatos">
      <div className="mx-auto max-w-3xl">
        <PageTitle
          title="Contatos"
          intro="Contatos incorporados pelas importações. Canal presente não é autorização: o estado exibido é o da permissão registrada, e quem pode ser abordado é decidido contato a contato, com o motivo."
        />

        <SearchForm
          action={base}
          className="mb-4 flex gap-2"
          submitClassName="min-h-12 shrink-0 rounded-full bg-petroleo px-4 text-sm font-semibold text-sobre-acento hover:opacity-90 disabled:opacity-60"
        >
          {universe ? <input type="hidden" name="universe" value={universe} /> : null}
          <label className="sr-only" htmlFor="busca-contatos">
            Buscar por nome ou empresa
          </label>
          <input
            key={query ?? ''}
            id="busca-contatos"
            type="search"
            name="q"
            defaultValue={query ?? ''}
            placeholder="Buscar por nome ou empresa"
            className="min-h-12 min-w-0 flex-1 rounded-full border border-linha bg-superficie px-4 text-base text-tinta placeholder:text-tinta-suave"
          />
          {query ? (
            <PendingLink
              href={contactsHref(base, { universe })}
              className="inline-flex min-h-12 shrink-0 items-center rounded-full border border-linha bg-superficie px-4 text-sm font-semibold text-tinta-suave hover:text-tinta"
            >
              Limpar
            </PendingLink>
          ) : null}
        </SearchForm>

        <div className="mb-4 flex flex-wrap items-center gap-2">
          {chip('Todos', undefined)}
          {chip('Clientes', 'customer')}
          {chip('Leads', 'lead')}
          <span className="ml-auto text-sm text-tinta-suave">{result.total} contato(s)</span>
        </div>

        {result.contacts.length === 0 ? (
          <Alert tone="aviso">
            {query ? (
              <>
                Nenhum contato encontrado para “{query}”
                {universe ? ` em ${universe === 'lead' ? 'Leads' : 'Clientes'}` : ''}.{' '}
                <PendingLink className="underline" href={base}>
                  Limpar busca e filtro
                </PendingLink>
              </>
            ) : (
              <>
                Nenhum contato encontrado. Contatos aparecem aqui depois que uma importação é
                processada.{' '}
                <PendingLink className="underline" href={`/o/${orgId}/importacoes`}>
                  Ir para Importações
                </PendingLink>
              </>
            )}
          </Alert>
        ) : (
          <ul className="divide-y divide-linha/60 overflow-hidden rounded-[var(--radius-painel)] border border-linha bg-superficie">
            {result.contacts.map((c) => {
              const state = summarizePermission(c.channels.length, c.permissionTails, now);
              return (
                <li key={c.contactId}>
                  <PendingLink
                    href={`${base}/${c.contactId}`}
                    className="flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-petroleo-claro/50"
                  >
                    <Avatar fullName={c.fullName} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="truncate font-semibold" title={c.fullName ?? undefined}>
                          {c.fullName ?? 'Sem nome'}
                        </span>
                        {c.lastInteractionAt ? (
                          <span className="ml-auto shrink-0 text-xs text-tinta-suave">
                            {friendlyDate(c.lastInteractionAt, now, organization.timezone)}
                          </span>
                        ) : null}
                      </span>
                      <span className="block truncate text-sm text-tinta-suave">
                        {[c.companyName, labelOrRaw(UNIVERSE_LABELS, c.universe)]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {c.channels.length > 0 ? (
                        <span className="block truncate text-sm text-tinta-suave">
                          {c.channels
                            .map(
                              (ch) =>
                                `${labelOrRaw(CHANNEL_LABELS, ch.channel)} ${maskChannelValue(ch.channel, ch.value)}${ch.isValid ? '' : ' (inválido)'}`,
                            )
                            .join(' · ')}
                        </span>
                      ) : null}
                      <span className="mt-1 flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${BADGE_CLASSES[state]}`}
                        >
                          {PERMISSION_STATE_LABELS[state]}
                        </span>
                        {c.latestOrigin ? (
                          <span className="truncate text-xs text-tinta-suave">
                            via {c.latestOrigin.sourceName}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </PendingLink>
                </li>
              );
            })}
          </ul>
        )}

        {totalPages > 1 ? (
          <nav className="mt-4 flex items-center gap-3 text-sm" aria-label="Paginação">
            {page > 1 ? (
              <PendingLink
                className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 font-semibold text-petroleo"
                href={contactsHref(base, { page: page - 1, universe, query })}
              >
                ← Anterior
              </PendingLink>
            ) : null}
            <span className="text-tinta-suave">
              Página {page} de {totalPages}
            </span>
            {page < totalPages ? (
              <PendingLink
                className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 font-semibold text-petroleo"
                href={contactsHref(base, { page: page + 1, universe, query })}
              >
                Próxima →
              </PendingLink>
            ) : null}
          </nav>
        ) : null}
      </div>
    </AppShell>
  );
}
