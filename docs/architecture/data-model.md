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

| Tabela | Campos principais | Observações |
|---|---|---|
| `data_sources` | `type` (`csv`, `hubspot`, `rd_station`…), `name`, `config`, `mode` | CSV no MVP |
| `mapping_profiles` | `data_source_id`, `entity_type`, `column_map jsonb` | Mapeamento reutilizável |
| `import_jobs` | `data_source_id`, `kind` (`contacts`/`activities`, D2), `mapping_profile_id`, `file_sha256`, `byte_size`, `row_count`, `reference_date` (data de referência da base, opcional), `status`, `stats jsonb`, `created_by`, `completed_at` | `file_sha256` avisa reimportação; não impede (a idempotência está nas chaves) |
| `import_files` | `import_job_id`, `part_number`, `content bytea`, `byte_size` | Arquivo em partes, privado à organização; expurgo 30 dias após conclusão (D3, provisório até PD-13) |
| `import_rows` | `import_job_id`, `row_number`, `raw jsonb`, `normalized jsonb`, `status` (`pending`/`committed`/`skipped`/`invalid`/`conflict`/`duplicate_in_file`), `errors jsonb`, `entity_refs jsonb` | Único (`import_job_id`, `row_number`). Transição `pending → committed` na mesma transação do efeito. Mesmo prazo de expurgo |
| `external_refs` | `source`, `external_id`, `entity_type`, `entity_id` | Único (`organization_id`, `source`, `entity_type`, `external_id`) → idempotência |

## 3. Registros canônicos

| Tabela | Campos principais | Observações |
|---|---|---|
| `companies` | `name`, `document` (CNPJ, opcional), `segment`, `raw` | |
| `contacts` | `full_name`, `first_name`, `company_id`, `universe` (`customer`/`lead`), `lifecycle_stage`, `owner_name`, `last_interaction_at`, `has_sensitive_data`, `raw` | `universe` pode ser derivado. `has_sensitive_data` (D13) exige revisão humana antes de abordagem |
| `contact_channels` | `contact_id`, `channel` (`email`/`whatsapp`/`phone`), `value_normalized`, `is_valid` | Único (`organization_id`, `channel`, `value_normalized`). Permissões ficam em `communication_permissions` |
| `deals` | `contact_id`, `company_id`, `title`, `stage`, `status` (`open`/`won`/`lost`), `amount`, `currency`, `product_names text[]`, `loss_reason_raw`, `loss_reason_code`, `opened_at`, `closed_at`, `raw` | Oportunidades históricas. Produtos como texto na Etapa 2; tabelas `products`/`deal_products` ficam para quando houver catálogo |
| `timeline_events` | `contact_id`, `deal_id`, `type` (`call`, `email`, `message`, `meeting`, `proposal`, `note`, `stage_change`, `purchase`…), `direction`, `occurred_at`, `occurred_at_assumed_tz`, `author`, `summary`, `body`, `sensitivity` (`normal`/`sensitive`), `source`, `source_ref`, `import_row_id`, `dedup_key`, `raw` | **Fatos**. Imutáveis (correções geram novo evento). Único (`organization_id`, `dedup_key`): (fonte, referência) ou hash de (contato, tipo, data, conteúdo normalizado) |
| `field_observations` | `entity_type`, `entity_id`, `field`, `value jsonb`, `source`, `import_row_id`, `observed_at` (data de referência na origem), `assumptions jsonb` (fuso, DDI), `applied` (bool), `recorded_at` | Só inserção. Histórico de cada valor recebido (D5): o canônico só muda se `observed_at` ≥ a do valor atual; sem data não substitui valor com data. Removidas na exclusão do contato |

## 4. Recuperação e contexto

| Tabela | Campos principais | Observações |
|---|---|---|
| `campaigns` | `name`, `universe`, `purpose`, `objective`, `eligibility_rules jsonb`, `autonomy_level` (1–3), `allowed_channels`, `cadence_id`, `contact_window jsonb`, `limits jsonb`, `neutral_template_ids`, `status`, `paused_at` | Autonomia por campanha. Na Etapa 2 só existe em `draft` (lista de reativação, D11) |
| `recovery_candidates` | `campaign_id`, `contact_id`, `eligibility_status`, `eligibility_reasons jsonb`, `priority_score`, `priority_factors jsonb`, `priority_version`, `interruption_type`, `requires_human_review`, `status` | Único (`campaign_id`, `contact_id`). Bloqueado → `priority_score` nulo. Fatores nunca usam dados sensíveis (D13) |
| `context_snapshots` | `candidate_id`, `engine_version`, `sufficiency` (`sufficient`/`partial`/`insufficient`), `sufficiency_score`, `stage`, `facts jsonb`, `inferences jsonb`, `unknowns jsonb`, `strategy` (`contextual`/`partial_contextual`/`neutral`), `ai_invocation_ids` | Imutável; novo snapshot a cada reanálise |

## 5. Políticas

| Tabela | Campos principais | Observações |
|---|---|---|
| `communication_permissions` | `contact_channel_id`, `channel`, `purpose`, `legal_basis`, `status`, `source`, `evidence jsonb`, `attestation_id`, `import_row_id`, `captured_at`, `recorded_by`, `expires_at`, `revoked_at`, `revocation_source` | Somente inserção; detalhes em `security.md` §4.1 |
| `permission_attestations` | `organization_id`, `import_job_id`, `file_sha256`, `row_scope jsonb` (todas as linhas ou intervalo/filtro declarado), `channels`, `purpose`, `legal_basis`, `source_description`, `evidence_refs jsonb` (obrigatório), `evidence_file_id` (opcional), `declaration_text_version`, `declaration_text_sha256`, `attested_by`, `attester_role`, `reauthenticated_at`, `attested_at` | Declaração auditável da controladora. Recusado sem evidência, sem reautenticação ≤ 10 min, com papel abaixo de `admin` ou com `file_sha256` diferente do job |
| `schedules` | `kind` (`campaign_start`, `automated_service`, `team_availability`), `owner_type` (org/campanha/equipe), `owner_id`, `timezone`, `rules jsonb` (dias/horas, `always_on`), `holidays` | Três horários distintos (`whatsapp.md` §5.1) |
| `suppression_entries` | `channel` (ou `all`), `purpose` (ou `all`), `value_hmac`, `key_version`, `reason` (`opt_out`, `bounce`, `complaint`, `manual`, `legal`, `erasure`), `scope_justification`, `source`, `created_by`, `retain_until` | Só inserção. HMAC por organização e versão de chave (`security.md` §4.2): bloqueia mesmo após exclusão do contato. Alcance conforme o pedido (D8); `all` exige `scope_justification` |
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
