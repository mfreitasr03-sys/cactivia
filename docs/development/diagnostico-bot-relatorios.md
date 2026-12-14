# Diagnóstico + bot + relatórios

Fatia vertical sobre a lista priorizada (2.9), o Context Engine (2.8) e a
abordagem WhatsApp. Demonstração com dado sintético; **envio desligado**.

## Diagnóstico ancorado

- Follow-ups só nascem de fatos `usableForMessage` do `ContextPackage`,
  cada um com a evidência citada (fato + referências tipadas).
- Sem fato utilizável ou com suficiência baixa, a insuficiência é
  declarada na tela e a mensagem é neutra — nenhum contexto é inventado.
- A mensagem da cadência cita os fatos de onde nasceu (`factIds`);
  mensagem neutra declara que não há fato utilizável para citar.

## Bot com aprovação humana

- O bot seleciona os melhores elegíveis por prioridade (teto 20).
  Quem exige revisão humana fica fora da seleção automática, contado
  no plano.
- Prepara a cadência de 3 mensagens por contato e para em
  `pending_approval`.
- Aprovar exige seleção não vazia (subconjunto do plano) e confirmação
  explícita das mensagens. Aprovação e rejeição são auditadas.
- O payload persistido guarda só ids/metadados — nome, fato e corpo da
  mensagem não são duplicados no plano; a tela reconstrói do estado
  atual e contato excluído vira candidato indisponível, sem resíduo.
- Aprovar revalida elegibilidade no ato (candidato atual, canal,
  revisão humana, abordagem terminal, permissão + supressão) e falha
  fechado: qualquer dúvida recusa a aprovação inteira.
- **Disparo não existe nesta fatia**: mesmo aprovado, o plano retorna
  `sendingEnabled: false` e `dispatchDiagnosisPlan` recusa com
  `sending_disabled`. Ligar envio é decisão separada (conta, número,
  base legal), com elegibilidade revalidada no ato pelo portão existente.

## Relatórios por data

Números reais de `whatsapp_messages`/`whatsapp_approaches` por dia (UTC),
período de até 366 dias, dias sem movimento incluídos com zero e estado
vazio declarado. Definições exibidas na tela:

- **Contato feito**: 1ª mensagem da cadência enviada no dia (UTC),
  por abordagem — definição validada.
- **Resposta**: mensagem recebida no dia.
- **Handoff**: abordagem entregue ao vendedor no dia.
- **Perdida (recusa/opt-out)**: perda declarada — sinal de recusa ou
  opt-out recebido no dia (UTC). **Perdida (silêncio)**: 3ª mensagem
  enviada no dia e cadência esgotada sem resposta. Linhas separadas.
- **Pipeline**: foto do estado interno atual (não é do período):
  selecionado → aprovado (conta a seleção aprovada) → abordado →
  respondeu → qualificado, sem R$ até integrar o CRM.
  Definições validadas por Marlon em 2026-12-14.
- **Opt-out**: pedido de saída registrado no dia.

## Cortes declarados

- Sem edição de mensagem na aprovação (aprova como está ou rejeita).
- Sem agendamento de intervalos da cadência.
- Relatório em UTC; fuso da organização é refinamento futuro.
- Plano guarda só ids; nome/fato/corpo são reconstruídos do estado
  atual na leitura — recalcular a lista pode mudar o que a tela mostra.
