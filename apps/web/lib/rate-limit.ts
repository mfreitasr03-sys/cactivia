import type { NextRequest } from 'next/server';

/**
 * Rate limit próprio das rotas de autenticação (auditoria de telas):
 * o limite hospedado do Supabase enxerga só o IP de saída do servidor,
 * virando um balde único que um atacante esgota para todos. Aqui o
 * limite é por ação + IP do visitante + e-mail, aplicado ANTES de
 * chamar o Supabase, com 429 + Retry-After.
 *
 * Limite honesto: o contador é em memória por instância (serverless
 * pode ter várias) — é uma barreira por instância, não um limite
 * global distribuído. Ainda assim corta rajada de um mesmo IP/e-mail
 * sem depender do balde agregado do provedor. Limite global exige
 * armazenamento compartilhado (decisão de infraestrutura futura).
 */

export interface RateLimitRule {
  /** Tentativas permitidas na janela. */
  limit: number;
  windowMs: number;
}

export const AUTH_RATE_LIMITS: Record<string, RateLimitRule> = {
  login: { limit: 10, windowMs: 15 * 60_000 },
  signup: { limit: 5, windowMs: 60 * 60_000 },
  'magic-link': { limit: 5, windowMs: 60 * 60_000 },
  confirm: { limit: 20, windowMs: 15 * 60_000 },
};

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

/** IP do visitante atrás do proxy da plataforma (primeiro da cadeia). */
export function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  if (first) return first.slice(0, 64);
  return (request.headers.get('x-real-ip')?.trim() || 'desconhecido').slice(0, 64);
}

/**
 * Registra uma tentativa. Devolve os segundos de espera quando o
 * limite estourou, ou null quando a tentativa pode seguir.
 */
export function checkRateLimit(
  action: string,
  request: NextRequest,
  email: string,
  now: number = Date.now(),
): number | null {
  const rule = AUTH_RATE_LIMITS[action];
  if (!rule) return null;
  const key = `${action}:${clientIp(request)}:${email.trim().toLowerCase()}`;
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
      if (buckets.size >= MAX_BUCKETS) buckets.clear();
    }
    bucket = { count: 0, resetAt: now + rule.windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= rule.limit) return null;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
}

/** Somente testes: zera os contadores entre casos. */
export function resetRateLimitForTests() {
  buckets.clear();
}
