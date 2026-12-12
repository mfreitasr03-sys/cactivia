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

const httpUrl = z
  .string()
  .min(1)
  .refine((v) => {
    try {
      return ['http:', 'https:'].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, 'deve ser uma URL http(s)');

/** Lista de e-mails separada por vírgula; vazia significa ninguém. */
const emailList = z.string().transform((v, ctx) => {
  const items = v
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  for (const e of items) {
    if (!z.email().safeParse(e).success) {
      ctx.addIssue({ code: 'custom', message: 'contém e-mail inválido' });
      return z.NEVER;
    }
  }
  return items;
});

/** Booleano explícito: só "true" ou "false" (sem padrão). */
const explicitBoolean = z.enum(['true', 'false']).transform((v) => v === 'true');

export const appEnvSchema = base
  .extend({
    DATABASE_URL_APP: postgresUrl,
    /** Base pública da aplicação (verificação de Origin e redirecionamentos). */
    APP_BASE_URL: httpUrl,
    /** Supabase Auth. Usado só no servidor (sem cliente no navegador). */
    SUPABASE_URL: httpUrl,
    /** Chave publicável (pública por natureza). Nunca a chave de serviço. */
    SUPABASE_PUBLISHABLE_KEY: z
      .string()
      .min(1)
      .refine((v) => !/service_role|sb_secret_/i.test(v), 'não use a chave de serviço'),
    ORG_CREATION_ALLOWED_EMAILS: emailList,
    /** Exigir MFA (aal2) de owner/admin. Só "true" após existir cadastro e recuperação de MFA. */
    AUTH_REQUIRE_MFA_FOR_ADMINS: explicitBoolean,
    /** Chaves HMAC de supressão (PR 2.7a): opcionais no esquema; sem elas o
     * serviço de supressão falha fechado. Validadas por parseSuppressionKeyring. */
    SUPPRESSION_HMAC_KEYS: z.string().min(1).optional(),
    SUPPRESSION_HMAC_CURRENT_VERSION: z.string().min(1).optional(),
    ERASURE_SIGNING_KEY_ID: z.string().min(1).optional(),
    ERASURE_SIGNING_PRIVATE_KEY: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && new URL(env.APP_BASE_URL).protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'produção exige https' });
    }
  });
export const workerEnvSchema = base.extend({
  DATABASE_URL_WORKER: postgresUrl,
  /** Chaves HMAC de supressão (Etapa 2.7c-2): OBRIGATÓRIAS no worker — sem
   * elas o processo nem inicia (fail-fast); o gate falha fechado sem keyring. */
  SUPPRESSION_HMAC_KEYS: z.string().min(1),
  SUPPRESSION_HMAC_CURRENT_VERSION: z.string().min(1),
  /** Porta do health HTTP mínimo (hospedagem free que exige porta, ex.:
   * Render web service). Opcional: sem PORT o worker não abre porta
   * nenhuma — comportamento anterior preservado em dev/CI/background. */
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
});
export const migratorEnvSchema = base.extend({ DATABASE_URL_MIGRATOR: postgresUrl });
export const monitorEnvSchema = base.extend({
  DATABASE_URL_MONITOR: postgresUrl,
  /** URL do heartbeat do UptimeRobot; sem ela, o executor não pinga. */
  UPTIMEROBOT_HEARTBEAT_URL: httpUrl.optional(),
});

export type AppEnv = z.infer<typeof appEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export type MigratorEnv = z.infer<typeof migratorEnvSchema>;
export type MonitorEnv = z.infer<typeof monitorEnvSchema>;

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
