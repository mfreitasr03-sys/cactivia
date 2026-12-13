# Roadmap de implementação

> Estado conferido contra a `main` (Etapas 0–2 entregues; demonstração em staging no ar). Cada etapa = um ou poucos PRs pequenos e verificáveis.
> Ordem definida por dependências. Decisões pendentes referenciadas como **PD-xx** ([`../open-decisions.md`](../open-decisions.md)).

## Estado por etapa

| Etapa | Estado |
|---|---|
| 0 — Fundação | ✅ Concluída (a conta Meta/PD-21 e a Business Verification/PD-22, listadas nos entregáveis, **não** foram feitas e seguem abertas) |
| 1 — Tenancy/Auth/Auditoria | ✅ Concluída |
| 2 — Núcleo Operacional | ✅ Concluída no escopo sem envio (2.2–2.9 + telas F1–F3); PR 2.10 (extração por LLM) pendente de PD-08/PD-15. Demonstrável no staging de demonstração ([ambientes](environments.md)) |
| 3 — Campanhas e autonomia | ⬜ Não iniciada |
| 4 — Geração + claim check + aprovação | ⬜ Não iniciada |
| 5 — Cadência + send gate + envio simulado | ⬜ Não iniciada (depende de PD-07 para o worker de produção) |
| 6 — WhatsApp Business Platform | ⬜ Não iniciada (PD-21/PD-22 abertas; sem código de abordagem) |
| 7 — Conversas + handoff | ⬜ Não iniciada |
| 8 — Resultados + dashboard | ⬜ Não iniciada |
| 9 — E-mail | ⬜ Não iniciada |
| 10 — Hardening + demo E2E | ⬜ Não iniciada (a demonstração atual é a da Etapa 2 em staging, não o E2E do MVP) |

Integração com CRMs também não existe ainda: a entrada de dados é CSV. Produção não está provisionada (PD-07/PD-09); o ambiente no ar é o staging de demonstração, com dados sintéticos.

## Visão geral

```mermaid
flowchart LR
  E0[0 Fundação] --> E1[1 Tenancy/Auth/Auditoria]
  E1 --> E2[2 Núcleo Operacional<br/>importação · canônico · permissões · contexto · prioridade]
  E2 --> E3[3 Campanhas e Autonomia]
  E3 --> E4[4 Geração + Claim check + Aprovação]
  E4 --> E5[5 Cadência + Send gate + Envio simulado]
  E5 --> E6[6 WhatsApp Business Platform]
  E6 --> E7[7 Conversas + Handoff]
  E7 --> E8[8 Resultados + Dashboard]
  E6 --> E9[9 E-mail]
  E8 --> E10[10 Hardening + Demo E2E]
```

> **Renumeração (Etapa 2, D1):** antigas 2–5 → 2; 6 → 3; 7 → 4; 8 → 5; 9 → 6; 10 → 7; 11 → 8; 12 → 9; 13 → 10.

O caminho crítico do MVP é 0 → 1 → 2 → 3 → 4 → 5 → 6 (WhatsApp) → 7 → 8 → 10. E-mail (9) faz parte do MVP, reaproveita a infraestrutura da Etapa 6 e pode correr em paralelo à 7/8.

**Pendência externa no caminho crítico:** conta Meta de desenvolvedor/app (PD-21) e Business Verification (PD-22) ainda não iniciadas; a aprovação da Meta segue no caminho crítico da Etapa 6.

---

### Etapa 0 — Fundação do repositório
- **Estado:** ✅ concluída, exceto PD-21/PD-22 (Meta), que seguem abertas.
- **Objetivo:** base técnica para todo o resto, sem funcionalidade de produto.
- **Entregáveis:** conta Meta de desenvolvedor e app da CactivIA com número de teste (PD-21); **início da Business Verification da CactivIA na Meta** (PD-22); monorepo `pnpm` (`apps/web`, `apps/worker`, `packages/core`, `packages/db`); TypeScript estrito; ESLint com regra de fronteiras entre módulos; Prettier; Vitest; Supabase CLI local; Drizzle configurado; `pg-boss` com job de exemplo; CI (lint, typecheck, testes); `.env.example`.
- **Dependências:** aprovação deste PR; PD-09, PD-18.
- **Critérios de aceite:** `pnpm install && pnpm test` passa do zero; CI verde; worker processa um job de exemplo localmente; importação proibida entre módulos falha no lint.
- **Riscos:** excesso de configuração inicial — limitar ao necessário.

### Etapa 1 — Tenancy, autenticação e auditoria
- **Estado:** ✅ concluída.
- **Objetivo:** organizações isoladas e usuários autenticados.
- **Entregáveis:** tabelas `organizations`, `memberships`, `audit_log`; RLS; login (Supabase Auth); criar organização; convidar membro; troca de organização ativa; helper de `TenantContext`.
- **Dependências:** Etapa 0; PD-10.
- **Critérios de aceite:** testes automatizados provam que usuário da org A não acessa dados da org B em nenhuma tabela; toda ação de criação/convite gera `audit_log`.
- **Riscos:** RLS mal configurada passa despercebida → mitigado por testes de isolamento obrigatórios.

### Etapa 2 — Núcleo Operacional (aprovada com ajustes; especificação em [`etapa-2.md`](etapa-2.md))
- **Estado:** ✅ concluída no escopo sem envio (2.2–2.9, telas F1–F3, declaração `demo-v1` restrita a staging); 2.10 pendente de PD-08/PD-15.
- **Objetivo:** primeiro fluxo operacional completo, sem envio: importação CSV → modelo canônico com origem preservada → permissões com evidência → linha do tempo → Context Engine v1 → elegibilidade determinística → lista de reativação priorizada.
- **Reúne:** antigas etapas 2 (importação), 3 (linha do tempo), 4 (elegibilidade e supressão; o send gate completo, janelas e limites vão para a Etapa 5), 5 (Context Engine; LLM real no PR 2.10) e a priorização da antiga 6.
- **PRs:** 2.1 docs · 2.2 esquema canônico · 2.3 esquema de política · 2.4 leitura e normalização · 2.5 pipeline de importação · 2.6 telas de importação · 2.7 elegibilidade, contato e exclusão · 2.8 Context Engine v1 · 2.9 lista de reativação · 2.10 extração por LLM (após PD-08/PD-15).
- **Dependências:** Etapa 1; decisões D1–D13 ([`etapa-2.md`](etapa-2.md) §5). PD-01 não bloqueia (sem envio).
- **Critérios de aceite:** os de cada PR em [`etapa-2.md`](etapa-2.md) §6 — em especial: reimportação e queda do worker não duplicam; dado mais recente não é sobrescrito; zero fatos sem evidência; suprimido ou sem permissão nunca elegível; dados sensíveis fora de inferências e da prioridade.
- **Riscos:** variedade dos CSVs; ambiguidades de data/fuso; calibração da rubrica e da prioridade.

### Etapa 3 — Campanhas, modelos neutros e autonomia
- **Estado:** ⬜ não iniciada.
- **Objetivo:** configurar a operação de recuperação.
- **Entregáveis:** CRUD de campanhas (universo, objetivo, critérios, nível de autonomia, canais, janela, limites); modelos neutros com fluxo de aprovação; metadados de templates (estratégia compatível, universo, tipo de interrupção, tipos semânticos dos parâmetros); ativação da lista de reativação criada na Etapa 2 (candidatos e priorização já existem).
- **Dependências:** Etapa 2; PD-14.
- **Critérios de aceite:** campanha não pode ser ativada sem modelo neutro aprovado para cada canal permitido (no WhatsApp, template neutro `approved` na Meta); mudança de autonomia gera auditoria.
- **Riscos:** telas de configuração complexas demais — começar com o mínimo.

### Etapa 4 — Geração de mensagem, claim check e fila de aprovação
- **Estado:** ⬜ não iniciada.
- **Objetivo:** mensagens seguras prontas para envio.
- **Entregáveis:** geração por estratégia; *claim check* determinístico + verificador LLM; rebaixamento para neutra; tela de aprovação (Nível 1) mostrando contexto, fatos usados e resultado da verificação.
- **Dependências:** Etapas 2 e 3.
- **Critérios de aceite:** mensagens com data/valor/produto fora dos fatos são reprovadas em teste; aprovar/editar/rejeitar gera auditoria.
- **Riscos:** falsos positivos do verificador tornando tudo neutro.

### Etapa 5 — Cadence Engine e envio idempotente (canal simulado)
- **Estado:** ⬜ não iniciada.
- **Objetivo:** execução contínua de ponta a ponta sem depender de provedores.
- **Entregáveis:** `cadences`, `cadence_enrollments`, `step_executions`; máquina de estados; agendamento via fila; `outbound_messages` com chave idempotente; send gate completo (regras de `autonomy-engine.md`, janela, limites, kill switch) com `now` injetável; adapter `simulated`; deploy do worker em staging.
- **Dependências:** Etapa 4; PD-07.
- **Critérios de aceite:** reprocessar o mesmo job não gera segundo envio; matar o worker no meio de um lote e reiniciar não duplica nem perde envios; pausa interrompe novos envios em < 5 s; janela de contato e limites respeitados em testes com relógio simulado.
- **Riscos:** concorrência entre workers; fuso horário.

### Etapa 6 — WhatsApp Business Platform (canal principal)
- **Estado:** ⬜ não iniciada; PD-21/PD-22 abertas e nenhum código de abordagem existe.

Dividida em três marcos por causa da dependência da Meta:
- **6a — Sandbox:** tudo abaixo funcionando com o número de teste (até 5 destinatários). Sem aprovações externas.
- **6b — App Review:** submissão com vídeos gravados na 6a; Advanced Access para `whatsapp_business_messaging` e `whatsapp_business_management`; access verification como Tech Provider. Requer Business Verification concluída.
- **6c — Conta do cliente:** conexão assistida da WABA do cliente piloto. Só após 6b (ou contingência via BSP oficial, condicionada à validação do adapter — `whatsapp.md` §8.2).

- **Objetivo:** primeiro canal real, com inteligência contextual aplicada a templates.
- **Entregáveis:** adapter Meta Cloud API ([`whatsapp.md`](../architecture/whatsapp.md)); conexão assistida da conta do cliente (PD-20); horários de campanha, atendimento automatizado e equipe (PD-19); verificação de permissões por canal e finalidade; gestão de templates (cadastro, aprovação interna, submissão, categoria, status sincronizado, versões); seleção de template e preenchimento de parâmetros pela estratégia; controle da janela de 24 h por contato; mensagem livre do agente dentro da janela; webhooks de mensagens, status, cobrança, templates e qualidade com assinatura; supressão automática; registro de custos.
- **Dependências:** Etapa 5; PD-05, PD-21 (6a); PD-22 (6b, 6c); PD-01 para envios `live` a contatos reais.
- **Critérios de aceite:** os de [`whatsapp.md`](../architecture/whatsapp.md) §9 — em especial: mensagem livre fora da janela bloqueada; estratégia altera template e parâmetros; template pausado/rejeitado sai da seleção; webhook duplicado não duplica nada; custo/entrega/falha visíveis por campanha.
- **Critério adicional (6c):** nenhuma chamada a WABA de cliente sem Advanced Access aprovado (verificado na configuração do canal).
- **Riscos:** prazos de Business Verification e App Review, possível reprovação (mitigação: contingência via BSP oficial, condicionada à validação do adapter); recategorização de templates para marketing; queda de qualidade do número; custo por mensagem.

### Etapa 7 — Conversation Intelligence e Human Handoff
- **Estado:** ⬜ não iniciada.
- **Objetivo:** transformar respostas em oportunidades para o time comercial.
- **Entregáveis:** classificação de intenção (LLM, saída validada); tabela de ações determinísticas; opt-out automático; fila de handoff com resumo; notificação ao responsável; registro de desfecho.
- **Dependências:** Etapa 6 (Etapa 9 para respostas de e-mail).
- **Critérios de aceite:** conjunto de respostas rotuladas com acerto ≥ 85% nas intenções principais; 100% dos opt-outs do conjunto geram supressão; resposta "interessado" cria handoff e para a cadência.
- **Riscos:** respostas ambíguas; respostas automáticas confundidas com interesse.

### Etapa 8 — Resultados e dashboard
- **Estado:** ⬜ não iniciada.
- **Objetivo:** medir recuperação e receita.
- **Entregáveis:** `outcomes`; registro manual de venda/receita; dashboard com os indicadores do RF-70, por universo, campanha, canal e estratégia; separação por modo (`live`/`sandbox`/`simulated`).
- **Dependências:** Etapa 7; PD-11.
- **Critérios de aceite:** números do dashboard batem com consultas SQL de referência em base de teste; dados `simulated` não aparecem em métricas reais.
- **Riscos:** definição de atribuição contestada pelo cliente.

### Etapa 9 — E-mail (segundo canal do MVP)
- **Estado:** ⬜ não iniciada.
- **Objetivo:** segundo canal real reaproveitando a infraestrutura da Etapa 6.
- **Entregáveis:** adapter do provedor; webhooks de entrega/bounce/reclamação/resposta com assinatura; supressão automática; descadastro em toda mensagem; vinculação de respostas à conversa.
- **Dependências:** Etapa 6; PD-02, PD-03, PD-04.
- **Critérios de aceite:** em `sandbox`, enviar, receber webhook de entrega e resposta, ver status atualizado; webhook repetido não duplica; bounce gera supressão.
- **Riscos:** reputação de domínio; configuração DNS do cliente.

### Etapa 10 — Endurecimento e demonstração E2E
- **Estado:** ⬜ não iniciada.
- **Objetivo:** MVP demonstrável com segurança.
- **Entregáveis:** teste E2E (Playwright) do fluxo completo; revisão de segurança; retenção e expurgo; backups testados; documentação de operação; dados de demonstração.
- **Dependências:** Etapas 1–9; PD-13.
- **Critérios de aceite:** critério de sucesso de [`../product/mvp-scope.md`](../product/mvp-scope.md) cumprido em staging; E2E verde em CI.
- **Riscos:** acúmulo de pendências jurídicas impedindo uso `live`.

## Riscos técnicos e dependências externas (consolidado)

| Risco | Impacto | Mitigação |
|---|---|---|
| Base legal LGPD indefinida | Bloqueia envios reais | PD-01 tratado em paralelo desde já |
| WhatsApp no caminho crítico depende da Meta (Business Verification, App Review, Advanced Access, access verification, templates) | Atraso do piloto com cliente real | Business Verification na Etapa 0; 6a com número de teste não depende de aprovação; App Review logo após 6a; contingência via BSP oficial, condicionada à validação do adapter |
| Templates recategorizados ou pausados por qualidade | Queda de alcance e aumento de custo | Status sincronizado, fallback em cascata, controle de volume por qualidade |
| Alucinação do LLM sobre histórico | Dano à marca do cliente | Fatos com evidência, claim check, fallback neutro, *golden set* em CI |
| Qualidade dos CSVs dos clientes | Contexto pobre | Fallback neutro; relatório de qualidade da base |
| Vazamento entre tenants | Crítico | RLS + escopo na aplicação + testes de isolamento |
| Duplicidade de envios | Dano à reputação | Idempotência em três camadas; testes de falha |
| Reputação de e-mail | Entregabilidade | Limites, aquecimento, supressão automática |
| Custo de LLM por organização | Margem | Modelos por tarefa, cache, registro de custo |
| Limites da Vercel para webhooks | Perda de eventos | Webhook só valida e enfileira |
