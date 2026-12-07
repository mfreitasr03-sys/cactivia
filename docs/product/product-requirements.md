# Requisitos de produto

> Status: **proposta para aprovação**. Requisitos marcados com **[PENDENTE]** dependem de decisão registrada em [`../open-decisions.md`](../open-decisions.md).
> Convenção: **RF** = requisito funcional · **RNF** = requisito não funcional · **RG** = regra de governança (obrigatória, determinística).

## 1. Domínios funcionais

Os domínios abaixo são **lógicos**. Não implicam microsserviços (ver [ADR-001](../architecture/architecture-decisions.md)).

| # | Domínio | Responsabilidade |
|---|---|---|
| 1 | CRM Integration Layer | Entrada de dados: CSV no MVP; APIs e webhooks de CRM depois |
| 2 | History Intelligence | Reconstrução e interpretação do histórico comercial |
| 3 | Context Engine | Decide a estratégia de abordagem conforme a qualidade do histórico |
| 4 | Recovery Intelligence | Identifica, prioriza e classifica oportunidades de recuperação |
| 5 | Autonomy & Policy Engine | Níveis de autonomia, permissões, limites, aprovações |
| 6 | Engagement Engine | Execução de contatos por canais autorizados (e-mail, WhatsApp) |
| 7 | Cadence Engine | Tentativas, intervalos, respostas, interrupções e encerramento |
| 8 | Conversation Intelligence | Interpretação de respostas, intenção e qualificação |
| 9 | Human Handoff | Encaminhamento de conversas qualificadas ao time comercial |
| 10 | Recovery Analytics | Indicadores operacionais e comerciais |

## 2. Requisitos funcionais

### 2.1 Organização e acesso
- **RF-01** Cadastro de empresa (organização/tenant) e de usuários vinculados a ela.
- **RF-02** Papéis por organização. Proposta inicial: `owner`, `admin`, `operator` (opera campanhas e aprova envios), `sales` (recebe handoffs), `viewer`. **[PENDENTE: confirmar papéis]**
- **RF-03** Um usuário pode pertencer a mais de uma organização (necessário para o modelo *Managed Recovery Operations*, em que a equipe CactivIA opera contas de clientes).

### 2.2 Entrada de dados (CSV no MVP)
- **RF-10** Upload de arquivo CSV de contatos/empresas/oportunidades/atividades.
- **RF-11** Mapeamento de colunas do CSV para o modelo canônico, salvo como perfil reutilizável.
- **RF-12** Validação por linha com relatório de erros (linha, campo, motivo) sem descartar silenciosamente.
- **RF-13** Normalização: e-mail (minúsculas, sintaxe), telefone (E.164), datas, nomes, enumerações (etapa, motivo de perda).
- **RF-14** Deduplicação de contatos dentro da organização com regra determinística e explicável.
- **RF-15** Reimportação idempotente: reenviar o mesmo arquivo não duplica registros.
- **RF-16** Preservar o identificador original de cada registro na fonte (`external_ref`) para futuras integrações.

### 2.3 Histórico e contexto
- **RF-20** Reconstruir uma linha do tempo por contato a partir de todas as fontes disponíveis.
- **RF-21** Classificar o universo do registro (cliente da base × lead não convertido) e a situação de interrupção (ex.: proposta sem resposta, negociação perdida).
- **RF-22** Avaliar suficiência do histórico em três níveis: `sufficient`, `partial`, `insufficient`.
- **RF-23** Produzir um pacote de contexto que separe explicitamente **fatos** (com evidência), **inferências** (com justificativa e confiança) e **desconhecidos**.
- **RF-24** Selecionar estratégia `contextual`, `partial_contextual` ou `neutral`.
- **RF-25** Detalhamento completo em [`../architecture/context-engine.md`](../architecture/context-engine.md).

### 2.4 Elegibilidade e priorização
- **RF-30** Regras de elegibilidade configuráveis por campanha (ex.: universo, tempo desde a última interação, etapa, motivo de perda, produto).
- **RF-31** Exclusão determinística por supressão, opt-out, ausência de canal permitido, contato em cadência ativa ou em negociação ativa no CRM.
- **RF-32** Priorização de elegíveis (score) com explicação dos fatores.

### 2.5 Campanhas, mensagens e autonomia
- **RF-40** Campanha com: universo, objetivo, critérios, nível de autonomia, canais permitidos, cadência, janela de contato, limites e modelos neutros.
- **RF-41** Modelos de mensagem neutra configurados e **aprovados** pela empresa, com variáveis (`{{nome}}`, `{{empresa}}`…).
- **RF-42** Geração de mensagem a partir do pacote de contexto, usando somente fatos e inferências permitidas.
- **RF-43** Verificação da mensagem gerada contra o pacote de contexto antes de qualquer envio (ver *claim check* em `context-engine.md`).
- **RF-44** Nível 1: fila de aprovação com editar / aprovar / rejeitar.
- **RF-45** Níveis 2 e 3: envio automático dentro dos limites; escalonamento para humano nas exceções definidas em [`../architecture/autonomy-engine.md`](../architecture/autonomy-engine.md).
- **RF-46** Pausa imediata por campanha, por canal e por organização inteira (*kill switch*).

### 2.6 Execução e cadência
- **RF-50** Canais do MVP: **WhatsApp Business Platform (principal)** e e-mail. Especificação do WhatsApp em [`whatsapp.md`](../architecture/whatsapp.md).
- **RF-54** WhatsApp: início de conversa somente por template aprovado pela Meta; mensagem livre apenas dentro da janela de atendimento de 24 h aberta pelo contato.
- **RF-55** Seleção de template e preenchimento dos parâmetros permitidos conforme a estratégia do Context Engine (contextual, parcial, neutra), com fallback em cascata.
- **RF-56** Gestão de templates: cadastro, aprovação interna, submissão, categoria, status sincronizado com a Meta, versões imutáveis.
- **RF-57** Controle da janela de atendimento por contato e número remetente.
- **RF-58** Registro de custo, status de entrega/leitura, falhas e qualidade do número e dos templates.
- **RF-51** Cadência com passos, intervalos e condições de parada (resposta, opt-out, bounce, conversão, limite de tentativas).
- **RF-52** Rastreamento de status por mensagem (enfileirada, enviada, entregue, falhou, respondida).
- **RF-53** Nenhuma mensagem é enviada duas vezes para o mesmo passo de cadência.

### 2.7 Respostas, qualificação e handoff
- **RF-60** Receber respostas (webhook do provedor) e vinculá-las ao contato e à cadência.
- **RF-61** Classificar intenção: interesse, pedido de informação, objeção, sem interesse agora, opt-out, fora de contexto/automática, reclamação.
- **RF-62** Opt-out detectado interrompe imediatamente qualquer comunicação naquele canal (e, conforme política, em todos).
- **RF-63** Encaminhar contatos qualificados ao time comercial com resumo do contexto e da conversa.
- **RF-64** Registrar desfecho do handoff (aceito, em negociação, ganho, perdido) e valor de receita.

### 2.8 Analytics
- **RF-70** Dashboard com: elegíveis, contatos realizados, mensagens entregues, respostas, reativados, oportunidades qualificadas, negociações retomadas, vendas recuperadas e receita atribuída.
- **RF-71** Indicadores separados por universo, campanha, canal e estratégia (contextual × neutra).
- **RF-72** Regra de atribuição de receita explícita e configurável. **[PENDENTE: modelo de atribuição]**

## 3. Regras de governança (obrigatórias)

- **RG-01** Nenhum agente pode ignorar supressão, opt-out, permissões de canal, limites, janelas de contato ou pausa.
- **RG-02** Toda decisão de agente é registrada com entradas, versão de prompt/modelo e saída.
- **RG-03** Toda mensagem enviada é rastreável até a decisão e o contexto que a originaram.
- **RG-04** Dados de uma organização nunca são visíveis a outra.
- **RG-05** O agente nunca afirma fatos sem evidência no histórico.
- **RG-06** A distinção entre ambiente real, sandbox e simulação é sempre visível na interface e nos registros.

## 4. Requisitos não funcionais

- **RNF-01** Operação contínua 24/7, com processamento assíncrono e retentativas.
- **RNF-02** Idempotência em importação, envio e processamento de webhooks.
- **RNF-03** Escalar volume e concorrência sem reescrita (ver `overview.md`).
- **RNF-04** Conformidade com a LGPD (ver `security.md`).
- **RNF-05** Independência de fornecedor de CRM, canal e LLM via *adapters*.
- **RNF-06** Observabilidade: logs estruturados, métricas de filas, custo de IA por organização.
- **RNF-07** Interface em português (pt-BR) no MVP. **[PENDENTE: internacionalização]**
