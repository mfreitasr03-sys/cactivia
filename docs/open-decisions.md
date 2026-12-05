# Decisões pendentes

Lacunas identificadas no briefing que **não** foram decididas por conta própria (regra 3: não inventar requisitos). Cada item indica quem decide e o que bloqueia.

| ID | Decisão | Opções / proposta | Quem decide | Bloqueia |
|---|---|---|---|---|
| PD-01 | **Base legal LGPD** para contatar clientes e leads antigos | Legítimo interesse (com LIA documentado) × consentimento; pode variar por universo e canal. O RETORNA atua como **operador**; a empresa cliente é **controladora** | Jurídico + produto | Envios `live` |
| PD-02 | **Provedor de e-mail** | Proposta: Resend ou Amazon SES. Critérios: webhooks de entrega/resposta, custo, reputação, domínio próprio do cliente | Tech lead | Etapa 9 |
| PD-03 | **Envio de e-mail em nome do cliente** | Domínio do cliente (SPF/DKIM/DMARC configurados pelo cliente) × subdomínio RETORNA | Produto + cliente | Etapa 9 |
| PD-04 | **Recebimento de respostas de e-mail** | Inbound parsing do provedor × caixa dedicada com encaminhamento | Tech lead | Etapa 9 |
| PD-05 | **WhatsApp**: provedor e conta | Meta Cloud API direta × BSP. Exige verificação do negócio, número dedicado, opt-in e **templates aprovados** para iniciar conversa fora da janela de atendimento | Produto + cliente | Etapa 12 |
| PD-06 | **Mensagem contextual no WhatsApp** | Como o primeiro contato exige template aprovado, a personalização fica limitada às variáveis do template. Definir se o contexto entra só após resposta | Produto | Etapa 12 |
| PD-07 | **Onde roda o worker** de jobs | Railway / Render / Fly.io (container) × serviço gerenciado (Inngest/Trigger.dev). Ver ADR-005 | Tech lead | Etapa 8 |
| PD-08 | **Provedor(es) de LLM** e região de processamento | Abstração permite trocar. Envolve transferência internacional de dados (LGPD) e custo | Tech lead + jurídico | Etapa 5 |
| PD-09 | **Região do banco** | Supabase `sa-east-1` (São Paulo) recomendado por latência e percepção de conformidade | Tech lead | Etapa 0 |
| PD-10 | **Papéis de usuário** | Proposta em RF-02 | Produto | Etapa 1 |
| PD-11 | **Modelo de atribuição de receita** | Ex.: venda até N dias após resposta a mensagem RETORNA; registro manual no MVP | Produto + comercial | Etapa 11 |
| PD-12 | **Opt-out entre canais** | Opt-out em um canal bloqueia todos? Proposta: sim por padrão, configurável | Produto + jurídico | Etapa 4 |
| PD-13 | **Retenção de dados** | Prazo de guarda de mensagens, históricos importados e logs de IA; exclusão ao fim do contrato | Jurídico | Antes de produção |
| PD-14 | **Escopo do Nível 3 no MVP** | Proposta em `mvp-scope.md` | Produto | Etapa 6 |
| PD-15 | **Envio de dados pessoais ao LLM** | Minimização: enviar só o necessário; pseudonimizar nome/e-mail/telefone nos prompts quando possível | Tech lead + jurídico | Etapa 5 |
| PD-16 | **Licença e visibilidade do repositório** | Repositório privado? Licença proprietária? | Dono do produto | — |
| PD-17 | **Formato de CSV de referência** | Um CSV por entidade × CSV único "achatado". Proposta: aceitar ambos via mapeamento, começando por contatos + oportunidades + atividades | Produto | Etapa 2 |
| PD-18 | **ORM** | Proposta: Drizzle (ver ADR-003) | Tech lead | Etapa 0 |
