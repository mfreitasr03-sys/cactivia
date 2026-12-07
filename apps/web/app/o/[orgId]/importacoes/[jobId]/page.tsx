import Link from 'next/link';
import { getImportDiagnostics, listImportProblemRows } from '@retorna/core/imports';
import { AppShell, PageTitle } from '../../../../../components/app/app-shell';
import { Alert } from '../../../../../components/ui/alert';
import { requireMemberPage } from '../../../../../lib/auth/page';
import { getDb } from '../../../../../lib/db';
import { statusLabel } from '../../../../../lib/imports-ui';
import {
  acceptanceRate,
  CATEGORY_LABELS,
  diagnosticView,
  isJobNotFoundError,
  issueInfo,
  ROW_STATUS_LABELS,
  showsFinalDiagnostic,
  type IssueCategory,
} from '../../../../../lib/diagnostics-ui';

export const dynamic = 'force-dynamic';

const LIMITATION_MESSAGES: Record<string, string> = {
  permission_blocked_by_revocation:
    'Algumas permissões não foram concedidas porque havia uma revogação vigente mais recente que a evidência apresentada.',
  occurred_at_assumed_tz:
    'Algumas datas de atividades não traziam fuso horário; o fuso da organização foi assumido e registrado.',
};

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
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
  searchParams: Promise<{ page?: string }>;
}) {
  const { orgId, jobId } = await params;
  const { page: pageParam } = await searchParams;
  const page = Math.max(1, Number(pageParam ?? '1') || 1);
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
          <Link className="underline" href={backPath}>
            Voltar para a lista
          </Link>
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
      <PageTitle
        title="Diagnóstico da importação"
        intro={`${diag.sourceName ?? 'Arquivo CSV'} · ${diag.kind === 'contacts' ? 'Contatos e negócios' : 'Atividades e histórico'} · importada em ${fmtDate(diag.createdAt)} · estado: ${statusLabel(diag.status)}`}
      />
      <p className="mb-4 text-sm">
        <Link className="text-petroleo underline" href={backPath}>
          ← Voltar para as importações
        </Link>
      </p>

      {view === 'processing' ? (
        <Alert tone="aviso">
          O processamento ainda está em andamento. O diagnóstico final — com totais e motivos — só é
          apresentado quando a importação termina, para não mostrar números parciais como se fossem
          definitivos.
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
          Importação concluída com problemas. Veja abaixo o que foi aproveitado, o que foi rejeitado
          e os motivos — registros pendentes nunca são contados como rejeitados.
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
                `${stats.permissions.granted} concedida(s) · ${stats.permissions.blockedByRevocation} bloqueada(s) por revogação`,
              ],
            ].map(([label, value]) => (
              <div
                key={label as string}
                className="rounded-[var(--radius-campo)] border border-linha bg-superficie p-3"
              >
                <p className="text-xs font-semibold tracking-wide text-tinta-suave uppercase">
                  {label}
                </p>
                <p className="mt-1 text-lg font-bold break-words">{value}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-tinta-suave">
            Permissão de contato nasce apenas de evidência ou atestado registrado — a presença de
            telefone ou e-mail no arquivo não é autorização, e a ausência deles não é o motivo de
            nenhuma rejeição acima.
          </p>
        </section>
      ) : null}

      {showDiag && diag.limitations.length > 0 ? (
        <section aria-label="Limitações" className="mt-5 grid gap-2">
          <h2 className="text-base font-bold">Limitações registradas</h2>
          {diag.limitations.map((code) => (
            <Alert key={code} tone="aviso">
              {LIMITATION_MESSAGES[code] ??
                'Uma limitação foi registrada durante o processamento desta importação.'}
            </Alert>
          ))}
        </section>
      ) : null}

      {showDiag && diag.issues.length > 0 ? (
        <section aria-label="Problemas por tipo" className="mt-6 grid gap-5">
          <h2 className="text-base font-bold">Diagnóstico de qualidade</h2>
          {([...byCategory.entries()] as [IssueCategory, typeof diag.issues][]).map(
            ([cat, issues]) => (
              <div key={cat}>
                <h3 className="mb-2 text-sm font-bold">{CATEGORY_LABELS[cat]}</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-linha text-tinta-suave">
                        <th className="py-2 pr-3 font-semibold">Problema</th>
                        <th className="py-2 pr-3 font-semibold">Campo</th>
                        <th className="py-2 pr-3 font-semibold">Ocorrências</th>
                        <th className="py-2 font-semibold">Como corrigir</th>
                      </tr>
                    </thead>
                    <tbody>
                      {issues.map((issue) => {
                        const info = issueInfo(issue.code);
                        return (
                          <tr
                            key={`${issue.code}:${issue.field ?? ''}`}
                            className="border-b border-linha/60 align-top"
                          >
                            <td className="py-2 pr-3">{info.message}</td>
                            <td className="py-2 pr-3">{issue.field ?? '—'}</td>
                            <td className="py-2 pr-3">{issue.count}</td>
                            <td className="py-2 text-tinta-suave">{info.guidance}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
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
              O detalhamento por linha desta importação já foi removido pela política de retenção de
              dados; o resumo e os totais acima permanecem.
            </p>
          ) : problems.total === 0 ? (
            <p className="mt-2 text-sm text-tinta-suave">Nenhuma linha com problema.</p>
          ) : (
            <>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-linha text-tinta-suave">
                      <th className="py-2 pr-3 font-semibold">Linha</th>
                      <th className="py-2 pr-3 font-semibold">Resultado</th>
                      <th className="py-2 font-semibold">Problemas</th>
                    </tr>
                  </thead>
                  <tbody>
                    {problems.rows.map((row) => (
                      <tr key={row.rowNumber} className="border-b border-linha/60 align-top">
                        <td className="py-2 pr-3">{row.rowNumber}</td>
                        <td className="py-2 pr-3">{ROW_STATUS_LABELS[row.status] ?? row.status}</td>
                        <td className="py-2">
                          {row.issues.length === 0
                            ? '—'
                            : row.issues
                                .map(
                                  (i) =>
                                    `${issueInfo(i.code).message}${i.field ? ` (campo: ${i.field})` : ''}`,
                                )
                                .join(' ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {totalPages > 1 ? (
                <nav className="mt-3 flex gap-3 text-sm" aria-label="Paginação">
                  {page > 1 ? (
                    <Link
                      className="text-petroleo underline"
                      href={`/o/${orgId}/importacoes/${jobId}?page=${page - 1}`}
                    >
                      ← Anterior
                    </Link>
                  ) : null}
                  <span>
                    Página {page} de {totalPages}
                  </span>
                  {page < totalPages ? (
                    <Link
                      className="text-petroleo underline"
                      href={`/o/${orgId}/importacoes/${jobId}?page=${page + 1}`}
                    >
                      Próxima →
                    </Link>
                  ) : null}
                </nav>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </AppShell>
  );
}
