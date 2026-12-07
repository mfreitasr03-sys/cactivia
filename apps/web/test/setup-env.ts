import { resetEnvForTests } from '../lib/env';

export const TEST_ENV = {
  APP_ENV: 'test',
  DATABASE_URL_APP: process.env.DATABASE_URL_APP ?? 'postgres://u@127.0.0.1:1/db',
  APP_BASE_URL: 'http://127.0.0.1:3000',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  ORG_CREATION_ALLOWED_EMAILS: 'allowed@x.test',
  AUTH_REQUIRE_MFA_FOR_ADMINS: 'false',
  // Keyring HMAC de TESTE (PR 2.7a): chave pública de teste, sem valor real.
  SUPPRESSION_HMAC_KEYS: 'v1:BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
};

export function useTestEnv(overrides: Partial<Record<keyof typeof TEST_ENV, string>> = {}) {
  Object.assign(process.env, TEST_ENV, overrides);
  resetEnvForTests();
}
