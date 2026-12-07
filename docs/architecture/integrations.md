# Integrações externas

> Status: **proposta para aprovação**. Nenhuma integração externa está disponível hoje; cada uma tem modo `live`, `sandbox` ou `simulated` (ADR-012).

## 1. Princípio

Cada integração é um **adapter** que implementa uma **porta** definida pelo domínio. O domínio nunca importa SDKs de terceiros.

| Porta | Usada por | Adapters previstos |
|---|---|---|
| `RecordSource` | `ingestion` | `CsvSource` (MVP); `HubSpotSource`, `RdStationSource`, `SalesforceSource`, `PipedriveSource` (futuro) |
| `EmailChannel` | `messaging` | Provedor a definir **[PD-02]**; `SimulatedEmail` |
| `WhatsAppChannel` | `messaging` | Meta Cloud API (primário) e BSPs opcionais **[PD-05]**; `SimulatedWhatsApp` |
| `InboundWebhookParser` | `conversations` | Um por provedor de canal |
| `LlmProvider` | `ai` | Um por fornecedor **[PD-08]**; `FakeLlm` para testes |
| `FileStorage` | `ingestion` | Supabase Storage |
| `JobQueue` | `jobs` | `pg-boss` (ADR-005) |

## 2. CSV (MVP)

1. Upload para Storage privado (caminho prefixado por `organization_id`); registra `import_jobs` com SHA-256 do arquivo.
2. Worker lê em *streaming* (sem carregar tudo em memória), grava `import_rows`.
3. Usuário confirma/ajusta mapeamento (`mapping_profiles`).
4. Validação e normalização por linha; erros ficam na linha, não abortam o lote.
5. *Upsert* idempotente via `external_refs` (quando há ID de origem) ou chave natural (e-mail/telefone normalizado).
6. Geração de `timeline_events` a partir de colunas de atividade.
7. Relatório final: inseridos, atualizados, ignorados, com erro.

Formatos aceitos: UTF-8 e Latin-1 (comum em exportações brasileiras), separador `,` ou `;`. **[PD-17]**

## 3. CRMs (futuro)

- Leitura via API com OAuth do cliente; escopos mínimos somente leitura.
- Sincronização inicial (*backfill*) + incremental (cursor/`updated_since`) + webhooks quando o CRM oferecer.
- Mesmo pipeline do CSV a partir do *staging*: o Context Engine não muda.
- *Write-back* (ex.: criar tarefa no CRM no handoff) fica fora do MVP.

## 4. E-mail

- Envio por API do provedor; webhooks para `delivered`, `bounced`, `complained`, `opened` (informativo) e mensagens de entrada.
- *Bounce* permanente e reclamação → supressão automática.
- Domínio de envio e autenticação (SPF/DKIM/DMARC) **[PD-03]**.
- Cabeçalho `List-Unsubscribe` e link de descadastro em toda mensagem.
- Respostas ligadas à conversa por `Message-ID`/`In-Reply-To` ou endereço de resposta com token **[PD-04]**.

## 5. WhatsApp Business Platform (canal principal do MVP)

Especificação completa em [`whatsapp.md`](whatsapp.md) (ADR-015). Resumo:

- Início de conversa só por **template aprovado**; contexto atua na escolha do template e nos parâmetros permitidos.
- Conversa livre pelo agente dentro da **janela de atendimento de 24 h**, controlada por contato.
- Templates com categoria, status sincronizado, versões e aprovação interna.
- Custos, entregas, falhas e qualidade do número registrados por webhook.
- Adapter primário Meta Cloud API; BSPs como adapters adicionais **[PD-05]**.
- Conectar WABA de cliente exige CactivIA aprovado como Tech Provider **[PD-22, bloqueante]**; contingência via BSP oficial, condicionada à validação do adapter.

## 6. Webhooks de entrada

- Endpoint por provedor em `apps/web`; valida assinatura; responde `2xx` rápido; grava evento bruto e enfileira processamento.
- Idempotência por `provider_message_id`/`event_id` único.
- Rejeita eventos de organizações pausadas? **Não**: entrada sempre é registrada (opt-outs precisam ser processados mesmo com pausa).

## 7. LLM

- Chamadas apenas a partir do worker (não do navegador).
- *Timeout*, retentativa com *backoff*, *circuit breaker* por fornecedor; fallback determinístico em falha.
- Minimização de dados pessoais nos prompts **[PD-15]**.
- Custo e uso registrados por organização (`ai_invocations`).
