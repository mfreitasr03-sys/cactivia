# Importação em lista branca e prioridade sem valor/estágio

Nova direção do produto: a CactivIA trabalha com nome, telefone, e-mail,
empresa e contexto de follow-ups. O resto não entra.

## Lista branca na fronteira

- Campos graváveis de contatos: nome, e-mail(s), telefone(s)/WhatsApp,
  empresa (só nome), responsável, última interação e data de referência.
  Mínimo operacional declarado: identificador externo (dedupe), universo
  (schema da lista) e evidência de permissão (elegibilidade fail-closed).
- Atividades: referência do contato, tipo, direção, data, autor, resumo e
  texto do follow-up.
- Campo canônico fora da lista (negócio, valor, moeda, estágio, documento ou
  segmento da empresa etc.) mapeado no arquivo é **descartado no
  mapeamento**, antes de candidato, staging ou `raw`: o valor não entra nos
  registros importados. Coluna classificada `restricted` segue o mesmo
  destino — não grava mais em staging. **Retenção declarada:** o arquivo
  original enviado fica retido em partes até o expurgo, 30 dias após a
  conclusão da importação (prazo provisório, PD-13), quando as partes são
  apagadas; até lá, o conteúdo descartado existe apenas nesse arquivo
  original, fora de candidato/staging/`raw`/canônico.
- Coluna sensível declarada continua rejeitando a importação; alerta de
  cabeçalho sensível continua exigindo `ignored` + justificativa (B2).
- Sugestões de mapeamento só oferecem campos da lista branca; alerta
  restrito é sugerido como ignorar.

## Relatório de colunas ignoradas

O diagnóstico da importação lista as colunas ignoradas/descartadas (só
nomes, campo e motivo — nunca valores): `ignoredColumns` e
`discardedColumns` nas estatísticas persistidas do job e na tela de
diagnóstico. Jobs antigos sem o relatório mostram lista vazia.

## Prioridade `priority@2`

Sem valor de negócio, sem estágio e sem recência como frescor. Três fatores
declarados, teto 100:

- **Completude do cadastro** (35): nome 30, empresa 25, canal válido 25,
  segundo tipo de canal 20 (escala 0–100).
- **Contexto de follow-ups** (35): só interação datada e conteúdo da última
  interação do snapshot, renormalizados para 0–100. Componentes legados da
  suficiência (estágio, produto, perda/desfecho, proposta/compra, responsável
  e consistência) não pontuam.
- **Tempo desde o último follow-up** (30): parado há mais tempo pontua
  mais (0–7d: 5; 8–30d: 12; 31–90d: 20; 91–180d: 26; >180d: 30; sem
  registro: 15 declarado).

Transição sem quebrar listas: lista já calculada guarda fatores e versão
(`priority@1`) e continua legível na tela; só o recálculo explícito aplica a
`priority@2`. Dados legados de negócio/estágio não são apagados por esta
fatia — apenas deixam de ser importados e de alimentar a prioridade.
