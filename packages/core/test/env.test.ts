import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv, workerEnvSchema } from '../src/config/index.js';

describe('loadEnv', () => {
  it('falha sem variável obrigatória e não usa valor padrão', () => {
    expect(() => loadEnv(workerEnvSchema, { APP_ENV: 'local' })).toThrow(EnvValidationError);
  });

  it('falha com APP_ENV desconhecido', () => {
    expect(() =>
      loadEnv(workerEnvSchema, { APP_ENV: 'dev', DATABASE_URL_WORKER: 'postgres://x' }),
    ).toThrow(/APP_ENV/);
  });

  it('não expõe o valor da variável na mensagem de erro', () => {
    try {
      loadEnv(workerEnvSchema, { APP_ENV: 'local', DATABASE_URL_WORKER: 'segredo-123' });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain('segredo-123');
    }
  });

  it('aceita configuração válida', () => {
    const env = loadEnv(workerEnvSchema, {
      APP_ENV: 'test',
      DATABASE_URL_WORKER: 'postgres://u@h:5432/db',
    });
    expect(env.APP_ENV).toBe('test');
  });
});
