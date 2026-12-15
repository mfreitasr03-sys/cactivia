# CactivIA

## English summary

**CactivIA is a Revenue Recovery Intelligence platform** for identifying, recovering and developing commercial opportunities that already exist in a company's customer base. Sales teams sit on stalled CRM opportunities that nobody works; CactivIA is designed to bring those leads back into play and hand the salesperson only the ones who show interest. It is not a CRM — it operates on top of existing CRM data as a specialized recovery layer.

**How it works today:** the company imports its base (CSV in the MVP), CactivIA normalizes the data, reconstructs the context of each relationship, and deterministic Context and Policy engines check permissions, opt-out and eligibility before delivering a prioritized list of who can be approached. In the product vision, AI agents will later run WhatsApp cadences, interpret replies and hand qualified opportunities to the sales team.

**Current status:** Stage 2 (operational core) is complete and demonstrable in a demo staging environment with synthetic data, end to end and with no message sending. The WhatsApp approach screen, cadence and qualification flow, and a replaceable provider adapter are built, with real sending disabled by default and no number connected; CRM integrations and production provisioning are not in place yet, and no messages are sent from the current lists.

**Stack:** TypeScript, Next.js (App Router), Node.js worker with pg-boss, PostgreSQL 17 (Supabase) with Drizzle and row-level security, Tailwind CSS, Vercel + Render.

The rest of this README is in Portuguese.

**Revenue Recovery Intelligence** — plataforma de inteligência comercial para identificar, recuperar e desenvolver oportunidades comerciais existentes na base das empresas. A visão do produto inclui agentes autônomos de abordagem (Etapas 3–7, ainda não construídos); o estado atual está em [Status](#status).

> Renomeação (2026-12-06): o produto anteriormente identificado como RETORNA/ReativAI passa a se chamar **CactivIA**. Identificadores técnicos legados (pacotes `@retorna/*`, papéis de banco, variáveis de ambiente e códigos internos) foram preservados por compatibilidade — ver o relatório da tarefa de renomeação.

Hoje a CactivIA importa a base (CSV), normaliza os dados, reconstrói o contexto de cada relacionamento, verifica permissões/elegibilidade e entrega a lista priorizada de quem pode ser abordado. Na visão do produto, agentes de IA retomarão as conversas pelo WhatsApp e encaminharão ao vendedor quem demonstrar interesse (Etapas 3–7).

> A CactivIA **não é um CRM**. Ela opera sobre os dados dos CRMs existentes como uma camada especializada de inteligência e execução de recuperação comercial.

## Status

🟢 **Etapa 2 (Núcleo Operacional) completa e demonstrável em staging de demonstração** — [cactivia-demo.vercel.app](https://cactivia-demo.vercel.app), custo US$ 0 (planos gratuitos; limites em [ambientes](docs/development/environments.md)). O fluxo sem envio funciona de ponta a ponta: importação CSV → modelo canônico → permissões com evidência → Context Engine determinístico → elegibilidade → lista de reativação priorizada, com telas de contatos, importações e lista. A demonstração usa dados sintéticos e a declaração `demo-v1`, válida só em staging; produção segue sem declaração aprovada (fail-closed) e **não está provisionada**.

**Ainda falta:** abordagem pelo WhatsApp e conversa/handoff (Etapas 3–7), integração com CRMs (hoje a entrada é CSV), e-mail (Etapa 9), extração por LLM (PR 2.10, depende de PD-08/PD-15) e o provisionamento de produção (PD-07/PD-09). Nenhuma mensagem é enviada a partir das listas atuais. Ver [roadmap](docs/development/roadmap.md) e [decisões pendentes](docs/open-decisions.md).

## Como funciona (visão do produto — passos 5 e 6 ainda não existem)

1. A empresa importa sua base (CSV no MVP; integrações com CRMs depois).
2. A CactivIA normaliza os dados e reconstrói a linha do tempo comercial de cada contato.
3. O **Context Engine** separa fatos, inferências e desconhecidos e escolhe a abordagem: contextual, parcial ou neutra.
4. O **Policy Engine** aplica, de forma determinística, permissões, opt-out, limites, janelas de contato e o nível de autonomia da campanha.
5. **[Futuro — Etapas 3–7]** Agentes executarão cadências pelo WhatsApp Business Platform (canal principal, com templates aprovados e conversa livre na janela de 24 h) e por e-mail (Etapa 9), interpretarão respostas e encaminharão oportunidades qualificadas ao time comercial.
6. **[Futuro]** O dashboard medirá reativações, oportunidades e receita recuperada.

## Stack

| Camada | Escolha | Situação |
|---|---|---|
| Runtime | Node.js 24.23.0 (LTS), pnpm 10, TypeScript 6.0 estrito | Em uso |
| Web/API | Next.js (App Router) | Em uso: telas do produto e API |
| Processamento assíncrono | Worker Node dedicado + pg-boss (fila em Postgres) | Em uso: importação, exclusão assíncrona, expurgo |
| Banco | PostgreSQL 17 (Supabase) + Drizzle | Em uso: papéis, migrações, RLS |
| Autenticação | Supabase Auth (só no servidor, cookies httpOnly) | Em uso |
| UI | Tailwind CSS, componentes próprios | Em uso: casca, contatos, importações, lista priorizada (temas claro/escuro) |
| IA | Camada própria agnóstica de fornecedor | Porta e `FakeLlm`; Context Engine v1 determinístico em uso; provedor real no PR 2.10 (PD-08/PD-15) |
| Hospedagem | Vercel (web) + Render (worker) + Supabase `sa-east-1` | Staging de demonstração no ar (US$ 0); produção pendente (PD-07, PD-09) |

Justificativas em [`docs/architecture/architecture-decisions.md`](docs/architecture/architecture-decisions.md).

## Documentação

Índice completo: [docs/README.md](docs/README.md).

| Documento | Conteúdo |
|---|---|
| [`docs/product/vision.md`](docs/product/vision.md) | Visão, universos, diferenciais, princípios |
| [`docs/product/product-requirements.md`](docs/product/product-requirements.md) | Requisitos funcionais, não funcionais e regras de governança |
| [`docs/product/mvp-scope.md`](docs/product/mvp-scope.md) | Escopo do MVP, o que fica fora, real × sandbox × simulação |
| [`docs/architecture/overview.md`](docs/architecture/overview.md) | Arquitetura geral, módulos, fluxos, filas, testes, deploy |
| [`docs/architecture/architecture-decisions.md`](docs/architecture/architecture-decisions.md) | ADRs |
| [`docs/architecture/data-model.md`](docs/architecture/data-model.md) | Modelo inicial de entidades |
| [`docs/architecture/context-engine.md`](docs/architecture/context-engine.md) | Especificação do Context Engine |
| [`docs/architecture/autonomy-engine.md`](docs/architecture/autonomy-engine.md) | Autonomia, send gate, escalonamento, kill switch |
| [`docs/architecture/whatsapp.md`](docs/architecture/whatsapp.md) | Canal WhatsApp: templates, janela, contexto, custos, qualidade |
| [`docs/architecture/integrations.md`](docs/architecture/integrations.md) | CSV, CRMs, e-mail, WhatsApp, LLM, webhooks |
| [`docs/architecture/security.md`](docs/architecture/security.md) | Multi-tenancy, LGPD, auditoria, segurança |
| [`docs/development/roadmap.md`](docs/development/roadmap.md) | Etapas, critérios de aceite, riscos |
| [`docs/development/environments.md`](docs/development/environments.md) | Ambientes local, teste e produção; papéis de banco; versões |
| [`docs/development/development-guidelines.md`](docs/development/development-guidelines.md) | Regras de código, testes, banco, PRs |
| [`docs/open-decisions.md`](docs/open-decisions.md) | Decisões pendentes de aprovação |

## Desenvolvimento local

Requisitos: Node 24.23.0 (`.nvmrc`), pnpm 10, Docker. A Supabase CLI vem como dependência do projeto (3.5.0; mínimo 3.1.0, por causa do `supabase/config.jsonc`).

```bash
pnpm install
pnpm db:start                       # Supabase local (Postgres 17 em 127.0.0.1:54322)
cp .env.example .env                # preencha as senhas dos três papéis
set -a; . ./.env; set +a
pnpm db:bootstrap                   # cria os papéis (credencial admin, uma vez)
pnpm db:migrate                     # migrações com retorna_migrator
pnpm test                           # unidade
pnpm test:integration               # integração (usa só os papéis da aplicação)
pnpm worker:dev                     # worker
pnpm web:dev                        # web → http://localhost:3000/api/health
```

| Comando | O que faz |
|---|---|
| `pnpm lint` · `pnpm typecheck` · `pnpm format:check` | Qualidade (o CI exige os três) |
| `pnpm db:reset` | Recria o banco do zero (só `APP_ENV=local` ou `test`) |
| `pnpm db:stop` | Para o Supabase local |
| `pnpm build` | Build da web e do worker |
| `pnpm test:e2e` | Autenticação de ponta a ponta (requer Supabase local e `next start`; ver workflow) |
| `pnpm test:browser` | Telas no Chromium com Playwright (mesmos requisitos; `playwright install chromium` antes) |

Detalhes de papéis, variáveis e ambientes: [`docs/development/environments.md`](docs/development/environments.md).

## Estrutura

```
apps/web        Next.js (UI, API, webhooks)
apps/worker     Processador de jobs (pg-boss)
packages/config Ambiente e filas (sem dependências internas)
packages/core   Módulos de domínio (sem framework)
packages/db     Schema, migrações, papéis, contexto de organização, idempotência
supabase/       Configuração do Supabase local
docs/           Produto, arquitetura e desenvolvimento
```

Contribuições somente via Pull Request; a `main` exige CI verde.
