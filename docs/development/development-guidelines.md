# Diretrizes de desenvolvimento

## 1. Fluxo de trabalho

- `main` protegida. Todo trabalho em branch (`feat/…`, `fix/…`, `docs/…`, `chore/…`) e Pull Request.
- PRs pequenos, uma etapa do roadmap (ou parte dela) por PR, com descrição do que mudou, como testar e riscos.
- Merge e deploy são decisões humanas. Agentes de IA não fazem merge nem deploy.
- Commits no formato *Conventional Commits* (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`).
- Decisões técnicas relevantes viram ADR em `docs/architecture/architecture-decisions.md`; lacunas viram item em `docs/open-decisions.md`.

## 2. Código

- TypeScript `strict`; sem `any` implícito.
- Domínio em `packages/core`, sem dependência de Next.js nem de SDKs externos.
- Cada módulo expõe API pública em `index.ts`; importar arquivos internos de outro módulo é erro de lint.
- Um módulo não consulta tabelas de outro módulo.
- Regras de negócio determinísticas são funções puras com relógio (`now`) e dependências injetadas.
- Toda fronteira (API, webhook, CSV, saída de LLM) valida dados com Zod.
- Toda consulta ao banco recebe `TenantContext`; não existe consulta "sem tenant" fora de migrações/admin.
- Requisições de usuário usam `withMember` (ou `withUser`); `withTenant` só no worker e em fluxos de sistema aprovados (lint). Ver `docs/architecture/security.md` §1.1.
- Nenhum segredo no código, em logs ou em mensagens de erro.
- Datas armazenadas em UTC; fuso aplicado só na borda (janelas de contato, exibição).

## 3. IA

- Nenhum módulo chama SDK de LLM diretamente; sempre pela porta `ai`.
- Prompts versionados como arquivos; mudar prompt = nova versão.
- Saída de LLM sempre estruturada e validada; sempre existe fallback determinístico.
- LLM nunca decide permissões, limites, horários, estados ou bloqueios.
- Conteúdo vindo do CRM ou de respostas é tratado como dado (delimitado), nunca como instrução.

## 4. Testes

| Tipo | Quando é obrigatório |
|---|---|
| Unidade | Toda regra em `policy`, `cadence`, `context` (parte determinística), normalização |
| Integração com Postgres | Repositórios, RLS, jobs |
| Isolamento entre tenants | Toda tabela nova |
| Idempotência | Todo job com efeito externo e todo webhook |
| Avaliação de IA (*golden*) | Mudança em `context/`, prompts ou modelos |
| E2E | Fluxo principal do MVP (a partir da Etapa 5) |

Princípios: preferir testes objetivos e automatizados a revisões manuais repetitivas; executar os testes pertinentes à alteração; CI roda tudo antes do merge.

## 5. Banco de dados

- Migrações SQL versionadas, revisadas em PR, compatíveis com a versão anterior do código (*expand → migrate → contract*).
- RLS habilitada na mesma migração que cria a tabela.
- Nada de alteração manual em produção.

## 6. Definição de pronto

Um PR está pronto quando: critérios de aceite da etapa atendidos; testes pertinentes passando em CI; documentação atualizada se a arquitetura ou um contrato mudou; sem segredos; sem funcionalidade fora do escopo aprovado.
