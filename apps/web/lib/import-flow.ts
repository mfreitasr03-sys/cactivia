/**
 * Fluxo de envio da importação como máquina de estados retomável (PR 2.6a,
 * correção de recuperação). Uma vez criado, o job é ÚNICO: nenhuma retomada
 * cria outro job. Cada etapa avança só com evidência do servidor:
 *
 * - Finalização confirmada ⟺ `fileSha256` presente no status.
 * - Declaração confirmada ⟺ `hasDeclaration` verdadeiro no status.
 * - Estado terminal (failed/canceled/completed) sem a evidência da etapa
 *   interrompe o fluxo com o estado real — nunca é lido como sucesso.
 * - Criação com resposta perdida é ambígua e fail-closed: o backend atual
 *   não tem chave de idempotência de criação, então nenhuma nova criação é
 *   tentada automaticamente; o usuário reconcilia pela lista de importações.
 */

export class NetworkFailure extends Error {
  constructor() {
    super('network_failure');
    this.name = 'NetworkFailure';
  }
}

export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
  ) {
    super(`api_failure:${status}:${code ?? ''}`);
    this.name = 'ApiFailure';
  }
}

/** A criação pode ter acontecido sem a resposta chegar: não tentar de novo. */
export class CreateAmbiguousError extends Error {
  constructor() {
    super('create_ambiguous');
    this.name = 'CreateAmbiguousError';
  }
}

/** O job está em um estado que não confirma a etapa (terminal ou incoerente). */
export class JobStateError extends Error {
  constructor(public readonly jobStatus: string) {
    super(`job_state:${jobStatus}`);
    this.name = 'JobStateError';
  }
}

export interface FlowJobStatus {
  status: string;
  hasDeclaration: boolean;
  fileSha256: string | null;
}

export interface ImportFlowTransport {
  createJob(body: { kind: string; sourceName: string }): Promise<{ jobId: string }>;
  sendPart(jobId: string, partNumber: number, blob: Blob): Promise<void>;
  finalize(jobId: string): Promise<void>;
  declare(
    jobId: string,
    body: { declarationTextVersion: string; columnMap: unknown },
  ): Promise<void>;
  cancel(jobId: string): Promise<void>;
  getStatus(jobId: string): Promise<FlowJobStatus>;
}

export type FlowStep = 'create' | 'parts' | 'finalize' | 'declare' | 'done';

export interface FlowProgress {
  step: FlowStep;
  partDone: number;
  partTotal: number;
}

const TERMINAL = new Set(['completed', 'failed', 'canceled']);

export class ImportFlow {
  jobId: string | null = null;
  step: FlowStep = 'create';
  /** Próxima parte a enviar (1-based). Partes anteriores já foram confirmadas. */
  nextPart = 1;

  private createAmbiguous = false;
  private finalizeAttempted = false;
  private declareAttempted = false;

  constructor(
    private readonly transport: ImportFlowTransport,
    private readonly input: {
      kind: string;
      sourceName: string;
      totalParts: number;
      getPart: (partNumber: number) => Blob;
      declarationTextVersion: string;
      columnMap: unknown;
    },
  ) {}

  /** O fluxo já tem um job: retomar nunca cria outro. */
  get hasJob(): boolean {
    return this.jobId !== null;
  }

  /**
   * Executa (ou retoma) o fluxo a partir da etapa atual. Em caso de erro, o
   * estado interno permanece na etapa que falhou — chamar `run()` de novo
   * continua do mesmo ponto, com o mesmo job. A única exceção é a criação
   * ambígua: ela nunca é repetida automaticamente (fail-closed).
   */
  async run(onProgress?: (p: FlowProgress) => void): Promise<void> {
    const emit = () =>
      onProgress?.({
        step: this.step,
        partDone: Math.min(this.nextPart - 1, this.input.totalParts),
        partTotal: this.input.totalParts,
      });

    if (this.step === 'create') {
      if (this.createAmbiguous) throw new CreateAmbiguousError();
      let created: { jobId: string };
      try {
        created = await this.transport.createJob({
          kind: this.input.kind,
          sourceName: this.input.sourceName,
        });
      } catch (e) {
        if (e instanceof NetworkFailure) {
          // O servidor pode ter criado o job sem a resposta chegar. Sem
          // chave de idempotência de criação no backend, repetir poderia
          // duplicar: fail-closed até reconciliação manual pela lista.
          this.createAmbiguous = true;
          throw new CreateAmbiguousError();
        }
        throw e;
      }
      this.jobId = created.jobId;
      this.step = 'parts';
      emit();
    }

    const jobId = this.jobId;
    if (!jobId) throw new Error('flow_without_job');

    if (this.step === 'parts') {
      while (this.nextPart <= this.input.totalParts) {
        const n = this.nextPart;
        emit();
        await this.transport.sendPart(jobId, n, this.input.getPart(n));
        this.nextPart = n + 1;
        emit();
      }
      this.step = 'finalize';
    }

    if (this.step === 'finalize') {
      await this.finalizeStep(jobId);
      this.step = 'declare';
      emit();
    }

    if (this.step === 'declare') {
      await this.declareStep(jobId);
      this.step = 'done';
      emit();
    }
  }

  /**
   * Reconciliação estrita da finalização. Confirmada somente com
   * `fileSha256` presente. Estado terminal sem hash (ou estado avançado sem
   * hash, o que é incoerente) interrompe com o estado real.
   * Retorna true quando a etapa já está confirmada no servidor.
   */
  private async reconcileFinalize(jobId: string): Promise<boolean> {
    const st = await this.transport.getStatus(jobId).catch(() => null);
    if (!st) return false;
    if (st.fileSha256) return true;
    if (st.status !== 'uploading') throw new JobStateError(st.status);
    return false;
  }

  private async finalizeStep(jobId: string): Promise<void> {
    if (this.finalizeAttempted && (await this.reconcileFinalize(jobId))) return;
    this.finalizeAttempted = true;
    try {
      await this.transport.finalize(jobId);
    } catch (e) {
      if (e instanceof NetworkFailure) {
        // Resposta perdida: pode ter valido — confere pela evidência.
        if (await this.reconcileFinalize(jobId)) return;
      }
      throw e;
    }
  }

  /**
   * Reconciliação estrita da declaração. Confirmada somente com
   * `hasDeclaration`. Estado diferente de `uploading` sem declaração
   * (terminal ou enfileirado, ambos incoerentes sem ela) interrompe com o
   * estado real — nunca se declara de novo às cegas nem se finge sucesso.
   */
  private async reconcileDeclare(jobId: string): Promise<boolean> {
    const st = await this.transport.getStatus(jobId).catch(() => null);
    if (!st) return false;
    if (st.hasDeclaration) return true;
    if (st.status !== 'uploading') throw new JobStateError(st.status);
    return false;
  }

  private async declareStep(jobId: string): Promise<void> {
    if (this.declareAttempted && (await this.reconcileDeclare(jobId))) return;
    this.declareAttempted = true;
    try {
      await this.transport.declare(jobId, {
        declarationTextVersion: this.input.declarationTextVersion,
        columnMap: this.input.columnMap,
      });
    } catch (e) {
      if (e instanceof NetworkFailure) {
        if (await this.reconcileDeclare(jobId)) return;
      }
      throw e;
    }
  }

  /**
   * Cancelamento para recomeçar, com confirmação do servidor. Só autoriza o
   * reset local ('reset') quando o cancelamento foi confirmado ou o job já
   * está em estado terminal confirmado; em qualquer outro caso, o estado é
   * preservado ('kept') com o estado real do job.
   */
  async cancelForRestart(): Promise<
    | { outcome: 'reset'; via: 'canceled' | 'terminal'; status: string }
    | { outcome: 'kept'; status: string | null }
  > {
    const jobId = this.jobId;
    if (!jobId) return { outcome: 'reset', via: 'terminal', status: 'none' };
    try {
      await this.transport.cancel(jobId);
      return { outcome: 'reset', via: 'canceled', status: 'canceled' };
    } catch {
      // Definitivo ou ambíguo: o status decide — nunca presumir cancelamento.
      const st = await this.transport.getStatus(jobId).catch(() => null);
      if (!st) return { outcome: 'kept', status: null };
      if (st.status === 'canceled') return { outcome: 'reset', via: 'canceled', status: st.status };
      if (TERMINAL.has(st.status)) return { outcome: 'reset', via: 'terminal', status: st.status };
      return { outcome: 'kept', status: st.status };
    }
  }
}
