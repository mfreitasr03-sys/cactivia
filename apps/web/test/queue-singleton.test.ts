import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Singleton do produtor pg-boss (lib/queue): se o start rejeitar (falha
 * transitória de conexão, p.ex.), o cache NÃO pode guardar a promessa
 * rejeitada — a próxima chamada precisa tentar um start novo, sem exigir
 * reinício do processo.
 */

const bossState = vi.hoisted(() => ({
  starts: 0,
  // Resultado de cada start(), em ordem: 'fail' rejeita, 'ok' resolve.
  outcomes: [] as Array<'fail' | 'ok'>,
}));

vi.mock('pg-boss', () => ({
  PgBoss: class {
    on(): void {}
    async start(): Promise<void> {
      bossState.starts++;
      const outcome = bossState.outcomes.shift() ?? 'ok';
      if (outcome === 'fail') throw new Error('start falhou (transitório)');
    }
    async send(): Promise<string> {
      return 'job-id';
    }
    async stop(): Promise<void> {}
  },
}));

vi.mock('../lib/env', () => ({
  getEnv: () => ({ DATABASE_URL_APP: 'postgres://app@localhost/test' }),
}));

vi.mock('../lib/db', () => ({
  getDb: () => ({ execute: vi.fn(async () => ({ rows: [] })) }),
}));

import { getImportPublisher, stopImportPublisher } from '../lib/queue';

beforeEach(() => {
  bossState.starts = 0;
  bossState.outcomes = [];
});

afterEach(async () => {
  await stopImportPublisher();
});

describe('getImportPublisher (singleton pg-boss)', () => {
  it('start que rejeita limpa o cache: a chamada seguinte tenta de novo e publica', async () => {
    bossState.outcomes = ['fail', 'ok'];

    const first = getImportPublisher();
    await expect(
      first.send('q', { importJobId: 'job', organizationId: 'org' }, { id: 'job' }),
    ).rejects.toThrow('start falhou');
    expect(bossState.starts).toBe(1);

    // Sem a limpeza, este send reusaria a promessa rejeitada (starts=1).
    const second = getImportPublisher();
    await expect(
      second.send('q', { importJobId: 'job', organizationId: 'org' }, { id: 'job' }),
    ).resolves.toBe('job-id');
    expect(bossState.starts).toBe(2);
  });

  it('start que resolve é reusado: chamadas seguintes não reiniciam o produtor', async () => {
    bossState.outcomes = ['ok'];

    await expect(
      getImportPublisher().send('q', { importJobId: 'job', organizationId: 'org' }, { id: 'job' }),
    ).resolves.toBe('job-id');
    await expect(
      getImportPublisher().send('q', { importJobId: 'job', organizationId: 'org' }, { id: 'job' }),
    ).resolves.toBe('job-id');
    expect(bossState.starts).toBe(1);
  });
});
