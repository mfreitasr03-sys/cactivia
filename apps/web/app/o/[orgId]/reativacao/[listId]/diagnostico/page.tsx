import { notFound } from 'next/navigation';
import { listDiagnosisPlans } from '@retorna/core/diagnosis';
import { AppShell, PageTitle } from '../../../../../../components/app/app-shell';
import {
  DiagnosisPlanCard,
  PrepareDiagnosisButton,
  type DiagnosisPlanView,
} from '../../../../../../components/app/diagnosis-plan';
import { PendingLink } from '../../../../../../components/app/pending-link';
import { requireMemberPage } from '../../../../../../lib/auth/page';
import { getDb } from '../../../../../../lib/db';
import { isUuid } from '../../../../../../lib/http';

export const dynamic = 'force-dynamic';

/**
 * Diagnóstico + bot: o bot seleciona os melhores elegíveis, prepara a
 * cadência de 3 a partir do contexto e para na aprovação humana da
 * seleção e das mensagens. Envio desligado nesta etapa.
 */
export default async function DiagnosticoPage({
  params,
}: {
  params: Promise<{ orgId: string; listId: string }>;
}) {
  const { orgId, listId } = await params;
  if (!isUuid(listId)) notFound();
  const { user, organization } = await requireMemberPage(
    orgId,
    `/o/${orgId}/reativacao/${listId}/diagnostico`,
  );
  const plans = (await listDiagnosisPlans(
    getDb(),
    { organizationId: orgId, userId: user.id },
    listId,
  )) as DiagnosisPlanView[];

  return (
    <AppShell email={user.email} org={organization} active="reativacao">
      <PageTitle
        title="Diagnóstico e bot"
        intro="Diagnóstico ancorado em evidência citada, cadência de 3 preparada pelo bot e aprovação humana antes de qualquer disparo. O envio está desligado."
      />
      <div className="grid gap-5">
        <PendingLink
          href={`/o/${orgId}/reativacao/${listId}`}
          className="flex min-h-12 items-center text-sm font-semibold text-petroleo hover:underline"
        >
          ← Voltar à lista priorizada
        </PendingLink>
        <PrepareDiagnosisButton orgId={orgId} listId={listId} />
        {plans.length === 0 ? (
          <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6 text-center">
            <p className="font-semibold">Nenhum plano preparado ainda.</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-tinta-suave">
              Calcule a lista e peça ao bot para selecionar os melhores elegíveis. Quem exige
              revisão humana fica fora da seleção automática.
            </p>
          </section>
        ) : (
          plans.map((plan) => <DiagnosisPlanCard key={plan.id} orgId={orgId} plan={plan} />)
        )}
      </div>
    </AppShell>
  );
}
