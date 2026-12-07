import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { parseSuppressionKeyring } from '@retorna/config';
import { PGBOSS_SCHEMA } from '@retorna/core/jobs';
import type { Database } from '@retorna/db';

/** Keyring de teste do worker (Etapa 2.7c-2): chave válida qualquer — os
 * testes do worker não envolvem supressões de exclusão; o gate só não
 * encontra blocks. As vars também alimentam o worker-filho (run-worker.ts),
 * que espelha o main.ts e falha sem keyring. */
export const TEST_HMAC_KEYS = `v1:${Buffer.alloc(32, 77).toString('base64')}`;
export const TEST_HMAC_CURRENT_VERSION = 'v1';
export const TEST_KEYRING = parseSuppressionKeyring(TEST_HMAC_KEYS, TEST_HMAC_CURRENT_VERSION)!;

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variável ${name} ausente. Veja docs/development/environments.md.`);
  return v;
}
export const urls = {
  migrator: required('DATABASE_URL_MIGRATOR'),
  app: required('DATABASE_URL_APP'),
  worker: required('DATABASE_URL_WORKER'),
};

/** Cliente pg-boss sem supervisão/migração, para enviar e inspecionar jobs. */
export async function bossClient(connectionString: string) {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', () => undefined);
  await boss.start();
  return boss;
}

export async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false>,
  { timeoutMs = 30_000, intervalMs = 200, what = 'condição' } = {},
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`Timeout esperando ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function effectCount(db: Database, key: string) {
  const r = await db.execute<{ n: string }>(
    sql`select count(*) as n from ops.example_effects where key = ${key}`,
  );
  return Number(r.rows[0]!.n);
}

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(testDir, 'fixtures/run-worker.ts');

/** Inicia um worker em processo separado (como em produção) e espera ficar pronto. */
export async function spawnWorker(env: Record<string, string>): Promise<ChildProcess> {
  const child = fork(fixture, [], {
    cwd: path.join(testDir, '..'),
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise<void>((resolve, reject) => {
    child.once('message', (m) => (m === 'ready' ? resolve() : undefined));
    child.once('exit', (code) => reject(new Error(`worker saiu antes de ficar pronto (${code})`)));
  });
  return child;
}

export function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
    else child.once('exit', (code) => resolve(code));
  });
}
