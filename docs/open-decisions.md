# Decisões pendentes

Decisões **abertas de fato** — ainda não tomadas e com efeito sobre o que pode ser construído ou operado. Nenhuma é decidida por conta própria (regra 3: não inventar requisitos). Cada item indica quem decide e o que bloqueia. Decisões já resolvidas e as que só vencem em etapas futuras ficam registradas no fim, fora desta tabela.

| ID | Decisão | Opções / proposta | Quem decide | Bloqueia |
|---|---|---|---|---|
| PD-01 | **Base legal LGPD** para contatar clientes e leads antigos | Legítimo interesse (com LIA documentado) × consentimento; pode variar por universo e canal. A CactivIA atua como **operador**; a empresa cliente é **controladora** | Jurídico + produto | Envios `live` (Etapas 6/9) |
| PD-07 | **Onde roda o worker** de jobs em produção | Railway / Render / Fly.io (container) × serviço gerenciado (Inngest/Trigger.dev). Ver ADR-005. O worker do staging de demonstração roda no Render gratuito, sem decidir produção | Tech lead | Provisionamento de produção; Etapa 5 |
| PD-09 | **Região do banco** de produção | Supabase `sa-east-1` (São Paulo) recomendado por latência e percepção de conformidade. O staging de demonstração já usa `sa-east-1`, sem decidir produção | Tech lead | Provisionamento de produção |
| PD-08 | **Provedor(es) de LLM** e região de processamento | Abstração permite trocar. Envolve transferência internacional de dados (LGPD) e custo | Tech lead + jurídico | PR 2.10 (extração por LLM) |
| PD-15 | **Envio de dados pessoais ao LLM** | Minimização: enviar só o necessário; pseudonimizar nome/e-mail/telefone nos prompts quando possível | Tech lead + jurídico | PR 2.10 (extração por LLM) |
| PD-13 | **Retenção de dados** | Prazo de guarda de mensagens, históricos importados e logs de IA; exclusão ao fim do contrato. Provisório na Etapa 2: arquivo bruto e staging 30 dias; HMAC de supressão pelo prazo da justificativa jurídica | Jurídico | Antes de produção |
| PD-21 | **Conta Meta de desenvolvedor e app da CactivIA** | Criar conta de desenvolvedor e app com número de teste; ainda não iniciada | Dono do produto | Etapa 6a (sandbox WhatsApp) |
| PD-22 | **Habilitação como Tech Provider da Meta** | **Bloqueante para conectar WABA de cliente**, inclusive no piloto: Business Verification → App Review (Advanced Access `whatsapp_business_messaging` e `whatsapp_business_management`) → access verification. Ainda não iniciada | Dono do produto | Etapa 6b/6c |
| G-21 | **Agendamento do monitoramento** em ambiente real | Executor implementado (`packages/core/scripts/monitor-check.ts`, papel `retorna_monitor`); falta rodar agendado (cron a cada 5 min) fora de teste | Tech lead | Declarar o monitoramento operacional |
| G-22 | **Canal de alerta** do monitoramento | Executor registra veredito e `alert_due`/heartbeat; falta o canal que avisa uma pessoa quando o check falha ou o ping some | Tech lead + produto | Declarar o monitoramento "pronto" |

## Decisões da Etapa 2

As decisões D1–D13 (escopo, formato do CSV, armazenamento, deduplicação, reimportação, papéis, padrões de data e telefone, opt-out, IA, prioridade, lista de reativação, exclusão e dados sensíveis) estão registradas em [`development/etapa-2.md`](development/etapa-2.md) §5. Limites e dependências provisórios no §9 do mesmo documento.

Pendentes ligadas à Etapa 2: lista de dados sensíveis (validação jurídica), prazos definitivos de retenção (PD-13) e LLM (PD-08, PD-15, só para o PR 2.10).

## Resolvidas (registro)

| ID | Resolução |
|---|---|
| PD-06 | Mensagem contextual no WhatsApp (ADR-015): contexto atua na seleção do template e nos parâmetros; conversa livre dentro da janela de 24 h |
| PD-10 | Papéis de usuário adotados na Etapa 1: `owner`, `admin`, `operator`, `sales`, `viewer` (CHECK no banco; mudar exige migração) |
| PD-12 | Opt-out (Etapa 2, D8): respeita canal e finalidade registrados; bloqueio universal só com justificativa registrada; pedido ambíguo é universal até revisão humana |
| PD-16 | Repositório público com licença MIT (`LICENSE`) |
| PD-17 | Formato de CSV (Etapa 2, D2): arquivo de contatos com oportunidade na mesma linha + arquivo de atividades separado |
| PD-18 | ORM: Drizzle (ADR-003), em uso |
| PD-19 | Horários: início de campanhas, atendimento automatizado (pode ser 24/7, limitado à janela de 24 h) e disponibilidade da equipe para handoff (`whatsapp.md` §5.1) |
| PD-20 | Conexão de contas, condicionada à PD-22: piloto com conexão assistida de uma WABA do próprio cliente; conexão manual **não** dispensa App Review/Advanced Access; contingência via BSP oficial, condicionada à validação do adapter (`whatsapp.md` §8.2) |

## Vencem em etapas futuras (ainda não decididas)

Não bloqueiam nada do que existe hoje; serão decididas quando a etapa correspondente começar. Não estão resolvidas.

| ID | Decisão | Etapa |
|---|---|---|
| PD-02 | Provedor de e-mail (proposta: Resend ou Amazon SES) | 9 |
| PD-03 | Envio de e-mail em nome do cliente (domínio do cliente × subdomínio CactivIA) | 9 |
| PD-04 | Recebimento de respostas de e-mail (inbound parsing × caixa dedicada) | 9 |
| PD-05 | WhatsApp: adapter primário (proposta: Meta Cloud API direta; BSPs via adapter adicional, ADR-015) | 6 |
| PD-11 | Modelo de atribuição de receita | 8 |
| PD-14 | Escopo do Nível 3 de autonomia no MVP (proposta em `mvp-scope.md`) | 3 |
