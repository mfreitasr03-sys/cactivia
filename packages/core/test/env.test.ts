import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv, workerEnvSchema } from '../src/config/index';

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

  it('falha sem as vars de HMAC do worker (2.7c-2: obrigatórias, fail-fast)', () => {
    expect(() =>
      loadEnv(workerEnvSchema, { APP_ENV: 'test', DATABASE_URL_WORKER: 'postgres://u@h:5432/db' }),
    ).toThrow(EnvValidationError);
  });

  it('aceita configuração válida', () => {
    const env = loadEnv(workerEnvSchema, {
      APP_ENV: 'test',
      DATABASE_URL_WORKER: 'postgres://u@h:5432/db',
      SUPPRESSION_HMAC_KEYS: `v1:${Buffer.alloc(32, 1).toString('base64')}`,
      SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
    });
    expect(env.APP_ENV).toBe('test');
    expect(env.PORT).toBeUndefined();
  });

  it('PORT opcional do health HTTP: aceita válida, recusa fora da faixa', () => {
    const base = {
      APP_ENV: 'staging',
      DATABASE_URL_WORKER: 'postgres://u@h:5432/db?sslmode=no-verify',
      SUPPRESSION_HMAC_KEYS: `v1:${Buffer.alloc(32, 1).toString('base64')}`,
      SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
    };
    expect(loadEnv(workerEnvSchema, { ...base, PORT: '10000' }).PORT).toBe(10000);
    expect(() => loadEnv(workerEnvSchema, { ...base, PORT: '0' })).toThrow(EnvValidationError);
    expect(() => loadEnv(workerEnvSchema, { ...base, PORT: '70000' })).toThrow(EnvValidationError);
    expect(() => loadEnv(workerEnvSchema, { ...base, PORT: 'abc' })).toThrow(EnvValidationError);
  });
});
