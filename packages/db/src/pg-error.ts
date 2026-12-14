/**
 * Identificação do código de erro do PostgreSQL (SQLSTATE) — SLOP-01.
 *
 * Antes existiam nove cópias locais de `pgCode()` divergentes: seis
 * recursivas priorizando `error.code` e três rasas priorizando
 * `error.cause.code` em um único nível. O mesmo erro podia ser interpretado
 * de forma diferente conforme o módulo, e um deadlock (`40P01`) aninhado em
 * dois níveis escapava do mapeamento para `concurrent_modification`.
 *
 * Regra canônica: percorre a cadeia `cause` do erro externo para dentro e
 * devolve o primeiro `code` textual encontrado. O invólucro do Drizzle
 * (`DrizzleQueryError`) não carrega `code` — o SQLSTATE vive na `cause` do
 * driver `pg` —, então a precedência externa não muda o formato real dos
 * erros; ela só decide o caso raro em que externo e causa têm códigos
 * distintos, valendo o erro que a operação efetivamente levantou. Sem
 * código textual na cadeia, devolve `undefined`. Seguro para `null`,
 * primitivos, estruturas inesperadas e ciclos de `cause`.
 */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<object>();
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && code.length > 0) return code;
    current = cause;
  }
  return undefined;
}
