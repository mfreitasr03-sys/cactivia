// Reexporta @retorna/config (mantém o caminho @retorna/core/config).
export {
  appEnvSchema,
  loadEnv,
  migratorEnvSchema,
  parseSuppressionKeyring,
  workerEnvSchema,
  EnvValidationError,
  SuppressionKeysError,
} from '@retorna/config';
export type { AppEnv, MigratorEnv, SuppressionKeyring, WorkerEnv } from '@retorna/config';
