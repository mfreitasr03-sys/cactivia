/**
 * Fluxo de envio da importação como máquina de estados retomável (PR 2.6a,
 * correção de recuperação). Uma vez criado, o job é ÚNICO: nenhuma retomada
 * cria outro job. Cada etapa avança só com a confirmação do servidor; em
 * falha de rede (resposta ambígua) nas etapas de finalização e declaração, o
 * estado do job é consultado antes de repetir a operação.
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
  getStatus(jobId: string): Promise<FlowJobStatus>;
}

export type FlowStep = 'create' | 'parts' | 'finalize' | 'declare' | 'done';

export interface FlowProgress {
  step: FlowStep;
  partDone: number;
  partTotal: number;
}

export class ImportFlow {
  jobId: string | null = null;
  step: FlowStep = 'create';
  /** Próxima parte a enviar (1-based). Partes anteriores já foram confirmadas. */
  nextPart = 1;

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
   * continua do mesmo ponto, com o mesmo job.
   */
  async run(onProgress?: (p: FlowProgress) => void): Promise<void> {
    const emit = () =>
      onProgress?.({
        step: this.step,
        partDone: Math.min(this.nextPart - 1, this.input.totalParts),
        partTotal: this.input.totalParts,
      });

    if (this.step === 'create') {
      const { jobId } = await this.transport.createJob({
        kind: this.input.kind,
        sourceName: this.input.sourceName,
      });
      this.jobId = jobId;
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

  /** Antes de repetir uma finalização ambígua, confere se ela já valeu. */
  private async finalizeStep(jobId: string): Promise<void> {
    if (this.jobId && this.finalizeAttempted) {
      const st = await this.transport.getStatus(jobId).catch(() => null);
      if (st && st.fileSha256) return; // a finalização anterior valeu
      if (st && st.status !== 'uploading') return; // já avançou além do upload
    }
    this.finalizeAttempted = true;
    try {
      await this.transport.finalize(jobId);
    } catch (e) {
      if (e instanceof NetworkFailure) {
        // Resposta perdida: pode ter valido. Confere antes de desistir.
        const st = await this.transport.getStatus(jobId).catch(() => null);
        if (st && (st.fileSha256 || st.status !== 'uploading')) return;
      }
      throw e;
    }
  }

  /** Antes de repetir uma declaração ambígua, confere se ela já foi registrada. */
  private async declareStep(jobId: string): Promise<void> {
    if (this.declareAttempted) {
      const st = await this.transport.getStatus(jobId).catch(() => null);
      if (st && (st.hasDeclaration || st.status !== 'uploading')) return;
    }
    this.declareAttempted = true;
    try {
      await this.transport.declare(jobId, {
        declarationTextVersion: this.input.declarationTextVersion,
        columnMap: this.input.columnMap,
      });
    } catch (e) {
      if (e instanceof NetworkFailure) {
        const st = await this.transport.getStatus(jobId).catch(() => null);
        if (st && (st.hasDeclaration || st.status !== 'uploading')) return;
      }
      throw e;
    }
  }

  private finalizeAttempted = false;
  private declareAttempted = false;
}
