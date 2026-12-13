import { PendingLink } from '../../../../../../components/app/pending-link';
import { notFound } from 'next/navigation';
import { getRecoveryCandidate, RecoveryError } from '@retorna/core/recovery';
import { getWhatsAppConversation } from '@retorna/core/messaging';
import { WhatsAppConversation } from '../../../../../../components/app/whatsapp-conversation';
import { whatsappConfig } from '../../../../../../lib/whatsapp';
import { AppShell, PageTitle } from '../../../../../../components/app/app-shell';
import { Alert } from '../../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../../lib/auth/page';
import { getDb } from '../../../../../../lib/db';
import { isUuid } from '../../../../../../lib/http';
import {
  CHANNEL_LABELS,
  ELIGIBILITY_REASON_LABELS,
  labelOrRaw,
  PURPOSE_LABELS,
} from '../../../../../../lib/contacts-ui';
import {
  CANDIDATE_STATE_LABELS,
  FACT_KIND_LABELS,
  FACTOR_LABELS,
  factorDetailLabel,
  STRATEGY_LABELS,
  UNKNOWN_FIELD_LABELS,
} from '../../../../../../lib/recovery-ui';

export const dynamic = 'force-dynamic';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 rounded-[var(--radius-painel)] border border-linha bg-superficie p-5">
      <h2 className="text-base font-bold">{title}</h2>
      {children}
    </section>
  );
}

/**
 * Candidato na lista (Etapa 2.9): por que está nesta posição (fatores com
 * pontos), o que é fato com evidência, o que é desconhecido e a decisão de
 * permissão por destino. Nenhuma leitura inventada do lead.
 */
export default async function ReativacaoCandidatoPage({
  params,
}: {
  params: Promise<{ orgId: string; listId: string; contactId: string }>;
}) {
  const { orgId, listId, contactId } = await params;
  if (!isUuid(listId) || !isUuid(contactId)) notFound();
  const { user, organization } = await requireMemberPage(
    orgId,
    `/o/${orgId}/reativacao/${listId}/${contactId}`,
  );
  let candidate;
  try {
    candidate = await getRecoveryCandidate(
      getDb(),
      { organizationId: orgId, userId: user.id },
      listId,
      contactId,
    );
  } catch (e) {
    if (e instanceof RecoveryError) notFound();
    throw e;
  }
  const conversation = await getWhatsAppConversation(
    getDb(),
    { organizationId: orgId, userId: user.id },
    listId,
    contactId,
    whatsappConfig(),
  );
  const pkg = candidate.contextPackage;
  const eligible = candidate.eligibilityResult === 'eligible';

  return (
    <AppShell email={user.email} org={organization} active="reativacao">
      <PageTitle
        title={candidate.fullName ?? 'Sem nome'}
        intro={`${labelOrRaw(CANDIDATE_STATE_LABELS, candidate.eligibilityResult)} · ${labelOrRaw(ELIGIBILITY_REASON_LABELS, candidate.eligibilityReason)}`}
      />
      <div className="grid gap-5">
        {candidate.requiresHumanReview ? (
          <Alert tone="info">
            Revisão humana: há dado sensível associado a este contato. Uma pessoa revisa antes de
            qualquer abordagem — e o dado sensível não entra na prioridade nem na estratégia.
          </Alert>
        ) : null}
        {eligible ? (
          <Section title={`Prioridade: ${candidate.priorityScore} pontos`}>
            <p className="text-sm text-tinta-suave">
              Os pontos só ordenam a lista; não são chance de resposta. Cada fator abaixo mostra de
              onde veio a pontuação.
            </p>
            <ul className="grid gap-2">
              {(candidate.priorityFactors ?? []).map((factor) => (
                <li
                  key={factor.code}
                  className="flex min-h-12 items-center justify-between gap-3 rounded-[var(--radius-campo)] border border-linha bg-papel px-4 py-2"
                >
                  <span>
                    <span className="block font-semibold">
                      {labelOrRaw(FACTOR_LABELS, factor.code)}
                    </span>
                    <span className="block text-sm text-tinta-suave">
                      {factorDetailLabel(factor.detail)}
                    </span>
                  </span>
                  <span className="shrink-0 font-bold">{factor.points} pts</span>
                </li>
              ))}
            </ul>
            <p className="text-sm">
              Estratégia sugerida:{' '}
              <strong>{labelOrRaw(STRATEGY_LABELS, candidate.strategy ?? 'neutral')}</strong>
              {candidate.chosenChannel
                ? ` · destino escolhido: ${labelOrRaw(CHANNEL_LABELS, candidate.chosenChannel)} ${candidate.chosenChannelMasked ?? ''}`
                : ''}
            </p>
          </Section>
        ) : (
          <Section title="Sem prioridade">
            <p className="text-sm">
              Quem não pode ser abordado não recebe pontos nem posição de prioridade. Motivo:{' '}
              {labelOrRaw(ELIGIBILITY_REASON_LABELS, candidate.eligibilityReason)}.
            </p>
          </Section>
        )}
        <Section
          title={`Permissão por destino (${labelOrRaw(PURPOSE_LABELS, 'commercial_reactivation')})`}
        >
          {candidate.eligibilityRefs.length === 0 ? (
            <p className="text-sm text-tinta-suave">Sem canal nos canais avaliados desta lista.</p>
          ) : (
            <ul className="grid gap-2">
              {candidate.eligibilityRefs.map((ref) => (
                <li
                  key={ref.contactChannelId}
                  className="rounded-[var(--radius-campo)] border border-linha bg-papel px-4 py-3 text-sm"
                >
                  <strong>{labelOrRaw(CHANNEL_LABELS, ref.channel ?? '')}</strong> —{' '}
                  {labelOrRaw(CANDIDATE_STATE_LABELS, ref.result)}:{' '}
                  {labelOrRaw(ELIGIBILITY_REASON_LABELS, ref.reason)}
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-tinta-suave">
            Esta é a foto do cálculo da lista. Antes de qualquer abordagem, a permissão é conferida
            de novo.
          </p>
        </Section>
        {pkg ? (
          <>
            <Section title="Fatos com evidência">
              {pkg.facts.length === 0 ? (
                <p className="text-sm text-tinta-suave">
                  Nenhum fato registrado na base para este contato.
                </p>
              ) : (
                <ul className="grid gap-2">
                  {pkg.facts.map((fact, i) => (
                    <li
                      key={`${fact.kind}-${i}`}
                      className="rounded-[var(--radius-campo)] border border-linha bg-papel px-4 py-3 text-sm"
                    >
                      <strong>{labelOrRaw(FACT_KIND_LABELS, fact.kind)}:</strong> {fact.statement}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Section title="O que não sabemos">
              {pkg.unknowns.length === 0 ? (
                <p className="text-sm text-tinta-suave">Nada pendente nos campos avaliados.</p>
              ) : (
                <ul className="grid gap-1 text-sm">
                  {pkg.unknowns.map((unknown) => (
                    <li key={unknown.field}>• {labelOrRaw(UNKNOWN_FIELD_LABELS, unknown.field)}</li>
                  ))}
                </ul>
              )}
              <p className="text-sm text-tinta-suave">
                Sem inferência nesta versão: o sistema não inventa interesse, intenção nem texto de
                abordagem a partir do histórico.
              </p>
            </Section>
          </>
        ) : null}
        <Section title="Abordagem no WhatsApp">
          <WhatsAppConversation
            orgId={orgId}
            listId={listId}
            contactId={contactId}
            initial={conversation}
          />
        </Section>
        <div className="flex flex-wrap gap-3">
          <PendingLink
            href={`/o/${orgId}/contatos/${contactId}`}
            className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 text-sm font-semibold hover:border-petroleo"
          >
            Ver contato completo
          </PendingLink>
          <PendingLink
            href={`/o/${orgId}/reativacao/${listId}`}
            className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 text-sm font-semibold hover:border-petroleo"
          >
            Voltar para a lista
          </PendingLink>
        </div>
      </div>
    </AppShell>
  );
}
