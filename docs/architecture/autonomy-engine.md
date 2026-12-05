# Autonomy & Policy Engine — especificação

> Status: **proposta para aprovação** · Módulo `policy` · 100% determinístico.

## 1. Propósito

Ser a **única** porta por onde uma ação de comunicação passa antes de acontecer. Nenhum agente, job ou tela envia mensagem sem uma decisão favorável deste módulo.

## 2. Configuração de autonomia

Nível definido **por campanha** (herdando o padrão da organização) e, opcionalmente, sobrescrito por segmento dentro da campanha.

| Capacidade | Nível 1 — Assistido | Nível 2 — Autônomo controlado | Nível 3 — Autonomia ampliada |
|---|---|---|---|
| Identificar e priorizar | Agente | Agente | Agente |
| Gerar mensagem | Agente | Agente | Agente |
| Enviar | **Humano aprova cada envio** | Agente, dentro dos limites | Agente, dentro dos limites |
| Seguir cadência | Cada passo aprovado | Agente | Agente |
| Escolher canal | Fixo na campanha | Fixo na campanha | Entre canais permitidos |
| Ajustar intervalos | Não | Não | Dentro de mín./máx. configurados |
| Escolher abordagem | Não (humano edita) | Estratégia do Context Engine | Estratégia + variações pré-aprovadas |
| Exceções | Humano | Escalonamento obrigatório | Escalonamento obrigatório |
| Auditoria, limites, pausa | Sempre | Sempre | Sempre |

Nível 2 é o padrão recomendado. Nível 3 nunca remove limites obrigatórios; só amplia o espaço de escolha **dentro** deles.

## 3. Send gate — ordem de avaliação

Executado imediatamente antes de criar o `outbound_message` e **de novo** imediatamente antes da chamada ao provedor (estado pode ter mudado entre as duas).

```
1. Organização pausada?                         → BLOCK (org_paused)
2. Campanha pausada?                            → BLOCK (campaign_paused)
3. Canal pausado ou sem configuração?           → BLOCK (channel_unavailable)
4. Destino em supressão (canal ou "all")?       → BLOCK (suppressed)
5. Sem permissão vigente para canal + finalidade
   (`communication_permissions`; não se aplica a
   resposta na janela de 24 h)?                 → BLOCK (no_permission)
6. Valor de destino inválido?                   → BLOCK (invalid_destination)
7. Fora do horário aplicável? (iniciada pela
   empresa → início de campanhas; resposta na
   janela de 24 h → atendimento automatizado,
   que pode ser 24/7)                           → DEFER (próximo horário)
8. Limite horário/diário (org, canal, campanha)
   atingido?                                    → DEFER
9. Já existe mensagem para esta idempotency_key?→ SKIP (duplicate)
10. Contato em outra cadência ativa ou com
   mensagem recente (intervalo mínimo global)?  → BLOCK/DEFER (frequency_cap)
11. Claim check reprovado?                      → BLOCK (claims_failed)
11a. WhatsApp: sem opt-in do canal?             → BLOCK (no_whatsapp_opt_in)
11b. WhatsApp: mensagem iniciada pela empresa
    (cadência/campanha), ou fora da janela, e não
    é template approved/ativo? Mensagem livre sem
    `in_reply_to_inbound_id` da mesma conversa
    (resposta automática/opt-out não contam)?             → BLOCK (template_required)
11c. WhatsApp: categoria do template incompatível
    com o objetivo, ou número com restrição/
    limite de mensagens atingido?               → BLOCK/DEFER (meta_policy)
12. Condição de escalonamento (seção 4)?        → REQUIRE_APPROVAL
13. Nível 1?                                    → REQUIRE_APPROVAL
14. Caso contrário                              → ALLOW
```

Saída: `PolicyDecision { outcome: ALLOW | DEFER | BLOCK | SKIP | REQUIRE_APPROVAL; reasons: string[]; retryAt?: Date; evaluatedAt; policyVersion }`, gravada em `step_executions.policy_decision` e no `audit_log`.

Regras 1–11c **não** podem ser desligadas por configuração de autonomia nem por usuário comum. Alterações de supressão e de limites exigem papel `admin` e ficam auditadas.

## 4. Escalonamento obrigatório (todos os níveis)

- Resposta classificada como reclamação, ameaça legal, pedido de exclusão de dados ou tema sensível.
- Confiança da classificação de intenção abaixo do limiar.
- Fato sensível no contexto (ver `context-engine.md` §6).
- Primeira mensagem de uma campanha nova (amostra de N envios para revisão) **[PENDENTE: confirmar regra]**.
- Falhas repetidas do provedor para o mesmo contato.

## 5. Tratamento de respostas (regras, não LLM)

| Intenção classificada | Ação determinística |
|---|---|
| `opt_out` | Inserir supressão; encerrar todas as inscrições do contato; confirmar descadastro se o canal exigir |
| `interested`, `requested_info` | Parar cadência; criar handoff |
| `not_now` | Parar cadência; agendar reavaliação futura (configurável) |
| `objection` | Parar cadência; handoff ou revisão, conforme campanha |
| `complaint` | Parar cadência; escalonar para humano |
| `auto_reply` / fora do escritório | Não conta como resposta; reprograma o próximo passo |
| `unknown` / baixa confiança | Pausar inscrição; revisão humana |

A classificação vem do LLM; a ação vem desta tabela.

Handoffs respeitam a **disponibilidade da equipe** (`whatsapp.md` §5.1): fora dela, ficam em fila e o contato recebe a mensagem de expectativa configurada pela empresa.

## 6. Kill switch

- Três escopos: organização, campanha, canal. Um clique, efeito imediato.
- Efeito: o send gate passa a bloquear; jobs pendentes continuam existindo, mas não enviam. Retomada é explícita e auditada.
- Teste obrigatório: pausar durante um lote em execução e garantir zero envios após o instante da pausa (tolerância: chamadas já em voo ao provedor).

## 7. Interface

```ts
interface PolicyEngine {
  evaluateSend(input: SendIntent, now: Date): Promise<PolicyDecision>;
  onInboundIntent(input: { conversationId: string; intent: Intent; confidence: number }): Promise<PolicyAction[]>;
  isEligible(input: { campaignId: string; contactId: string }): Promise<EligibilityResult>;
}
```

`now` é injetado para tornar janelas e limites testáveis.
