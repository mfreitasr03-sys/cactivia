# Frontend F2 — Contatos em modelo conversa

Fatia aprovada por Marlon em 2026-12-12, na direção de frontend simples
tipo WhatsApp (modelo mental, sem copiar a marca), com a identidade
CactivIA e os dois temas da F1. Só apresentação, mais uma busca somente
leitura; nenhuma regra de permissão, elegibilidade ou exclusão muda.

## O que mudou

- **Lista** (`apps/web/app/o/[orgId]/contatos/page.tsx`): a tabela vira
  lista estilo conversas — avatar circular com iniciais (símbolo neutro
  sem nome), nome, empresa/universo, canais mascarados (valor completo
  nunca na lista), selo de permissão por token, última interação em
  formato amigável (hora hoje, "ontem", data), origem recente e item
  inteiro tocável (≥ 64px). Chips Todos/Clientes/Leads com `aria-current`,
  contagem, paginação anterior/próxima e estado vazio com caminho para
  Importações.
- **Busca**: campo no topo (formulário GET, sem JavaScript obrigatório),
  parâmetro `q` preservado em chips e paginação. Parâmetro repetido na URL
  (`?q=a&q=b`, que o Next entrega como array) é tratado como ausente por
  `normalizeSearchParam` — vale também para `page` e `universe`, nunca erro.
  `listContacts` (`packages/core/src/records/contacts.ts`) ganha
  `opts.query` opcional: somente leitura via `withMember`, SQL
  parametrizado com `ilike` escapado (`%`, `_` e `\` do usuário são texto,
  não padrão) sobre nome do contato e nome da empresa; contagem coerente
  com o filtro. Teste de integração cobre nome, empresa, sem resultado,
  curinga literal, combinação com universo e isolamento entre organizações.
- **Detalhe** (`contatos/[contactId]/page.tsx`): cabeçalho estilo conversa
  (avatar, nome, universo/empresa/etapa/responsável, voltar), aviso de
  dado sensível mantido, canais em cartões com valor completo (só no
  detalhe), permissão por finalidade em linguagem simples (finalidade,
  base legal e origem traduzidas quando conhecidas; código desconhecido
  exibido como veio), elegibilidade destacada com motivo, linha do tempo
  em balões (enviada à direita, recebida à esquerda; tipo/direção/data —
  nenhum conteúdo inventado), negócios em cartões e origem/importações em
  lista tocável. Todas as informações e ressalvas anteriores preservadas,
  inclusive a associação permissão/elegibilidade por destino
  (`contact_channel`), nunca só por tipo de canal.
- **Funções puras** em `apps/web/lib/contacts-ui.ts`: `contactInitials`,
  `friendlyDate`, tabelas de tradução e `labelOrRaw`, com testes em
  `apps/web/test/contacts-ui.test.ts`.

## Fora de escopo

Renomear Contatos → Leads na navegação/título (decisão de Marlon pendente),
exclusão de contato (2.7c-4), lista priorizada (2.9), importações (F3),
regras de permissão/elegibilidade, dependências novas.

## Como testar

- Unidade: `pnpm test` (inclui `contacts-ui.test.ts`).
- Integração: `pnpm test:integration` (inclui a busca em
  `records-contacts.int.test.ts`).
- Manual: abrir Contatos no celular e no computador, nos temas claro e
  escuro; buscar por nome e por empresa; trocar chips mantendo a busca;
  abrir um contato com e sem permissão, com e sem interações.
