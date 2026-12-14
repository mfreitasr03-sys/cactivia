import { notFound } from 'next/navigation';
import { PendingLink } from '../../../../../components/app/pending-link';
import { isUuid } from '../../../../../lib/http';
import { getImportDiagnostics, listImportProblemRows } from '@retorna/core/imports';
import { AppShell, PageTitle } from '../../../../../components/app/app-shell';
import { Alert } from '../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../lib/auth/page';
import { getDb } from '../../../../../lib/db';
import { StatusBadge, StatusIcon } from '../../../../../components/app/import-status';
import { normalizeSearchParam } from '../../../../../lib/contacts-ui';
import { kindLabel } from '../../../../../lib/imports-ui';
import { formatDateTime } from '../../../../../lib/dates-ui';
import {
  acceptanceRate,
  CATEGORY_LABELS,
  diagnosticView,
  isJobNotFoundError,
  fieldLabel,
  distinctIssueCodes,
  issueInfo,
  issueShortLabel,
  limitationMessages,
  permissionsExplanation,
  ROW_STATUS_LABELS,
  showsFinalDiagnostic,
  type IssueCategory,
} from '../../../../../lib/diagnostics-ui';

export const dynamic = 'force-dynamic';

function fmtDate(iso: string, timeZone: string): string {
  return formatDateTime(iso, timeZone);
}

/**
 * Diagnóstico A10 da importação (PR 2.6b): resumo a partir das estatísticas
 * persistidas (§12.12) e qualidade a partir dos problemas registrados por
 * linha. Diagnóstico final só aparece com o processamento encerrado.
 */
export default async function ImportDiagnosticsPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; jobId: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const { orgId, jobId } = await params;
  if (!isUuid(jobId)) notFound();
  const { page: pageParam } = await searchParams;
  // Parâmetro repetido na URL chega como array: tratado como ausente.
  const page = Math.max(1, Number(normalizeSearchParam(pageParam) ?? '1') || 1);
  const backPath = `/o/${orgId}/importacoes`;
  const { user, organization } = await requireMemberPage(orgId, `/o/${orgId}/importacoes/${jobId}`);
  const db = getDb();
  const member = { organizationId: orgId, userId: user.id };
  // Só job_not_found vira "não encontrada". Qualquer outro erro (banco,
  // conexão, serviço) é falha operacional e sobe para o tratamento de erros
  // da aplicação — nunca é disfarçado de recurso inexistente.
  let diag: Awaited<ReturnType<typeof getImportDiagnostics>> | null = null;
  try {
    diag = await getImportDiagnostics(db, member, jobId);
  } catch (e) {
    if (!isJobNotFoundError(e)) throw e;
  }

  if (!diag) {
    return (
      <AppShell email={user.email} org={organization} active="importacoes">
        <PageTitle title="Diagnóstico da importação" />
        <Alert tone="erro">
          Importação não encontrada nesta organização.{' '}
          <PendingLink className="underline" href={backPath}>
            Voltar para a lista
          </PendingLink>
        </Alert>
      </AppShell>
    );
  }

  const stats = diag.stats;
  const rejected = stats ? stats.invalid + stats.conflict : 0;
  const problemCount = stats
    ? stats.invalid + stats.conflict + stats.duplicateInFile + diag.issues.length
    : 0;
  const view = diagnosticView(diag.status, problemCount);
  const showDiag = showsFinalDiagnostic(view);
  const rate = acceptanceRate(stats);
  const problems =
    view === 'available-clean' || view === 'available-with-problems'
      ? await listImportProblemRows(db, member, jobId, { page, pageSize: 20 })
      : null;
  const totalPages = problems ? Math.max(1, Math.ceil(problems.total / problems.pageSize)) : 1;

  const byCategory = new Map<IssueCategory, typeof diag.issues>();
  for (const issue of diag.issues) {
    const cat = issueInfo(issue.code).category;
    byCategory.set(cat, [...(byCategory.get(cat) ?? []), issue]);
  }

  return (
    <AppShell email={user.email} org={organization} active="importacoes">
      <div className="mx-auto max-w-3xl">
        <PageTitle title="Diagnóstico da importação" />
        <p className="mb-4">
          <PendingLink
            className="inline-flex min-h-12 items-center text-sm font-semibold text-petroleo"
            href={backPath}
          >
            ← Voltar para as importações
          </PendingLink>
        </p>
        <div className="mb-5 flex items-center gap-3 rounded-[var(--radius-painel)] border border-linha bg-superficie p-4">
          <StatusIcon status={diag.status} />
          <div className="min-w-0 flex-1">
            <p className="truncate font-bold" title={diag.sourceName ?? undefined}>
              {diag.sourceName ?? 'Arquivo CSV'}
            </p>
            <p className="text-sm text-tinta-suave">
              {kindLabel(diag.kind)} · importada em {fmtDate(diag.createdAt, organization.timezone)}
            </p>
            <p className="mt-1.5">
              <StatusBadge status={diag.status} />
            </p>
          </div>
        </div>

        {view === 'processing' ? (
          <Alert tone="aviso">
            O processamento ainda está em andamento. O diagnóstico final — com totais e motivos — só
            é apresentado quando a importação termina, para não mostrar números parciais como se
            fossem definitivos.
          </Alert>
        ) : null}

        {view === 'canceled' ? (
          <Alert tone="aviso">Esta importação foi cancelada; não há diagnóstico final.</Alert>
        ) : null}

        {view === 'failed' ? (
          <Alert tone="erro">
            O processamento falhou
            {diag.failureStage === 'reading'
              ? ' durante a leitura do arquivo'
              : diag.failureStage === 'consolidation'
                ? ' durante a consolidação dos registros'
                : ''}
            . Os registros não foram tratados como importados. Corrija a causa e faça uma nova
            importação.
          </Alert>
        ) : null}

        {view === 'available-clean' ? (
          <Alert tone="sucesso">
            Importação concluída sem problemas: todos os registros processados foram aproveitados.
          </Alert>
        ) : null}
        {view === 'available-with-problems' ? (
          <Alert tone="aviso">
            Importação concluída. Os registros aceitos já estão na base; &ldquo;com problemas&rdquo;
            quer dizer que alguns valores ou linhas precisaram de atenção — veja abaixo o que foi
            aproveitado, o que foi descartado ou rejeitado e os motivos. Registros pendentes nunca
            são contados como rejeitados.
          </Alert>
        ) : null}

        {showDiag && stats ? (
          <section aria-label="Resumo" className="mt-5">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                ['Registros no arquivo', stats.totalRows],
                ['Aceitos', stats.committed],
                ['Rejeitados', rejected],
                ['Pendentes', stats.pending],
                ['Duplicados no arquivo', stats.duplicateInFile],
                ['Ignorados (vazios)', stats.skipped],
                ['Aproveitamento', rate !== null ? `${rate.toLocaleString('pt-BR')}%` : '—'],
                [
                  'Permissões de contato',
                  `${stats.permissions.granted} concedida(s) · ${stats.permissions.alreadyReflected ?? 0} já registrada(s) antes · ${stats.permissions.blockedByRevocation} bloqueada(s) por revogação`,
                ],
              ].map(([label, value]) => (
                <div
                  key={label as string}
                  className={`rounded-[var(--radius-painel)] border border-linha bg-superficie p-4 ${
                    label === 'Permissões de contato' ? 'col-span-2 sm:col-span-4' : ''
                  }`}
                >
                  <p className="text-xs font-semibold tracking-wide text-tinta-suave uppercase">
                    {label}
                  </p>
                  <p
                    className={`mt-1 font-bold break-words ${
                      label === 'Permissões de contato' ? 'text-base' : 'text-2xl'
                    }`}
                  >
                    {value}
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-tinta-suave">
              {permissionsExplanation(stats.permissions.granted)} Permissão de contato nasce apenas
              de evidência ou atestado registrado — a presença de telefone ou e-mail no arquivo não
              é autorização, e a ausência deles não é o motivo de nenhuma rejeição acima.
            </p>
          </section>
        ) : null}

        {showDiag && limitationMessages(diag.limitations).length > 0 ? (
          <section aria-label="Limitações" className="mt-5 grid gap-2">
            <h2 className="text-base font-bold">Limitações registradas</h2>
            {limitationMessages(diag.limitations).map((message) => (
              <Alert key={message} tone="aviso">
                {message}
              </Alert>
            ))}
          </section>
        ) : null}

        {showDiag && stats && stats.ignoredColumns.length > 0 ? (
          <section aria-label="Colunas ignoradas" className="mt-5 grid gap-2">
            <h2 className="text-base font-bold">Colunas ignoradas</h2>
            <p className="text-sm text-tinta-suave">
              Fora da lista branca ou marcadas para ignorar — não entram nos registros importados e
              nenhum valor delas é registrado no diagnóstico:
              {stats.ignoredColumns.join(', ')}. O arquivo original enviado fica retido até o
              expurgo, 30 dias após a conclusão da importação (prazo provisório, PD-13), quando as
              partes do arquivo são apagadas.
            </p>
          </section>
        ) : null}

        {showDiag && diag.issues.length > 0 ? (
          <section aria-label="Problemas por tipo" className="mt-6 grid gap-5">
            <h2 className="text-base font-bold">Diagnóstico de qualidade</h2>
            {([...byCategory.entries()] as [IssueCategory, typeof diag.issues][]).map(
              ([cat, issues]) => (
                <div key={cat}>
                  <h3 className="mb-2 text-sm font-bold">{CATEGORY_LABELS[cat]}</h3>
                  <ul className="grid gap-3">
                    {issues.map((issue) => {
                      const info = issueInfo(issue.code);
                      return (
                        <li
                          key={`${issue.code}:${issue.field ?? ''}`}
                          className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4"
                        >
                          <p className="flex flex-wrap items-start gap-2">
                            <span className="min-w-0 flex-1 font-semibold">{info.message}</span>
                            <span className="shrink-0 rounded-full bg-ambar-claro px-2.5 py-0.5 text-xs font-semibold text-tinta">
                              {issue.count} ocorrência(s)
                            </span>
                          </p>
                          <p className="mt-1 text-sm text-tinta-suave">
                            Campo: {fieldLabel(issue.field)}
                          </p>
                          <p className="mt-2 text-sm">
                            <strong>Como corrigir:</strong> {info.guidance}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ),
            )}
          </section>
        ) : null}

        {problems ? (
          <section aria-label="Linhas com problema" className="mt-6">
            <h2 className="text-base font-bold">Linhas com problema ({problems.total})</h2>
            {diag.detailPurged && problems.total === 0 ? (
              <p className="mt-2 text-sm text-tinta-suave">
                O detalhamento por linha desta importação já foi removido pela política de retenção
                de dados; o resumo e os totais acima permanecem.
              </p>
            ) : problems.total === 0 ? (
              <p className="mt-2 text-sm text-tinta-suave">Nenhuma linha com problema.</p>
            ) : (
              <>
                {distinctIssueCodes(problems.rows).length > 0 ? (
                  <div className="mt-3 grid gap-2 rounded-[var(--radius-painel)] border border-linha bg-papel p-4 text-sm">
                    <p className="font-semibold">O que aconteceu nestas linhas</p>
                    {distinctIssueCodes(problems.rows).map((code) => (
                      <p key={code}>
                        {issueInfo(code).message} <strong>Como corrigir:</strong>{' '}
                        {issueInfo(code).guidance}
                      </p>
                    ))}
                  </div>
                ) : null}
                <ul className="mt-3 grid gap-3">
                  {problems.rows.map((row) => (
                    <li
                      key={row.rowNumber}
                      className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-4"
                    >
                      <p className="flex flex-wrap items-center gap-2">
                        <span className="font-bold">Linha {row.rowNumber}</span>
                        <span className="rounded-full border border-linha bg-papel px-2.5 py-0.5 text-xs font-semibold text-tinta-suave">
                          {ROW_STATUS_LABELS[row.status] ?? row.status}
                        </span>
                      </p>
                      {row.issues.length === 0 ? (
                        <p className="mt-2 text-sm text-tinta-suave">—</p>
                      ) : (
                        <ul className="mt-2 grid gap-1 text-sm">
                          {row.issues.map((i, idx) => (
                            <li key={idx}>
                              {i.field ? `${fieldLabel(i.field)}: ` : ''}
                              {issueShortLabel(i.code)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
                {totalPages > 1 ? (
                  <nav
                    className="mt-4 flex flex-wrap items-center gap-3 text-sm"
                    aria-label="Paginação"
                  >
                    {page > 1 ? (
                      <PendingLink
                        className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 font-semibold text-petroleo"
                        href={`/o/${orgId}/importacoes/${jobId}?page=${page - 1}`}
                      >
                        ← Anterior
                      </PendingLink>
                    ) : null}
                    <span>
                      Página {page} de {totalPages}
                    </span>
                    {page < totalPages ? (
                      <PendingLink
                        className="inline-flex min-h-12 items-center rounded-full border border-linha bg-superficie px-4 font-semibold text-petroleo"
                        href={`/o/${orgId}/importacoes/${jobId}?page=${page + 1}`}
                      >
                        Próxima →
                      </PendingLink>
                    ) : null}
                  </nav>
                ) : null}
              </>
            )}
          </section>
        ) : null}
      </div>
    </AppShell>
  );
}
