import { sql } from 'drizzle-orm';
import type { Database } from '@retorna/db';

/**
 * Retenção executável parametrizada (2.7c-4, PD-13 aberto).
 *
 * NENHUM prazo jurídico embutido: cada expurgo só executa quando o prazo
 * correspondente é definido explicitamente por variável de ambiente no
 * worker. Sem env, o varredor não executa nada (fail-closed) — definir o
 * prazo é decisão jurídica/operacional registrada fora do código.
 *
 * Mecanismos reusados/criados na migration 0032, todos com prazo explícito
 * validado no banco e executáveis só pelo papel worker. Pisos de segurança
 * contra prazo curto demais por engano (não são o prazo jurídico PD-13,
 * que pode ser maior): solicitações de exclusão >= 365 dias (histórico de
 * prova), raw >= 30 dias, inbound >= 7 dias:
 * - `app.purge_erasure_requests(days)` (0029): solicitações de exclusão
 *   terminais além do prazo;
 * - `app.purge_expired_raw(days)` (0032): limpa `contacts.raw` e
 *   `timeline_events.raw` de registros mais antigos que o prazo (o dado
 *   canônico permanece; só o original bruto sai);
 * - `app.purge_expired_inbound(days)` (0032): apaga eventos inbound do
 *   WhatsApp não processados além do prazo (telefone/corpo da fila).
 *
 * Fora deste varredor (cortes declarados): partes/staging de importação
 * (expurgo próprio parametrizado, `purge:imports --days`) e corpo de
 * `whatsapp_messages` (evidência da cadência; prazo é PD-13).
 */

export interface RetentionConfig {
  erasureRequestsDays?: number;
  rawDays?: number;
  inboundDays?: number;
}

export interface RetentionSweepResult {
  /** `null` = prazo não configurado, nada executado para esse expurgo. */
  erasureRequests: { scrubbed: number; deleted: number } | null;
  raw: { contactsCleared: number; timelineCleared: number } | null;
  inbound: { deleted: number } | null;
}

export const RETENTION_MIN_DAYS = {
  erasureRequestsDays: 365,
  rawDays: 30,
  inboundDays: 7,
} as const;

function assertDays(name: keyof typeof RETENTION_MIN_DAYS, days: number | undefined): void {
  if (days === undefined) return;
  const min = RETENTION_MIN_DAYS[name];
  if (!Number.isInteger(days) || days < min || days > 36_500) {
    throw new Error(`retention: ${name} deve ser inteiro entre ${min} e 36500 dias`);
  }
}

/** Valida a configuração; prazo inválido falha fechado antes de qualquer efeito. */
export function assertRetentionConfig(config: RetentionConfig): RetentionConfig {
  assertDays('erasureRequestsDays', config.erasureRequestsDays);
  assertDays('rawDays', config.rawDays);
  assertDays('inboundDays', config.inboundDays);
  return config;
}

export function hasAnyRetention(config: RetentionConfig | undefined): boolean {
  return Boolean(
    config &&
    (config.erasureRequestsDays !== undefined ||
      config.rawDays !== undefined ||
      config.inboundDays !== undefined),
  );
}

async function callPurge<T>(db: Database, fn: string, days: number): Promise<T> {
  const { rows } = await db.execute<{ result: T }>(
    sql`select ${sql.raw(`app.${fn}`)}(${days}) as result`,
  );
  return rows[0]!.result;
}

/**
 * Executa SOMENTE os expurgos com prazo configurado. Sem nenhum prazo,
 * retorna tudo `null` sem tocar no banco.
 */
export async function runRetentionSweep(
  db: Database,
  config: RetentionConfig,
): Promise<RetentionSweepResult> {
  assertRetentionConfig(config);
  const result: RetentionSweepResult = { erasureRequests: null, raw: null, inbound: null };
  if (config.erasureRequestsDays !== undefined) {
    result.erasureRequests = await callPurge(
      db,
      'purge_erasure_requests',
      config.erasureRequestsDays,
    );
  }
  if (config.rawDays !== undefined) {
    result.raw = await callPurge(db, 'purge_expired_raw', config.rawDays);
  }
  if (config.inboundDays !== undefined) {
    result.inbound = await callPurge(db, 'purge_expired_inbound', config.inboundDays);
  }
  return result;
}
