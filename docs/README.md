# Documentação — CactivIA

Índice da documentação do projeto, agrupado por área. Para a visão geral e como rodar localmente, ver o [README](../README.md).

## Produto

- [Visão](product/vision.md) — visão, universos, diferenciais e princípios do produto.
- [Requisitos do produto](product/product-requirements.md) — requisitos funcionais, não funcionais e regras de governança.
- [Escopo do MVP](product/mvp-scope.md) — o que entra no MVP, o que fica fora e real × sandbox × simulação.

## Arquitetura

- [Visão geral da arquitetura](architecture/overview.md) — arquitetura geral, módulos, fluxos, filas, testes e deploy.
- [Decisões de arquitetura (ADRs)](architecture/architecture-decisions.md) — registro das decisões arquiteturais e suas justificativas.
- [Modelo de dados](architecture/data-model.md) — modelo inicial de entidades.
- [Context Engine](architecture/context-engine.md) — especificação do Context Engine.
- [Autonomy Engine](architecture/autonomy-engine.md) — autonomia, send gate, escalonamento e kill switch.
- [WhatsApp](architecture/whatsapp.md) — canal WhatsApp: templates, janela de 24 h, contexto, custos e qualidade.
- [Integrações](architecture/integrations.md) — CSV, CRMs, e-mail, WhatsApp, LLM e webhooks.
- [Segurança](architecture/security.md) — multi-tenancy, LGPD, auditoria e segurança.

## Desenvolvimento

- [Roadmap](development/roadmap.md) — estado por etapa, critérios de aceite e riscos.
- [Ambientes](development/environments.md) — local, teste (CI), staging de demonstração no ar e produção (não provisionada); papéis de banco e versões.
- [Diretrizes de desenvolvimento](development/development-guidelines.md) — regras de código, testes, banco e PRs.
- [Etapa 2 — Núcleo Operacional](development/etapa-2.md) — especificação da Etapa 2.
- [Etapa 2.7a — Infraestrutura HMAC e serviço de supressão](development/etapa-2-7a.md) — HMAC e supressão de contatos.
- [Etapa 2.7c-1 — Núcleo de exclusão de contato (D12)](development/etapa-2-7c-1.md) — exclusão de contato.
- [Etapa 2.7c-2 — Anti-ressurreição na consolidação](development/etapa-2-7c-2.md) — impedir retorno de contato excluído na consolidação.
- [Etapa 2.7c-3 — Expurgo de arquivos-fonte](development/etapa-2-7c-3.md) — expurgo de arquivos-fonte (W1/S1/G1/A1 + B1/X1).
- [Etapa 2.7c-5 — Exclusão assíncrona](development/etapa-2-7c-5.md) — exclusão assíncrona acima do teto síncrono.
- [Etapa 2.8 — Context Engine v1 determinístico](development/etapa-2-8.md) — primeira versão determinística do Context Engine.
- [Etapa 2.9 — Lista priorizada de reativação](development/etapa-2-9.md) — lista em rascunho com elegibilidade agregada e prioridade explicada.
- [Frontend F1 — Casca + temas](development/frontend-f1-casca-temas.md) — casca da interface e temas.
- [Frontend F2 — Contatos em modelo conversa](development/frontend-f2-leads.md) — tela de contatos/leads em modelo conversa.
- [Frontend F3 — Importações em modelo conversa](development/frontend-f3-importacoes.md) — tela de importações em modelo conversa.
- [Frontend F4 — Playwright celular + computador](development/frontend-f4-playwright.md) — fluxos do produto no computador e no celular emulado, nos dois temas, com cortes declarados.
- [Correções pós-teste da demonstração](development/demo-pos-teste-correcoes.md) — pacote de apresentação/feedback a partir dos testes na demonstração.
- [Resíduos pós-reteste da demo](development/demo-residuos-pos-reteste.md) — fato traduzido, diagnóstico sem repetição e Início por estado.
- [Auditoria completa — Pacote A](development/auditoria-pacote-a.md) — segurança barata, código pequeno, dispositivos e governança.
- [Design mistura v2 — Fatia 1](development/design-mistura-v2-f1.md) — tokens, componentes base e Início.
- [Auditoria de telas — segurança e governança](development/auditoria-telas-seguranca.md) — máscara na API, rate limit de auth, pré-sequestro, sessão revalidada, UUID na borda.
- [Batching da consolidação de importação](development/batching-consolidacao.md) — applyFields, canais, travas e estados finais em lote na mesma transação; benchmark de contagem de queries.
- [Fase WhatsApp — abordagem, cadência e qualificação](development/whatsapp-abordagem.md) — tela de conversa, cadência de 3, sinais de interesse, handoff só com interesse, provedor Z-API substituível e envio desligado por padrão.
- [Diagnóstico + bot + relatórios](development/diagnostico-bot-relatorios.md) — diagnóstico ancorado em evidência, bot seleciona e prepara cadência com aprovação humana, relatórios por data; envio desligado.
- [Auditoria — Pacote C](development/auditoria-pacote-c.md) — MFA TOTP com enrollment e guard liberável, PII fora da fila inbound, segredo do webhook com mínimo de 32 caracteres e cadência por lead.
- [Importação em lista branca e prioridade sem valor/estágio](development/importacao-lista-branca.md) — descarte na fronteira, relatório de colunas ignoradas e `priority@2`.

## Decisões abertas

- [Decisões pendentes](open-decisions.md) — decisões abertas de fato, resolvidas e as que vencem em etapas futuras.
