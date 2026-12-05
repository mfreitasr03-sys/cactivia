# Escopo do MVP

> Status: **proposta para aprovação**

## Objetivo

Demonstrar um **fluxo real de ponta a ponta**, integrado e funcional — não uma coleção de telas desconectadas:

1. Cadastro de empresa
2. Importação de base CSV
3. Validação e normalização
4. Identificação de clientes e leads elegíveis
5. Análise do histórico disponível
6. Reconstrução do contexto
7. Seleção da estratégia (contextual, parcial ou neutra)
8. Geração de mensagem
9. Aprovação ou execução conforme a autonomia configurada
10. Envio por canal disponível e autorizado
11. Recebimento e interpretação de respostas
12. Identificação de interesse
13. Encaminhamento para atendimento humano
14. Registro dos resultados
15. Dashboard de indicadores de recuperação

## Dentro do escopo

| Área | Incluído no MVP |
|---|---|
| Entrada | CSV com mapeamento de colunas, validação, normalização, deduplicação |
| Universos | Clientes da base e leads não convertidos |
| Contexto | Context Engine v1 com três níveis de suficiência e fallback neutro |
| Autonomia | Níveis 1 e 2 completos; Nível 3 apenas com os controles estruturais (limites, auditoria, pausa) — ver abaixo |
| Canais | E-mail real (provedor em modo de teste/sandbox e depois produção); canal **simulado** para demonstração; WhatsApp condicionado |
| Cadência | Cadência linear com passos, intervalos e condições de parada |
| Respostas | Webhook de entrada de e-mail, classificação de intenção, opt-out automático |
| Handoff | Fila de handoff interna com resumo; notificação por e-mail ao responsável |
| Analytics | Dashboard com os indicadores do RF-70, com registro manual de venda/receita |
| Governança | Multi-tenant com RLS, papéis, auditoria, supressão, limites, janela de contato, kill switch, idempotência |

## Fora do escopo do MVP

- Integrações via API/webhook com CRMs (o **modelo de dados** já nasce preparado).
- Escrita de volta (*write-back*) no CRM do cliente.
- Nível 3 com adaptação automática de abordagem/canal/cadência baseada em resultados (otimização). No MVP o Nível 3 pode ser **configurado**, mas a adaptação fica limitada a escolher entre opções pré-aprovadas. **[PENDENTE: confirmar]**
- Canais além de e-mail e WhatsApp (SMS, voz, LinkedIn).
- Cobrança/billing da plataforma.
- Aplicativo mobile.
- Testes A/B automatizados de mensagens.

## Real × sandbox × simulação

Regra do briefing: a disponibilidade de integrações externas **não pode ser presumida**. Toda funcionalidade terá um modo explícito:

| Modo | Significado | Exemplo |
|---|---|---|
| `live` | Envia/recebe de verdade | E-mail de produção com domínio verificado |
| `sandbox` | Provedor real em ambiente de teste | Conta de teste do provedor de e-mail; número de teste do WhatsApp |
| `simulated` | Nenhuma chamada externa; respostas simuladas e marcadas como tal | Demonstração comercial sem credenciais |

O modo aparece na interface, nos registros de mensagem e nos indicadores. Métricas de `simulated` nunca se misturam com métricas reais.

## Critério de sucesso do MVP

Um operador consegue, numa organização nova, importar um CSV real anonimizado, configurar uma campanha, ver o contexto e a estratégia escolhida por registro, aprovar (N1) ou deixar o agente enviar (N2) e-mails reais para endereços de teste, responder a esses e-mails, ver a intenção classificada, receber o handoff e ver os números no dashboard — com toda ação auditada e sem nenhum envio que viole supressão, janela ou limite.
