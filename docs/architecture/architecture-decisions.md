# Registro de decisões de arquitetura (ADRs)

Formato curto: contexto → decisão → alternativas → consequências.
Status possíveis: **Proposta** (aguarda aprovação), **Aceita**, **Substituída**.
Todas as decisões abaixo estão como **Proposta** neste primeiro PR.

---

## ADR-001 — Monólito modular
**Status:** Proposta
**Contexto:** O briefing lista dez domínios e pede escalabilidade, mas também proíbe microsserviços prematuros. A equipe é pequena e o produto ainda está sendo validado.
**Decisão:** Um repositório, um modelo de domínio em `packages/core`, dois processos (`web` e `worker`). Fronteiras entre módulos impostas por API pública e regra de lint.
**Alternativas:** Microsserviços (custo operacional alto, transações distribuídas cedo demais); Next.js puro (não comporta processamento contínuo — ver ADR-002).
**Consequências:** Deploy simples, transações locais. Extrair um módulo para serviço próprio no futuro é viável porque as fronteiras já existem.

## ADR-002 — Next.js para web/API + worker Node dedicado
**Status:** Proposta
**Contexto:** Stack sugerida: Next.js + TypeScript na Vercel. Cadências 24/7, importação de CSV grande, chamadas de LLM e retentativas não cabem bem em funções serverless com limite de duração.
**Decisão:** Next.js (App Router, route handlers) para UI, API e webhooks. Processo `worker` separado, mesmo código TypeScript, para todos os jobs.
**Alternativas:** Backend dedicado (NestJS/Fastify) + front separado — mais código de cola sem ganho claro no MVP; tudo em serverless com orquestrador gerenciado — viável, ver ADR-005.
**Consequências:** Um serviço a mais para hospedar (container). Webhooks respondem rápido e só enfileiram.

## ADR-003 — PostgreSQL (Supabase) + Drizzle ORM
**Status:** Proposta · **[PD-18]**
**Contexto:** Dados relacionais, multi-tenant, auditoria, necessidade de RLS e de SQL explícito.
**Decisão:** PostgreSQL gerenciado pelo Supabase. Drizzle como camada de acesso: tipado, próximo do SQL, migrações em SQL legível, compatível com RLS.
**Alternativas:** Prisma (bom DX, mas abstrai mais o SQL e complica RLS/configuração de sessão por transação); SQL puro com Kysely (válido; Drizzle traz schema + migrações juntos).
**Consequências:** Políticas RLS escritas em SQL nas migrações.

## ADR-004 — Multi-tenancy: banco compartilhado, `organization_id` + RLS
**Status:** Proposta
**Contexto:** Isolamento forte entre empresas é obrigatório; volume inicial não justifica banco por cliente.
**Decisão:** Schema compartilhado; toda tabela de negócio tem `organization_id NOT NULL`. Duas barreiras: (1) camada de dados exige `TenantContext` em toda consulta; (2) RLS no Postgres usando `organization_id` da sessão. O worker usa um papel de banco **sem** bypass de RLS e define o tenant por transação.
**Alternativas:** Schema por tenant (migrações N vezes); banco por tenant (custo e operação).
**Consequências:** Testes automáticos de vazamento entre tenants são obrigatórios em CI. Índices começam por `organization_id`.

## ADR-005 — Fila de jobs em Postgres (pg-boss) no MVP
**Status:** Proposta · **[PD-07]**
**Contexto:** Precisa de jobs agendados, retentativa, deduplicação e consistência com escritas de domínio.
**Decisão:** `pg-boss` atrás de uma porta `jobs`. Enfileiramento na mesma transação da escrita de domínio.
**Alternativas:** Redis + BullMQ (mais infraestrutura); SQS (sem transação com o banco); Inngest/Trigger.dev (ótimos para serverless, mas adicionam fornecedor e enfileiramento fora da transação); Supabase Queues/pgmq (promissor; menos recursos de agendamento prontos).
**Consequências:** Throughput suficiente para o MVP e além; se virar gargalo, troca-se o adapter.

## ADR-006 — Supabase Auth + autorização no app
**Status:** Proposta
**Decisão:** Supabase Auth para identidade (e-mail/senha, magic link; SSO futuro). Papéis e vínculos em `memberships`, verificados no servidor. JWT nunca é confiado no cliente para autorização.
**Consequências:** Usuário com várias organizações escolhe a organização ativa; ela vai na sessão do servidor.

## ADR-007 — Camada de IA agnóstica de fornecedor
**Status:** Proposta · **[PD-08]**
**Decisão:** Porta `LlmProvider` (`generateStructured`, `generateText`) com adapters. Prompts versionados como código. Saídas validadas por Zod. Toda chamada registrada em `ai_invocations`. Seleção de modelo por tarefa (classificação barata × geração de qualidade) via configuração.
**Consequências:** Trocar fornecedor = novo adapter + avaliação no conjunto *golden*.

## ADR-008 — Separação entre decisões determinísticas e assistidas por IA
**Status:** Proposta
**Contexto:** Exigência explícita do briefing.
**Decisão:**

| Determinístico (código, testado) | Assistido por IA (validado) |
|---|---|
| Elegibilidade, supressão, opt-out, consentimento | Extrair fatos de texto livre (notas, e-mails) |
| Limites por canal/organização, janela de contato | Inferir motivo/estágio quando não estruturado |
| Nível de autonomia e exigência de aprovação | Gerar mensagem |
| Máquina de estados da cadência | Classificar intenção da resposta |
| Kill switch, deduplicação, idempotência | Priorização (sinal auxiliar) |
| Nível de suficiência do histórico (rubrica) | Resumo para handoff |

A IA **propõe**; o código **decide** se a proposta pode virar ação.

## ADR-009 — Modelo canônico independente de CRM
**Status:** Proposta
**Decisão:** Entidades canônicas próprias (`contacts`, `companies`, `deals`, `timeline_events`…) + tabela `external_refs (source, external_id → entidade)`. Payload original preservado em `raw` (JSONB) para reprocessamento.
**Consequências:** CSV e futuros conectores alimentam o mesmo modelo; o Context Engine nunca vê formato de fornecedor.

## ADR-010 — Fatos, inferências e desconhecidos como dados de primeira classe
**Status:** Proposta
**Decisão:** O `ContextPackage` tem listas separadas; cada fato aponta para `timeline_event_id`s; cada inferência tem justificativa, evidências e confiança; desconhecidos são explícitos. A geração de mensagem só pode usar fatos e inferências marcadas como utilizáveis. Detalhes em `context-engine.md`.

## ADR-011 — Envio idempotente e em duas fases
**Status:** Proposta
**Decisão:** `outbound_messages.idempotency_key` único = `cadence_step_execution_id` (ou id da aprovação). Estado registrado antes da chamada ao provedor; reconciliação por webhook/consulta, nunca reenvio cego.

## ADR-012 — Modos `live`, `sandbox` e `simulated` explícitos
**Status:** Proposta
**Decisão:** Cada configuração de canal tem modo. Adapter `simulated` implementa a mesma porta sem chamadas externas e gera eventos marcados. Métricas filtram por modo.

## ADR-013 — UI com Tailwind CSS + shadcn/ui
**Status:** Proposta
**Decisão:** Adotar a sugestão do briefing: componentes copiados para o repositório (sem dependência de biblioteca fechada), acessíveis (Radix), rápidos de compor para telas operacionais.

## ADR-014 — Região de dados
**Status:** Proposta · **[PD-09]**
**Decisão:** Supabase em `sa-east-1` (São Paulo). LLMs podem processar fora do Brasil — tratado em PD-08/PD-15.

## ADR-015 — WhatsApp Business Platform como canal de primeira classe no MVP
**Status:** Proposta · substitui a posição anterior de "WhatsApp condicionado/fora do caminho crítico"
**Contexto:** O WhatsApp é canal fundamental para o público do RETORNA (clientes da própria base e leads com relacionamento prévio). A plataforma exige templates aprovados para iniciar conversa e permite mensagem livre só dentro da janela de atendimento de 24 h.
**Decisão:** WhatsApp entra no caminho crítico do MVP. A inteligência contextual atua na **seleção do template** e no **preenchimento dos parâmetros permitidos**; dentro da janela, o agente conduz a conversa livremente, sempre sob o send gate. Templates, categorias, status e versões são entidades gerenciadas. Janela de atendimento controlada por contato. Custos, entregas, falhas e qualidade registrados. Adapter primário Meta Cloud API, com porta que admite BSPs. Detalhes em [`whatsapp.md`](whatsapp.md).
**Alternativas:** manter e-mail como único canal real do MVP (rejeitado: canal principal do público ficaria fora); depender de um BSP específico (rejeitado: custo e dependência).
**Consequências:** aprovações da Meta passam a ser **dependência externa do caminho crítico**: conectar WABA de cliente exige Business Verification, App Review com Advanced Access e access verification como Tech Provider (validado na documentação oficial, dez/2026 — `whatsapp.md` §8). Desenvolvimento segue com número de teste; contingência via BSP oficial, condicionada à validação do adapter. A janela de 24 h serve apenas para responder: cadências e campanhas sempre usam template, e mensagem livre exige vínculo com mensagem recebida da mesma conversa. E-mail permanece no MVP como segundo canal.
