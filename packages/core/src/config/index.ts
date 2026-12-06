// Reexporta @retorna/config (mantém o caminho @retorna/core/config).
export {
  appEnvSchema,
  loadEnv,
  migratorEnvSchema,
  workerEnvSchema,
  EnvValidationError,
} from '@retorna/config';
export type { AppEnv, MigratorEnv, WorkerEnv } from '@retorna/config';
