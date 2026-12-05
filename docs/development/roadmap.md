# Roadmap de implementação

> Status: **proposta para aprovação**. Cada etapa = um ou poucos PRs pequenos e verificáveis. Nenhuma etapa começa antes da aprovação desta arquitetura.
> Ordem definida por dependências. Decisões pendentes referenciadas como **PD-xx** ([`../open-decisions.md`](../open-decisions.md)).

## Visão geral

```mermaid
flowchart LR
  E0[0 Fundação] --> E1[1 Tenancy/Auth/Auditoria]
  E1 --> E2[2 Importação CSV]
  E2 --> E3[3 Timeline canônica]
  E1 --> E4[4 Elegibilidade e Policy]
  E3 --> E5[5 IA + Context Engine]
  E4 --> E6[6 Campanhas e Autonomia]
  E5 --> E7[7 Geração + Claim check + Aprovação]
  E6 --> E7
  E7 --> E8[8 Cadência + Envio simulado]
  E8 --> E9[9 WhatsApp Business Platform]
  E9 --> E10[10 Conversas + Handoff]
  E10 --> E11[11 Resultados + Dashboard]
  E9 --> E12[12 E-mail]
  E11 --> E13[13 Hardening + Demo E2E]
```

O caminho crítico do MVP é 0 → 1 → 2 → 3 → 5 → 7 → 8 → 9 (WhatsApp) → 10 → 11 → 13. E-mail (12) faz parte do MVP, reaproveita a infraestrutura da Etapa 9 e pode correr em paralelo à 10/11.

**Ação externa imediata (Etapa 0):** criar conta Meta de teste e iniciar a verificação do negócio (PD-21), porque a aprovação da Meta está no caminho crítico.

---

### Etapa 0 — Fundação do repositório
- **Objetivo:** base técnica para todo o resto, sem funcionalidade de produto.
- **Entregáveis:** conta Meta de desenvolvedor e app do RETORNA com número de teste (PD-21); **início da Business Verification do RETORNA na Meta** (PD-22); monorepo `pnpm` (`apps/web`, `apps/worker`, `packages/core`, `packages/db`); TypeScript estrito; ESLint com regra de fronteiras entre módulos; Prettier; Vitest; Supabase CLI local; Drizzle configurado; `pg-boss` com job de exemplo; CI (lint, typecheck, testes); `.env.example`.
- **Dependências:** aprovação deste PR; PD-09, PD-18.
- **Critérios de aceite:** `pnpm install && pnpm test` passa do zero; CI verde; worker processa um job de exemplo localmente; importação proibida entre módulos falha no lint.
- **Riscos:** excesso de configuração inicial — limitar ao necessário.

### Etapa 1 — Tenancy, autenticação e auditoria
- **Objetivo:** organizações isoladas e usuários autenticados.
- **Entregáveis:** tabelas `organizations`, `memberships`, `audit_log`; RLS; login (Supabase Auth); criar organização; convidar membro; troca de organização ativa; helper de `TenantContext`.
- **Dependências:** Etapa 0; PD-10.
- **Critérios de aceite:** testes automatizados provam que usuário da org A não acessa dados da org B em nenhuma tabela; toda ação de criação/convite gera `audit_log`.
- **Riscos:** RLS mal configurada passa despercebida → mitigado por testes de isolamento obrigatórios.

### Etapa 2 — Importação CSV
- **Objetivo:** levar uma base real para o modelo canônico.
- **Entregáveis:** upload; mapeamento de colunas com perfil salvo; staging em `import_rows`; validação e normalização (e-mail, telefone E.164, datas, encoding); deduplicação; `external_refs`; relatório de importação.
- **Dependências:** Etapa 1; PD-17.
- **Critérios de aceite:** CSV de 50 mil linhas importa sem estourar memória; reimportar o mesmo arquivo não cria duplicatas; linhas inválidas aparecem com motivo; arquivo em Latin-1 com `;` é lido corretamente.
- **Riscos:** variedade de formatos dos CSVs dos clientes.

### Etapa 3 — Linha do tempo canônica
- **Objetivo:** histórico comercial consultável por contato.
- **Entregáveis:** `deals`, `products`, `timeline_events`; geração de eventos a partir das colunas importadas; tela de contato com linha do tempo.
- **Dependências:** Etapa 2.
- **Critérios de aceite:** para um conjunto de CSVs de teste, a linha do tempo de cada contato bate com o esperado (testes de fixture); cada evento mostra fonte e linha de origem.
- **Riscos:** ambiguidades de data/fuso nas exportações.

### Etapa 4 — Elegibilidade, supressão e base do Policy Engine
- **Objetivo:** decidir, de forma determinística, quem pode ser abordado.
- **Entregáveis:** `suppression_entries`, `communication_permissions` com evidências e atestado por importação; avaliador de elegibilidade; send gate (regras 1–10) com `now` injetável; kill switch por organização.
- **Dependências:** Etapa 1 (e 3 para regras sobre histórico); PD-12.
- **Critérios de aceite:** cobertura ≥ 95% no módulo `policy`; cada regra do send gate tem teste de caso positivo e negativo; contato suprimido nunca aparece como elegível; contato sem permissão vigente para canal + finalidade é bloqueado mesmo com histórico comercial.
- **Riscos:** regras de consentimento dependem de PD-01.

### Etapa 5 — Camada de IA e Context Engine v1
- **Objetivo:** gerar `ContextPackage` confiável.
- **Entregáveis:** porta `LlmProvider` + 1 adapter + `FakeLlm`; registro em `ai_invocations`; pipeline do Context Engine; rubrica de suficiência; `context_snapshots`; conjunto *golden* (≥ 30 casos) com avaliação em CI.
- **Dependências:** Etapa 3; PD-08, PD-15.
- **Critérios de aceite:** zero fatos sem evidência no conjunto *golden*; acerto de suficiência ≥ 90% no conjunto; com LLM indisponível, o engine retorna resultado (estrutural/neutro) sem erro.
- **Riscos:** custo/latência de LLM; qualidade de notas livres; calibração da rubrica.

### Etapa 6 — Campanhas, modelos neutros e autonomia
- **Objetivo:** configurar a operação de recuperação.
- **Entregáveis:** CRUD de campanhas (universo, objetivo, critérios, nível de autonomia, canais, janela, limites); modelos neutros com fluxo de aprovação; metadados de templates (estratégia compatível, universo, tipo de interrupção, tipos semânticos dos parâmetros); geração de `recovery_candidates` com priorização explicada.
- **Dependências:** Etapas 4 e 5; PD-14.
- **Critérios de aceite:** campanha não pode ser ativada sem modelo neutro aprovado para cada canal permitido (no WhatsApp, template neutro `approved` na Meta); mudança de autonomia gera auditoria.
- **Riscos:** telas de configuração complexas demais — começar com o mínimo.

### Etapa 7 — Geração de mensagem, claim check e fila de aprovação
- **Objetivo:** mensagens seguras prontas para envio.
- **Entregáveis:** geração por estratégia; *claim check* determinístico + verificador LLM; rebaixamento para neutra; tela de aprovação (Nível 1) mostrando contexto, fatos usados e resultado da verificação.
- **Dependências:** Etapas 5 e 6.
- **Critérios de aceite:** mensagens com data/valor/produto fora dos fatos são reprovadas em teste; aprovar/editar/rejeitar gera auditoria.
- **Riscos:** falsos positivos do verificador tornando tudo neutro.

### Etapa 8 — Cadence Engine e envio idempotente (canal simulado)
- **Objetivo:** execução contínua de ponta a ponta sem depender de provedores.
- **Entregáveis:** `cadences`, `cadence_enrollments`, `step_executions`; máquina de estados; agendamento via fila; `outbound_messages` com chave idempotente; adapter `simulated`; deploy do worker em staging.
- **Dependências:** Etapa 7; PD-07.
- **Critérios de aceite:** reprocessar o mesmo job não gera segundo envio; matar o worker no meio de um lote e reiniciar não duplica nem perde envios; pausa interrompe novos envios em < 5 s; janela de contato e limites respeitados em testes com relógio simulado.
- **Riscos:** concorrência entre workers; fuso horário.

### Etapa 9 — WhatsApp Business Platform (canal principal)

Dividida em três marcos por causa da dependência da Meta:
- **9a — Sandbox:** tudo abaixo funcionando com o número de teste (até 5 destinatários). Sem aprovações externas.
- **9b — App Review:** submissão com vídeos gravados na 9a; Advanced Access para `whatsapp_business_messaging` e `whatsapp_business_management`; access verification como Tech Provider. Requer Business Verification concluída.
- **9c — Conta do cliente:** conexão assistida da WABA do cliente piloto. Só após 9b (ou contingência via BSP oficial, condicionada à validação do adapter — `whatsapp.md` §8.2).

- **Objetivo:** primeiro canal real, com inteligência contextual aplicada a templates.
- **Entregáveis:** adapter Meta Cloud API ([`whatsapp.md`](../architecture/whatsapp.md)); conexão assistida da conta do cliente (PD-20); horários de campanha, atendimento automatizado e equipe (PD-19); verificação de permissões por canal e finalidade; gestão de templates (cadastro, aprovação interna, submissão, categoria, status sincronizado, versões); seleção de template e preenchimento de parâmetros pela estratégia; controle da janela de 24 h por contato; mensagem livre do agente dentro da janela; webhooks de mensagens, status, cobrança, templates e qualidade com assinatura; supressão automática; registro de custos.
- **Dependências:** Etapa 8; PD-05, PD-21 (9a); PD-22 (9b, 9c); PD-01 para envios `live` a contatos reais.
- **Critérios de aceite:** os de [`whatsapp.md`](../architecture/whatsapp.md) §9 — em especial: mensagem livre fora da janela bloqueada; estratégia altera template e parâmetros; template pausado/rejeitado sai da seleção; webhook duplicado não duplica nada; custo/entrega/falha visíveis por campanha.
- **Critério adicional (9c):** nenhuma chamada a WABA de cliente sem Advanced Access aprovado (verificado na configuração do canal).
- **Riscos:** prazos de Business Verification e App Review, possível reprovação (mitigação: contingência via BSP oficial, condicionada à validação do adapter); recategorização de templates para marketing; queda de qualidade do número; custo por mensagem.

### Etapa 10 — Conversation Intelligence e Human Handoff
- **Objetivo:** transformar respostas em oportunidades para o time comercial.
- **Entregáveis:** classificação de intenção (LLM, saída validada); tabela de ações determinísticas; opt-out automático; fila de handoff com resumo; notificação ao responsável; registro de desfecho.
- **Dependências:** Etapa 9 (Etapa 12 para respostas de e-mail).
- **Critérios de aceite:** conjunto de respostas rotuladas com acerto ≥ 85% nas intenções principais; 100% dos opt-outs do conjunto geram supressão; resposta "interessado" cria handoff e para a cadência.
- **Riscos:** respostas ambíguas; respostas automáticas confundidas com interesse.

### Etapa 11 — Resultados e dashboard
- **Objetivo:** medir recuperação e receita.
- **Entregáveis:** `outcomes`; registro manual de venda/receita; dashboard com os indicadores do RF-70, por universo, campanha, canal e estratégia; separação por modo (`live`/`sandbox`/`simulated`).
- **Dependências:** Etapa 10; PD-11.
- **Critérios de aceite:** números do dashboard batem com consultas SQL de referência em base de teste; dados `simulated` não aparecem em métricas reais.
- **Riscos:** definição de atribuição contestada pelo cliente.

### Etapa 12 — E-mail (segundo canal do MVP)
- **Objetivo:** segundo canal real reaproveitando a infraestrutura da Etapa 9.
- **Entregáveis:** adapter do provedor; webhooks de entrega/bounce/reclamação/resposta com assinatura; supressão automática; descadastro em toda mensagem; vinculação de respostas à conversa.
- **Dependências:** Etapa 9; PD-02, PD-03, PD-04.
- **Critérios de aceite:** em `sandbox`, enviar, receber webhook de entrega e resposta, ver status atualizado; webhook repetido não duplica; bounce gera supressão.
- **Riscos:** reputação de domínio; configuração DNS do cliente.

### Etapa 13 — Endurecimento e demonstração E2E
- **Objetivo:** MVP demonstrável com segurança.
- **Entregáveis:** teste E2E (Playwright) do fluxo completo; revisão de segurança; retenção e expurgo; backups testados; documentação de operação; dados de demonstração.
- **Dependências:** Etapas 1–12; PD-13.
- **Critérios de aceite:** critério de sucesso de [`../product/mvp-scope.md`](../product/mvp-scope.md) cumprido em staging; E2E verde em CI.
- **Riscos:** acúmulo de pendências jurídicas impedindo uso `live`.

## Riscos técnicos e dependências externas (consolidado)

| Risco | Impacto | Mitigação |
|---|---|---|
| Base legal LGPD indefinida | Bloqueia envios reais | PD-01 tratado em paralelo desde já |
| WhatsApp no caminho crítico depende da Meta (Business Verification, App Review, Advanced Access, access verification, templates) | Atraso do piloto com cliente real | Business Verification na Etapa 0; 9a com número de teste não depende de aprovação; App Review logo após 9a; contingência via BSP oficial, condicionada à validação do adapter |
| Templates recategorizados ou pausados por qualidade | Queda de alcance e aumento de custo | Status sincronizado, fallback em cascata, controle de volume por qualidade |
| Alucinação do LLM sobre histórico | Dano à marca do cliente | Fatos com evidência, claim check, fallback neutro, *golden set* em CI |
| Qualidade dos CSVs dos clientes | Contexto pobre | Fallback neutro; relatório de qualidade da base |
| Vazamento entre tenants | Crítico | RLS + escopo na aplicação + testes de isolamento |
| Duplicidade de envios | Dano à reputação | Idempotência em três camadas; testes de falha |
| Reputação de e-mail | Entregabilidade | Limites, aquecimento, supressão automática |
| Custo de LLM por organização | Margem | Modelos por tarefa, cache, registro de custo |
| Limites da Vercel para webhooks | Perda de eventos | Webhook só valida e enfileira |
