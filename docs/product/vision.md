# Visão do produto — CactivIA

> Status: **proposta para aprovação** · Fonte: briefing "RETORNA — Prompt 01"

## O que é

A CactivIA é uma plataforma B2B SaaS de **reativação de receita** (*Revenue Reactivation Platform*), oferecida no modelo **SaaS + Managed Recovery Operations**.

Ele identifica oportunidades comerciais esquecidas ou interrompidas na base de uma empresa, reconstrói o histórico de relacionamento de cada registro, entende em que ponto a negociação parou e usa agentes de IA para retomar a conversa, identificar interesse, qualificar a oportunidade e entregá-la ao time comercial.

## O que não é

- **Não é um CRM.** Não substitui Salesforce, HubSpot, RD Station ou similares.
- **Não é um disparador de mensagens em massa.** Não basta filtrar "sem atividade há X dias" e enviar.
- **Não é um gerador de mensagens criativas.** O agente nunca inventa fatos, motivos de perda ou acontecimentos comerciais.

A CactivIA opera **sobre** os dados dos CRMs existentes, como uma camada especializada de inteligência e execução de recuperação comercial.

## Proposta central

Transformar clientes e leads esquecidos em novas oportunidades comerciais, por meio de uma operação de reativação inteligente, contínua e automatizada — funcionando 24h por dia, mas sempre respeitando permissões, horários e políticas de cada canal.

## Dois universos de registros

| Universo | Quem são | Objetivos típicos |
|---|---|---|
| **Clientes da base** | Já compraram, contrataram ou mantiveram relação comercial | Recompra, renovação, novos produtos, recuperação de inativos, retomada de relacionamento |
| **Leads não convertidos** | Mostraram interesse e não concluíram a compra | Retomar lead sem contato, contato sem avanço, negociação sem proposta, proposta sem resposta, proposta recusada, negociação perdida, contato que parou de responder |

Os dois universos têm **estratégias, critérios e indicadores próprios**, mas compartilham a mesma infraestrutura de inteligência e execução.

## Diferencial: inteligência de histórico

O núcleo do produto é compreender o histórico comercial de cada registro — cadastro, empresa, atividades, ligações, e-mails, mensagens, reuniões, propostas, produtos de interesse, oportunidades, etapas do funil, motivos de perda, observações de vendedores, última interação e resultado de contatos anteriores — e, a partir disso:

1. reconstruir a linha do tempo comercial;
2. interpretar em que estágio a negociação foi interrompida;
3. separar **fatos registrados**, **inferências** e **informações desconhecidas**;
4. escolher como retomar a conversa.

### Fallback de abordagem neutra (regra obrigatória)

O produto precisa funcionar com CRMs incompletos ou desorganizados:

| Qualidade do histórico | Abordagem |
|---|---|
| Suficiente | Mensagem contextualizada com base nos acontecimentos registrados |
| Parcial | Usa **apenas** informações confirmadas, sem pressuposições |
| Insuficiente | Mensagem **neutra**, modelo configurado e aprovado pela empresa cliente |

Falta de histórico **não impede** a recuperação de um contato elegível — mas **também não autoriza** a comunicação. Elegibilidade e permissões continuam obrigatórias em todos os casos.

## Autonomia configurável

Três níveis, configuráveis **por campanha ou segmento**:

1. **Assistido** — o agente prepara; um humano aprova cada envio.
2. **Autônomo controlado** (padrão recomendado) — o agente executa dentro de critérios, objetivos, limites e políticas configurados.
3. **Autonomia ampliada** — o agente administra continuamente a operação, adaptando abordagens, canais permitidos e cadências — sempre com limites obrigatórios, auditoria, supervisão, tratamento de exceções e pausa imediata.

## Princípios de produto

1. **Contexto antes de volume.** Uma mensagem certa vale mais que dez genéricas.
2. **Nunca inventar.** Toda afirmação sobre o histórico precisa ter evidência registrada.
3. **Regras duras são determinísticas.** Permissões, limites, horários e bloqueios não são decididos por LLM.
4. **Tudo auditável.** Cada decisão de agente e cada mensagem deixam rastro.
5. **Agnóstico de fornecedor.** Nem a inteligência nem o produto dependem de um CRM, canal ou provedor de IA específico.
6. **Valor medido em receita.** O indicador final é receita recuperada e atribuída, não mensagens enviadas.
