import { DiagnosisError, getApproachReport, type ApproachReport } from '@retorna/core/diagnosis';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Relatórios por data: números reais das abordagens no período, com as
 * definições na tela e estado vazio honesto (zero é zero, sem estimativa).
 */
export default async function RelatoriosPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{ de?: string; ate?: string }>;
}) {
  const { orgId } = await params;
  const sp = await searchParams;
  const today = new Date();
  const from = sp.de ?? isoDay(new Date(today.getTime() - 29 * 86_400_000));
  const to = sp.ate ?? isoDay(today);
  const { user, organization } = await requireMemberPage(orgId, `/o/${orgId}/relatorios`);
  let report: ApproachReport;
  try {
    report = await getApproachReport(
      getDb(),
      { organizationId: orgId, userId: user.id },
      { from, to },
    );
  } catch (e) {
    if (e instanceof DiagnosisError && e.code === 'invalid_input') {
      return (
        <AppShell email={user.email} org={organization} active="relatorios">
          <PageTitle title="Relatórios" intro="Números reais das abordagens por data (UTC)." />
          <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6">
            <p className="font-semibold">Período inválido.</p>
            <p className="mt-2 text-sm text-tinta-suave">
              Use datas válidas, início até o fim, no máximo 366 dias.{' '}
              <a className="underline" href={`/o/${orgId}/relatorios`}>
                Ver os últimos 30 dias
              </a>
              .
            </p>
          </section>
        </AppShell>
      );
    }
    throw e;
  }

  const tiles = [
    { label: 'Contatos feitos', value: report.totals.contacted, def: report.definitions.contacted },
    { label: 'Respostas', value: report.totals.replies, def: report.definitions.replies },
    { label: 'Handoffs', value: report.totals.handedOff, def: report.definitions.handedOff },
    {
      label: 'Perdidas (recusa/opt-out)',
      value: report.totals.lostExplicit,
      def: report.definitions.lostExplicit,
    },
    {
      label: 'Perdidas (silêncio)',
      value: report.totals.lostExhausted,
      def: report.definitions.lostExhausted,
    },
    { label: 'Opt-outs', value: report.totals.optOuts, def: report.definitions.optOuts },
  ];

  return (
    <AppShell email={user.email} org={organization} active="relatorios">
      <PageTitle
        title="Relatórios"
        intro="Números reais das abordagens por data (dias em UTC). Sem estimativa: período sem movimento mostra zero."
      />
      <div className="grid gap-5">
        <form className="flex flex-wrap items-end gap-3" method="get">
          <label className="grid gap-1 text-sm font-semibold">
            De
            <input
              type="date"
              name="de"
              defaultValue={report.from}
              className="min-h-12 rounded-[var(--radius-campo)] border border-linha bg-papel px-3 text-base font-normal"
            />
          </label>
          <label className="grid gap-1 text-sm font-semibold">
            Até
            <input
              type="date"
              name="ate"
              defaultValue={report.to}
              className="min-h-12 rounded-[var(--radius-campo)] border border-linha bg-papel px-3 text-base font-normal"
            />
          </label>
          <button
            type="submit"
            className="min-h-12 rounded-full bg-petroleo px-5 font-semibold text-sobre-acento"
          >
            Ver período
          </button>
        </form>

        {report.empty ? (
          <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6 text-center">
            <p className="font-semibold">Nenhuma abordagem neste período.</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-tinta-suave">
              Os números abaixo são zero de verdade — nada foi enviado, respondido ou entregue entre{' '}
              {report.from} e {report.to}.
            </p>
          </section>
        ) : null}

        <section className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {tiles.map((t) => (
            <div
              key={t.label}
              className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4"
            >
              <p className="text-3xl font-bold">{t.value}</p>
              <p className="mt-1 text-sm font-semibold">{t.label}</p>
              <p className="mt-1 text-xs text-tinta-suave">{t.def}</p>
            </div>
          ))}
        </section>

        <section className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4">
          <h2 className="mb-1 text-lg font-bold">Pipeline — foto do estado atual</h2>
          <p className="mb-3 text-sm text-tinta-suave">{report.definitions.pipeline}</p>
          <ol className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {(
              [
                ['Selecionados', report.pipeline.selected],
                ['Aprovados', report.pipeline.approved],
                ['Abordados', report.pipeline.approached],
                ['Responderam', report.pipeline.replied],
                ['Qualificados', report.pipeline.qualified],
              ] as const
            ).map(([label, value]) => (
              <li key={label} className="rounded-[var(--radius-campo)] border border-linha p-3">
                <p className="text-2xl font-bold">{value}</p>
                <p className="text-sm font-semibold">{label}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="overflow-x-auto rounded-[var(--radius-painel)] border border-linha bg-superficie p-4">
          <h2 className="mb-3 text-lg font-bold">Por dia (UTC)</h2>
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead>
              <tr className="border-b border-linha text-tinta-suave">
                <th className="py-2 pr-3">Data</th>
                <th className="py-2 pr-3">Contatos feitos</th>
                <th className="py-2 pr-3">Respostas</th>
                <th className="py-2 pr-3">Handoffs</th>
                <th className="py-2 pr-3">Perdidas (recusa/opt-out)</th>
                <th className="py-2 pr-3">Perdidas (silêncio)</th>
                <th className="py-2">Opt-outs</th>
              </tr>
            </thead>
            <tbody>
              {report.days.map((d) => (
                <tr key={d.date} className="border-b border-linha/60">
                  <td className="py-2 pr-3 font-semibold">{d.date}</td>
                  <td className="py-2 pr-3">{d.contacted}</td>
                  <td className="py-2 pr-3">{d.replies}</td>
                  <td className="py-2 pr-3">{d.handedOff}</td>
                  <td className="py-2 pr-3">{d.lostExplicit}</td>
                  <td className="py-2 pr-3">{d.lostExhausted}</td>
                  <td className="py-2">{d.optOuts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </AppShell>
  );
}
