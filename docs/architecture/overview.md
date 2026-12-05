# Visão arquitetural

> Status: **proposta para aprovação**. Decisões detalhadas em [`architecture-decisions.md`](architecture-decisions.md).

## 1. Resumo

**Monólito modular** em TypeScript, com dois processos que compartilham o mesmo código de domínio:

- **web** — Next.js (App Router): interface, API HTTP, recebimento de webhooks. Hospedado na Vercel.
- **worker** — processo Node de longa duração que consome a fila de jobs: importação, contexto, geração, envio, cadência, classificação. Hospedado em container. **[PD-07]**

Ambos usam **PostgreSQL (Supabase)** como fonte de verdade, inclusive para a fila de jobs no MVP. Integrações externas (CRMs, canais, LLMs) ficam atrás de **portas e adapters**.

```mermaid
flowchart LR
  subgraph Cliente
    U[Operador / Vendedor]
  end
  subgraph Vercel
    W[web<br/>Next.js UI + API + webhooks]
  end
  subgraph Container
    K[worker<br/>jobs e cadências]
  end
  subgraph Supabase
    DB[(PostgreSQL<br/>dados + RLS + fila)]
    AU[Auth]
    ST[Storage<br/>CSVs]
  end
  subgraph Externos
    EM[Provedor de e-mail]
    WA[WhatsApp API]
    LLM[Provedores de LLM]
    CRM[CRMs - futuro]
  end
  U --> W
  W --> AU
  W --> DB
  W --> ST
  K --> DB
  K --> ST
  K --> EM
  K --> WA
  K --> LLM
  EM -- webhooks --> W
  WA -- webhooks --> W
  CRM -. futuro .-> W
```

**Por que não só Next.js na Vercel?** Funções serverless têm tempo máximo de execução e não são feitas para laços contínuos (cadências 24/7, retentativas, lotes grandes de CSV e chamadas de LLM). Um worker dedicado resolve isso sem sair do monólito: mesmo repositório, mesmo código, outro *entrypoint*.

## 2. Módulos e responsabilidades

Cada módulo é uma pasta com API pública (`index.ts`). Um módulo **não** acessa tabelas de outro diretamente; chama a API pública dele. A regra é verificada por lint (ver `development-guidelines.md`).

| Módulo | Domínio do briefing | Responsabilidade | Tipo de decisão |
|---|---|---|---|
| `tenancy` | Governança | Organizações, membros, papéis, contexto de tenant | Determinística |
| `audit` | Governança | Trilha de auditoria imutável | Determinística |
| `ingestion` | CRM Integration Layer | Upload, mapeamento, staging, validação, normalização, dedupe, `external_refs` | Determinística |
| `records` | — (modelo canônico) | Contatos, empresas, oportunidades, produtos, canais de contato | Determinística |
| `history` | History Intelligence | Linha do tempo canônica de eventos (fatos) | Determinística + IA para texto livre |
| `context` | Context Engine | Suficiência, fatos × inferências × desconhecidos, estratégia | Misto (ver `context-engine.md`) |
| `recovery` | Recovery Intelligence | Elegibilidade (determinística), priorização e classificação | Elegibilidade determinística; priorização pode usar IA |
| `policy` | Autonomy & Policy Engine | Supressão, consentimento, limites, janelas, autonomia, aprovações, kill switch | **Determinística** |
| `messaging` | Engagement Engine | Rascunhos, verificação, envio via adapters de canal | IA gera; determinístico envia |
| `cadence` | Cadence Engine | Máquina de estados das inscrições em cadência | **Determinística** |
| `conversations` | Conversation Intelligence | Mensagens de entrada, classificação de intenção, qualificação | IA classifica; regras agem |
| `handoff` | Human Handoff | Fila de handoff, resumo, desfecho | Determinística + IA para resumo |
| `analytics` | Recovery Analytics | Indicadores e atribuição | Determinística |
| `ai` | Camada de IA | Porta para LLMs, prompts versionados, validação de saída, registro de chamadas | Infraestrutura |
| `integrations` | Adapters | E-mail, WhatsApp, CRMs, armazenamento | Infraestrutura |
| `jobs` | Processamento assíncrono | Fila, agendamento, retentativa, outbox | Infraestrutura |

## 3. Fluxo de dados principal (MVP)

```mermaid
sequenceDiagram
  participant Op as Operador
  participant Web as web
  participant Q as Fila (Postgres)
  participant Wk as worker
  participant LLM as LLM
  participant Ch as Canal
  Op->>Web: Upload CSV + mapeamento
  Web->>Q: job ingest.import
  Wk->>Wk: valida, normaliza, deduplica, grava records + timeline
  Op->>Web: Cria/ativa campanha
  Web->>Q: job recovery.evaluate
  Wk->>Wk: elegibilidade (policy) → candidatos
  Wk->>LLM: context.build (só texto livre)
  Wk->>Wk: suficiência + estratégia (regras)
  Wk->>LLM: messaging.generate
  Wk->>Wk: claim check + policy.sendGate
  alt Nível 1
    Wk-->>Web: rascunho aguardando aprovação
    Op->>Web: aprova
  end
  Wk->>Ch: envio (idempotente)
  Ch-->>Web: webhook entrega / resposta
  Web->>Q: job conversations.classify
  Wk->>LLM: classifica intenção
  Wk->>Wk: regras: parar cadência / opt-out / handoff
  Wk-->>Web: handoff criado
  Op->>Web: registra desfecho e receita
```

## 4. Processamento assíncrono

- **Fila em Postgres** no MVP (proposta: `pg-boss`). Vantagens: zero infraestrutura extra, enfileiramento na **mesma transação** da escrita de domínio (padrão *transactional outbox* sem broker), retentativas com *backoff*, jobs agendados (cadências) e *singleton keys* para deduplicar. Ver ADR-005.
- **Idempotência em três camadas**: chave única no job; chave única na tabela de efeito (ex.: `outbound_messages.idempotency_key`); máquina de estados que rejeita transições inválidas.
- **Envio em duas fases**: (1) registra `outbound_message` como `queued` com chave idempotente; (2) chama o provedor e grava `sent` + `provider_message_id`. Falhas de rede após o envio são reconciliadas pelo `provider_message_id`/webhook, nunca por reenvio cego.
- **Pausa**: o *send gate* reconsulta o estado de pausa imediatamente antes de chamar o provedor.
- **Rate limiting** por organização e por canal na camada `policy`, não no provedor.
- **Evolução**: se o volume exigir, a porta `jobs` permite trocar `pg-boss` por SQS/Redis/serviço gerenciado e escalar workers horizontalmente sem mudar módulos de domínio.

## 5. Integrações externas

Toda integração é um *adapter* que implementa uma porta do domínio. Detalhes em [`integrations.md`](integrations.md).

## 6. Camada de IA

- Porta `LlmProvider` com adapters por fornecedor; nenhum módulo importa SDK de LLM diretamente.
- Prompts versionados no repositório; cada chamada grava `ai_invocations` (modelo, versão do prompt, hash da entrada, saída, tokens, custo, latência).
- Saídas **estruturadas** e validadas por schema (Zod). Saída inválida → retentativa limitada → fallback determinístico (ex.: abordagem neutra; intenção `unknown` → revisão humana).
- LLM **nunca** decide permissões, limites, horários, estados ou bloqueios.

## 7. Segurança e governança

Resumo; detalhes em [`security.md`](security.md):
- Multi-tenant em banco compartilhado com `organization_id` em toda tabela de negócio + **RLS** + escopo obrigatório na camada de acesso a dados.
- Supabase Auth; autorização por papel no app.
- Auditoria imutável de ações humanas e de agentes.
- Supressão, opt-out, limites, janelas e kill switch aplicados no *send gate* determinístico.

## 8. Estratégia de testes

| Camada | Ferramenta | Foco |
|---|---|---|
| Unidade | Vitest | `policy`, `cadence`, normalização, suficiência — funções puras, cobertura alta |
| Integração | Vitest + Postgres local (Supabase CLI) | Repositórios, **testes de isolamento entre tenants (RLS)**, jobs idempotentes |
| Contrato | Vitest | Adapters de canal/LLM contra fakes e payloads reais gravados |
| Avaliação de IA | Conjunto de casos *golden* | Suficiência correta, zero fatos inventados, classificação de intenção |
| E2E | Playwright | Fluxo do MVP com canal `simulated` |

Detalhes em [`../development/development-guidelines.md`](../development/development-guidelines.md).

## 9. Estratégia de deploy

| Ambiente | web | worker | Banco |
|---|---|---|---|
| local | `next dev` | `tsx watch` | Supabase CLI (Docker) |
| preview (por PR) | Vercel Preview | — (canal `simulated`) | Projeto Supabase de staging ou branch |
| staging | Vercel | Container | Supabase staging |
| production | Vercel | Container | Supabase produção (`sa-east-1` proposto) |

- Migrações SQL versionadas, aplicadas por CI antes do deploy do código que depende delas; migrações **sempre** compatíveis com a versão anterior (*expand/contract*).
- Segredos apenas em variáveis de ambiente dos provedores; nunca no repositório.
- Nenhum deploy ou merge é feito por agentes; ambos dependem de aprovação humana.

## 10. Estrutura de código proposta

```
retorna/
├─ apps/
│  ├─ web/            # Next.js: UI, API, webhooks
│  └─ worker/         # entrypoint do processador de jobs
├─ packages/
│  ├─ core/           # módulos de domínio (sem dependência de Next.js)
│  │  └─ src/{tenancy,audit,ingestion,records,history,context,recovery,
│  │           policy,messaging,cadence,conversations,handoff,analytics,
│  │           ai,integrations,jobs}/
│  └─ db/             # schema, migrações, políticas RLS, seeds
├─ docs/
└─ supabase/          # config do Supabase CLI
```

`pnpm` workspaces, sem Turborepo no início. O domínio em `packages/core` não depende de Next.js, o que permite que o worker e testes o usem diretamente.
