# Resíduos pequenos pós-reteste da demo

Correções dos três resíduos confirmados no reteste 3x da demo após a PR #48
(todas as correções anteriores passaram nas 3 rodadas).

1. **Fato de etapa traduzido e rotulado** — a frase do Context Engine era
   "Oportunidade mais recente: open / Qualificação". Agora é "Oportunidade
   mais recente: situação aberta, etapa Qualificação": situação traduzida
   (aberta/ganha/perdida) e situação × etapa rotuladas como coisas distintas,
   coerente com o fator de prioridade "Estava em negociação". O valor
   estruturado do fato não muda; `CONTEXT_ENGINE_VERSION` sobe para
   `context@1.1.1` para snapshots antigos serem reconstruídos com o texto
   corrigido (o dedupe nunca reusa snapshot de versão anterior).
2. **Diagnóstico sem repetição por linha** — "Linhas com problema" repetia a
   mesma frase explicativa em cada linha. Agora a explicação de cada tipo de
   problema presente nas linhas exibidas aparece uma vez no topo do bloco
   ("O que aconteceu nestas linhas", com o "Como corrigir"), e cada linha é
   enxuta: número, situação e `campo: rótulo curto do problema`.
3. **Orientação do Início conforme o estado** — o texto genérico de começo
   ("Importe a base, confira o diagnóstico…") aparecia mesmo com dados.
   Agora: sem contatos, os passos de começo; com base e sem lista calculada,
   montar/calcular a lista; com lista calculada, revisar e recalcular quando
   a base mudar. Em todos os casos, "Nada é enviado a partir das listas."

Sem mudança de schema, RLS, contratos ou regras de negócio. Latência
estrutural da demo (servidor gratuito longe do banco) inalterada.
