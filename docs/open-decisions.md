# Decisões pendentes

Lacunas identificadas no briefing que **não** foram decididas por conta própria (regra 3: não inventar requisitos). Cada item indica quem decide e o que bloqueia.

| ID | Decisão | Opções / proposta | Quem decide | Bloqueia |
|---|---|---|---|---|
| PD-01 | **Base legal LGPD** para contatar clientes e leads antigos | Legítimo interesse (com LIA documentado) × consentimento; pode variar por universo e canal. A CactivIA atua como **operador**; a empresa cliente é **controladora** | Jurídico + produto | Envios `live` |
| PD-02 | **Provedor de e-mail** | Proposta: Resend ou Amazon SES. Critérios: webhooks de entrega/resposta, custo, reputação, domínio próprio do cliente | Tech lead | Etapa 9 |
| PD-03 | **Envio de e-mail em nome do cliente** | Domínio do cliente (SPF/DKIM/DMARC configurados pelo cliente) × subdomínio CactivIA | Produto + cliente | Etapa 9 |
| PD-04 | **Recebimento de respostas de e-mail** | Inbound parsing do provedor × caixa dedicada com encaminhamento | Tech lead | Etapa 9 |
| PD-05 | **WhatsApp**: adapter primário | Proposta: Meta Cloud API direta; BSPs via adapter adicional (ADR-015) | Tech lead | Etapa 6 |
| PD-06 | ~~Mensagem contextual no WhatsApp~~ | **Resolvida (ADR-015):** contexto atua na seleção do template e nos parâmetros; conversa livre dentro da janela de 24 h | — | — |
| PD-07 | **Onde roda o worker** de jobs | Railway / Render / Fly.io (container) × serviço gerenciado (Inngest/Trigger.dev). Ver ADR-005 | Tech lead | Etapa 5 |
| PD-08 | **Provedor(es) de LLM** e região de processamento | Abstração permite trocar. Envolve transferência internacional de dados (LGPD) e custo | Tech lead + jurídico | Etapa 2 (PR 2.10) |
| PD-09 | **Região do banco** | Supabase `sa-east-1` (São Paulo) recomendado por latência e percepção de conformidade | Tech lead | Etapa 0 |
| PD-10 | **Papéis de usuário** | Adotados provisoriamente na Etapa 1: `owner`, `admin`, `operator`, `sales`, `viewer` (CHECK no banco; mudar exige migração) | Produto | Etapa 1 |
| PD-11 | **Modelo de atribuição de receita** | Ex.: venda até N dias após resposta a mensagem CactivIA; registro manual no MVP | Produto + comercial | Etapa 8 |
| PD-12 | ~~Opt-out entre canais~~ | **Resolvida (Etapa 2, D8):** opt-out respeita canal e finalidade registrados no pedido; bloqueio universal só com justificativa registrada; pedido ambíguo é universal até revisão humana | — | — |
| PD-13 | **Retenção de dados** | Prazo de guarda de mensagens, históricos importados e logs de IA; exclusão ao fim do contrato. Provisório na Etapa 2: arquivo bruto e staging 30 dias; HMAC de supressão pelo prazo da justificativa jurídica | Jurídico |  Antes de produção |
| PD-14 | **Escopo do Nível 3 no MVP** | Proposta em `mvp-scope.md` | Produto | Etapa 3 |
| PD-15 | **Envio de dados pessoais ao LLM** | Minimização: enviar só o necessário; pseudonimizar nome/e-mail/telefone nos prompts quando possível | Tech lead + jurídico | Etapa 2 (PR 2.10) |
| PD-16 | **Licença e visibilidade do repositório** | Repositório privado? Licença proprietária? | Dono do produto | — |
| PD-17 | ~~Formato de CSV de referência~~ | **Resolvida (Etapa 2, D2):** arquivo de contatos com oportunidade na mesma linha + arquivo de atividades separado | — | — |
| PD-18 | **ORM** | Proposta: Drizzle (ver ADR-003) | Tech lead | Etapa 0 |
| PD-19 | ~~Horários~~ | **Resolvida:** três horários — início de campanhas, atendimento automatizado (pode ser 24/7, limitado à janela de 24 h) e disponibilidade da equipe para handoff (`whatsapp.md` §5.1) | — | — |
| PD-20 | **Conexão de contas** | **Decidida, condicionada à PD-22:** piloto com conexão assistida de uma WABA do próprio cliente; conexão manual **não** dispensa App Review/Advanced Access; contingência via BSP oficial, condicionada à validação do adapter (`whatsapp.md` §8.2) | — | Etapa 6c |
| PD-22 | **Habilitação como Tech Provider da Meta** | **Bloqueante para conectar WABA de cliente**, inclusive no piloto: Business Verification → App Review (Advanced Access `whatsapp_business_messaging` e `whatsapp_business_management`) → access verification. Iniciar Business Verification na Etapa 0 | Dono do produto | Etapa 6c |
| PD-21 | **Conta Meta de desenvolvedor e app da CactivIA** | Criar na Etapa 0 (número de teste) | Dono do produto | Etapa 6a |

## Decisões da Etapa 2

As decisões D1–D13 (escopo, formato do CSV, armazenamento, deduplicação, reimportação, papéis, padrões de data e telefone, opt-out, IA, prioridade, lista de reativação, exclusão e dados sensíveis) estão registradas em [`development/etapa-2.md`](development/etapa-2.md) §5. Limites e dependências provisórios no §9 do mesmo documento.

Pendentes ligadas à Etapa 2: lista de dados sensíveis (validação jurídica), prazos definitivos de retenção (PD-13) e LLM (PD-08, PD-15, só para o PR 2.10).
