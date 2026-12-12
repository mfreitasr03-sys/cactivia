'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ImportListItem } from '@retorna/core/imports';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { isTerminalStatus, statusLabel } from '../../lib/imports-ui';
import { ImportWizard } from './import-wizard';

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('pt-BR');
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === 'completed'
      ? 'bg-petroleo-claro text-petroleo-escuro dark:text-petroleo'
      : status === 'failed'
        ? 'bg-erro-claro text-erro'
        : status === 'canceled'
          ? 'bg-ambar-claro text-tinta'
          : 'bg-linha/50 text-tinta';
  return (
    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${tone}`}>
      {statusLabel(status)}
    </span>
  );
}

/**
 * Lista de importações da organização. Enquanto houver importação em
 * andamento, a lista se atualiza por polling (intervalo fixo, sem excesso);
 * o polling para quando tudo está terminal ou quando a tela é desmontada.
 */
export function ImportsView({
  orgId,
  initialJobs,
  declarationVersions,
  canImport,
}: {
  orgId: string;
  initialJobs: ImportListItem[];
  declarationVersions: string[];
  canImport: boolean;
}) {
  const [jobs, setJobs] = useState<ImportListItem[]>(initialJobs);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [refreshError, setRefreshError] = useState(false);

  const hasActive = jobs.some((j) => !isTerminalStatus(j.status));

  useEffect(() => {
    if (!hasActive || wizardOpen) return;
    let stopped = false;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/organizations/${orgId}/imports`).catch(() => null);
      if (stopped) return;
      if (res && res.ok) {
        const body = (await res.json()) as { jobs: ImportListItem[] };
        setJobs(body.jobs);
        setRefreshError(false);
      } else {
        setRefreshError(true);
      }
    }, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [hasActive, wizardOpen, orgId]);

  async function refresh() {
    const res = await fetch(`/api/organizations/${orgId}/imports`).catch(() => null);
    if (res && res.ok) {
      const body = (await res.json()) as { jobs: ImportListItem[] };
      setJobs(body.jobs);
    }
  }

  return (
    <div className="grid gap-6">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-tinta-suave">
          {jobs.length === 0
            ? 'Nenhuma importação ainda.'
            : `${jobs.length} importação(ões) nesta organização.`}
        </p>
        {canImport && !wizardOpen ? (
          <Button onClick={() => setWizardOpen(true)}>Nova importação</Button>
        ) : null}
      </div>

      {refreshError ? (
        <Alert tone="aviso">
          Não foi possível atualizar a lista agora (rede ou sessão). Os dados exibidos são os
          últimos confirmados pelo servidor.
        </Alert>
      ) : null}

      {wizardOpen ? (
        <ImportWizard
          orgId={orgId}
          declarationVersions={declarationVersions}
          onCancel={() => setWizardOpen(false)}
          onDone={() => {
            setWizardOpen(false);
            void refresh();
          }}
        />
      ) : null}

      {jobs.length === 0 && !wizardOpen ? (
        <div className="rounded-[var(--radius-campo)] border border-linha bg-superficie p-6">
          <h2 className="font-bold">Importe a base comercial da sua operação</h2>
          <p className="mt-2 max-w-2xl text-sm text-tinta-suave">
            Envie um CSV de contatos e negócios (ou de atividades) para a CactivIA consolidar no
            modelo canônico. O arquivo é enviado em partes, com declaração do responsável, e o
            processamento é idempotente: reenviar não duplica dados. Sem uma versão aprovada da
            declaração neste ambiente, a conclusão fica bloqueada — e a tela avisa.
          </p>
          {!canImport ? (
            <p className="mt-3 text-sm text-tinta-suave">
              Seu papel nesta organização é de leitura: peça a um proprietário, administrador ou
              operador para realizar a importação.
            </p>
          ) : null}
        </div>
      ) : null}

      {jobs.length > 0 ? (
        <div className="overflow-x-auto rounded-[var(--radius-campo)] border border-linha bg-superficie">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-linha text-tinta-suave">
                <th className="px-4 py-3 font-semibold">Arquivo</th>
                <th className="px-4 py-3 font-semibold">Criada em</th>
                <th className="px-4 py-3 font-semibold">Estado</th>
                <th className="px-4 py-3 font-semibold">Registros</th>
                <th className="px-4 py-3 font-semibold">Resultado</th>
                <th className="px-4 py-3 font-semibold">Diagnóstico</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.jobId} className="border-b border-linha/60 last:border-0">
                  <td className="px-4 py-3">
                    <span className="font-medium">{j.sourceName ?? 'Importação'}</span>
                    <span className="block text-xs text-tinta-suave">
                      {j.kind === 'contacts' ? 'Contatos e negócios' : 'Atividades'} ·{' '}
                      {j.jobId.slice(0, 8)}
                    </span>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{formatDate(j.createdAt)}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={j.status} />
                  </td>
                  <td className="px-4 py-3">{j.rowCount ?? '—'}</td>
                  <td className="px-4 py-3">
                    {j.status === 'completed' && j.rowsImported != null
                      ? `${j.rowsImported} de ${j.rowsTotal ?? j.rowCount ?? '—'} linha(s) consolidadas`
                      : j.status === 'failed'
                        ? 'Falhou — nenhum resultado parcial vale como concluído'
                        : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <Link
                      className="text-petroleo underline"
                      href={`/o/${orgId}/importacoes/${j.jobId}`}
                    >
                      Ver diagnóstico
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
