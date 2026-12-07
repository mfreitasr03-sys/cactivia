import Link from 'next/link';
import { getContactDetail } from '@retorna/core/records';
import { evaluateContactEligibility } from '@retorna/core/policy';
import { getSuppressionKeyring } from '../../../../../lib/suppression';
import {
  ELIGIBILITY_REASON_LABELS,
  ELIGIBILITY_RESULT_LABELS,
} from '../../../../../lib/contacts-ui';
import { AppShell, PageTitle } from '../../../../../components/app/app-shell';
import { Alert } from '../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../lib/auth/page';
import { getDb } from '../../../../../lib/db';
import { PERMISSION_STATE_LABELS, tailDisplayState } from '../../../../../lib/contacts-ui';

export const dynamic = 'force-dynamic';

function fmtDate(iso: string | null): string {
  return iso
    ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
}

function isContactNotFound(e: unknown): boolean {
  return (
    e instanceof Error &&
    e.name === 'RecordsError' &&
    (e as { code?: unknown }).code === 'contact_not_found'
  );
}

/**
 * Detalhe do contato (PR 2.6c): dados essenciais, canais completos (só para
 * membros), origem permanente das importações e o estado da permissão
 * registrada por canal e finalidade — sem transformar permissão em
 * elegibilidade e sem afirmar nada sobre supressão (Etapa 2.7).
 */
export default async function ContatoDetailPage({
  params,
}: {
  params: Promise<{ orgId: string; contactId: string }>;
}) {
  const { orgId, contactId } = await params;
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
          <Link className="underline" href={backPath}>
            Voltar para a lista
          </Link>
        </Alert>
      </AppShell>
    );
  }

  const now = new Date();
  // Associação por DESTINO (contact_channel), nunca só pelo tipo do canal:
  // um contato pode ter dois e-mails/telefones com permissões distintas.
  // Elegibilidade (Etapa 2.7b): avaliação por destino × finalidade, no
  // servidor, ao renderizar. É informativa — não autoriza envio.
  const eligibility = new Map<
    string,
    Map<string, Awaited<ReturnType<typeof evaluateContactEligibility>>>
  >();
  if (detail) {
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
  }

  const permsByChannelId = new Map<string, typeof detail.permissions>();
  for (const p of detail.permissions) {
    permsByChannelId.set(p.contactChannelId, [
      ...(permsByChannelId.get(p.contactChannelId) ?? []),
      p,
    ]);
  }

  return (
    <AppShell email={user.email} org={organization} active="contatos">
      <PageTitle
        title={detail.fullName ?? 'Sem nome'}
        intro={`${detail.universe === 'customer' ? 'Cliente' : 'Lead'}${detail.companyName ? ` · ${detail.companyName}` : ''}${detail.lifecycleStage ? ` · etapa: ${detail.lifecycleStage}` : ''}${detail.ownerName ? ` · responsável: ${detail.ownerName}` : ''}`}
      />
      <p className="mb-4 text-sm">
        <Link className="text-petroleo underline" href={backPath}>
          ← Voltar para os contatos
        </Link>
      </p>

      <section aria-label="Dados do contato" className="grid gap-2 text-sm">
        <p>Última interação: {fmtDate(detail.lastInteractionAt)}</p>
        <p>Cadastrado em: {fmtDate(detail.createdAt)}</p>
        {detail.hasSensitiveData ? (
          <Alert tone="aviso">
            Este contato tem dado sensível sinalizado na importação. O conteúdo fica restrito ao
            staging da importação e nunca é exibido aqui.
          </Alert>
        ) : null}
      </section>

      <section aria-label="Canais e permissões" className="mt-6">
        <h2 className="text-base font-bold">Canais e permissões</h2>
        <p className="mt-1 text-sm text-tinta-suave">
          Estado da permissão registrada e, abaixo, a elegibilidade calculada pela Etapa 2.7 para
          cada finalidade. A exibição é informativa: uma futura tentativa de envio reavalia a
          elegibilidade no momento do envio.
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
                  className="rounded-[var(--radius-campo)] border border-linha bg-superficie p-4"
                >
                  <p className="font-semibold">
                    {ch.channel}: {ch.value}
                    {ch.isValid ? '' : ' (valor inválido)'}
                  </p>
                  {perms.length === 0 ? (
                    <p className="mt-1 text-sm text-tinta-suave">
                      {PERMISSION_STATE_LABELS.no_evidence} — nenhum registro de permissão para este
                      canal. A presença do canal não é autorização de contato.
                    </p>
                  ) : (
                    <ul className="mt-2 grid gap-2 text-sm">
                      {perms.map((p) => {
                        const state = tailDisplayState(p, now);
                        return (
                          <li key={p.purpose}>
                            <strong>{PERMISSION_STATE_LABELS[state]}</strong> · finalidade:{' '}
                            {p.purpose}
                            {p.legalBasis ? ` · base legal: ${p.legalBasis}` : ''}
                            {p.capturedAt ? ` · capturada em ${fmtDate(p.capturedAt)}` : ''}
                            {p.expiresAt ? ` · validade: ${fmtDate(p.expiresAt)}` : ''}
                            {` · origem: ${p.source === 'csv_import' ? 'importação' : p.source}`}
                            {p.hasAttestation ? ' · com atestado do responsável' : ''}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <div className="mt-3 border-t border-linha pt-2">
                    <p className="text-sm font-semibold">Elegibilidade por finalidade</p>
                    <ul className="mt-1 grid gap-1 text-sm">
                      {[...(eligibility.get(ch.id)?.entries() ?? [])].map(([purpose, d]) => (
                        <li key={purpose}>
                          <strong>{ELIGIBILITY_RESULT_LABELS[d.result] ?? d.result}</strong>
                          {' · finalidade: '}
                          {purpose}
                          {' · motivo: '}
                          {ELIGIBILITY_REASON_LABELS[d.reason] ?? d.reason}
                          {' · avaliado em '}
                          {fmtDate(d.evaluatedAt)}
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
          <ul className="mt-2 grid gap-2 text-sm">
            {detail.origins.map((o) => (
              <li key={o.jobId}>
                <Link
                  className="text-petroleo underline"
                  href={`/o/${orgId}/importacoes/${o.jobId}`}
                >
                  {o.sourceName}
                </Link>{' '}
                · importação de {fmtDate(o.jobCreatedAt)} · {o.fieldsObserved} campo(s) observado(s)
                · última observação em {fmtDate(o.lastObservedAt)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Negócios e interações" className="mt-6 grid gap-4 sm:grid-cols-2">
        <div>
          <h2 className="text-base font-bold">Negócios ({detail.deals.total})</h2>
          {detail.deals.items.length === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">Nenhum negócio vinculado.</p>
          ) : (
            <ul className="mt-2 grid gap-1 text-sm">
              {detail.deals.items.map((d, i) => (
                <li key={i}>
                  {d.title ?? 'Negócio'} — {d.status ?? d.stage ?? '—'}
                  {d.amount ? ` · ${d.amount} ${d.currency ?? ''}` : ''}
                  {d.openedAt ? ` · aberto em ${fmtDate(d.openedAt)}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h2 className="text-base font-bold">Interações ({detail.timeline.total})</h2>
          {detail.timeline.recent.length === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">Nenhuma interação registrada.</p>
          ) : (
            <ul className="mt-2 grid gap-1 text-sm">
              {detail.timeline.recent.map((t, i) => (
                <li key={i}>
                  {t.type}
                  {t.direction ? ` (${t.direction})` : ''} · {fmtDate(t.occurredAt)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </AppShell>
  );
}
