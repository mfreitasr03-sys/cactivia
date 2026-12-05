# RETORNA

**Revenue Reactivation Platform** — B2B SaaS + Managed Recovery Operations.

O RETORNA analisa históricos de CRM, identifica clientes e leads inativos, reconstrói o contexto de cada relacionamento e utiliza agentes de IA para retomar conversas, recuperar oportunidades comerciais e gerar novas oportunidades de receita.

> O RETORNA **não é um CRM**. Ele opera sobre os dados dos CRMs existentes como uma camada especializada de inteligência e execução de recuperação comercial.

## Status

🟡 **Fase de arquitetura.** Ainda não há código de aplicação. A documentação abaixo é uma **proposta aguardando aprovação**; a implementação começa pela Etapa 0 do [roadmap](docs/development/roadmap.md) após aprovação.

## Como funciona (visão curta)

1. A empresa importa sua base (CSV no MVP; integrações com CRMs depois).
2. O RETORNA normaliza os dados e reconstrói a linha do tempo comercial de cada contato.
3. O **Context Engine** separa fatos, inferências e desconhecidos e escolhe a abordagem: contextual, parcial ou neutra.
4. O **Policy Engine** aplica, de forma determinística, permissões, opt-out, limites, janelas de contato e o nível de autonomia da campanha.
5. Agentes executam cadências pelo WhatsApp Business Platform (canal principal, com templates aprovados e conversa livre na janela de 24 h) e por e-mail, interpretam respostas e encaminham oportunidades qualificadas ao time comercial.
6. O dashboard mede reativações, oportunidades e receita recuperada.

## Tecnologias propostas

| Camada | Escolha | Status |
|---|---|---|
| Linguagem | TypeScript | Proposta |
| Web/API | Next.js (App Router) | Proposta |
| UI | Tailwind CSS + shadcn/ui | Proposta |
| Processamento assíncrono | Worker Node dedicado + fila em Postgres (pg-boss) | Proposta |
| Banco | PostgreSQL (Supabase) + Drizzle | Proposta |
| Autenticação | Supabase Auth | Proposta |
| Hospedagem | Vercel (web) + container (worker) + Supabase | Proposta |
| IA | Camada própria agnóstica de fornecedor | Proposta |

Justificativas em [`docs/architecture/architecture-decisions.md`](docs/architecture/architecture-decisions.md).

## Documentação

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
| [`docs/development/development-guidelines.md`](docs/development/development-guidelines.md) | Regras de código, testes, banco, PRs |
| [`docs/open-decisions.md`](docs/open-decisions.md) | Decisões pendentes de aprovação |

## Primeiros passos

Ainda não há aplicação para executar. Para contribuir com esta fase:

1. Leia `docs/product/vision.md` e `docs/architecture/overview.md`.
2. Revise as decisões em `docs/open-decisions.md`.
3. Proponha mudanças via Pull Request; não faça commits direto na `main`.

As instruções de instalação e execução local serão adicionadas na Etapa 0.
