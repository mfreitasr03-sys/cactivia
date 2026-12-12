# Modelo inicial de entidades

> Status: **proposta aprovada**; seções 2, 3, 4 e 5 revisadas para a Etapa 2 ([`../development/etapa-2.md`](../development/etapa-2.md)). Nomes em inglês no banco (`snake_case`), documentação em português.

## Convenções

- Toda tabela de negócio tem: `id uuid`, `organization_id uuid NOT NULL`, `created_at`, `updated_at`.
- Índices compostos começam por `organization_id`.
- Enumerações como `text` + `CHECK` (mais fácil de evoluir que `enum` do Postgres).
- Dados vindos de fora preservam o original em `raw jsonb`.
- Exclusão lógica (`deleted_at`) apenas onde há necessidade de auditoria; exclusão por LGPD é física + registro em `audit_log` sem dados pessoais; só o HMAC de supressão é retido (D12).
- Toda unicidade e chave de deduplicação inclui `organization_id`.
- Valores vindos de fontes externas guardam origem e data de referência (`field_observations`, D5).

## Visão geral

```mermaid
erDiagram
  organizations ||--o{ memberships : has
  organizations ||--o{ contacts : owns
  contacts }o--o| companies : works_at
  contacts ||--o{ contact_channels : reachable_by
  contacts ||--o{ deals : involved_in
  contacts ||--o{ timeline_events : history
  deals ||--o{ timeline_events : history
  contacts ||--o{ external_refs : mapped
  import_jobs ||--o{ import_rows : contains
  campaigns ||--o{ recovery_candidates : targets
  contacts ||--o{ recovery_candidates : evaluated
  recovery_candidates ||--o{ context_snapshots : analyzed
  recovery_candidates ||--o| cadence_enrollments : enrolled
  cadence_enrollments ||--o{ step_executions : runs
  step_executions ||--o| message_drafts : produces
  message_drafts ||--o| approvals : reviewed
  message_drafts ||--o| outbound_messages : sent_as
  conversations ||--o{ outbound_messages : contains
  conversations ||--o{ inbound_messages : contains
  inbound_messages ||--o| message_classifications : classified
  conversations ||--o| handoffs : escalates
  handoffs ||--o{ outcomes : results
```

## 1. Tenancy e acesso

| Tabela | Campos principais | Observações |
|---|---|---|
| `organizations` | `name`, `status`, `timezone`, `default_autonomy_level`, `paused_at` | `paused_at` = kill switch global |
| `memberships` | `user_id` (Supabase Auth, sem FK), `email`, `role` (`owner`/`admin`/`operator`/`sales`/`viewer`), `status` | Único (`organization_id`, `user_id`). Leitura: organização do contexto ou memberships do próprio usuário |
| `invitations` | `email`, `role`, `token_hash`, `expires_at`, `accepted_at`, `revoked_at`, `invited_by` | Só o hash do token é guardado |
| `audit_log` | `actor_type` (`user`/`system`; `agent` quando houver agentes), `actor_id`, `action`, `entity_type`, `entity_id`, `metadata`, `request_id` | Somente inserção (sem grant de `UPDATE`/`DELETE`); ator `user` precisa ser o usuário da transação; `system` só pelo worker |

## 2. Entrada de dados

> Implementado no PR 2.2 (migrações 0006 e 0007). Toda relação entre registros da organização usa **FK composta** `(organization_id, x_id) → (organization_id, id)`: a verificação de FK ignora a RLS, e a FK simples permitiria apontar para outra organização. Sem `DELETE` para os papéis de execução nesta etapa.

| Tabela | Campos principais | Observações |
|---|---|---|
| `data_sources` | `type` (`csv`; outros com os conectores), `name`, `config`, `created_by` | Único (`organization_id`, `name`). `created_by` = usuário da transação, só pela web. `mode` fica para quando houver sincronização |
| `mapping_profiles` | `data_source_id`, `kind` (`contacts`/`activities`, D2), `name`, `column_map jsonb` | Mapeamento reutilizável (`column_map` versão 1: `fields` campo canônico → coluna `standard`, `columns` classificação de todas as colunas — `standard`/`restricted`/`sensitive`/`ignored` —, `alertJustifications` justificativas de alertas sensíveis, `options` codificação, separador, formato de data, decimal, moeda padrão, universo padrão e dicionários de valores; [`etapa-2.md`](../development/etapa-2.md) §11). Regra explícita de moeda padrão, quando houver, fica no mapeamento |
| `import_jobs` | `data_source_id`, `kind`, `mapping_profile_id`, `file_sha256`, `byte_size`, `row_count`, `reference_date` (data de referência da base, opcional), `status` (`uploading`/`queued`/`processing`/`completed`/`failed`/`canceled`), `stats jsonb`, `created_by`, `completed_at` | `file_sha256` obrigatório a partir de `queued`; avisa reimportação, não impede (a idempotência está nas chaves). Permanente, sem dados pessoais. `created_by` = usuário da transação, só pela web |
| `import_files` | `import_job_id`, `part_number`, `content bytea`, `byte_size` | Arquivo em partes, privado à organização. **Cada parte ≤ 4 MiB** (`octet_length(content) = byte_size`); o limite do arquivo inteiro (D3) é da aplicação. Expurgo 30 dias após conclusão (provisório até PD-13) |
| `import_rows` | `import_job_id`, `row_number`, `raw jsonb`, `normalized jsonb`, `status` (`pending`/`committed`/`skipped`/`invalid`/`conflict`/`duplicate_in_file`), `errors jsonb`, `contact_id`, `company_id`, `deal_id` | Único (`import_job_id`, `row_number`). Transição `pending → committed` na mesma transação do efeito. Referências às entidades com `ON DELETE SET NULL (coluna)`. Mesmo prazo de expurgo |
| `external_refs` | `data_source_id`, `entity_type` (`contact`/`company`/`deal`), `external_id`, `contact_id`, `company_id`, `deal_id` | Único (`organization_id`, `data_source_id`, `entity_type`, `external_id`) → idempotência; ids iguais em fontes diferentes não colidem. Exatamente uma entidade, coerente com `entity_type` |

## 3. Registros canônicos

| Tabela | Campos principais | Observações |
|---|---|---|
| `companies` | `name`, `name_normalized`, `document` (CNPJ, 14 dígitos, opcional), `segment`, `raw` | Único (`organization_id`, `document`) quando houver CNPJ. Por nome só índice: homônimos com CNPJ diferente coexistem; o casamento por nome (D4) é da aplicação |
| `contacts` | `full_name`, `first_name`, `company_id`, `universe` (`customer`/`lead`), `lifecycle_stage`, `owner_name`, `last_interaction_at`, `has_sensitive_data`, `raw` | `universe` pode ser derivado. `has_sensitive_data` (D13) exige revisão humana antes de abordagem |
| `contact_channels` | `contact_id`, `channel` (`email`/`whatsapp`/`phone`), `value_normalized`, `is_valid` | Único (`organization_id`, `channel`, `value_normalized`). E-mail em minúsculas; telefone/WhatsApp em E.164. Permissões ficam em `communication_permissions` |
| `deals` | `contact_id`, `company_id`, `title`, `stage`, `status` (`open`/`won`/`lost`, opcional), `amount numeric(14,2)`, `currency` (ISO 4217), `product_names text[]`, `loss_reason_raw`, `loss_reason_code`, `opened_at`, `closed_at`, `raw` | Contato e empresa opcionais, ao menos um. Valor exige moeda explícita: o banco não assume BRL; padrão só por regra explícita do mapeamento, registrada em `field_observations.assumptions`. Relações com `NO ACTION`: o PR 2.7 define exclusão/anonimização sem apagar negócio em cascata. Produtos como texto na Etapa 2 |
| `timeline_events` | `contact_id` (obrigatório), `deal_id`, `type` (`call`, `email`, `message`, `meeting`, `proposal`, `note`, `stage_change`, `purchase`, `other`), `direction` (`inbound`/`outbound`, opcional), `occurred_at`, `occurred_at_assumed_tz`, `author`, `summary`, `body`, `sensitivity` (`normal`/`sensitive`), `source`, `source_ref`, `import_job_id`, `source_row_number`, `import_row_id`, `dedup_key`, `raw` | **Fatos**. Somente inserção (privilégios e políticas). Único (`organization_id`, `dedup_key`). `import_job_id` + `source_row_number` são a origem permanente; `import_row_id` vira nulo no expurgo do staging, sem manter dados da linha |
| `field_observations` | `contact_id` \| `company_id` \| `deal_id` (exatamente um), `field`, `value jsonb`, `source`, `import_job_id`, `source_row_number`, `import_row_id`, `observed_at` (data de referência na origem), `assumptions jsonb` (fuso, DDI, moeda), `applied` (bool), `recorded_at` | Somente inserção. Histórico de cada valor recebido (D5): o canônico só muda se `observed_at` ≥ a do valor atual; sem data não substitui valor com data. Origem permanente como em `timeline_events`. Removidas em cascata com a entidade |

## 4. Recuperação e contexto

| Tabela | Campos principais | Observações |
|---|---|---|
| `recovery_lists` | `name`, `universe`, `purpose`, `channels text[]`, `status` (`draft`), `created_by`, `last_calculated_at`, `calculation_version` | Lista mínima da Etapa 2.9 (D-1): nasce e permanece em rascunho, sem ativação. `campaigns` completa (autonomia, cadência, janela, limites, templates) nasce nas Etapas 3–7 referenciando/migrando a lista, com decisão própria |
| `recovery_candidates` | `list_id`, `contact_id`, `eligibility_result`, `eligibility_reason`, `chosen_channel_id`, `chosen_channel`, `eligibility_refs jsonb`, `context_snapshot_id`, `strategy`, `requires_human_review`, `priority_score`, `priority_factors jsonb`, `priority_version`, `evaluated_at` | Único (`list_id`, `contact_id`); foto da avaliação, recálculo atualiza a mesma linha. Não elegível → score/fatores/versão/destino nulos, por CHECK. Fatores nunca usam dados sensíveis (D13) |
| `context_snapshots` | `contact_id`, `engine_version`, `as_of`, `input_fingerprint`, `universe`, `stage`, `interruption`, `sufficiency_level`, `sufficiency_score`, `strategy`, `requires_human_review`, `package jsonb`, `supersedes_id` | Imutável, ancorado em (organização, contato) — decisão D-1 da Etapa 2.8; a 2.9 referencia o snapshot no candidato. Dedupe por fingerprint; cascata na exclusão do contato |

## 5. Políticas

| Tabela | Campos principais | Observações |
|---|---|---|
| `communication_permissions` | `contact_channel_id`, `channel`, `purpose` (`commercial_reactivation`/`service_followup`), `legal_basis`, `status` (`granted`/`revoked`), `source`, `evidence jsonb`, `attestation_id`, `import_job_id`, `source_row_number`, `import_row_id`, `captured_at`, `recorded_by`, `recorded_at`, `expires_at`, `revocation_source`, `supersedes_id`, `seq` | Somente inserção. Cadeia por destino e finalidade; vigente = único registro não substituído. Detalhes em [`etapa-2.md`](../development/etapa-2.md) §10.3 e `security.md` §4.1 |
| `permission_attestations` | `import_job_id`, `file_sha256`, `row_scope jsonb` (todas as linhas ou intervalo), `channels`, `purpose`, `legal_basis`, `source_description`, `evidence_refs jsonb` (obrigatório), `declaration_text_version`, `declaration_text_sha256`, `attested_by`, `attester_role`, `reauthenticated_at`, `attested_at` | Somente inserção. Declaração auditável da controladora; validações em [`etapa-2.md`](../development/etapa-2.md) §10.2. Anexo de evidência adiado (P7) |
| `schedules` | `kind` (`campaign_start`, `automated_service`, `team_availability`), `owner_type` (org/campanha/equipe), `owner_id`, `timezone`, `rules jsonb` (dias/horas, `always_on`), `holidays` | Três horários distintos (`whatsapp.md` §5.1) |
| `suppression_entries` | `channel` (ou `all`), `purpose` (ou `all`), `value_kind` (`email`/`phone`), `value_hmac`, `key_version`, `effect` (`block`/`release`), `reason` (`opt_out`, `bounce`, `complaint`, `manual`, `legal`, `erasure`), `scope_justification`, `pending_review`, `reviewed_by`, `reviewed_at`, `review_justification`, `supersedes_id`, `source`, `created_by`, `retain_until` | Somente inserção. HMAC por organização, tipo de identificador e versão de chave (`security.md` §4.2). Cadeia com identidade preservada; toda substituição (`supersedes_id` preenchido, `block` ou `release`) exige `reviewed_by`, `reviewed_at` e `review_justification`; `release` encerra só o `block` referenciado, com `channel` e `purpose` exatamente iguais — não existe `release` parcial; mudança de alcance = novo `block`. Detalhes em [`etapa-2.md`](../development/etapa-2.md) §10.4 |
| `channel_configs` | `channel`, `provider`, `mode` (`live`/`sandbox`/`simulated`), `onboarding_method` (`meta_test_number`/`assisted`/`embedded_signup`/`bsp`), `meta_access_level`, `credentials_ref`, `daily_limit`, `hourly_limit`, `paused_at` | Credenciais em cofre por organização; nunca compartilhadas |
| `message_templates` | `channel`, `name`, `version`, `language`, `body`, `strategy` (`contextual`/`partial_contextual`/`neutral`), `universe`, `interruption_types`, `internal_approval_status`, `approved_by` | Versões imutáveis; neutras exigem aprovação da empresa |
| `template_parameters` | `template_id`, `position`, `semantic_type` (`first_name`, `product_of_interest`…), `max_length`, `required` | Base para preenchimento contextual |
| `whatsapp_template_states` | `template_id`, `phone_number_id`, `provider_template_id`, `category` (definida pela Meta), `status` (`pending`/`approved`/`rejected`/`paused`/`disabled`), `quality`, `rejection_reason`, `synced_at` | Status espelhado da Meta |
| `whatsapp_numbers` | `channel_config_id`, `phone_number_id` (único global), `display_number`, `quality_rating`, `messaging_limit`, `status`, `synced_at` | Saúde do número |
| `service_windows` | `contact_channel_id`, `phone_number_id`, `last_inbound_at`, `expires_at` | Janela de 24 h por contato; atualizada pelo webhook |

## 6. Cadência e mensagens

| Tabela | Campos principais | Observações |
|---|---|---|
| `cadences` | `name`, `steps jsonb` (canal, atraso, tipo de conteúdo), `max_attempts`, `stop_conditions` | Definição |
| `cadence_enrollments` | `candidate_id`, `cadence_id`, `state` (`active`, `paused`, `waiting_approval`, `replied`, `handed_off`, `completed`, `stopped`), `current_step`, `next_run_at`, `stop_reason` | Máquina de estados |
| `step_executions` | `enrollment_id`, `step_index`, `scheduled_for`, `state`, `policy_decision jsonb` | Único (`enrollment_id`, `step_index`) |
| `message_drafts` | `step_execution_id`, `context_snapshot_id`, `channel`, `strategy`, `subject`, `body`, `claims_check jsonb`, `ai_invocation_id`, `state` | |
| `approvals` | `draft_id`, `decision`, `edited_body`, `decided_by`, `decided_at` | Nível 1 e escalonamentos |
| `conversations` | `contact_id`, `channel`, `campaign_id`, `status` | Agrupa troca de mensagens |
| `outbound_messages` | `conversation_id`, `draft_id`, `idempotency_key` (único), `mode`, `provider`, `kind` (`template`/`freeform`), `initiated_by` (`business`/`reply`), `in_reply_to_inbound_id` (obrigatório se `freeform`), `template_id`, `template_params jsonb`, `provider_message_id`, `status` (`queued`/`sent`/`delivered`/`read`/`failed`), `error_code`, `pricing_category`, `billable`, `cost`, `currency`, `sent_at`, `delivered_at`, `read_at` | Custos e status por mensagem |
| `inbound_messages` | `conversation_id`, `provider_message_id` (único), `is_auto_reply`, `body`, `received_at`, `raw` | Webhook idempotente |
| `message_classifications` | `inbound_message_id`, `intent`, `confidence`, `entities jsonb`, `ai_invocation_id`, `overridden_by` | |

## 7. Handoff, resultados e IA

| Tabela | Campos principais | Observações |
|---|---|---|
| `handoffs` | `conversation_id`, `candidate_id`, `assigned_to`, `summary`, `status` (`open`, `accepted`, `in_negotiation`, `won`, `lost`, `rejected`) | |
| `outcomes` | `handoff_id`/`candidate_id`, `type` (`reactivated`, `qualified`, `deal_resumed`, `sale`), `amount`, `currency`, `occurred_at`, `attribution_rule` | Base da receita atribuída |
| `ai_invocations` | `task`, `provider`, `model`, `prompt_version`, `input_hash`, `input_redacted jsonb`, `output jsonb`, `valid`, `tokens_in`, `tokens_out`, `cost`, `latency_ms` | Custo por organização |

## 8. Preparação para integrações futuras

- `external_refs` + `data_sources.type` permitem múltiplas fontes por organização.
- `timeline_events.source/source_ref` mantêm a origem de cada fato.
- Sincronização incremental futura: `data_sources.config.cursor` e webhooks gravam em `import_rows` (ou tabela equivalente de *inbox*) antes de normalizar — mesmo pipeline do CSV.
