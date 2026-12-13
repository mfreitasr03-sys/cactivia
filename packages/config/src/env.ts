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

const base = z.object({
  APP_ENV: appEnvName,
  /** Sinais de hospedagem (Vercel/Render): presentes só fora da máquina local. */
  VERCEL_ENV: z.enum(['production', 'preview', 'development']).optional(),
  RENDER: z.string().optional(),
});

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

/** Prazo de retenção em dias: vazio = desligado; piso de segurança por expurgo. */
const retentionDays = (min: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(min).max(36_500).optional(),
  );

/** Booleano explícito: só "true" ou "false" (sem padrão). */
const explicitBoolean = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Chave publicável: sb_publishable_ ou JWT legado com claim role=anon. */
function isPublishableKey(v: string): boolean {
  if (v.startsWith('sb_publishable_')) return v.length > 'sb_publishable_'.length;
  const parts = v.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      role?: unknown;
    };
    return payload.role === 'anon';
  } catch {
    return false;
  }
}

type AppEnvName = z.infer<typeof appEnvName>;

/**
 * TLS do banco por ambiente (auditoria M6): produção exige verify-full
 * (bundle CA do provedor); staging aceita no-verify como exceção
 * documentada da demo (criptografa sem verificar identidade) mas nunca
 * disable/prefer/allow, que podem cair para texto claro.
 */
function checkDatabaseTls(appEnv: AppEnvName, field: string, value: string, ctx: z.RefinementCtx) {
  let sslmodes: string[];
  try {
    sslmodes = new URL(value).searchParams.getAll('sslmode');
  } catch {
    return; // formato já recusado pelo schema da URL
  }
  // O pg usa a última ocorrência: ?sslmode=verify-full&sslmode=disable
  // passaria pelo gate e conectaria sem TLS. Repetido é sempre recusado,
  // em qualquer ambiente e em todos os schemas que usam esta checagem.
  if (sslmodes.length > 1) {
    ctx.addIssue({
      code: 'custom',
      path: [field],
      message: 'sslmode repetido na URL do banco é recusado',
    });
    return;
  }
  if (appEnv === 'local' || appEnv === 'test') return;
  const sslmode = sslmodes[0] ?? null;
  if (appEnv === 'production' && sslmode !== 'verify-full') {
    ctx.addIssue({
      code: 'custom',
      path: [field],
      message: 'produção exige sslmode=verify-full',
    });
  }
  if (
    appEnv === 'staging' &&
    !['verify-full', 'verify-ca', 'require', 'no-verify'].includes(sslmode ?? '')
  ) {
    ctx.addIssue({
      code: 'custom',
      path: [field],
      message: 'staging exige sslmode com TLS (no-verify é a exceção documentada da demo)',
    });
  }
}

/**
 * APP_ENV é raiz de confiança (demo-v1, https, TLS, cookie Secure):
 * deploy hospedado (Vercel/Render) com APP_ENV local/test subiria com
 * as travas desligadas. Hospedado exige staging ou production.
 * NODE_ENV não serve de sinal: o e2e local roda `next start`
 * (NODE_ENV=production) com APP_ENV=test legitimamente.
 */
function checkHostedRuntime(
  env: { APP_ENV: AppEnvName; VERCEL_ENV?: string; RENDER?: string },
  ctx: z.RefinementCtx,
) {
  const hosted = env.VERCEL_ENV !== undefined || env.RENDER !== undefined;
  if (hosted && (env.APP_ENV === 'local' || env.APP_ENV === 'test')) {
    ctx.addIssue({
      code: 'custom',
      path: ['APP_ENV'],
      message: 'deploy hospedado exige APP_ENV staging ou production',
    });
  }
}

function checkHttps(appEnv: AppEnvName, field: string, value: string, ctx: z.RefinementCtx) {
  if (appEnv !== 'staging' && appEnv !== 'production') return;
  if (new URL(value).protocol !== 'https:') {
    ctx.addIssue({ code: 'custom', path: [field], message: 'staging/produção exigem https' });
  }
}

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
      .refine(
        isPublishableKey,
        'use a chave publicável (sb_publishable_ ou JWT role=anon); nunca a de serviço',
      ),
    ORG_CREATION_ALLOWED_EMAILS: emailList,
    /**
     * Exigir MFA (aal2) de owner/admin nas ações sensíveis. O cadastro
     * (enrollment TOTP) e a verificação moram na tela Conta / login
     * (Pacote C); ligar exige que owner/admin cadastrem antes ou logo
     * após — sem fator, a ação sensível responde mfa_required e a Conta
     * continua acessível para cadastrar. Perda do aparelho é recuperação
     * operacional no painel do Supabase Auth (declarado no doc).
     */
    AUTH_REQUIRE_MFA_FOR_ADMINS: explicitBoolean,
    /**
     * Declaração de que o provedor de Auth exige confirmação de e-mail no
     * cadastro (autoconfirm DESLIGADO no painel hospedado — configuração
     * que o código não consegue verificar). Produção recusa o boot sem
     * `true` explícito (2.7c-4): subir produção com autoconfirm ligado
     * criaria conta confirmada sem prova de posse do e-mail. Staging de
     * demonstração pode declarar `false` explicitamente e segue
     * funcionando; local/test não exigem declaração.
     */
    AUTH_EMAIL_CONFIRMATION_REQUIRED: explicitBoolean.optional(),
    /** Chaves HMAC de supressão (PR 2.7a): opcionais no esquema; sem elas o
     * serviço de supressão falha fechado. Validadas por parseSuppressionKeyring. */
    SUPPRESSION_HMAC_KEYS: z.string().min(1).optional(),
    SUPPRESSION_HMAC_CURRENT_VERSION: z.string().min(1).optional(),
    ERASURE_SIGNING_KEY_ID: z.string().min(1).optional(),
    ERASURE_SIGNING_PRIVATE_KEY: z.string().min(1).optional(),
    /**
     * Abordagem WhatsApp: envio DESLIGADO por padrão. Só "true" explícito
     * liga, e ligar exige provedor + credenciais completas (superRefine) —
     * flag ligada sem credencial recusa o boot, nunca envia pela metade.
     */
    WHATSAPP_SENDING_ENABLED: explicitBoolean.optional().transform((v) => v ?? false),
    WHATSAPP_PROVIDER: z.enum(['zapi']).optional(),
    ZAPI_INSTANCE_ID: z.string().min(1).optional(),
    ZAPI_INSTANCE_TOKEN: z.string().min(1).optional(),
    ZAPI_CLIENT_TOKEN: z.string().min(1).optional(),
    ZAPI_BASE_URL: httpUrl.optional(),
    /**
     * Webhook de recebimento: segredo compartilhado (mínimo 32 caracteres,
     * Pacote C — segredo curto é adivinhável por força bruta online sem
     * rate limit na rota) + organização da instância.
     */
    WHATSAPP_WEBHOOK_SECRET: z.string().min(32).optional(),
    WHATSAPP_WEBHOOK_ORGANIZATION_ID: z.uuid().optional(),
  })
  .superRefine((env, ctx) => {
    checkHostedRuntime(env, ctx);
    if (env.APP_ENV === 'production' && env.AUTH_EMAIL_CONFIRMATION_REQUIRED !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_EMAIL_CONFIRMATION_REQUIRED'],
        message:
          'produção exige AUTH_EMAIL_CONFIRMATION_REQUIRED=true (confirmação de e-mail declarada; autoconfirm desligado no provedor)',
      });
    }
    // Base pública fora de localhost com APP_ENV local/test também é
    // deploy público com travas desligadas, mesmo sem sinal de hospedagem.
    if (env.APP_ENV === 'local' || env.APP_ENV === 'test') {
      const host = new URL(env.APP_BASE_URL).hostname;
      if (!['localhost', '127.0.0.1', '::1'].includes(host) && !host.endsWith('.local')) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_ENV'],
          message: 'APP_BASE_URL pública exige APP_ENV staging ou production',
        });
      }
    }
    if (env.WHATSAPP_SENDING_ENABLED) {
      if (!env.WHATSAPP_PROVIDER) {
        ctx.addIssue({
          code: 'custom',
          path: ['WHATSAPP_PROVIDER'],
          message: 'envio WhatsApp ligado exige provedor configurado',
        });
      }
      for (const field of [
        'ZAPI_INSTANCE_ID',
        'ZAPI_INSTANCE_TOKEN',
        'ZAPI_CLIENT_TOKEN',
      ] as const) {
        if (!env[field]) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'envio WhatsApp ligado exige credencial Z-API completa',
          });
        }
      }
    }
    if (env.ZAPI_BASE_URL) checkHttps(env.APP_ENV, 'ZAPI_BASE_URL', env.ZAPI_BASE_URL, ctx);
    if (
      (env.WHATSAPP_WEBHOOK_SECRET === undefined) !==
      (env.WHATSAPP_WEBHOOK_ORGANIZATION_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_WEBHOOK_SECRET'],
        message: 'webhook WhatsApp exige segredo e organização juntos',
      });
    }
    checkHttps(env.APP_ENV, 'APP_BASE_URL', env.APP_BASE_URL, ctx);
    checkHttps(env.APP_ENV, 'SUPABASE_URL', env.SUPABASE_URL, ctx);
    checkDatabaseTls(env.APP_ENV, 'DATABASE_URL_APP', env.DATABASE_URL_APP, ctx);
  });
export const workerEnvSchema = base
  .extend({
    DATABASE_URL_WORKER: postgresUrl,
    /** Chaves HMAC de supressão (Etapa 2.7c-2): OBRIGATÓRIAS no worker — sem
     * elas o processo nem inicia (fail-fast); o gate falha fechado sem keyring. */
    SUPPRESSION_HMAC_KEYS: z.string().min(1),
    SUPPRESSION_HMAC_CURRENT_VERSION: z.string().min(1),
    /** Porta do health HTTP mínimo (hospedagem free que exige porta, ex.:
     * Render web service). Opcional: sem PORT o worker não abre porta
     * nenhuma — comportamento anterior preservado em dev/CI/background. */
    PORT: z.coerce.number().int().min(1).max(65535).optional(),
    /**
     * Retenção parametrizada (2.7c-4, PD-13 aberto): cada prazo, em dias,
     * só executa quando definido explicitamente aqui. Ausente ou vazio =
     * expurgo desligado (fail-closed); valor inválido recusa o boot.
     * Os pisos abaixo são trava de segurança contra prazo curto demais
     * por engano (ex.: apagar histórico de exclusões com 1 dia), NÃO o
     * prazo jurídico — PD-13 pode definir prazo maior, nunca menor.
     */
    RETENTION_ERASURE_REQUESTS_DAYS: retentionDays(365),
    RETENTION_RAW_DAYS: retentionDays(30),
    RETENTION_INBOUND_DAYS: retentionDays(7),
  })
  .superRefine((env, ctx) => {
    checkHostedRuntime(env, ctx);
    checkDatabaseTls(env.APP_ENV, 'DATABASE_URL_WORKER', env.DATABASE_URL_WORKER, ctx);
  });
export const migratorEnvSchema = base
  .extend({ DATABASE_URL_MIGRATOR: postgresUrl })
  .superRefine((env, ctx) => {
    checkHostedRuntime(env, ctx);
    checkDatabaseTls(env.APP_ENV, 'DATABASE_URL_MIGRATOR', env.DATABASE_URL_MIGRATOR, ctx);
  });
export const monitorEnvSchema = base
  .extend({
    DATABASE_URL_MONITOR: postgresUrl,
    /** URL do heartbeat do UptimeRobot; sem ela, o executor não pinga. */
    UPTIMEROBOT_HEARTBEAT_URL: httpUrl.optional(),
  })
  .superRefine((env, ctx) => {
    checkHostedRuntime(env, ctx);
    checkDatabaseTls(env.APP_ENV, 'DATABASE_URL_MONITOR', env.DATABASE_URL_MONITOR, ctx);
    if (env.UPTIMEROBOT_HEARTBEAT_URL)
      checkHttps(env.APP_ENV, 'UPTIMEROBOT_HEARTBEAT_URL', env.UPTIMEROBOT_HEARTBEAT_URL, ctx);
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
