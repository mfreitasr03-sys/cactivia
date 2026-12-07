import { describe, expect, it } from 'vitest';
import {
  ApiFailure,
  CreateAmbiguousError,
  ImportFlow,
  JobStateError,
  NetworkFailure,
  StatusUnknownError,
  type FlowJobStatus,
  type ImportFlowTransport,
} from '../lib/import-flow';

/** Transporte falso com comportamento programável por teste. */
class FakeTransport implements ImportFlowTransport {
  createCalls = 0;
  partsSent: number[] = [];
  finalizeCalls = 0;
  declareCalls = 0;
  statusCalls = 0;
  jobStatus: FlowJobStatus = { status: 'uploading', hasDeclaration: false, fileSha256: null };
  onPart: ((n: number, t: FakeTransport) => Promise<void>) | null = null;
  cancel: (jobId: string) => Promise<void> = async () => undefined;
  onFinalize: ((t: FakeTransport) => Promise<void>) | null = null;
  onDeclare: ((t: FakeTransport) => Promise<void>) | null = null;

  async createJob() {
    this.createCalls++;
    return { jobId: 'job-1' };
  }
  async sendPart(_jobId: string, n: number) {
    if (this.onPart) return this.onPart(n, this);
    this.partsSent.push(n);
  }
  async finalize() {
    this.finalizeCalls++;
    if (this.onFinalize) return this.onFinalize(this);
    this.jobStatus = { ...this.jobStatus, fileSha256: 'a'.repeat(64) };
  }
  async declare() {
    this.declareCalls++;
    if (this.onDeclare) return this.onDeclare(this);
    this.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
  }
  async getStatus() {
    this.statusCalls++;
    return this.jobStatus;
  }
}

function makeFlow(t: ImportFlowTransport, totalParts = 3) {
  return new ImportFlow(t, {
    kind: 'contacts',
    sourceName: 'base.csv',
    totalParts,
    getPart: () => new Blob(['x']),
    declarationTextVersion: 'test-v0',
    columnMap: { version: 1 },
  });
}

describe('import-flow: recuperação por etapa com o mesmo job', () => {
  it('fluxo feliz: cria um job, envia partes em ordem, finaliza e declara', async () => {
    const t = new FakeTransport();
    const flow = makeFlow(t);
    await flow.run();
    expect(t.createCalls).toBe(1);
    expect(t.partsSent).toEqual([1, 2, 3]);
    expect(flow.step).toBe('done');
    expect(flow.jobId).toBe('job-1');
  });

  it('1) falha de rede na finalização: a retomada usa o mesmo job', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onFinalize = async (tt) => {
      if (first) {
        first = false;
        throw new NetworkFailure();
      }
      tt.jobStatus = { ...tt.jobStatus, fileSha256: 'a'.repeat(64) };
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
    expect(flow.step).toBe('finalize');
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
    expect(t.finalizeCalls).toBe(2);
  });

  it('2) resposta perdida após finalização bem-sucedida: não refinaliza nem cria job', async () => {
    const t = new FakeTransport();
    t.onFinalize = async (tt) => {
      // O servidor finalizou, mas a resposta se perdeu.
      tt.jobStatus = { ...tt.jobStatus, fileSha256: 'b'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await flow.run(); // a conferência de status resolve a ambiguidade
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
    expect(t.finalizeCalls).toBe(1);
    expect(t.statusCalls).toBeGreaterThan(0);
  });

  it('3) falha de rede na declaração: a retomada usa o mesmo job', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onDeclare = async (tt) => {
      if (first) {
        first = false;
        throw new NetworkFailure();
      }
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
    expect(flow.step).toBe('declare');
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
    expect(t.declareCalls).toBe(2);
  });

  it('4) resposta perdida após declaração aceita: consulta o estado e não declara de novo', async () => {
    const t = new FakeTransport();
    t.onDeclare = async (tt) => {
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
    expect(t.declareCalls).toBe(1);
  });

  it('5) job já enfileirado na retomada: não repete criação nem declaração', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onDeclare = async (tt) => {
      if (first) {
        first = false;
        // Servidor processou e enfileirou; a resposta se perdeu E a
        // conferência imediata também falhou (status indisponível).
        tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
        throw new NetworkFailure();
      }
      throw new Error('não deveria declarar de novo');
    };
    const originalStatus = t.getStatus.bind(t);
    let statusDown = true;
    t.getStatus = async () => {
      if (statusDown) throw new NetworkFailure();
      return originalStatus();
    };
    const flow = makeFlow(t);
    // Com o status indisponível, a ambiguidade não se resolve: bloqueia.
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    statusDown = false;
    await flow.run(); // a retomada confere o estado ANTES de repetir a declaração
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
    expect(t.declareCalls).toBe(1);
  });

  it('6) recuperação de upload: partes confirmadas não são reenviadas', async () => {
    const t = new FakeTransport();
    let failedOnce = false;
    t.onPart = async (n, tt) => {
      if (n === 2 && !failedOnce) {
        failedOnce = true;
        throw new NetworkFailure();
      }
      tt.partsSent.push(n);
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
    expect(flow.step).toBe('parts');
    expect(flow.nextPart).toBe(2);
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.partsSent).toEqual([1, 2, 3]);
    expect(t.createCalls).toBe(1);
  });

  it('7) falha definitiva: erro claro, estado preservado e retomada possível', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onDeclare = async (tt) => {
      if (first) {
        first = false;
        throw new ApiFailure(422, 'declaration_version_not_approved');
      }
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
    };
    const flow = makeFlow(t);
    const err = await flow.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiFailure);
    expect((err as ApiFailure).code).toBe('declaration_version_not_approved');
    expect(flow.step).toBe('declare');
    expect(flow.jobId).toBe('job-1');
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
  });

  it('sessão expirada (401) preserva job e etapa para a retomada', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onFinalize = async () => {
      if (first) {
        first = false;
        throw new ApiFailure(401, 'unauthenticated');
      }
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(ApiFailure);
    expect(flow.jobId).toBe('job-1');
    expect(flow.step).toBe('finalize');
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.createCalls).toBe(1);
  });
});

describe('import-flow: reconciliação estrita e criação ambígua (revisão final)', () => {
  it('1) job failed não é confundido com finalização bem-sucedida', async () => {
    const t = new FakeTransport();
    t.onFinalize = async (tt) => {
      tt.jobStatus = { status: 'failed', hasDeclaration: false, fileSha256: null };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    const err = await flow.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobStateError);
    expect((err as JobStateError).jobStatus).toBe('failed');
    expect(t.declareCalls).toBe(0);
    expect(flow.step).toBe('finalize');
  });

  it('2) job cancelled não é confundido com declaração aceita', async () => {
    const t = new FakeTransport();
    t.onDeclare = async (tt) => {
      tt.jobStatus = { status: 'canceled', hasDeclaration: false, fileSha256: 'a'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    const err = await flow.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobStateError);
    expect((err as JobStateError).jobStatus).toBe('canceled');
    expect(flow.step).toBe('declare');
  });

  it('3) declaração não conclui sem hasDeclaration, mesmo com status queued incoerente', async () => {
    const t = new FakeTransport();
    t.onDeclare = async (tt) => {
      // Estado incoerente: enfileirado sem declaração registrada.
      tt.jobStatus = { status: 'queued', hasDeclaration: false, fileSha256: 'a'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    const err = await flow.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobStateError);
    expect(t.declareCalls).toBe(1); // não redeclarou às cegas
    expect(flow.step).toBe('declare');
  });

  it('4) resposta perdida na criação não gera dois jobs (fail-closed)', async () => {
    const t = new FakeTransport();
    let creates = 0;
    t.createJob = async () => {
      creates++;
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(CreateAmbiguousError);
    await expect(flow.run()).rejects.toBeInstanceOf(CreateAmbiguousError);
    expect(creates).toBe(1); // a segunda tentativa nem chamou o servidor
    expect(flow.jobId).toBeNull();
  });

  it('6) falha no cancelamento preserva o estado da importação', async () => {
    const t = new FakeTransport();
    const flow = makeFlow(t);
    await flow.run();
    t.jobStatus = { status: 'processing', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
    t.cancel = async () => {
      throw new ApiFailure(409, 'invalid_state');
    };
    const result = await flow.cancelForRestart();
    expect(result.outcome).toBe('kept');
    expect(flow.jobId).toBe('job-1');
  });

  it('7) resposta perdida após cancelamento é reconciliada pelo status', async () => {
    const t = new FakeTransport();
    const flow = makeFlow(t);
    await flow.run();
    t.cancel = async (jobId: string) => {
      void jobId;
      t.jobStatus = { status: 'canceled', hasDeclaration: false, fileSha256: null };
      throw new NetworkFailure();
    };
    const result = await flow.cancelForRestart();
    expect(result.outcome).toBe('reset');
    if (result.outcome === 'reset') expect(result.via).toBe('canceled');
  });

  it('cancelamento confirmado libera o recomeço; job terminal também', async () => {
    const t = new FakeTransport();
    const flow = makeFlow(t);
    await flow.run();
    t.cancel = async () => undefined;
    expect((await flow.cancelForRestart()).outcome).toBe('reset');

    const t2 = new FakeTransport();
    const flow2 = makeFlow(t2);
    await flow2.run();
    t2.jobStatus = { status: 'completed', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
    t2.cancel = async () => {
      throw new ApiFailure(409, 'invalid_state');
    };
    const r2 = await flow2.cancelForRestart();
    expect(r2.outcome).toBe('reset');
    if (r2.outcome === 'reset') expect(r2.via).toBe('terminal');
  });
});

describe('import-flow: reconciliação em três estados (confirmed/not_completed/unknown)', () => {
  /** Liga/desliga a disponibilidade do endpoint de status. */
  function gateStatus(t: FakeTransport) {
    const original = t.getStatus.bind(t);
    const gate = { down: false };
    t.getStatus = async () => {
      if (gate.down) throw new NetworkFailure();
      return original();
    };
    return gate;
  }

  it('1) status uploading confirmado permite repetir a finalização', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onFinalize = async (tt) => {
      if (first) {
        first = false;
        throw new NetworkFailure(); // servidor NÃO finalizou: status segue uploading
      }
      tt.jobStatus = { ...tt.jobStatus, fileSha256: 'a'.repeat(64) };
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.finalizeCalls).toBe(2);
    expect(t.createCalls).toBe(1);
  });

  it('2) fileSha256 no status reconhece a finalização concluída', async () => {
    const t = new FakeTransport();
    t.onFinalize = async (tt) => {
      tt.jobStatus = { ...tt.jobStatus, fileSha256: 'c'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await flow.run();
    expect(t.finalizeCalls).toBe(1);
    expect(flow.step).toBe('done');
  });

  it('3) status uploading confirmado permite repetir a declaração', async () => {
    const t = new FakeTransport();
    let first = true;
    t.onDeclare = async (tt) => {
      if (first) {
        first = false;
        throw new NetworkFailure();
      }
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
    await flow.run();
    expect(t.declareCalls).toBe(2);
    expect(flow.step).toBe('done');
  });

  it('4) hasDeclaration no status reconhece a declaração concluída', async () => {
    const t = new FakeTransport();
    t.onDeclare = async (tt) => {
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await flow.run();
    expect(t.declareCalls).toBe(1);
    expect(flow.step).toBe('done');
  });

  it('5) status indisponível após falha de finalização bloqueia nova finalização', async () => {
    const t = new FakeTransport();
    const gate = gateStatus(t);
    t.onFinalize = async () => {
      gate.down = true; // a resposta se perdeu E o status ficou indisponível
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    expect(flow.step).toBe('finalize');
    // Nova tentativa com o status ainda indisponível: continua bloqueada.
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    expect(t.finalizeCalls).toBe(1);
    expect(t.createCalls).toBe(1);
  });

  it('6) status indisponível após falha de declaração bloqueia nova declaração', async () => {
    const t = new FakeTransport();
    const gate = gateStatus(t);
    t.onDeclare = async () => {
      gate.down = true;
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    expect(flow.step).toBe('declare');
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    expect(t.declareCalls).toBe(1);
    expect(t.createCalls).toBe(1);
  });

  it('7) quando o status volta, o fluxo reconcilia e continua — sem repetir a etapa já confirmada', async () => {
    const t = new FakeTransport();
    const gate = gateStatus(t);
    t.onFinalize = async (tt) => {
      // O servidor finalizou, mas a resposta e o status caíram juntos.
      tt.jobStatus = { ...tt.jobStatus, fileSha256: 'd'.repeat(64) };
      gate.down = true;
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    gate.down = false;
    await flow.run(); // reconcilia: sha presente → não refinaliza; declara e conclui
    expect(flow.step).toBe('done');
    expect(t.finalizeCalls).toBe(1);
    expect(t.declareCalls).toBe(1);
    expect(t.createCalls).toBe(1);
  });

  it('7b) idem para a declaração: hasDeclaration reconcilia sem redeclarar', async () => {
    const t = new FakeTransport();
    const gate = gateStatus(t);
    t.onDeclare = async (tt) => {
      tt.jobStatus = { status: 'queued', hasDeclaration: true, fileSha256: 'a'.repeat(64) };
      gate.down = true;
      throw new NetworkFailure();
    };
    const flow = makeFlow(t);
    await expect(flow.run()).rejects.toBeInstanceOf(StatusUnknownError);
    gate.down = false;
    await flow.run();
    expect(flow.step).toBe('done');
    expect(t.declareCalls).toBe(1);
    expect(t.createCalls).toBe(1);
  });
});
