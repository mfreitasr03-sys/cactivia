/**
 * Benchmark de CONTAGEM DE QUERIES da consolidação (batching), não de tempo
 * de parede: o gargalo medido nas auditorias é o nº de idas ao banco dentro
 * da transação única, e contagem é determinística sem banco hospedado.
 *
 * Cenário declarado por linha de contato: empresa (3 campos) + contato
 * (6 campos + company_id) + negócio (9 campos), todos presentes e
 * aplicados, 2 canais, 2 chaves de identidade (e-mail + telefone).
 * Queries fixas por linha que esta fatia NÃO muda (gate anti-ressurreição,
 * resolução de identidade/empresa/negócio, inserts de entidades novas,
 * permissões) ficam fora da conta dos dois lados.
 *
 * Antes: applyFields = 4 queries/campo (repetida, agregado, observação,
 * update), canais = 1 insert/canal, travas = 1 query/chave, estado final
 * da linha = 1 update/linha.
 * Depois: applyFields = 3 queries/chamada (leitura agregada, insert
 * multi-row, update único), canais = 1 insert, travas = 1 query a cada
 * 500 chaves (lotes consecutivos da ordem global ordenada — uma query com
 * todas as chaves estouraria o limite de parâmetros do Postgres), estado
 * final = 1 update a cada 500 linhas.
 *
 * Uso: pnpm --filter @retorna/core bench:consolidation-queries
 */

const FIELDS_PER_ROW = 3 + 7 + 9;
const APPLY_CALLS_PER_ROW = 3; // empresa, contato (incl. company_id), negócio
const CHANNELS_PER_ROW = 2;
const LOCK_KEYS_PER_ROW = 2;
const ROW_OUTCOME_BATCH = 500;
const LOCK_BATCH = 500; // chaves por query de travas

function before(rows: number): number {
  return rows * (FIELDS_PER_ROW * 4 + CHANNELS_PER_ROW + LOCK_KEYS_PER_ROW + 1);
}

function after(rows: number): number {
  return (
    rows * (APPLY_CALLS_PER_ROW * 3 + 1) +
    Math.ceil((rows * LOCK_KEYS_PER_ROW) / LOCK_BATCH) +
    Math.ceil(rows / ROW_OUTCOME_BATCH)
  );
}

for (const rows of [24, 1_000, 10_000, 100_000]) {
  const b = before(rows);
  const a = after(rows);
  console.info(
    `${rows.toLocaleString('pt-BR')} linhas: ${b.toLocaleString('pt-BR')} → ` +
      `${a.toLocaleString('pt-BR')} queries nas partes em lote ` +
      `(${(b / a).toFixed(1)}x menos; ${(b / rows).toFixed(0)} → ${(a / rows).toFixed(1)} por linha)`,
  );
}
