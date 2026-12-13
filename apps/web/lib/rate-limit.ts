import type { NextRequest } from 'next/server';

/**
 * Rate limit próprio das rotas de autenticação (auditoria de telas):
 * o limite hospedado do Supabase enxerga só o IP de saída do servidor,
 * virando um balde único que um atacante esgota para todos. Aqui há
 * dois baldes independentes por ação — um por IP do visitante e um
 * por e-mail — aplicados ANTES de chamar o Supabase, com 429 +
 * Retry-After. Balde único IP+e-mail era furável variando o outro
 * campo a cada tentativa.
 *
 * Limite honesto: o contador é em memória por instância (serverless
 * pode ter várias) — é uma barreira por instância, não um limite
 * global distribuído. Ainda assim corta rajada de um mesmo IP ou
 * contra um mesmo e-mail sem depender do balde agregado do provedor.
 * Limite global exige armazenamento compartilhado (decisão de
 * infraestrutura futura).
 */

export interface RateLimitRule {
  /** Tentativas permitidas por e-mail na janela. */
  limit: number;
  windowMs: number;
}

export const AUTH_RATE_LIMITS: Record<string, RateLimitRule> = {
  login: { limit: 10, windowMs: 15 * 60_000 },
  signup: { limit: 5, windowMs: 60 * 60_000 },
  'magic-link': { limit: 5, windowMs: 60 * 60_000 },
  confirm: { limit: 20, windowMs: 15 * 60_000 },
  mfa: { limit: 10, windowMs: 15 * 60_000 },
};

/**
 * O balde de IP admite mais que o de e-mail: vários usuários legítimos
 * podem compartilhar o mesmo IP (NAT de empresa/operadora). O que ele
 * corta é a rajada de um IP contra muitos e-mails.
 */
const IP_LIMIT_MULTIPLIER = 5;

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

/**
 * IP do visitante pelo cabeçalho que a plataforma define
 * (`x-real-ip`, sobrescrito pelo proxy da Vercel/Render). O primeiro
 * valor de `x-forwarded-for` é declarado pelo cliente e forjável —
 * nunca é a fonte. Sem `x-real-ip`, vale o ÚLTIMO da cadeia de
 * `x-forwarded-for`, que é o par que o proxy confiável enxergou.
 */
export function clientIp(request: NextRequest): string {
  const real = request.headers.get('x-real-ip')?.trim();
  if (real) return real.slice(0, 64);
  const forwarded = request.headers.get('x-forwarded-for');
  const parts = forwarded
    ?.split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const last = parts?.[parts.length - 1];
  return (last || 'desconhecido').slice(0, 64);
}

/**
 * Abre espaço sem apagar tudo: primeiro os vencidos; se ainda faltar,
 * os mais antigos sem uso recente (ordem de inserção, renovada a cada
 * acesso). Limpar o mapa inteiro — como antes — zerava também o
 * balde do atacante, que só precisava inundar chaves novas para
 * resetar o próprio limite.
 */
function evict(now: number) {
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  while (buckets.size >= MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

function hit(key: string, limit: number, windowMs: number, now: number): number | null {
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) evict(now);
    bucket = { count: 0, resetAt: now + windowMs };
  } else {
    // Renova a posição: balde ativo não é o primeiro a ser evictado.
    buckets.delete(key);
  }
  bucket.count += 1;
  buckets.set(key, bucket);
  if (bucket.count <= limit) return null;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
}

/**
 * Registra uma tentativa nos baldes de IP e de e-mail. Devolve os
 * segundos de espera quando qualquer um estourou, ou null quando a
 * tentativa pode seguir. Sem e-mail (confirm), só o balde de IP.
 */
export function checkRateLimit(
  action: string,
  request: NextRequest,
  email: string,
  now: number = Date.now(),
): number | null {
  const rule = AUTH_RATE_LIMITS[action];
  if (!rule) return null;
  const normalized = email.trim().toLowerCase();
  // Sem e-mail (confirm), o IP é o único balde: vale o limite cheio,
  // sem o multiplicador pensado para IP compartilhado entre usuários.
  const ipRetry = hit(
    `${action}:ip:${clientIp(request)}`,
    normalized ? rule.limit * IP_LIMIT_MULTIPLIER : rule.limit,
    rule.windowMs,
    now,
  );
  const emailRetry = normalized
    ? hit(`${action}:email:${normalized}`, rule.limit, rule.windowMs, now)
    : null;
  if (ipRetry === null && emailRetry === null) return null;
  return Math.max(ipRetry ?? 0, emailRetry ?? 0);
}

/** Somente testes: zera os contadores entre casos. */
export function resetRateLimitForTests() {
  buckets.clear();
}
