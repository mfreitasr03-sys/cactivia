# Frontend F3 — Importações em modelo conversa

Fatia autorizada por Marlon em 2026-12-12, na direção de frontend simples
tipo WhatsApp (modelo mental, sem copiar a marca), com a identidade
CactivIA e os dois temas da F1. **Só apresentação**: nenhuma regra,
permissão, contrato ou etapa do fluxo muda. A máquina de estados e as
chamadas de `apps/web/lib/import-flow.ts` ficam intactas — o wizard só
reestrutura a renderização.

## O que mudou

- **Lista** (`apps/web/components/app/imports-view.tsx`): a tabela vira
  lista de itens tocáveis estilo conversas — ícone circular do estado,
  nome da fonte, data amigável (hora hoje, "ontem", data; reaproveita
  `friendlyDate` da F2), tipo em linguagem simples, identificador curto,
  registros, selo de status e linha de resultado só com o que o job
  registrou (concluída: linhas consolidadas; falha: nenhum resultado
  parcial vale como concluído). Item inteiro é o link para o diagnóstico
  (≥ 64px). Polling de 5s enquanto houver importação em andamento,
  preservado, com aviso "Atualizando automaticamente…". Estado vazio
  explica os três passos e oferece a primeira importação; papel de
  leitura continua sem botão e com a orientação anterior.
- **Wizard** (`apps/web/components/app/import-wizard.tsx`): indicador de
  progresso "Passo X de 4" com barra segmentada (Arquivo, Colunas,
  Declaração, Envio). Passo 1: tipo de arquivo em dois cartões tocáveis
  ("De onde veio essa base?") e arquivo escolhido em cartão com tamanho
  legível, partes e colunas detectadas. Passo 2: mapeamento em cartões
  por coluna (duas colunas no computador, uma no celular — sem tabela
  larga), contadores por classificação, cartão sensível destacado com a
  consequência explicada, campo canônico com rótulo em linguagem simples
  e o código técnico ao lado. Passo 3: resumo do que vai ser importado e
  declaração destacada em cartão com caixa de confirmação grande; o
  bloqueio fail-closed sem versão aprovada é o mesmo texto de antes.
  Passo 4: envio com barra de progresso acessível, recuperação e
  acompanhamento com os mesmos textos e ações. Alvos de toque ≥ 44px.
- **Diagnóstico** (`importacoes/[jobId]/page.tsx`): cabeçalho em cartão
  com ícone/selo de estado, fonte, tipo e data; números em cartões com
  valor grande (permissões de contato em cartão largo); problemas por
  tipo em cartões com ocorrências, campo e "Como corrigir"; linhas com
  problema em cartões (linha, resultado, motivos); paginação com alvos
  de toque. Parâmetro `page` repetido na URL é tratado como ausente
  (`normalizeSearchParam`, mesmo padrão da F2). Todos os números,
  mensagens e ressalvas anteriores preservados, inclusive diagnóstico
  final só após o término e a nota de que permissão nasce de evidência
  ou atestado.
- **Selo/ícone compartilhados** (`apps/web/components/app/import-status.tsx`):
  cores só por token, mesmos pares de contraste provados na F2.
- **Funções puras** em `apps/web/lib/imports-ui.ts`: `kindLabel`,
  `statusTone`, `importResultSummary`, `fieldLabel`, `classHint`,
  `wizardStep`, `formatFileSize`, `mappingCounts`,
  `sensitiveAlertHeaders` — código desconhecido exibido como veio.
  Testes em `apps/web/test/imports-ui.test.ts`.

## Correção pós-auditoria (2026-12-12)

Dois médios da rodada 2, corrigidos por decisão de Marlon antes do
merge:

- O contador "mapeada(s)" contava coluna `standard` sem campo
  escolhido, que o servidor rejeita (`standard_column_unmapped`).
  Agora `mappingCounts` deriva das entradas únicas do rascunho
  (cabeçalho duplicado conta uma vez, como no `columnMap`), coluna
  sem campo aparece como pendente ("falta escolher o campo", no chip,
  no cartão e em alerta) e o Continuar fica bloqueado até resolver.
  O resumo da declaração usa os mesmos contadores.
- A orientação da coluna sensível prometia o que o servidor não
  entrega: para cabeçalho com alerta de dado sensível (B2), o servidor
  só aceita `ignored` com justificativa registrada — qualquer outra
  classificação também é recusada — e esta tela ainda não coleta a
  justificativa (resto da 2.6). O texto agora diz isso e indica o
  caminho que funciona hoje: retirar a coluna do arquivo. Sensível
  por escolha do usuário, sem alerta de cabeçalho, mantém a orientação
  anterior (reclassificar se for engano).

## Fora de escopo

Resto da 2.6 (atestado, prévia normalizada, justificativa B2, data de
referência, perfil de mapeamento reutilizável, aviso de reimportação,
opções de mapeamento fixas), pré-preenchimento do `draftMapping`
(comportamento mantido), backend/regras/permissões, dependências novas.
Follow-ups das auditorias da F2 (busca sem acento, ordem dos balões,
fuso da data amigável) não são desta fatia.

## Como testar

- Unidade: `pnpm test` (inclui `imports-ui.test.ts`).
- Manual: abrir Importações no celular e no computador, nos temas claro
  e escuro; lista vazia e com importações em cada estado; wizard nos
  quatro passos, com coluna sensível e sem versão de declaração
  aprovada; diagnóstico concluído limpo, com problemas, em
  processamento, falho e cancelado.
