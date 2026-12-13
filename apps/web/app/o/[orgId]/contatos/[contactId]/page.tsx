import { notFound } from 'next/navigation';
import { PendingLink } from '../../../../../components/app/pending-link';
import { isUuid } from '../../../../../lib/http';
import { getContactDetail } from '@retorna/core/records';
import { evaluateContactEligibility } from '@retorna/core/policy';
import { getSuppressionKeyring } from '../../../../../lib/suppression';
import {
  CHANNEL_LABELS,
  DEAL_STATUS_LABELS,
  formatMoney,
  maskChannelValue,
  contactInitials,
  DIRECTION_LABELS,
  ELIGIBILITY_REASON_LABELS,
  ELIGIBILITY_RESULT_LABELS,
  labelOrRaw,
  LEGAL_BASIS_LABELS,
  PERMISSION_SOURCE_LABELS,
  PERMISSION_STATE_LABELS,
  PURPOSE_LABELS,
  tailDisplayState,
  TIMELINE_TYPE_LABELS,
  UNIVERSE_LABELS,
  type PermissionDisplayState,
} from '../../../../../lib/contacts-ui';
import { AppShell, PageTitle } from '../../../../../components/app/app-shell';
import { Alert } from '../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../lib/auth/page';
import { getDb } from '../../../../../lib/db';
import { formatDateTime } from '../../../../../lib/dates-ui';

export const dynamic = 'force-dynamic';

// Horários sempre no fuso da organização (o servidor roda em UTC).
function fmtDate(iso: string | null, timeZone: string): string {
  return formatDateTime(iso, timeZone);
}

function isContactNotFound(e: unknown): boolean {
  return (
    e instanceof Error &&
    e.name === 'RecordsError' &&
    (e as { code?: unknown }).code === 'contact_not_found'
  );
}

const BADGE_CLASSES: Record<PermissionDisplayState, string> = {
  granted: 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo',
  revoked: 'bg-erro-claro text-erro',
  expired: 'bg-ambar-claro text-tinta',
  no_evidence: 'bg-ambar-claro text-tinta',
  no_channel: 'border border-linha bg-papel text-tinta-suave',
};

function StateBadge({ state }: { state: PermissionDisplayState }) {
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${BADGE_CLASSES[state]}`}
    >
      {PERMISSION_STATE_LABELS[state]}
    </span>
  );
}

function Avatar({ fullName }: { fullName: string | null }) {
  const initials = contactInitials(fullName);
  return (
    <span
      aria-hidden="true"
      className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-petroleo-claro text-lg font-bold text-petroleo-escuro dark:text-petroleo"
    >
      {initials ?? (
        <svg
          viewBox="0 0 24 24"
          className="h-7 w-7"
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
 * Detalhe do contato (PR 2.6c; F2: cabeçalho estilo conversa e linha do
 * tempo em balões): dados essenciais, canais mascarados como na lista
 * (decisão reversível pós-teste da demo: nenhum valor completo na tela),
 * origem permanente das importações e o estado da permissão registrada por
 * canal e finalidade — sem transformar permissão em elegibilidade.
 */
export default async function ContatoDetailPage({
  params,
}: {
  params: Promise<{ orgId: string; contactId: string }>;
}) {
  const { orgId, contactId } = await params;
  if (!isUuid(contactId)) notFound();
  const backPath = `/o/${orgId}/contatos`;
  const { user, organization } = await requireMemberPage(orgId, `${backPath}/${contactId}`);
  let detail: Awaited<ReturnType<typeof getContactDetail>> | null = null;
  try {
    detail = await getContactDetail(getDb(), { organizationId: orgId, userId: user.id }, contactId);
  } catch (e) {
    if (!isContactNotFound(e)) throw e;
  }

  if (!detail) {
    return (
      <AppShell email={user.email} org={organization} active="contatos">
        <PageTitle title="Contato" />
        <Alert tone="erro">
          Contato não encontrado nesta organização.{' '}
          <PendingLink className="underline" href={backPath}>
            Voltar para a lista
          </PendingLink>
        </Alert>
      </AppShell>
    );
  }

  const now = new Date();
  // Associação por DESTINO (contact_channel), nunca só pelo tipo do canal:
  // um contato pode ter dois e-mails/telefones com permissões distintas.
  // Elegibilidade: avaliação por destino × finalidade, no
  // servidor, ao renderizar. É informativa — não autoriza envio.
  const eligibility = new Map<
    string,
    Map<string, Awaited<ReturnType<typeof evaluateContactEligibility>>>
  >();
  for (const ch of detail.channels) {
    const byPurpose = new Map<string, Awaited<ReturnType<typeof evaluateContactEligibility>>>();
    for (const purpose of ['commercial_reactivation', 'service_followup']) {
      byPurpose.set(
        purpose,
        await evaluateContactEligibility(
          getDb(),
          { organizationId: orgId, userId: user.id },
          getSuppressionKeyring(),
          { contactChannelId: ch.id, purpose },
        ),
      );
    }
    eligibility.set(ch.id, byPurpose);
  }

  const permsByChannelId = new Map<string, typeof detail.permissions>();
  for (const p of detail.permissions) {
    permsByChannelId.set(p.contactChannelId, [
      ...(permsByChannelId.get(p.contactChannelId) ?? []),
      p,
    ]);
  }

  const meta = [
    labelOrRaw(UNIVERSE_LABELS, detail.universe),
    detail.companyName,
    detail.lifecycleStage ? `etapa: ${detail.lifecycleStage}` : null,
    detail.ownerName ? `responsável: ${detail.ownerName}` : null,
  ].filter(Boolean);

  return (
    <AppShell email={user.email} org={organization} active="contatos">
      <div className="mx-auto max-w-3xl">
        <p className="mb-4 text-sm">
          <PendingLink
            className="inline-flex min-h-12 items-center font-semibold text-petroleo"
            href={backPath}
          >
            ← Voltar para os contatos
          </PendingLink>
        </p>

        <header className="flex items-center gap-4 rounded-[var(--radius-painel)] border border-linha bg-superficie p-4">
          <Avatar fullName={detail.fullName} />
          <div className="min-w-0">
            <h1 className="truncate text-xl font-bold" title={detail.fullName ?? undefined}>
              {detail.fullName ?? 'Sem nome'}
            </h1>
            <p className="truncate text-sm text-tinta-suave">{meta.join(' · ')}</p>
            <p className="mt-1 text-sm text-tinta-suave">
              Última interação: {fmtDate(detail.lastInteractionAt, organization.timezone)} ·
              Cadastrado em: {fmtDate(detail.createdAt, organization.timezone)}
            </p>
          </div>
        </header>

        {detail.hasSensitiveData ? (
          <div className="mt-4">
            <Alert tone="aviso">
              Este contato tem dado sensível sinalizado na importação. O conteúdo fica restrito ao
              staging da importação e nunca é exibido aqui.
            </Alert>
          </div>
        ) : null}

        <section aria-label="Canais e permissões" className="mt-6">
          <h2 className="text-base font-bold">Canais e permissões</h2>
          <p className="mt-1 text-sm text-tinta-suave">
            Estado da permissão registrada e, abaixo, quem pode ser abordado em cada finalidade. Os
            canais aparecem mascarados, como na lista. A exibição é informativa: uma futura
            tentativa de envio reavalia a permissão no momento do envio.
          </p>
          {detail.channels.length === 0 ? (
            <p className="mt-2 text-sm">Sem canal de contato registrado para este contato.</p>
          ) : (
            <div className="mt-3 grid gap-4">
              {detail.channels.map((ch) => {
                const perms = permsByChannelId.get(ch.id) ?? [];
                return (
                  <div
                    key={ch.id}
                    className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4"
                  >
                    <p className="font-semibold break-all">
                      {labelOrRaw(CHANNEL_LABELS, ch.channel)}:{' '}
                      {maskChannelValue(ch.channel, ch.value)}
                      {ch.isValid ? '' : ' (valor inválido)'}
                    </p>
                    {perms.length === 0 ? (
                      <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-tinta-suave">
                        <StateBadge state="no_evidence" />
                        Nenhum registro de permissão para este canal. A presença do canal não é
                        autorização de contato.
                      </p>
                    ) : (
                      <ul className="mt-3 grid gap-3 text-sm">
                        {perms.map((p) => {
                          const state = tailDisplayState(p, now);
                          return (
                            <li key={p.purpose} className="grid gap-1">
                              <span className="flex flex-wrap items-center gap-2">
                                <StateBadge state={state} />
                                <strong>{labelOrRaw(PURPOSE_LABELS, p.purpose)}</strong>
                              </span>
                              <span className="text-tinta-suave">
                                {[
                                  p.legalBasis
                                    ? `base legal: ${labelOrRaw(LEGAL_BASIS_LABELS, p.legalBasis)}`
                                    : null,
                                  p.capturedAt
                                    ? `capturada em ${fmtDate(p.capturedAt, organization.timezone)}`
                                    : null,
                                  p.expiresAt
                                    ? `validade: ${fmtDate(p.expiresAt, organization.timezone)}`
                                    : null,
                                  `origem: ${labelOrRaw(PERMISSION_SOURCE_LABELS, p.source)}`,
                                  p.hasAttestation ? 'com atestado do responsável' : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <div className="mt-3 border-t border-linha pt-3">
                      <p className="text-sm font-semibold">Elegibilidade por finalidade</p>
                      <ul className="mt-2 grid gap-2 text-sm">
                        {[...(eligibility.get(ch.id)?.entries() ?? [])].map(([purpose, d]) => (
                          <li
                            key={purpose}
                            className={`rounded-[var(--radius-campo)] px-3 py-2 ${
                              d.result === 'eligible'
                                ? 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo'
                                : 'bg-papel text-tinta'
                            }`}
                          >
                            <strong>{ELIGIBILITY_RESULT_LABELS[d.result] ?? d.result}</strong>
                            {' · '}
                            {labelOrRaw(PURPOSE_LABELS, purpose)}
                            <span className="block text-tinta-suave">
                              Motivo: {ELIGIBILITY_REASON_LABELS[d.reason] ?? d.reason} · avaliado
                              em {fmtDate(d.evaluatedAt, organization.timezone)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section aria-label="Interações" className="mt-6">
          <h2 className="text-base font-bold">Interações ({detail.timeline.total})</h2>
          {detail.timeline.recent.length === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">Nenhuma interação registrada.</p>
          ) : (
            <>
              {detail.timeline.total > detail.timeline.recent.length ? (
                <p className="mt-1 text-sm text-tinta-suave">
                  Mostrando as {detail.timeline.recent.length} mais recentes de{' '}
                  {detail.timeline.total}.
                </p>
              ) : null}
              <ul className="mt-3 grid gap-2">
                {detail.timeline.recent.map((t, i) => {
                  const outbound = t.direction === 'outbound';
                  return (
                    <li key={i} className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-[85%] rounded-[var(--radius-painel)] px-3.5 py-2.5 text-sm ${
                          outbound
                            ? 'rounded-br-sm bg-petroleo-claro text-petroleo-escuro dark:text-petroleo'
                            : 'rounded-bl-sm border border-linha bg-superficie'
                        }`}
                      >
                        <p className="font-semibold">
                          {labelOrRaw(TIMELINE_TYPE_LABELS, t.type)}
                          {t.direction ? ` · ${labelOrRaw(DIRECTION_LABELS, t.direction)}` : ''}
                        </p>
                        <p className="text-xs text-tinta-suave">
                          {fmtDate(t.occurredAt, organization.timezone)}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>

        <section aria-label="Negócios" className="mt-6">
          <h2 className="text-base font-bold">Negócios ({detail.deals.total})</h2>
          {detail.deals.items.length === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">Nenhum negócio vinculado.</p>
          ) : (
            <ul className="mt-3 grid gap-2">
              {detail.deals.items.map((d, i) => (
                <li
                  key={i}
                  className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4 text-sm"
                >
                  <p className="font-semibold">{d.title ?? 'Negócio'}</p>
                  <p className="text-tinta-suave">
                    {[
                      d.status ? labelOrRaw(DEAL_STATUS_LABELS, d.status) : d.stage,
                      d.stage && d.status ? d.stage : null,
                      d.amount ? formatMoney(d.amount, d.currency) : null,
                      d.openedAt ? `aberto em ${fmtDate(d.openedAt, organization.timezone)}` : null,
                      d.closedAt
                        ? `fechado em ${fmtDate(d.closedAt, organization.timezone)}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ') || '—'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Origem e importações" className="mt-6">
          <h2 className="text-base font-bold">Origem e histórico de importação</h2>
          {detail.externalRefs.length > 0 ? (
            <p className="mt-2 text-sm">
              Identificadores externos:{' '}
              {detail.externalRefs.map((r) => `${r.sourceName}: ${r.externalId}`).join(' · ')}
            </p>
          ) : null}
          {detail.origins.length === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">
              Nenhuma origem de importação registrada nas fontes permanentes.
            </p>
          ) : (
            <ul className="mt-3 grid gap-2">
              {detail.origins.map((o) => (
                <li key={o.jobId}>
                  <PendingLink
                    className="flex min-h-12 items-center justify-between gap-3 rounded-[var(--radius-painel)] border border-linha bg-superficie p-4 text-sm hover:bg-petroleo-claro/50"
                    href={`/o/${orgId}/importacoes/${o.jobId}`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-semibold text-petroleo">
                        {o.sourceName}
                      </span>
                      <span className="block text-tinta-suave">
                        Importação de {fmtDate(o.jobCreatedAt, organization.timezone)} ·{' '}
                        {o.fieldsObserved} campo(s) observado(s) · última observação em{' '}
                        {fmtDate(o.lastObservedAt, organization.timezone)}
                      </span>
                    </span>
                    <span aria-hidden="true" className="shrink-0 text-tinta-suave">
                      ›
                    </span>
                  </PendingLink>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </AppShell>
  );
}
