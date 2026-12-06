import { describe, expect, it } from 'vitest';
import { appEnvSchema, EnvValidationError, loadEnv } from '../src';

const valid = {
  APP_ENV: 'local',
  DATABASE_URL_APP: 'postgres://u@h/db',
  APP_BASE_URL: 'http://127.0.0.1:3000',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_abc',
  ORG_CREATION_ALLOWED_EMAILS: ' A@x.com , b@y.com,',
  AUTH_REQUIRE_MFA_FOR_ADMINS: 'false',
};

describe('appEnvSchema', () => {
  it('normaliza a lista permitida e o booleano explícito', () => {
    const env = loadEnv(appEnvSchema, valid);
    expect(env.ORG_CREATION_ALLOWED_EMAILS).toEqual(['a@x.com', 'b@y.com']);
    expect(env.AUTH_REQUIRE_MFA_FOR_ADMINS).toBe(false);
  });

  it('lista vazia significa ninguém', () => {
    expect(
      loadEnv(appEnvSchema, { ...valid, ORG_CREATION_ALLOWED_EMAILS: '' })
        .ORG_CREATION_ALLOWED_EMAILS,
    ).toEqual([]);
  });

  it.each([
    ['AUTH_REQUIRE_MFA_FOR_ADMINS ausente', { AUTH_REQUIRE_MFA_FOR_ADMINS: undefined }],
    ['AUTH_REQUIRE_MFA_FOR_ADMINS não explícito', { AUTH_REQUIRE_MFA_FOR_ADMINS: '1' }],
    ['lista ausente', { ORG_CREATION_ALLOWED_EMAILS: undefined }],
    ['e-mail inválido na lista', { ORG_CREATION_ALLOWED_EMAILS: 'a@x.com,nao-email' }],
    ['chave de serviço no lugar da publicável', { SUPABASE_PUBLISHABLE_KEY: 'sb_secret_xyz' }],
    ['produção sem https', { APP_ENV: 'production', APP_BASE_URL: 'http://app.retorna.com' }],
    ['URL inválida', { SUPABASE_URL: 'ftp://x' }],
  ])('recusa: %s', (_, override) => {
    expect(() => loadEnv(appEnvSchema, { ...valid, ...override })).toThrow(EnvValidationError);
  });
});
