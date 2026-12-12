# Etapa 2.9 — Lista priorizada de reativação

Estado: implementada nesta branch (`feat/etapa-2-9-lista-priorizada`), sem
merge. Decisões D-1–D-9 aprovadas por Marlon em 2026-12-12, na opção
recomendada de cada uma. A Etapa 2 termina aqui: importação → elegibilidade
→ contexto → **lista priorizada**. Nenhum envio, cadência, janela, limite,
template ou ativação — a abordagem é das Etapas 3–7.

## O que foi entregue

- **Modelo mínimo (D-1/D-2)** — `app.recovery_lists` (rascunho, universo,
  finalidade, canais, data e versão do cálculo) e `app.recovery_candidates`
  (único por lista+contato, foto da avaliação), migration `0028` com RLS
  forçada, policies por organização e grants mínimos: web lê/grava as duas
  (sem DELETE em listas — excluir lista não existe na v1); worker e monitor
  sem acesso. `campaigns` completa nasce nas Etapas 3–7 referenciando a
  lista, com decisão própria.
- **Elegibilidade agregada (D-3)** — elegível se ao menos um destino nos
  canais da lista, na finalidade da lista, estiver elegível; destino
  escolhido pela ordem de preferência dos canais gravada na lista e, dentro
  do canal, pelo menor `contact_channel_id`. Não elegível agrega o mais
  restritivo (`blocked` > `unknown` > `ineligible`); sem destino nos canais
  da lista, `ineligible`/`no_channel`. Todas as decisões por destino ficam
  em `eligibility_refs` — supressão vizinha não some atrás de canal
  elegível. A decisão gravada é foto, não autorização reutilizável: a
  Etapa 3 reavalia antes de enviar.
- **Prioridade explicada (D-4/D-5)** — soma de pontos por fator, configuração
  versionada `priority@1`, tetos por fator (recência 30, estágio 25, valor
  15, compra 15, suficiência 15). Valor por faixas relativas à distribuição
  da própria lista, só entre elegíveis com valor positivo e moeda
  explícita na moeda predominante — valor sem moeda nunca ganha pontos
  (moeda nunca assumida); sem valor comparável, fator 0 declarado. Sem conversão cambial. Cada fator grava
  `{code, points, detail}` com detalhe em código/faixa — nunca valor bruto
  nem texto do cliente. Desempate: score desc, `contact_id` asc. Não
  elegível nunca recebe nota — na função, no serviço e por CHECK no banco.
  Dado sensível e inferência não entram na entrada da função pura; marcado
  sensível só ganha `requires_human_review` e teto de estratégia (2.8).
  Pesos e faixas são proposta inicial a calibrar com base real.
- **Geração síncrona (D-6)** — montar/recalcular sob demanda, com trava
  consultiva por lista e avaliação de elegibilidade em lote reusando
  `decideEligibility` puro (equivalência lote × individual provada em
  integração). Teto síncrono de 1.000 contatos no universo (medido no
  cálculo completo, abaixo);
  acima disso, erro claro `universe_too_large` — fila é etapa futura, sem
  timeout silencioso. Sem fila nem check novo no monitor.
- **Recálculo explícito (D-7)** — data do cálculo visível na tela, sem
  invalidação automática e sem excluir/arquivar lista na v1. Recalcular
  reavalia o universo inteiro: contato novo entra, quem saiu do universo
  sai, candidato existente atualiza na mesma linha, elegível que vira
  bloqueado perde a nota no mesmo ato. Snapshot de contexto novo só se o
  fingerprint mudou (dedupe da 2.8); o anterior é preservado.
- **Finalidade, canais e papéis (D-8)** — finalidade fixa
  `commercial_reactivation` na v1 (coluna gravada e auditável, sem escolha
  na tela); canais escolhidos entre e-mail, WhatsApp e telefone; criar e
  recalcular só `owner`/`admin`/`operator`, leitura para todos os membros.
  Sem recortes além de universo.
- **Tela (D-9)** — item "Reativação" na navegação (barra inferior do
  celular com 5 itens; Membros sai dela e continua na lateral e no
  Início). Índice de listas estilo conversas, criação em passos curtos,
  detalhe com selo de estado, motivo em linguagem simples, chips
  Todos/Pode abordar/Não pode abordar, busca por nome/empresa e detalhe do
  candidato com fatores, fatos com evidência, desconhecidos explícitos e
  permissão por destino. Nenhum percentual ou promessa de resultado: os
  pontos ordenam, não são chance de resposta.
- **Auditoria** — `recovery_list.created` e `recovery_list.calculated` com
  metadados só de contagens, versões, universo/finalidade/canais. Sem dados
  pessoais.
- **Exclusão/retenção** — as FKs do candidato para contato, canal
  escolhido e snapshot são compostas com `contact_id` (destino/snapshot são
  do próprio contato por construção; INSERT apontando para outra pessoa da
  organização é recusado) e têm ON DELETE CASCADE: a exclusão assíncrona
  (2.7c-5) apaga canais em lotes antes do contato, e canal/snapshot apagado
  remove a foto do candidato (recálculo recria) sem travar a exclusão do
  titular. A pré-contagem do teto síncrono de exclusão não conta candidatos
  (bound pequeno e declarado). Nenhum expurgo automático; retenção depende
  de PD-13.

## Benchmark

`pnpm --filter @retorna/core bench:recovery` — agregação + prioridade +
ordenação, máquina de desenvolvimento, 2026-12-12:

| Universo | Tempo | Por contato |
| --- | ---: | ---: |
| 1.000 | 10,9 ms | 0,011 ms |
| 5.000 | 28,9 ms | 0,006 ms |
| 10.000 | 56,5 ms | 0,006 ms |

A parte pura não é o gargalo. Cálculo **completo**
(`pnpm --filter @retorna/core bench:recovery-full` — elegibilidade em lote
+ snapshot por contato + prioridade + upserts, todos elegíveis com canal,
permissão, deal e evento; Postgres 19 descartável local, CPU compartilhada,
2026-12-12):

| Universo | Montagem (fria) | Recálculo (dedupe) |
| --- | ---: | ---: |
| 1.000 | 7.088 ms | 3.132 ms |
| 5.000 | 27.041 ms | 17.078 ms |

5.000 segura transação e trava por ~27 s — sem folga para montagem
síncrona em tela. O teto honesto desta versão é **1.000 contatos**
(~7 s frio no ambiente medido); acima disso, `universe_too_large` e a
montagem em fila é etapa futura. Otimizar o snapshot sequencial ou
enfileirar é decisão própria, não timeout silencioso.

## Divergências da especificação (registradas)

- Migration **0028**, não 0027 (ocupada pelo endurecimento da 2.8).
- Engine de contexto **`context@1.1.0`** (endurecimento pós-2.8), com
  `getLatestContextSnapshot` filtrando a versão corrente.
- Coluna **`chosen_channel`** além de `chosen_channel_id`: permite FK
  composta para `contact_channels(organization_id, contact_id, id,
  channel)`, amarrando destino e canal ao registro do próprio contato.
- Limite síncrono de **1.000** contatos por universo (benchmark do cálculo
  completo acima; a especificação previa medir antes de fixar), erro
  `universe_too_large`, HTTP 422.
- Playwright: o servidor web de browser do CI não recebe o keyring de
  supressão e workflows não são tocados nesta etapa; sem keyring a
  elegibilidade falha fechada (`unknown`). O cenário de navegador prova
  navegação, criação, montagem, rascunho sem envio e recálculo; elegível
  ordenado e bloqueado sem nota são provados na integração.

## Obrigações herdadas pela Etapa 3

- Reavaliar elegibilidade imediatamente antes de qualquer envio.
- Respeitar revisão humana antes de abordar contato marcado sensível.
- Não usar fator/motivo como texto de mensagem sem claim check.
- Tratar `unknown` como não abordar.

## Fora de escopo

Abordagem/WhatsApp, ativação, cadência, janela, limites, templates,
exportação, LLM real (2.10, atrás de PD-08/PD-15), staging/produção e
fechamento de gates. Nenhum gate fecha por merge.
