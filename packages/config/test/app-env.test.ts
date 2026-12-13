import { describe, expect, it } from 'vitest';
import {
  appEnvSchema,
  EnvValidationError,
  loadEnv,
  migratorEnvSchema,
  monitorEnvSchema,
  workerEnvSchema,
} from '../src';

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
    ['hospedado Vercel com APP_ENV local', { VERCEL_ENV: 'production' }],
    ['hospedado Render com APP_ENV test', { APP_ENV: 'test', RENDER: 'true' }],
    ['base pública com APP_ENV local', { APP_BASE_URL: 'https://app.exemplo.com' }],
    ['lista ausente', { ORG_CREATION_ALLOWED_EMAILS: undefined }],
    ['e-mail inválido na lista', { ORG_CREATION_ALLOWED_EMAILS: 'a@x.com,nao-email' }],
    ['chave de serviço no lugar da publicável', { SUPABASE_PUBLISHABLE_KEY: 'sb_secret_xyz' }],
    ['produção sem https', { APP_ENV: 'production', APP_BASE_URL: 'http://app.retorna.com' }],
    ['URL inválida', { SUPABASE_URL: 'ftp://x' }],
    [
      'chave JWT service_role legada',
      {
        SUPABASE_PUBLISHABLE_KEY:
          'eyJhbGciOiAiSFMyNTYifQ.eyJyb2xlIjogInNlcnZpY2Vfcm9sZSJ9.assinatura',
      },
    ],
    ['chave qualquer fora da allowlist', { SUPABASE_PUBLISHABLE_KEY: 'qualquer-coisa' }],
    [
      'staging com SUPABASE_URL http',
      {
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://demo.exemplo.com',
        SUPABASE_URL: 'http://demo.supabase.co',
        DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=no-verify',
      },
    ],
    [
      'staging sem sslmode',
      {
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://demo.exemplo.com',
        SUPABASE_URL: 'https://demo.supabase.co',
      },
    ],
    [
      'staging com sslmode=disable',
      {
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://demo.exemplo.com',
        SUPABASE_URL: 'https://demo.supabase.co',
        DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=disable',
      },
    ],
    [
      'produção com sslmode=no-verify',
      {
        APP_ENV: 'production',
        APP_BASE_URL: 'https://app.exemplo.com',
        SUPABASE_URL: 'https://prod.supabase.co',
        DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=no-verify',
      },
    ],
    [
      'produção com sslmode duplicado (pg usaria o último: disable)',
      {
        APP_ENV: 'production',
        APP_BASE_URL: 'https://app.exemplo.com',
        SUPABASE_URL: 'https://prod.supabase.co',
        DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=verify-full&sslmode=disable',
      },
    ],
    [
      'staging com sslmode duplicado',
      {
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://demo.exemplo.com',
        SUPABASE_URL: 'https://demo.supabase.co',
        DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=no-verify&sslmode=disable',
      },
    ],
    [
      'local com sslmode duplicado',
      { DATABASE_URL_APP: 'postgres://u@h/db?sslmode=disable&sslmode=disable' },
    ],
  ])('recusa: %s', (_, override) => {
    expect(() => loadEnv(appEnvSchema, { ...valid, ...override })).toThrow(EnvValidationError);
  });
});

describe('appEnvSchema — TLS/https/chave (auditoria M6)', () => {
  it('staging aceita a exceção documentada sslmode=no-verify com https', () => {
    const env = loadEnv(appEnvSchema, {
      ...valid,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://demo.exemplo.com',
      SUPABASE_URL: 'https://demo.supabase.co',
      DATABASE_URL_APP: 'postgres://u:p@host:6543/db?sslmode=no-verify',
    });
    expect(env.APP_ENV).toBe('staging');
  });
  it('produção aceita verify-full e JWT legado role=anon', () => {
    const env = loadEnv(appEnvSchema, {
      ...valid,
      APP_ENV: 'production',
      AUTH_EMAIL_CONFIRMATION_REQUIRED: 'true',
      APP_BASE_URL: 'https://app.exemplo.com',
      SUPABASE_URL: 'https://prod.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'eyJhbGciOiAiSFMyNTYifQ.eyJyb2xlIjogImFub24ifQ.assinatura',
      DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=verify-full',
    });
    expect(env.APP_ENV).toBe('production');
  });

  it('sslmode duplicado é recusado em worker, migrator e monitor', () => {
    const dup = 'postgres://u:p@host:5432/db?sslmode=verify-full&sslmode=disable';
    expect(() =>
      loadEnv(workerEnvSchema, {
        APP_ENV: 'production',
        DATABASE_URL_WORKER: dup,
        SUPPRESSION_HMAC_KEYS: 'v1:chave',
        SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
      }),
    ).toThrow(EnvValidationError);
    expect(() =>
      loadEnv(migratorEnvSchema, { APP_ENV: 'production', DATABASE_URL_MIGRATOR: dup }),
    ).toThrow(EnvValidationError);
    expect(() =>
      loadEnv(monitorEnvSchema, { APP_ENV: 'production', DATABASE_URL_MONITOR: dup }),
    ).toThrow(EnvValidationError);
  });
});

describe('appEnvSchema — WhatsApp desligado por padrão', () => {
  it('sem flag, envio nasce desligado', () => {
    expect(loadEnv(appEnvSchema, valid).WHATSAPP_SENDING_ENABLED).toBe(false);
  });

  it('flag ligada sem provedor/credenciais recusa o boot', () => {
    expect(() => loadEnv(appEnvSchema, { ...valid, WHATSAPP_SENDING_ENABLED: 'true' })).toThrow(
      EnvValidationError,
    );
    expect(() =>
      loadEnv(appEnvSchema, {
        ...valid,
        WHATSAPP_SENDING_ENABLED: 'true',
        WHATSAPP_PROVIDER: 'zapi',
        ZAPI_INSTANCE_ID: 'inst',
      }),
    ).toThrow(EnvValidationError);
  });

  it('flag ligada com credenciais completas passa', () => {
    const env = loadEnv(appEnvSchema, {
      ...valid,
      WHATSAPP_SENDING_ENABLED: 'true',
      WHATSAPP_PROVIDER: 'zapi',
      ZAPI_INSTANCE_ID: 'inst',
      ZAPI_INSTANCE_TOKEN: 'tok',
      ZAPI_CLIENT_TOKEN: 'cli',
    });
    expect(env.WHATSAPP_SENDING_ENABLED).toBe(true);
  });

  it('MFA exigido em staging passa (enrollment existe, Pacote C)', () => {
    const env = loadEnv(appEnvSchema, {
      ...valid,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://demo.exemplo.com',
      SUPABASE_URL: 'https://demo.supabase.co',
      DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=no-verify',
      AUTH_REQUIRE_MFA_FOR_ADMINS: 'true',
    });
    expect(env.AUTH_REQUIRE_MFA_FOR_ADMINS).toBe(true);
  });

  it('segredo do webhook com menos de 32 caracteres é recusado', () => {
    expect(() =>
      loadEnv(appEnvSchema, {
        ...valid,
        WHATSAPP_WEBHOOK_SECRET: 'curto-demais-1234567',
        WHATSAPP_WEBHOOK_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000001',
      }),
    ).toThrow(EnvValidationError);
  });

  it('webhook exige segredo e organização juntos', () => {
    expect(() =>
      loadEnv(appEnvSchema, {
        ...valid,
        WHATSAPP_WEBHOOK_SECRET: 'segredo-longo-de-teste-com-32-caracteres',
      }),
    ).toThrow(EnvValidationError);
  });
});

describe('gate autoconfirm (2.7c-4)', () => {
  const production = {
    ...valid,
    APP_ENV: 'production',
    APP_BASE_URL: 'https://app.exemplo.com',
    SUPABASE_URL: 'https://prod.supabase.co',
    DATABASE_URL_APP: 'postgres://u:p@host:5432/db?sslmode=verify-full',
  };
  it('produção sem declaração de confirmação de e-mail recusa o boot', () => {
    expect(() => loadEnv(appEnvSchema, production)).toThrow(EnvValidationError);
    expect(() =>
      loadEnv(appEnvSchema, { ...production, AUTH_EMAIL_CONFIRMATION_REQUIRED: 'false' }),
    ).toThrow(EnvValidationError);
  });
  it('produção com declaração explícita sobe', () => {
    expect(
      loadEnv(appEnvSchema, { ...production, AUTH_EMAIL_CONFIRMATION_REQUIRED: 'true' })
        .AUTH_EMAIL_CONFIRMATION_REQUIRED,
    ).toBe(true);
  });
  it('staging de demonstração declarado false segue funcionando', () => {
    const env = loadEnv(appEnvSchema, {
      ...valid,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://demo.exemplo.com',
      SUPABASE_URL: 'https://demo.supabase.co',
      DATABASE_URL_APP: 'postgres://u:p@host:6543/db?sslmode=no-verify',
      AUTH_EMAIL_CONFIRMATION_REQUIRED: 'false',
    });
    expect(env.AUTH_EMAIL_CONFIRMATION_REQUIRED).toBe(false);
  });
});

describe('retenção parametrizada no worker (2.7c-4, PD-13)', () => {
  const worker = {
    APP_ENV: 'staging',
    DATABASE_URL_WORKER: 'postgres://u:p@host:5432/db?sslmode=no-verify',
    SUPPRESSION_HMAC_KEYS: 'v1:chave',
    SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
  };
  it('sem env de retenção, nenhum prazo nasce definido (fail-closed)', () => {
    const env = loadEnv(workerEnvSchema, worker);
    expect(env.RETENTION_ERASURE_REQUESTS_DAYS).toBeUndefined();
    expect(env.RETENTION_RAW_DAYS).toBeUndefined();
    expect(env.RETENTION_INBOUND_DAYS).toBeUndefined();
  });
  it('env vazia desliga o expurgo (como ausente)', () => {
    const env = loadEnv(workerEnvSchema, {
      ...worker,
      RETENTION_ERASURE_REQUESTS_DAYS: '',
      RETENTION_RAW_DAYS: '  ',
      RETENTION_INBOUND_DAYS: '',
    });
    expect(env.RETENTION_ERASURE_REQUESTS_DAYS).toBeUndefined();
    expect(env.RETENTION_RAW_DAYS).toBeUndefined();
    expect(env.RETENTION_INBOUND_DAYS).toBeUndefined();
  });
  it('prazo explícito válido é aceito; inválido ou abaixo do piso recusa o boot', () => {
    expect(
      loadEnv(workerEnvSchema, { ...worker, RETENTION_RAW_DAYS: '90' }).RETENTION_RAW_DAYS,
    ).toBe(90);
    for (const bad of ['0', '-1', '1.5', 'abc', '29']) {
      expect(() => loadEnv(workerEnvSchema, { ...worker, RETENTION_RAW_DAYS: bad })).toThrow(
        EnvValidationError,
      );
    }
    // Pisos de segurança por expurgo.
    expect(() =>
      loadEnv(workerEnvSchema, { ...worker, RETENTION_ERASURE_REQUESTS_DAYS: '364' }),
    ).toThrow(EnvValidationError);
    expect(() => loadEnv(workerEnvSchema, { ...worker, RETENTION_INBOUND_DAYS: '6' })).toThrow(
      EnvValidationError,
    );
    expect(
      loadEnv(workerEnvSchema, { ...worker, RETENTION_ERASURE_REQUESTS_DAYS: '365' })
        .RETENTION_ERASURE_REQUESTS_DAYS,
    ).toBe(365);
  });
});
