import { describe, expect, it } from 'vitest';
import {
  ApiFailure,
  ImportFlow,
  NetworkFailure,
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
    await expect(flow.run()).rejects.toBeInstanceOf(NetworkFailure);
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
