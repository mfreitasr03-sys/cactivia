'use client';

import { useEffect, useRef, useState } from 'react';
import { ACTIVITY_FIELDS, CONTACT_FIELDS, type ImportKind } from '@retorna/core/ingestion';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input, Select } from '../ui/field';
import {
  buildColumnMap,
  draftMapping,
  parseHeaders,
  planParts,
  PART_BYTES,
  statusLabel,
  isTerminalStatus,
  type MappingDraft,
} from '../../lib/imports-ui';
import type { ImportStatus } from '@retorna/core/imports';

const ERROR_MESSAGES: Record<string, string> = {
  invalid_input: 'Os dados enviados não são válidos. Confira o arquivo e o mapeamento.',
  forbidden: 'Você não tem permissão para importar nesta organização.',
  unauthenticated: 'Sua sessão expirou. Entre novamente para continuar.',
  job_not_found: 'Importação não encontrada nesta organização.',
  invalid_state: 'A importação não está em um estado que permite esta ação.',
  part_too_large: 'Uma parte do arquivo excedeu o tamanho máximo permitido.',
  file_too_large: 'O arquivo excede o tamanho máximo de 20 MB.',
  part_conflict: 'Uma parte já enviada diverge do arquivo atual. Recomece a importação.',
  invalid_file: 'O arquivo não pôde ser lido como CSV válido com este mapeamento.',
  declaration_version_not_approved:
    'A versão da declaração não está aprovada neste ambiente. A importação não pode prosseguir.',
  concurrent_modification: 'A importação foi alterada ao mesmo tempo. Tente novamente.',
};

function messageFor(code: string | undefined, fallback: string): string {
  return (code && ERROR_MESSAGES[code]) || fallback;
}

async function apiError(res: Response): Promise<string> {
  let code: string | undefined;
  try {
    code = ((await res.json()) as { error?: string }).error;
  } catch {
    code = undefined;
  }
  if (res.status === 401) return messageFor('unauthenticated', 'Sessão expirada.');
  return messageFor(code, `O servidor respondeu ${res.status}. Tente novamente.`);
}

type Phase = 'arquivo' | 'mapeamento' | 'declaracao' | 'enviando' | 'acompanhando' | 'erro-parte';

const CLASS_OPTIONS = [
  { value: 'standard', label: 'Mapeada para um campo' },
  { value: 'restricted', label: 'Restrita (uso interno, sem contato)' },
  { value: 'sensitive', label: 'Sensível (rejeita a importação)' },
  { value: 'ignored', label: 'Ignorar' },
] as const;

export function ImportWizard({
  orgId,
  declarationVersions,
  onDone,
  onCancel,
}: {
  orgId: string;
  declarationVersions: string[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('arquivo');
  const [kind, setKind] = useState<ImportKind>('contacts');
  const [file, setFile] = useState<File | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [draft, setDraft] = useState<MappingDraft>({ fieldByHeader: {}, classByHeader: {} });
  const [version, setVersion] = useState<string>(declarationVersions[0] ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ step: string; done: number; total: number }>({
    step: '',
    done: 0,
    total: 0,
  });
  const [jobId, setJobId] = useState<string | null>(null);
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const failedPartRef = useRef<number>(0);
  const declarationBlocked = declarationVersions.length === 0;

  const base = `/api/organizations/${orgId}/imports`;
  const fields = kind === 'contacts' ? CONTACT_FIELDS : ACTIVITY_FIELDS;

  async function onFileChosen(chosen: File | null) {
    setError(null);
    setFile(chosen);
    setHeaders([]);
    if (!chosen) return;
    if (chosen.size > 20 * 1024 * 1024) {
      setError('O arquivo excede o tamanho máximo de 20 MB.');
      return;
    }
    const sample = await chosen.slice(0, 64 * 1024).text();
    const parsed = parseHeaders(sample);
    if (parsed.length === 0) {
      setError('Não foi possível ler os cabeçalhos do arquivo. Verifique se é um CSV válido.');
      return;
    }
    setHeaders(parsed);
    setDraft(draftMapping(kind, parsed));
  }

  function onKindChange(next: ImportKind) {
    setKind(next);
    if (headers.length > 0) setDraft(draftMapping(next, headers));
  }

  const duplicateField =
    new Set(
      Object.entries(draft.fieldByHeader)
        .filter(([h]) => draft.classByHeader[h] === 'standard')
        .map(([, f]) => f),
    ).size !==
    Object.entries(draft.fieldByHeader).filter(([h]) => draft.classByHeader[h] === 'standard')
      .length;
  const hasStandard = headers.some(
    (h) => draft.classByHeader[h] === 'standard' && draft.fieldByHeader[h],
  );
  const hasSensitive = headers.some((h) => draft.classByHeader[h] === 'sensitive');

  async function sendParts(targetJobId: string, fromPart: number): Promise<boolean> {
    const parts = planParts(file!.size);
    for (let n = fromPart; n <= parts.length; n++) {
      const start = (n - 1) * PART_BYTES;
      const blob = file!.slice(start, start + parts[n - 1]!);
      setProgress({
        step: `Enviando parte ${n} de ${parts.length}`,
        done: n - 1,
        total: parts.length,
      });
      const res = await fetch(`${base}/${targetJobId}/parts/${n}`, {
        method: 'PUT',
        body: blob,
      }).catch(() => null);
      if (!res || !res.ok) {
        failedPartRef.current = n;
        setError(
          res
            ? await apiError(res)
            : 'Falha de rede durante o envio. Verifique a conexão e tente reenviar esta parte — partes já confirmadas não são duplicadas.',
        );
        return false;
      }
      setProgress({ step: `Enviando parte ${n} de ${parts.length}`, done: n, total: parts.length });
    }
    return true;
  }

  async function submit() {
    if (!file) return;
    setError(null);
    setPhase('enviando');
    // 1) Cria o job.
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, sourceName: file.name }),
    }).catch(() => null);
    if (!created || !created.ok) {
      setError(created ? await apiError(created) : 'Falha de rede ao criar a importação.');
      setPhase('declaracao');
      return;
    }
    const { jobId: newJobId } = (await created.json()) as { jobId: string };
    setJobId(newJobId);
    // 2) Envia as partes.
    if (!(await sendParts(newJobId, 1))) {
      setPhase('erro-parte');
      return;
    }
    // 3) Finaliza (hash e contagem no servidor).
    setProgress({ step: 'Finalizando o upload', done: 1, total: 1 });
    const finalized = await fetch(`${base}/${newJobId}/finalize`, { method: 'POST' }).catch(
      () => null,
    );
    if (!finalized || !finalized.ok) {
      setError(finalized ? await apiError(finalized) : 'Falha de rede ao finalizar o upload.');
      setPhase('declaracao');
      return;
    }
    // 4) Declaração — só então o job entra na fila.
    const declared = await fetch(`${base}/${newJobId}/declaration`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        declarationTextVersion: version,
        columnMap: buildColumnMap(headers, draft),
      }),
    }).catch(() => null);
    if (!declared || !declared.ok) {
      setError(declared ? await apiError(declared) : 'Falha de rede ao registrar a declaração.');
      setPhase('declaracao');
      return;
    }
    setPhase('acompanhando');
  }

  async function retryPart() {
    if (!jobId) return;
    setError(null);
    setPhase('enviando');
    if (!(await sendParts(jobId, failedPartRef.current))) {
      setPhase('erro-parte');
      return;
    }
    setProgress({ step: 'Finalizando o upload', done: 1, total: 1 });
    const finalized = await fetch(`${base}/${jobId}/finalize`, { method: 'POST' }).catch(
      () => null,
    );
    if (!finalized || !finalized.ok) {
      setError(finalized ? await apiError(finalized) : 'Falha de rede ao finalizar o upload.');
      setPhase('declaracao');
      return;
    }
    const declared = await fetch(`${base}/${jobId}/declaration`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        declarationTextVersion: version,
        columnMap: buildColumnMap(headers, draft),
      }),
    }).catch(() => null);
    if (!declared || !declared.ok) {
      setError(declared ? await apiError(declared) : 'Falha de rede ao registrar a declaração.');
      setPhase('declaracao');
      return;
    }
    setPhase('acompanhando');
  }

  // Polling do status enquanto acompanha — para no estado terminal ou ao sair.
  useEffect(() => {
    if (phase !== 'acompanhando' || !jobId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const res = await fetch(`${base}/${jobId}`).catch(() => null);
      if (stopped) return;
      if (res && res.ok) {
        const body = (await res.json()) as ImportStatus;
        setStatus(body);
        if (isTerminalStatus(body.status)) return;
      }
      timer = setTimeout(tick, 3000);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [phase, jobId, base]);

  return (
    <section
      aria-label="Nova importação"
      className="rounded-[var(--radius-campo)] border border-linha bg-superficie p-5"
    >
      <h2 className="text-lg font-bold">Nova importação</h2>

      {error ? (
        <div className="mt-4">
          <Alert tone="erro">{error}</Alert>
        </div>
      ) : null}

      {phase === 'arquivo' ? (
        <div className="mt-4 grid gap-4">
          <Field label="Tipo de arquivo">
            <Select value={kind} onChange={(e) => onKindChange(e.target.value as ImportKind)}>
              <option value="contacts">Contatos e negócios</option>
              <option value="activities">Atividades e histórico</option>
            </Select>
          </Field>
          <Field
            label="Arquivo CSV"
            hint="Até 20 MB. O envio é feito em partes e confirmado pelo servidor — nada é dado como enviado antes da confirmação."
          >
            <Input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => void onFileChosen(e.target.files?.[0] ?? null)}
            />
          </Field>
          {file ? (
            <p className="text-sm text-tinta-suave">
              {file.name} · {(file.size / 1024).toFixed(0)} KB · {planParts(file.size).length}{' '}
              parte(s) · {headers.length} coluna(s) detectada(s)
            </p>
          ) : null}
          <div className="flex gap-3">
            <Button disabled={!file || headers.length === 0} onClick={() => setPhase('mapeamento')}>
              Continuar
            </Button>
            <Button variant="discreto" onClick={onCancel}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'mapeamento' ? (
        <div className="mt-4 grid gap-4">
          <p className="text-sm text-tinta-suave">
            Confirme o destino de cada coluna. A sugestão automática não vale como mapeamento: o que
            você confirmar aqui é o que será declarado. Presença de telefone ou e-mail{' '}
            <strong>não</strong> é autorização de contato — permissão só nasce de evidência ou
            atestado, nas regras já existentes.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-linha text-tinta-suave">
                  <th className="py-2 pr-3 font-semibold">Coluna do arquivo</th>
                  <th className="py-2 pr-3 font-semibold">Classificação</th>
                  <th className="py-2 font-semibold">Campo</th>
                </tr>
              </thead>
              <tbody>
                {headers.map((h) => (
                  <tr key={h} className="border-b border-linha/60">
                    <td className="py-2 pr-3 font-medium">{h}</td>
                    <td className="py-2 pr-3">
                      <Select
                        aria-label={`Classificação de ${h}`}
                        value={draft.classByHeader[h] ?? 'ignored'}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            classByHeader: {
                              ...d.classByHeader,
                              [h]: e.target.value as MappingDraft['classByHeader'][string],
                            },
                          }))
                        }
                      >
                        {CLASS_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </Select>
                    </td>
                    <td className="py-2">
                      {draft.classByHeader[h] === 'standard' ? (
                        <Select
                          aria-label={`Campo de ${h}`}
                          value={draft.fieldByHeader[h] ?? ''}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              fieldByHeader: { ...d.fieldByHeader, [h]: e.target.value },
                            }))
                          }
                        >
                          <option value="">Selecione…</option>
                          {fields.map((f) => (
                            <option key={f} value={f}>
                              {f}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <span className="text-tinta-suave">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {duplicateField ? (
            <Alert tone="aviso">
              O mesmo campo foi escolhido para duas colunas. Corrija antes de continuar.
            </Alert>
          ) : null}
          {hasSensitive ? (
            <Alert tone="aviso">
              Há coluna classificada como sensível: o servidor rejeita a importação nesse caso.
              Reclassifique como ignorada ou restrita se for um engano.
            </Alert>
          ) : null}
          <div className="flex gap-3">
            <Button variant="secundario" onClick={() => setPhase('arquivo')}>
              Voltar
            </Button>
            <Button
              disabled={!hasStandard || duplicateField}
              onClick={() => setPhase('declaracao')}
            >
              Continuar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'declaracao' ? (
        <div className="mt-4 grid gap-4">
          {declarationBlocked ? (
            <Alert tone="aviso">
              <strong>Declaração indisponível neste ambiente.</strong> Nenhuma versão do texto
              oficial da declaração foi aprovada para este ambiente, então novas importações não
              podem ser concluídas aqui. O bloqueio é intencional (fail-closed): nenhuma declaração
              é registrada sem uma versão aprovada pelo responsável. Importações anteriores
              continuam visíveis na lista.
            </Alert>
          ) : (
            <>
              <Field label="Versão da declaração">
                <Select value={version} onChange={(e) => setVersion(e.target.value)}>
                  {declarationVersions.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </Select>
              </Field>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confirmo a declaração do responsável correspondente à versão acima, nos termos
                  registrados no servidor, sobre a base que estou importando e as classificações
                  confirmadas no mapeamento.
                </span>
              </label>
            </>
          )}
          <div className="flex gap-3">
            <Button variant="secundario" onClick={() => setPhase('mapeamento')}>
              Voltar
            </Button>
            <Button disabled={declarationBlocked || !confirmed} onClick={() => void submit()}>
              Enviar e declarar
            </Button>
            <Button variant="discreto" onClick={onCancel}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'enviando' ? (
        <div className="mt-4 grid gap-3" aria-live="polite">
          <p className="text-sm">{progress.step}…</p>
          <div className="h-2 overflow-hidden rounded bg-linha/60">
            <div
              className="h-full bg-petroleo transition-all"
              style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
            />
          </div>
          <p className="text-sm text-tinta-suave">
            Não feche esta tela: o envio só é considerado concluído após a confirmação do servidor.
          </p>
        </div>
      ) : null}

      {phase === 'erro-parte' ? (
        <div className="mt-4 flex gap-3">
          <Button onClick={() => void retryPart()}>Reenviar a parte que falhou</Button>
          <Button variant="discreto" onClick={onCancel}>
            Desistir por agora
          </Button>
        </div>
      ) : null}

      {phase === 'acompanhando' ? (
        <div className="mt-4 grid gap-3" aria-live="polite">
          <p className="text-sm">
            Estado atual: <strong>{status ? statusLabel(status.status) : 'Consultando…'}</strong>
            {status?.rowCount != null ? ` · ${status.rowCount} registro(s) no arquivo` : ''}
          </p>
          {status && isTerminalStatus(status.status) ? (
            <>
              {status.status === 'completed' ? (
                <Alert tone="sucesso">
                  Importação concluída. O resultado detalhado aparece na lista de importações.
                </Alert>
              ) : status.status === 'failed' ? (
                <Alert tone="erro">
                  O processamento falhou. A importação fica registrada na lista com o estado de
                  falha; nenhum dado parcial é tratado como concluído.
                </Alert>
              ) : (
                <Alert tone="aviso">Importação cancelada.</Alert>
              )}
              <div>
                <Button onClick={onDone}>Ver na lista</Button>
              </div>
            </>
          ) : (
            <p className="text-sm text-tinta-suave">
              Atualizando automaticamente a cada poucos segundos. Você pode sair desta tela — o
              processamento continua e o estado aparece na lista.
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
