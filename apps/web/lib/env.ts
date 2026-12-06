import { appEnvSchema, loadEnv, type AppEnv } from '@retorna/config';

let cached: AppEnv | undefined;

/** Ambiente do servidor web, validado uma vez (falha se algo faltar). */
export function getEnv(): AppEnv {
  cached ??= loadEnv(appEnvSchema);
  return cached;
}

/** Somente testes: descarta o ambiente em cache. */
export function resetEnvForTests() {
  cached = undefined;
}
