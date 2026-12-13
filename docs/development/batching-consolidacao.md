# Batching da consolidação de importação

Fatia de performance sobre a consolidação do worker (`packages/core/src/imports/consolidate.ts`), sem mudar contrato, schema, RLS, regra de negócio nem a transação única da consolidação (§12.11): tudo continua tudo-ou-nada, com a mesma idempotência e os mesmos estados finais por linha.

## O que mudou

1. **`applyFields` em lote** — era o maior N+1: até 4 queries por campo (observação repetida, agregado D5, insert da observação, update canônico). Agora são no máximo 3 queries por chamada, qualquer que seja o nº de campos: leitura agregada de todos os campos numa query, insert multi-row das observações e um único update com todas as colunas aplicadas. A regra D5 por campo é idêntica (repetida ignora; data igual/posterior aplica; sem data só aplica sem valor vigente). A chamada separada de `company_id` foi fundida na de contato.
2. **Canais em um insert** — multi-row com o mesmo `on conflict do nothing`, em vez de 1 insert por canal.
3. **Travas consultivas em lotes de 500 chaves** — `unnest(... ) with ordinality` por lote, lotes consecutivos da lista ordenada globalmente e executados em sequência: a ordem de aquisição continua sendo a ordem fixa global de antes (é ela que evita deadlock entre importações concorrentes), sem estourar o limite de parâmetros do Postgres (65.535) numa importação grande — uma query com todas as chaves (2/linha × 100 mil linhas) passaria do limite.
4. **Estados finais das linhas em lotes de 500** — updates multi-row (`update ... from (values ...)`) ao fim do laço, na mesma transação; linhas `erasure_suppressed` têm lote próprio que limpa `raw`/`normalized` como antes.

## Benchmark (contagem de queries, não tempo de parede)

`pnpm --filter @retorna/core bench:consolidation-queries` — cenário declarado no script: linha com empresa (3 campos), contato (7) e negócio (9), todos presentes e aplicados, 2 canais, 2 chaves de identidade. Queries fixas por linha que esta fatia não muda (gate anti-ressurreição, resolução de identidade, inserts de entidades, permissões) ficam fora dos dois lados.

| Linhas | Antes | Depois |
| ---: | ---: | ---: |
| 24 | 1.944 | 242 |
| 1.000 | 81.000 | 10.006 |
| 10.000 | 810.000 | 100.060 |
| 100.000 | 8.100.000 | 1.000.600 |

≈8,1x menos queries nas partes em lote (81 → 10 por linha). Tempo de parede com dado real não foi medido — o teto de 100 mil linhas continua dependendo também das queries fixas por linha e da transação única.

## Fora desta fatia (declarado)

- **Recovery assíncrono**: a geração da lista priorizada segue síncrona com teto de 1.000; mover para fila é fatia própria (muda contrato da tela e estados da lista).
- **F4 Playwright** mobile/desktop nos dois temas: frente separada.
- Prefetch de identidade em lote: linhas posteriores precisam enxergar entidades criadas pelas anteriores na mesma transação; exige cache com invalidação e fica para fatia própria com testes de duplicidade intra-arquivo.
- Quebrar a transação única em lotes commitados: mudaria a semântica tudo-ou-nada (§12.11) e exige decisão de produto/governança.
