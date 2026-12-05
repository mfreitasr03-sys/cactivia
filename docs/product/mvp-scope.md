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
| Canais | **WhatsApp Business Platform como canal principal** (templates aprovados para iniciar, conversa livre na janela de 24 h, gestão de templates, janela por contato, custos/entregas/qualidade — ver [`whatsapp.md`](../architecture/whatsapp.md)); e-mail como segundo canal; canal **simulado** para demonstração |
| Cadência | Cadência linear com passos, intervalos e condições de parada |
| Respostas | Webhooks de entrada de WhatsApp e e-mail, classificação de intenção, opt-out automático, condução da conversa pelo agente dentro da janela de 24 h |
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

Um operador consegue, numa organização nova:

1. conectar um número WhatsApp (conta de teste ou real) e sincronizar templates aprovados;
2. importar um CSV real anonimizado e configurar uma campanha;
3. ver, por registro, o contexto, a estratégia escolhida e **o template e os parâmetros selecionados em consequência dela**;
4. aprovar (N1) ou deixar o agente enviar (N2) templates para números de teste com opt-in;
5. responder pelo WhatsApp e ver o agente conduzir a conversa livremente dentro da janela de 24 h;
6. ver a intenção classificada, receber o handoff e ver no dashboard resultados, entregas, falhas e custo por campanha;
7. repetir o fluxo por e-mail.

Tudo com ação auditada e **nenhum** envio que viole opt-in, supressão, janela de atendimento, horário, limite ou status de template.
