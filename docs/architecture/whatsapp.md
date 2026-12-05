# WhatsApp Business Platform — especificação do canal

> Status: **proposta para aprovação** · Canal de **primeira classe no MVP** (ADR-015).

## 1. Contexto

O público do RETORNA são empresas recontatando **clientes da própria base** e **leads com relacionamento ou interação comercial prévia**. Esse é o contexto central da operação, mas **não** equivale a autorização automática: opt-in no WhatsApp, base legal (PD-01), supressão e políticas da Meta continuam sendo verificados contato a contato.

## 2. Modelo de conversa

Dois tipos de mensagem, com regras distintas:

| | **Iniciada pela empresa** | **Resposta dentro da janela de atendimento** |
|---|---|---|
| Quando | Não há janela aberta (reativação, novo passo de cadência) | O contato enviou mensagem há menos de 24 h |
| Formato | **Somente template aprovado** | Mensagem livre (ou template) |
| Quem compõe | Agente escolhe template + parâmetros | Agente conduz a conversa |
| Horário aplicável | **Horário de início de campanhas** | **Horário de atendimento automatizado** (pode ser 24/7) |
| Permissão | Autorização registrada para o canal e a finalidade (§5 e `security.md` §4.1) | O contato iniciou a interação; opt-out e supressão continuam valendo |
| Custo | Cobrado conforme a categoria do template | Mensagens livres na janela não são cobradas como template; ver tabela de preços versionada |


| Situação | O que pode ser enviado | Quem compõe |
|---|---|---|
| Sem janela aberta (caso típico de reativação) | **Somente template aprovado** pela Meta | Agente escolhe o template e preenche os parâmetros permitidos |
| Janela de atendimento aberta (até 24 h após a última mensagem **do contato**) | Mensagem livre | Agente conduz a conversa, sob o send gate e o *claim check* |
| Janela expirou sem conclusão | Somente template novamente | Cadência decide se e quando |

A janela é controlada **por contato e por número remetente**, a partir do `timestamp` da última mensagem recebida (webhook), nunca do relógio de envio.

## 3. Inteligência contextual dentro dos templates

A restrição de templates **não elimina** a escolha contextual/parcial/neutra; ela muda **onde** a inteligência atua:

1. **Seleção do template.** Cada template aprovado é registrado no RETORNA com metadados: estratégia compatível (`contextual`, `partial_contextual`, `neutral`), universo, tipo de interrupção (ex.: `proposal_no_response`, `inactive_customer`), objetivo e idioma. O agente escolhe entre os templates **aprovados e ativos** compatíveis com o `ContextPackage`.
2. **Preenchimento de parâmetros.** Cada parâmetro tem um **tipo semântico** declarado (ex.: `first_name`, `company_name`, `product_of_interest`, `last_interaction_period`, `proposal_reference`, `free_context_phrase`). O preenchimento:
   - usa apenas **fatos** do `ContextPackage` (estratégia parcial) ou fatos + inferências utilizáveis (contextual);
   - respeita limites do parâmetro (tamanho máximo, sem quebras de linha, formato) e as regras da Meta;
   - passa pelo *claim check* (`context-engine.md` §8) como qualquer mensagem.
3. **Fallback em cascata.** Se um parâmetro contextual não puder ser preenchido com segurança → tenta template de estratégia inferior (contextual → parcial → neutro). Sem template neutro aprovado para o canal → candidato bloqueado (`missing_neutral_template`).
4. **Parâmetros de texto livre** (`free_context_phrase`) são gerados por IA, curtos, validados e nunca contêm datas, valores ou nomes ausentes dos fatos. Templates que dependem muito de texto livre têm risco de reprovação ou recategorização pela Meta — preferir parâmetros estruturados.

Exemplo (ilustrativo):

| Estratégia | Template | Parâmetros |
|---|---|---|
| contextual | `retomada_proposta_v2`: "Olá {{1}}, sobre a proposta de {{2}} que conversamos em {{3}}…" | `first_name`, `product_of_interest` (fato), `last_interaction_period` (fato) |
| parcial | `retomada_produto_v1`: "Olá {{1}}, você demonstrou interesse em {{2}}…" | `first_name`, `product_of_interest` (fato) |
| neutra | `retomada_neutra_v3`: "Olá {{1}}! Faz algum tempo que não conversamos…" | `first_name` |

## 4. Gestão de templates

- **Ciclo de vida** espelhado da Meta: `draft` (só no RETORNA) → `submitted` → `pending` → `approved` / `rejected`; após aprovação pode ir a `paused` ou `disabled` por qualidade. O status é **sincronizado** por webhook de status de template + reconciliação periódica.
- **Categorias** da Meta e uso no RETORNA:

  | Categoria | Finalidade segundo a Meta | Uso no RETORNA |
  |---|---|---|
  | `marketing` | Promoção, ofertas, reengajamento, retomada comercial | **Categoria padrão para reativação** e retomada de negociação |
  | `utility` | Informação sobre transação, conta ou pedido já existente, sem conteúdo promocional | Apenas avisos operacionais ligados a algo em curso (ex.: confirmação de reunião agendada no handoff). **Nunca** para reativação |
  | `authentication` | Códigos de verificação | Não usado |

  A categoria final é a definida pela Meta, mesmo que difira da solicitada; o RETORNA usa a categoria aprovada para custo e validação. Usar `utility` para conteúdo comercial viola a política e é bloqueado pelo send gate (regra 11c).
- **Restrições consideradas:** conteúdo sujeito às políticas comerciais e de mensagens da Meta; parâmetros com limite de tamanho e sem quebras de linha; templates de marketing sujeitos a limites de frequência por destinatário aplicados pela própria Meta (mensagem pode não ser entregue, com código de erro específico — tratada como não retentável no mesmo dia); possível pausa ou desativação por baixa qualidade.
- **Versões**: template aprovado é imutável no RETORNA. Mudança de texto = nova versão (novo nome/versão na Meta), com histórico. Mensagens enviadas guardam a versão exata.
- **Aprovação interna** antes da submissão: a empresa cliente aprova o texto (mesmo fluxo de modelos neutros, RF-41).
- **Uso**: somente templates `approved` e não pausados entram na seleção. Mudança de status para `paused`/`disabled`/`rejected` retira o template imediatamente das cadências; envios pendentes caem no fallback ou ficam bloqueados.
- **Criação** pode ser feita no RETORNA (submissão via API) ou importada da conta existente do cliente (sincronização).

## 5. Políticas e validações (send gate, além das regras gerais)

1. Número remetente conectado, ativo e sem restrição.
2. Destino com **opt-in de WhatsApp** registrado (origem e data) e base legal da campanha informada.
3. Destino fora da supressão (canal `whatsapp` ou `all`).
4. Fora da janela → exige template `approved`; dentro da janela → mensagem livre permitida.
5. Template com categoria compatível com o objetivo (ex.: não usar utility para conteúdo promocional).
6. Limite de mensagens iniciadas pelo negócio (*messaging limit* do número) e limites próprios da organização/campanha.
7. Qualidade do número: em qualidade baixa, o RETORNA **reduz** automaticamente o volume de templates de marketing e alerta; política configurável para pausar.
8. Opt-out por palavra-chave/resposta ou botão de descadastro → supressão imediata (já previsto em `autonomy-engine.md` §5).
9. Horários aplicados conforme o tipo de mensagem (§2 e seção 5.1).

### 5.1 Três horários distintos (decisão PD-19)

| Horário | Aplica-se a | Padrão | Configuração |
|---|---|---|---|
| **Início de campanhas** | Mensagens iniciadas pela empresa (templates, passos de cadência) | Horário comercial da organização, no fuso do contato quando conhecido | Por organização, sobrescrevível por campanha |
| **Atendimento automatizado** | Respostas do agente dentro da janela de 24 h | Igual ao horário comercial | A empresa pode habilitar **24/7**; sempre limitado à janela de atendimento |
| **Disponibilidade da equipe** | Handoffs para humanos | Agenda da equipe/responsável | Por equipe; feriados e ausências |

Fora da disponibilidade da equipe, o handoff fica na fila e o agente informa ao contato, com mensagem **configurada pela empresa**, quando haverá retorno humano — sem prometer horários não cadastrados. Se a janela de 24 h expirar antes do retorno humano, a retomada exige template.

## 6. Custos, entregas, falhas e qualidade

| Dado | Fonte | Uso |
|---|---|---|
| Status por mensagem (`sent`, `delivered`, `read`, `failed`) + código de erro | Webhook | Funil, retentativa, supressão em erros permanentes |
| Custo por mensagem (categoria, país, cobrável ou não) | Webhook de status (informação de cobrança) + tabela de preços versionada | Custo por organização, campanha e oportunidade recuperada |
| Qualidade do número e *messaging limit* | Webhooks de conta + consulta periódica | Ajuste de volume, alertas, pausa |
| Status e qualidade de templates | Webhooks de template | Retirada automática, alertas |
| Abertura/fechamento da janela | Mensagens recebidas | Decisão template × livre |

Retentativa só para erros transitórios; erros de destino inválido/sem WhatsApp marcam o canal do contato como inválido; erros de política não são retentados.

## 7. Adapter e provedores

Porta `WhatsAppChannel` (ver `integrations.md`), com operações:

```ts
interface WhatsAppChannel {
  sendTemplate(input: { from: string; to: string; template: { name: string; language: string }; params: TemplateParams; idempotencyKey: string }): Promise<SendResult>;
  sendFreeform(input: { from: string; to: string; text: string; idempotencyKey: string }): Promise<SendResult>;
  submitTemplate(def: TemplateDefinition): Promise<{ providerTemplateId: string; status: string }>;
  listTemplates(): Promise<ProviderTemplate[]>;
  getPhoneNumberHealth(from: string): Promise<{ quality: string; messagingLimit: string | null }>;
  parseWebhook(req: RawWebhook): Promise<NormalizedEvent[]>; // mensagens, status, cobrança, templates, qualidade
}
```

- **Adapter primário proposto: Meta Cloud API direta** (sem intermediário, menor custo, acesso direto a templates, qualidade e cobrança). **[PD-05]**
- Adapters de BSP (ex.: Twilio, 360dialog, Gupshup) podem ser adicionados sem mudar o domínio, caso o cliente já use um ou precise de onboarding assistido.
- `SimulatedWhatsApp` e número de teste da Meta para `sandbox`.
- Eventos normalizados (`NormalizedEvent`) isolam o domínio do formato de cada provedor.

## 8. Conexão de contas (decisão PD-20)

**Piloto: conexão assistida.** A equipe RETORNA conecta, junto com o cliente, **uma** conta WhatsApp Business da própria empresa cliente: o cliente é dono da conta na Meta, do número e do método de pagamento; o RETORNA recebe acesso por usuário de sistema/token com permissões mínimas, armazenado no cofre da organização.

**Preparado para escala: Embedded Signup.** A porta `WhatsAppChannel` e a tabela `channel_configs` já separam "como a credencial foi obtida" (`onboarding_method`: `assisted` | `embedded_signup`) do uso da credencial. Migrar para Embedded Signup exige o RETORNA habilitado como parceiro/Tech Provider da Meta — sem mudança no domínio.

**Regras invariáveis:**
- Um número pertence a **uma única organização**; `phone_number_id` é único globalmente no RETORNA (restrição no banco).
- Credenciais nunca são compartilhadas entre organizações nem reaproveitadas da conta do RETORNA.
- Webhooks são roteados para a organização pelo `phone_number_id`/conta; evento sem dono conhecido é descartado e alertado.
- Desconectar a conta revoga o token e pausa o canal.

Dependências externas: verificação do negócio, número dedicado e pagamento na conta Meta do cliente — iniciar com conta de teste desde a Etapa 0.

## 9. Critérios de aceite do canal (MVP)

- Primeiro contato só sai com template `approved`; tentativa de mensagem livre fora da janela é bloqueada pelo send gate (teste automatizado).
- Para o mesmo contato, a estratégia do Context Engine altera o template escolhido e os parâmetros; casos do *golden set* cobrem contextual, parcial e neutro.
- Parâmetro sem fato de suporte → fallback para template de estratégia inferior (teste).
- Contato responde → janela aberta registrada → agente responde livremente; após 24 h sem mensagem do contato, só template.
- Template passa a `paused`/`rejected` → some da seleção em < 1 min após o webhook.
- Opt-out por resposta gera supressão e encerra cadências (100% no conjunto de teste).
- Template de reativação sem permissão vigente para WhatsApp + finalidade é bloqueado, mesmo com histórico comercial.
- Com atendimento 24/7 habilitado, agente responde de madrugada dentro da janela; templates de campanha só saem no horário de início; handoff fora da disponibilidade da equipe fica em fila com mensagem configurada.
- Webhook de outro número/organização nunca é processado na organização errada.
- Webhook duplicado não duplica mensagem, status nem custo.
- Custo, entrega, leitura e falha aparecem no dashboard por campanha.
