/**
 * Identificação do código de erro na cadeia de `cause` — SLOP-01.
 *
 * Antes existiam nove cópias locais de `pgCode()` divergentes: seis
 * recursivas priorizando `error.code` e três rasas priorizando
 * `error.cause.code` em um único nível. O mesmo erro podia ser interpretado
 * de forma diferente conforme o módulo, e um deadlock (`40P01`) aninhado em
 * dois níveis escapava do mapeamento para `concurrent_modification`.
 *
 * Regra canônica: percorre a cadeia `cause` do erro externo para dentro e
 * devolve o primeiro `code` textual não vazio encontrado, seja ele qual
 * for — não há validação de formato. No caminho real esse código é o
 * SQLSTATE do PostgreSQL (ex.: `40P01`, `23505`) carregado pelo erro do
 * driver `pg`, mas, se a cadeia só tiver outro código textual (ex.: código
 * de rede do driver), é esse que volta; quem chama decide o que o código
 * significa. O invólucro do Drizzle (`DrizzleQueryError`) não carrega
 * `code` próprio — o código vive na `cause` —, então a precedência externa
 * não muda o formato real dos erros; ela só decide o caso raro em que
 * externo e causa têm códigos distintos, valendo o erro que a operação
 * efetivamente levantou. Sem código textual na cadeia, devolve
 * `undefined`. Seguro para `null`, primitivos, estruturas inesperadas e
 * ciclos de `cause`.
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
