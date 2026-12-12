/**
 * Monta o destino da busca a partir dos campos do formulário, na mesma
 * ordem e com os mesmos parâmetros que um GET nativo produziria
 * (inclusive `q` vazio e campos ocultos como `universe`/`filtro`).
 * A navegação é feita pelo roteador para o estado "Buscando…" existir
 * de verdade; a URL final não muda.
 */
export function buildSearchHref(
  action: string,
  entries: Iterable<readonly [string, string]>,
): string {
  const params = new URLSearchParams();
  for (const [name, value] of entries) params.append(name, value);
  const query = params.toString();
  return query ? `${action}?${query}` : action;
}
