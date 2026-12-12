'use client';

import { useEffect, useRef, useState } from 'react';
import { ACTIVITY_FIELDS, CONTACT_FIELDS, type ImportKind } from '@retorna/core/ingestion';
import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { Field, Input, Select } from '../ui/field';
import {
  buildColumnMap,
  CLASS_LABELS,
  classHint,
  draftMapping,
  fieldLabel,
  formatFileSize,
  kindLabel,
  mappingCounts,
  parseHeaders,
  planParts,
  sensitiveAlertHeaders,
  PART_BYTES,
  statusLabel,
  isTerminalStatus,
  WIZARD_STEPS,
  wizardStep,
  type MappingDraft,
} from '../../lib/imports-ui';
import {
  ApiFailure,
  CreateAmbiguousError,
  ImportFlow,
  JobStateError,
  NetworkFailure,
  StatusUnknownError,
  type FlowStep,
  type ImportFlowTransport,
} from '../../lib/import-flow';
import type { ImportStatus } from '@retorna/core/imports';

const ERROR_MESSAGES: Record<string, string> = {
  invalid_input: 'Os dados enviados não são válidos. Confira o arquivo e o mapeamento.',
  forbidden: 'Você não tem permissão para importar nesta organização.',
  unauthenticated:
    'Sua sessão expirou. Entre novamente (em outra aba, se preferir) e retome — a importação continua do mesmo ponto, sem criar outra.',
  job_not_found: 'Importação não encontrada nesta organização.',
  invalid_state: 'A importação não está em um estado que permite esta ação.',
  part_too_large: 'Uma parte do arquivo excedeu o tamanho máximo permitido.',
  file_too_large: 'O arquivo excede o tamanho máximo de 20 MB.',
  part_conflict: 'Uma parte já enviada diverge do arquivo atual. Cancele e recomece a importação.',
  invalid_file: 'O arquivo não pôde ser lido como CSV válido com este mapeamento.',
  declaration_version_not_approved:
    'A versão da declaração não está aprovada neste ambiente. A importação não pode prosseguir.',
  concurrent_modification: 'A importação foi alterada ao mesmo tempo. Retome para continuar.',
};

function messageFor(code: string | undefined, fallback: string): string {
  return (code && ERROR_MESSAGES[code]) || fallback;
}

async function readErrorCode(res: Response): Promise<string | undefined> {
  try {
    return ((await res.json()) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

/** Transporte HTTP do fluxo: rede caída vira NetworkFailure (resposta ambígua). */
function httpTransport(base: string): ImportFlowTransport {
  async function send(run: () => Promise<Response>): Promise<Response> {
    let res: Response;
    try {
      res = await run();
    } catch {
      throw new NetworkFailure();
    }
    if (!res.ok) throw new ApiFailure(res.status, await readErrorCode(res));
    return res;
  }
  return {
    async createJob(body) {
      const res = await send(() =>
        fetch(base, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      return (await res.json()) as { jobId: string };
    },
    async sendPart(jobId, partNumber, blob) {
      await send(() =>
        fetch(`${base}/${jobId}/parts/${partNumber}`, { method: 'PUT', body: blob }),
      );
    },
    async finalize(jobId) {
      await send(() => fetch(`${base}/${jobId}/finalize`, { method: 'POST' }));
    },
    async cancel(jobId) {
      await send(() => fetch(`${base}/${jobId}/cancel`, { method: 'POST' }));
    },
    async declare(jobId, body) {
      await send(() =>
        fetch(`${base}/${jobId}/declaration`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    },
    async getStatus(jobId) {
      const res = await send(() => fetch(`${base}/${jobId}`));
      const body = (await res.json()) as ImportStatus;
      return {
        status: body.status,
        hasDeclaration: body.hasDeclaration,
        fileSha256: body.fileSha256,
      };
    },
  };
}

const STEP_LABELS: Record<FlowStep, string> = {
  create: 'Criar a importação',
  parts: 'Enviar o arquivo em partes',
  finalize: 'Finalizar o upload',
  declare: 'Registrar a declaração',
  done: 'Concluído',
};

type Phase = 'arquivo' | 'mapeamento' | 'declaracao' | 'enviando' | 'recuperacao' | 'acompanhando';

const CLASS_OPTIONS = (['standard', 'restricted', 'sensitive', 'ignored'] as const).map(
  (value) => ({ value, label: CLASS_LABELS[value]! }),
);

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
  const [progress, setProgress] = useState<{ step: FlowStep; done: number; total: number }>({
    step: 'create',
    done: 0,
    total: 0,
  });
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [failureKind, setFailureKind] = useState<'generic' | 'create-ambiguous' | 'job-state'>(
    'generic',
  );
  const flowRef = useRef<ImportFlow | null>(null);
  const declarationBlocked = declarationVersions.length === 0;

  const base = `/api/organizations/${orgId}/imports`;
  const fields = kind === 'contacts' ? CONTACT_FIELDS : ACTIVITY_FIELDS;
  const flow = flowRef.current;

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
  const step = wizardStep(phase);
  // Contadores das entradas únicas do rascunho: `standard` sem campo é
  // pendente, não mapeada — o servidor a rejeitaria depois.
  const classCounts = mappingCounts(headers, draft);
  const sensitiveAlerts = sensitiveAlertHeaders(headers);
  const sensitiveAlertSet = new Set(sensitiveAlerts);
  // Sensível por escolha do usuário, sem alerta de cabeçalho: reclassificar
  // resolve. Com alerta, nenhuma classificação desta tela resolve (B2).
  const hasSensitiveWithoutAlert = headers.some(
    (h) => draft.classByHeader[h] === 'sensitive' && !sensitiveAlertSet.has(h),
  );

  function describeError(e: unknown): string {
    if (e instanceof CreateAmbiguousError) {
      return 'A criação da importação ficou indeterminada: o servidor pode ter criado a importação sem a resposta chegar. Para não duplicar, nenhuma nova criação será tentada. Confira a lista de importações — se ela existir lá, você pode acompanhá-la ou cancelá-la; se não existir, feche e comece de novo.';
    }
    if (e instanceof StatusUnknownError) {
      return 'Não foi possível confirmar o estado da importação no servidor. Por segurança, a etapa não será repetida automaticamente — ao retomar, o estado é consultado de novo, na mesma importação.';
    }
    if (e instanceof JobStateError) {
      return `A importação terminou no estado "${statusLabel(e.jobStatus)}" e não pode continuar. Nada será retomado nem tratado como sucesso — o registro permanece na lista com o estado real.`;
    }
    if (e instanceof NetworkFailure) {
      return 'Falha de rede: a resposta do servidor não chegou. Nada foi dado como concluído — ao retomar, o estado da importação é conferido antes de repetir qualquer etapa.';
    }
    if (e instanceof ApiFailure) {
      if (e.status === 401) return messageFor('unauthenticated', 'Sessão expirada.');
      return messageFor(e.code, `O servidor respondeu ${e.status}.`);
    }
    return 'Algo inesperado aconteceu. Ao retomar, o fluxo continua do ponto em que parou.';
  }

  /** Executa (ou retoma) o fluxo. Um job criado é reutilizado em toda retomada. */
  async function runFlow() {
    if (!file) return;
    setError(null);
    if (!flowRef.current) {
      const parts = planParts(file.size);
      flowRef.current = new ImportFlow(httpTransport(base), {
        kind,
        sourceName: file.name,
        totalParts: parts.length,
        getPart: (n) => {
          const start = (n - 1) * PART_BYTES;
          return file.slice(start, start + parts[n - 1]!);
        },
        declarationTextVersion: version,
        columnMap: buildColumnMap(headers, draft),
      });
    }
    setPhase('enviando');
    try {
      await flowRef.current.run((p) =>
        setProgress({ step: p.step, done: p.partDone, total: p.partTotal }),
      );
      setPhase('acompanhando');
    } catch (e) {
      setError(describeError(e));
      setFailureKind(
        e instanceof CreateAmbiguousError
          ? 'create-ambiguous'
          : e instanceof JobStateError
            ? 'job-state'
            : 'generic',
      );
      setPhase('recuperacao');
    }
  }

  /**
   * Desiste do job atual e volta ao início — somente com o cancelamento
   * confirmado pelo servidor (ou o job já terminal). Se o cancelamento não
   * puder ser confirmado, o estado é preservado e nada é dado como cancelado.
   */
  async function abandon() {
    const current = flowRef.current;
    if (!current?.jobId) {
      flowRef.current = null;
      setError(null);
      setPhase('arquivo');
      return;
    }
    const result = await current.cancelForRestart();
    if (result.outcome === 'reset') {
      flowRef.current = null;
      setError(null);
      setFailureKind('generic');
      setPhase('arquivo');
      return;
    }
    setError(
      result.status
        ? `Não foi possível confirmar o cancelamento: a importação está em "${statusLabel(result.status)}" e foi preservada. Tente de novo em instantes.`
        : 'Não foi possível confirmar o cancelamento (sem resposta do servidor). A importação foi preservada — nada foi dado como cancelado.',
    );
  }

  // Polling do status enquanto acompanha — para no estado terminal ou ao sair.
  useEffect(() => {
    const jobId = flowRef.current?.jobId;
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
  }, [phase, base]);

  return (
    <section
      aria-label="Nova importação"
      className="rounded-[var(--radius-painel)] border border-linha bg-superficie p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-bold">Nova importação</h2>
        <p className="text-sm font-semibold text-tinta-suave">
          Passo {step.current} de {step.total} · {step.label}
        </p>
      </div>
      <div
        className="mt-3 flex gap-1.5"
        role="progressbar"
        aria-label={`Passo ${step.current} de ${step.total}: ${step.label}`}
        aria-valuemin={1}
        aria-valuemax={step.total}
        aria-valuenow={step.current}
      >
        {WIZARD_STEPS.map((label, i) => (
          <span
            key={label}
            aria-hidden="true"
            className={`h-1.5 flex-1 rounded-full ${i < step.current ? 'bg-petroleo' : 'bg-linha'}`}
          />
        ))}
      </div>

      {error && phase !== 'recuperacao' ? (
        <div className="mt-4">
          <Alert tone="erro">{error}</Alert>
        </div>
      ) : null}

      {phase === 'arquivo' ? (
        <div className="mt-5 grid gap-5">
          <div>
            <p className="mb-2 text-sm font-semibold">De onde veio essa base?</p>
            <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Tipo de arquivo">
              {(['contacts', 'activities'] as const).map((option) => {
                const active = kind === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onKindChange(option)}
                    className={`min-h-11 rounded-[var(--radius-campo)] border px-4 py-3 text-left ${
                      active
                        ? 'border-petroleo bg-petroleo-claro text-petroleo-escuro dark:text-petroleo'
                        : 'border-linha bg-superficie text-tinta hover:border-petroleo'
                    }`}
                  >
                    <span className="block font-semibold">{kindLabel(option)}</span>
                    <span className="block text-sm text-tinta-suave">
                      {option === 'contacts'
                        ? 'Pessoas, empresas e negócios da base comercial.'
                        : 'Ligações, mensagens e histórico de contato.'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <Field
            label="Arquivo CSV"
            hint="Até 20 MB. O envio é feito em partes e confirmado pelo servidor — nada é dado como enviado antes da confirmação."
          >
            <Input
              type="file"
              accept=".csv,text/csv"
              className="min-h-11 py-2"
              onChange={(e) => void onFileChosen(e.target.files?.[0] ?? null)}
            />
          </Field>
          {file ? (
            <p className="rounded-[var(--radius-campo)] border border-linha bg-papel px-4 py-3 text-sm">
              <strong>{file.name}</strong>
              <span className="block text-tinta-suave">
                {formatFileSize(file.size)} · {planParts(file.size).length} parte(s) de envio ·{' '}
                {headers.length} coluna(s) detectada(s)
              </span>
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button
              className="min-h-11"
              disabled={!file || headers.length === 0}
              onClick={() => setPhase('mapeamento')}
            >
              Continuar
            </Button>
            <Button className="min-h-11" variant="discreto" onClick={onCancel}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'mapeamento' ? (
        <div className="mt-5 grid gap-4">
          <p className="text-sm text-tinta-suave">
            Confira as colunas: confirme o destino de cada uma. A sugestão automática não vale como
            mapeamento: o que você confirmar aqui é o que será declarado. Presença de telefone ou
            e-mail <strong>não</strong> é autorização de contato — permissão só nasce de evidência
            ou atestado, nas regras já existentes.
          </p>
          <p className="flex flex-wrap gap-2 text-sm" aria-live="polite">
            <span className="rounded-full bg-petroleo-claro px-3 py-1 font-semibold text-petroleo-escuro dark:text-petroleo">
              {classCounts.standard} mapeada(s)
            </span>
            <span className="rounded-full border border-linha bg-papel px-3 py-1 font-semibold text-tinta-suave">
              {classCounts.restricted} restrita(s)
            </span>
            <span className="rounded-full bg-ambar-claro px-3 py-1 font-semibold text-tinta">
              {classCounts.sensitive} sensível(is)
            </span>
            <span className="rounded-full border border-linha bg-papel px-3 py-1 font-semibold text-tinta-suave">
              {classCounts.ignored} ignorada(s)
            </span>
            {classCounts.pendingStandard > 0 ? (
              <span className="rounded-full bg-ambar-claro px-3 py-1 font-semibold text-tinta">
                {classCounts.pendingStandard} pendente(s): falta escolher o campo
              </span>
            ) : null}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {headers.map((h, i) => {
              const cls = draft.classByHeader[h] ?? 'ignored';
              const hint = classHint(cls, { sensitiveAlert: sensitiveAlertSet.has(h) });
              const pendingField = cls === 'standard' && !draft.fieldByHeader[h];
              return (
                <div
                  key={`${h}-${i}`}
                  className={`grid gap-3 rounded-[var(--radius-campo)] border p-4 ${
                    cls === 'sensitive'
                      ? 'border-ambar/60 bg-ambar-claro/50'
                      : 'border-linha bg-papel'
                  }`}
                >
                  <p className="font-semibold break-words">{h}</p>
                  <Field label="Classificação">
                    <Select
                      aria-label={`Classificação de ${h}`}
                      className="min-h-11"
                      value={cls}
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
                  </Field>
                  {cls === 'standard' ? (
                    <Field label="Campo">
                      <Select
                        aria-label={`Campo de ${h}`}
                        className="min-h-11"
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
                            {fieldLabel(f)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ) : null}
                  {pendingField ? (
                    <p className="text-sm font-semibold text-tinta">
                      Falta escolher o campo desta coluna para continuar.
                    </p>
                  ) : null}
                  {hint ? <p className="text-sm text-tinta-suave">{hint}</p> : null}
                </div>
              );
            })}
          </div>
          {duplicateField ? (
            <Alert tone="aviso">
              O mesmo campo foi escolhido para duas colunas. Corrija antes de continuar.
            </Alert>
          ) : null}
          {classCounts.pendingStandard > 0 ? (
            <Alert tone="aviso">
              Falta escolher o campo de {classCounts.pendingStandard} coluna(s) mapeada(s) (
              {classCounts.pendingHeaders.join(', ')}). Escolha o campo de cada uma — ou
              reclassifique — para continuar.
            </Alert>
          ) : null}
          {sensitiveAlerts.length > 0 ? (
            <Alert tone="aviso">
              Há coluna com alerta de dado sensível ({sensitiveAlerts.join(', ')}): o servidor só
              aceita ignorá-la com uma justificativa registrada, e esta tela ainda não coleta essa
              justificativa. Reclassificar como restrita, mapeada ou sensível também é recusado.
              Para importar agora, retire essa coluna do arquivo e escolha o arquivo atualizado no
              passo anterior.
            </Alert>
          ) : null}
          {hasSensitiveWithoutAlert ? (
            <Alert tone="aviso">
              Há coluna classificada como sensível: o servidor rejeita a importação nesse caso.
              Reclassifique como ignorada ou restrita se for um engano.
            </Alert>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button className="min-h-11" variant="secundario" onClick={() => setPhase('arquivo')}>
              Voltar
            </Button>
            <Button
              className="min-h-11"
              disabled={!hasStandard || duplicateField || classCounts.pendingStandard > 0}
              onClick={() => setPhase('declaracao')}
            >
              Continuar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'declaracao' ? (
        <div className="mt-5 grid gap-4">
          <div className="rounded-[var(--radius-campo)] border border-linha bg-papel p-4 text-sm">
            <p className="font-semibold">O que vai ser importado</p>
            <ul className="mt-2 grid gap-1 text-tinta-suave">
              <li>
                Arquivo: <strong className="text-tinta">{file?.name ?? '—'}</strong> (
                {kindLabel(kind)})
              </li>
              <li>
                Colunas: {classCounts.standard} mapeada(s) · {classCounts.restricted} restrita(s) ·{' '}
                {classCounts.sensitive} sensível(is) · {classCounts.ignored} ignorada(s)
                {classCounts.pendingStandard > 0
                  ? ` · ${classCounts.pendingStandard} pendente(s) sem campo`
                  : ''}
              </li>
            </ul>
          </div>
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
                <Select
                  className="min-h-11"
                  value={version}
                  onChange={(e) => setVersion(e.target.value)}
                >
                  {declarationVersions.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </Select>
              </Field>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-[var(--radius-campo)] border border-petroleo/40 bg-petroleo-claro/60 p-4 text-sm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0"
                />
                <span>
                  <strong>Declaração do responsável.</strong> Confirmo a declaração do responsável
                  correspondente à versão acima, nos termos registrados no servidor, sobre a base
                  que estou importando e as classificações confirmadas no mapeamento.
                </span>
              </label>
            </>
          )}
          <div className="flex flex-wrap gap-3">
            <Button
              className="min-h-11"
              variant="secundario"
              onClick={() => setPhase('mapeamento')}
            >
              Voltar
            </Button>
            <Button
              className="min-h-11"
              disabled={declarationBlocked || !confirmed}
              onClick={() => void runFlow()}
            >
              Enviar e declarar
            </Button>
            <Button className="min-h-11" variant="discreto" onClick={onCancel}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'enviando' ? (
        <div className="mt-5 grid gap-3" aria-live="polite">
          <p className="text-base font-semibold">
            {STEP_LABELS[progress.step]}
            {progress.step === 'parts' && progress.total > 0
              ? ` — parte ${Math.min(progress.done + 1, progress.total)} de ${progress.total}`
              : ''}
            …
          </p>
          <div
            className="h-2.5 overflow-hidden rounded-full bg-linha/60"
            role="progressbar"
            aria-label={STEP_LABELS[progress.step]}
            aria-valuemin={0}
            aria-valuemax={progress.step === 'parts' && progress.total ? progress.total : undefined}
            aria-valuenow={progress.step === 'parts' && progress.total ? progress.done : undefined}
          >
            <div
              className="h-full bg-petroleo transition-all"
              style={{
                width:
                  progress.step === 'parts' && progress.total
                    ? `${(progress.done / progress.total) * 100}%`
                    : '100%',
              }}
            />
          </div>
          <p className="text-sm text-tinta-suave">
            Não feche esta tela: o envio só é considerado concluído após a confirmação do servidor.
            Se algo falhar, você poderá retomar do ponto exato — sem criar outra importação.
          </p>
        </div>
      ) : null}

      {phase === 'recuperacao' ? (
        <div className="mt-5 grid gap-4">
          <Alert tone="erro">{error}</Alert>
          {failureKind === 'generic' ? (
            <p className="text-sm text-tinta-suave">
              {flow?.jobId ? (
                <>
                  Importação <strong>{flow.jobId.slice(0, 8)}</strong> já criada — a retomada usa{' '}
                  <strong>a mesma importação</strong>, a partir da etapa{' '}
                  <strong>{flow ? STEP_LABELS[flow.step].toLowerCase() : ''}</strong>. Nenhuma nova
                  importação será criada.
                </>
              ) : (
                'A importação ainda não foi criada; retomar tenta criá-la.'
              )}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            {failureKind === 'create-ambiguous' || failureKind === 'job-state' ? (
              <Button
                className="min-h-11"
                onClick={() => {
                  flowRef.current = null;
                  onDone();
                }}
              >
                Ir para a lista de importações
              </Button>
            ) : (
              <>
                <Button className="min-h-11" onClick={() => void runFlow()}>
                  Retomar de onde parou
                </Button>
                {flow?.jobId ? (
                  <Button className="min-h-11" variant="perigo" onClick={() => void abandon()}>
                    Cancelar esta importação e recomeçar
                  </Button>
                ) : (
                  <Button className="min-h-11" variant="discreto" onClick={onCancel}>
                    Desistir por agora
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      ) : null}

      {phase === 'acompanhando' ? (
        <div className="mt-5 grid gap-3" aria-live="polite">
          <p className="text-base">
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
                <Button className="min-h-11" onClick={onDone}>
                  Ver na lista
                </Button>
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
