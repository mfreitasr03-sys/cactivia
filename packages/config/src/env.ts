import { z } from 'zod';

/**
 * Validação de variáveis de ambiente por processo.
 * Não há valores padrão para nada que mude comportamento entre ambientes:
 * variável ausente ou inválida impede o processo de iniciar.
 */
const appEnvName = z.enum(['local', 'test', 'staging', 'production']);
const postgresUrl = z
  .string()
  .min(1)
  .refine((v) => /^postgres(ql)?:\/\//.test(v), 'deve ser uma URL postgres://');

const base = z.object({ APP_ENV: appEnvName });

export const appEnvSchema = base.extend({ DATABASE_URL_APP: postgresUrl });
export const workerEnvSchema = base.extend({ DATABASE_URL_WORKER: postgresUrl });
export const migratorEnvSchema = base.extend({ DATABASE_URL_MIGRATOR: postgresUrl });

export type AppEnv = z.infer<typeof appEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export type MigratorEnv = z.infer<typeof migratorEnvSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    // Somente nomes e motivos; nunca valores (podem conter segredos).
    super(`Variáveis de ambiente inválidas: ${issues.join('; ')}`);
    this.name = 'EnvValidationError';
  }
}

export function loadEnv<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`),
    );
  }
  return result.data;
}
