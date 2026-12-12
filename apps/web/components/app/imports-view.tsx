'use client';

import { useEffect, useState } from 'react';
import { PendingLink } from './pending-link';
import type { ImportListItem } from '@retorna/core/imports';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { friendlyDate } from '../../lib/contacts-ui';
import {
  importResultSummary,
  isTerminalStatus,
  kindLabel,
  statusLabel,
} from '../../lib/imports-ui';
import { StatusBadge, StatusIcon } from './import-status';
import { ImportWizard } from './import-wizard';

/**
 * Lista de importações da organização (F3: itens tocáveis estilo conversas). Enquanto houver importação em
 * andamento, a lista se atualiza por polling (intervalo fixo, sem excesso);
 * o polling para quando tudo está terminal ou quando a tela é desmontada.
 */
export function ImportsView({
  orgId,
  initialJobs,
  declarationVersions,
  canImport,
  timeZone,
}: {
  orgId: string;
  initialJobs: ImportListItem[];
  declarationVersions: string[];
  canImport: boolean;
  timeZone: string;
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

  const now = new Date();

  return (
    <div className="mx-auto grid max-w-3xl gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-tinta-suave">
          {jobs.length === 0
            ? 'Nenhuma importação ainda.'
            : `${jobs.length} importação(ões) nesta organização.`}
          {hasActive && !wizardOpen ? ' Atualizando automaticamente…' : ''}
        </p>
        {canImport && !wizardOpen ? (
          <Button className="min-h-11" onClick={() => setWizardOpen(true)}>
            Nova importação
          </Button>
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
        <div className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-6">
          <h2 className="text-lg font-bold">Importe a base comercial da sua operação</h2>
          <p className="mt-2 text-sm text-tinta-suave">
            Envie um CSV de contatos e negócios (ou de atividades) para a CactivIA consolidar no
            modelo canônico. O arquivo é enviado em partes, com declaração do responsável, e o
            processamento é idempotente: reenviar não duplica dados. Sem uma versão aprovada da
            declaração neste ambiente, a conclusão fica bloqueada — e a tela avisa.
          </p>
          <ol className="mt-4 grid gap-2 text-sm">
            <li>
              <strong>1. Escolha o arquivo</strong> — CSV de até 20 MB, contatos ou atividades.
            </li>
            <li>
              <strong>2. Confira as colunas</strong> — você confirma o destino de cada uma.
            </li>
            <li>
              <strong>3. Declare e envie</strong> — a declaração do responsável acompanha a base.
            </li>
          </ol>
          {!canImport ? (
            <p className="mt-4 text-sm text-tinta-suave">
              Seu papel nesta organização é de leitura: peça a um proprietário, administrador ou
              operador para realizar a importação.
            </p>
          ) : (
            <div className="mt-5">
              <Button className="min-h-11" onClick={() => setWizardOpen(true)}>
                Começar a primeira importação
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {jobs.length > 0 ? (
        <ul className="divide-y divide-linha/60 overflow-hidden rounded-[var(--radius-painel)] border border-linha bg-superficie">
          {jobs.map((j) => {
            const summary = importResultSummary(j);
            return (
              <li key={j.jobId}>
                <PendingLink
                  href={`/o/${orgId}/importacoes/${j.jobId}`}
                  ariaLabel={`Importação ${j.sourceName ?? 'sem nome'}, ${statusLabel(j.status)} — ver diagnóstico`}
                  className="flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-petroleo-claro/50"
                >
                  <StatusIcon status={j.status} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate font-semibold" title={j.sourceName ?? undefined}>
                        {j.sourceName ?? 'Importação'}
                      </span>
                      <span className="ml-auto shrink-0 text-xs text-tinta-suave">
                        {friendlyDate(j.createdAt, now, timeZone)}
                      </span>
                    </span>
                    <span className="block truncate text-sm text-tinta-suave">
                      {kindLabel(j.kind)}
                      {j.rowCount != null ? ` · ${j.rowCount} registro(s)` : ''}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-2">
                      <StatusBadge status={j.status} />
                      {summary ? <span className="text-sm text-tinta-suave">{summary}</span> : null}
                    </span>
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-tinta-suave">
                    ›
                  </span>
                </PendingLink>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
