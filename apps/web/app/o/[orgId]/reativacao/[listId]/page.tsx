import { PendingLink } from '../../../../../components/app/pending-link';
import { notFound } from 'next/navigation';
import { isUuid } from '../../../../../lib/http';
import {
  getRecoveryList,
  RecoveryError,
  RECOVERY_WRITE_ROLES,
  type RecoveryCandidateView,
} from '@retorna/core/recovery';
import { AppShell, PageTitle } from '../../../../../components/app/app-shell';
import { RecalculateButton } from '../../../../../components/app/recovery-actions';
import { SearchForm } from '../../../../../components/app/search-form';
import { formatDateTime } from '../../../../../lib/dates-ui';
import { Alert } from '../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../lib/auth/page';
import { getDb } from '../../../../../lib/db';
import {
  CHANNEL_LABELS,
  contactInitials,
  ELIGIBILITY_REASON_LABELS,
  labelOrRaw,
  normalizeSearchParam,
  PURPOSE_LABELS,
  UNIVERSE_LABELS,
} from '../../../../../lib/contacts-ui';
import {
  CANDIDATE_STATE_LABELS,
  mainReasonLabel,
  STRATEGY_LABELS,
} from '../../../../../lib/recovery-ui';

export const dynamic = 'force-dynamic';

const BADGE_CLASSES: Record<string, string> = {
  eligible: 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  blocked: 'bg-erro-claro text-erro',
  ineligible: 'bg-ambar-claro text-tinta',
  unknown: 'border border-linha bg-papel text-tinta-suave',
};

function CandidateItem({
  orgId,
  listId,
  candidate,
}: {
  orgId: string;
  listId: string;
  candidate: RecoveryCandidateView;
}) {
  const initials = contactInitials(candidate.fullName);
  const eligible = candidate.eligibilityResult === 'eligible';
  const reason = eligible
    ? mainReasonLabel(candidate.priorityFactors)
    : labelOrRaw(ELIGIBILITY_REASON_LABELS, candidate.eligibilityReason);
  const channels = candidate.channels
    .map((c) => `${labelOrRaw(CHANNEL_LABELS, c.channel)} ${c.maskedValue}`)
    .join(' · ');
  return (
    <li>
      <PendingLink
        href={`/o/${orgId}/reativacao/${listId}/${candidate.contactId}`}
        className="flex min-h-12 items-center gap-3 rounded-[var(--radius-painel)] border border-linha bg-superficie p-3 hover:border-petroleo"
      >
        <span
          aria-hidden="true"
          className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-petroleo-claro text-base font-bold text-petroleo-escuro dark:text-petroleo"
        >
          {initials ?? '•'}
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-bold" title={candidate.fullName ?? undefined}>
              {candidate.fullName ?? 'Sem nome'}
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${BADGE_CLASSES[candidate.eligibilityResult] ?? BADGE_CLASSES.unknown}`}
            >
              {labelOrRaw(CANDIDATE_STATE_LABELS, candidate.eligibilityResult)}
            </span>
            {candidate.requiresHumanReview ? (
              <span className="rounded-full bg-ambar-claro px-2.5 py-0.5 text-xs font-semibold text-tinta">
                Revisão humana
              </span>
            ) : null}
          </span>
          <span className="truncate text-sm text-tinta-suave">
            {[candidate.companyName, labelOrRaw(UNIVERSE_LABELS, candidate.universe)]
              .filter(Boolean)
              .join(' · ')}
            {channels ? ` · ${channels}` : ''}
          </span>
          <span className="truncate text-sm">
            {eligible && candidate.strategy
              ? `${labelOrRaw(STRATEGY_LABELS, candidate.strategy)}${reason ? ` — ${reason}` : ''}`
              : reason}
          </span>
        </span>
        {eligible && candidate.priorityScore !== null ? (
          <span className="shrink-0 text-right">
            <span className="block text-lg font-bold">{candidate.priorityScore}</span>
            <span className="block text-xs text-tinta-suave">pontos</span>
          </span>
        ) : null}
      </PendingLink>
    </li>
  );
}

/**
 * Detalhe da lista (Etapa 2.9): elegíveis ordenados com motivo, não
 * elegíveis depois, sem nota e com o motivo. Rascunho — nada é enviado.
 */
export default async function ReativacaoListaPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; listId: string }>;
  searchParams: Promise<{
    page?: string | string[];
    filtro?: string | string[];
    q?: string | string[];
  }>;
}) {
  const { orgId, listId } = await params;
  if (!isUuid(listId)) notFound();
  const sp = await searchParams;
  const page = Math.max(1, Number(normalizeSearchParam(sp.page) ?? '1') || 1);
  const filtroParam = normalizeSearchParam(sp.filtro);
  const filter =
    filtroParam === 'eligible' || filtroParam === 'not_eligible' ? filtroParam : undefined;
  const query = normalizeSearchParam(sp.q)?.slice(0, 100);
  const { user, role, organization } = await requireMemberPage(
    orgId,
    `/o/${orgId}/reativacao/${listId}`,
  );
  let detail;
  try {
    detail = await getRecoveryList(getDb(), { organizationId: orgId, userId: user.id }, listId, {
      page,
      pageSize: 20,
      filter,
      query,
    });
  } catch (e) {
    if (e instanceof RecoveryError && e.code === 'list_not_found') notFound();
    throw e;
  }
  const { list, candidates, total } = detail;
  const counts = list.counts;
  const canWrite = (RECOVERY_WRITE_ROLES as readonly string[]).includes(role);
  const totalPages = Math.max(1, Math.ceil(total / detail.pageSize));
  const chip = (active: boolean) =>
    `inline-flex min-h-12 items-center rounded-full px-4 text-sm font-semibold ${
      active
        ? 'bg-petroleo text-sobre-acento'
        : 'border border-linha bg-superficie text-tinta-suave hover:text-tinta'
    }`;
  const hrefFor = (next: { filtro?: string; page?: number }) => {
    const qs = new URLSearchParams();
    const f = next.filtro ?? filter;
    if (f) qs.set('filtro', f);
    if (query) qs.set('q', query);
    if (next.page && next.page > 1) qs.set('page', String(next.page));
    const s = qs.toString();
    return `/o/${orgId}/reativacao/${listId}${s ? `?${s}` : ''}`;
  };

  return (
    <AppShell email={user.email} org={organization} active="reativacao">
      <PageTitle
        title={list.name}
        intro={`${labelOrRaw(UNIVERSE_LABELS, list.universe)}s · ${labelOrRaw(PURPOSE_LABELS, list.purpose)} · ${list.channels.map((c) => labelOrRaw(CHANNEL_LABELS, c)).join(', ')}`}
      />
      <div className="grid gap-5">
        <Alert tone="info">
          Rascunho — nada é enviado a partir desta lista.{' '}
          {list.lastCalculatedAt
            ? `Calculada em ${formatDateTime(list.lastCalculatedAt, organization.timezone)}. Se a base mudou desde então, recalcule para atualizar a foto.`
            : 'Esta lista ainda não foi calculada.'}
        </Alert>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-tinta-suave">
            {counts.total} contato(s): {counts.eligible} pode(m) abordar · {counts.blocked}{' '}
            bloqueado(s) · {counts.ineligible} sem permissão · {counts.unknown} não confirmado(s).
          </p>
          {canWrite ? <RecalculateButton orgId={orgId} listId={listId} /> : null}
          <PendingLink
            href={`/o/${orgId}/reativacao/${listId}/diagnostico`}
            className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 text-sm font-semibold"
          >
            Diagnóstico e bot
          </PendingLink>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <PendingLink className={chip(!filter)} href={hrefFor({ filtro: '' })}>
            Todos
          </PendingLink>
          <PendingLink
            className={chip(filter === 'eligible')}
            href={hrefFor({ filtro: 'eligible' })}
          >
            Pode abordar
          </PendingLink>
          <PendingLink
            className={chip(filter === 'not_eligible')}
            href={hrefFor({ filtro: 'not_eligible' })}
          >
            Não pode abordar
          </PendingLink>
          <SearchForm
            action={`/o/${orgId}/reativacao/${listId}`}
            className="flex flex-1 gap-2"
            submitClassName={`${chip(false)} disabled:opacity-60`}
          >
            {filter ? <input type="hidden" name="filtro" value={filter} /> : null}
            <input
              key={query ?? ''}
              type="search"
              name="q"
              defaultValue={query ?? ''}
              placeholder="Buscar por nome ou empresa"
              aria-label="Buscar por nome ou empresa"
              className="min-h-12 min-w-0 flex-1 rounded-full border border-linha bg-superficie px-4 text-base"
            />
          </SearchForm>
        </div>
        {candidates.length === 0 ? (
          <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6 text-center">
            <p className="font-semibold">
              {query
                ? 'Nenhum contato encontrado para essa busca.'
                : filter === 'eligible' && counts.total > 0
                  ? 'Ninguém pode ser abordado nesta lista por enquanto.'
                  : 'Nenhum contato neste recorte.'}
            </p>
            <p className="mx-auto mt-2 max-w-md text-sm text-tinta-suave">
              {filter === 'eligible' && counts.total > 0
                ? `${counts.blocked} bloqueado(s), ${counts.ineligible} sem permissão comprovada e ${counts.unknown} não confirmado(s). Sem permissão comprovada, ninguém entra como abordável.`
                : 'Importe contatos ou recalcule a lista depois de atualizar a base.'}
            </p>
          </section>
        ) : (
          <ul className="grid gap-3">
            {candidates.map((candidate) => (
              <CandidateItem
                key={candidate.candidateId}
                orgId={orgId}
                listId={listId}
                candidate={candidate}
              />
            ))}
          </ul>
        )}
        {totalPages > 1 ? (
          <nav aria-label="Páginas da lista" className="flex items-center justify-between gap-3">
            {page > 1 ? (
              <PendingLink className={chip(false)} href={hrefFor({ page: page - 1 })}>
                Anterior
              </PendingLink>
            ) : (
              <span />
            )}
            <span className="text-sm text-tinta-suave">
              Página {page} de {totalPages}
            </span>
            {page < totalPages ? (
              <PendingLink className={chip(false)} href={hrefFor({ page: page + 1 })}>
                Próxima
              </PendingLink>
            ) : (
              <span />
            )}
          </nav>
        ) : null}
        <p className="text-sm text-tinta-suave">
          Os pontos ordenam a lista e são explicados fator a fator ao tocar em cada contato — não
          são chance de resposta. Quem não pode ser abordado aparece sem pontos, com o motivo.
        </p>
      </div>
    </AppShell>
  );
}
