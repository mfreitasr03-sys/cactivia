# Etapa 2.8 — Context Engine v1 determinístico

> Decisões D-1 a D-9 aprovadas por Marlon em 2026-12-12 (~07:20 -03), na
> opção recomendada de cada uma, com autorização expressa de implementação.
> Especificação e deliberação: documentos de trabalho da etapa (fora do
> repo); o desenho implementado é o descrito aqui. Nenhum gate é fechado
> por esta etapa; merge não fecha gate.

## O que foi entregue

- **Módulo `context`** (`packages/core/src/context`): projeção mínima de
  entrada, função pura `buildContextPackage(projecao, asOf, config)`,
  fingerprint SHA-256 do JSON canônico (projeção + versão + dia do `asOf`),
  serviço `buildContextSnapshot` / `getLatestContextSnapshot` /
  `buildContextSnapshotsForOrg` (lote sob demanda) e wrappers
  `…ForMember` (web, `withMember`) / `…System` (worker, `withTenant`).
- **Tabela `app.context_snapshots`** (migration 0026): imutável, ancorada
  em (organização, contato) com cadeia `supersedes_id` (D-1), dedupe único
  por (org, contato, `engine_version`, `input_fingerprint`), RLS + FORCE,
  somente SELECT/INSERT para `retorna_app`/`retorna_worker`, monitor sem
  acesso (D-9). FK composta com ON DELETE CASCADE: a exclusão do contato
  (D12) remove os snapshots junto, sem tocar nas funções de exclusão.
- **Porta `LlmProvider` + `FakeLlm`** (`packages/core/src/ai`, D9/D-7): sem
  adapter real, chave, prompt ou `ai_invocations`. Na v1 o pipeline não
  chama extrator algum (SLOP-03); a porta fica como contrato/fixture e
  fato/inferência de texto livre nasce na 2.10.
- **Rubrica `context@1.0.0`** (D-4): pesos da arquitetura §5 em
  configuração versionada (`config.ts`), com breakdown por sinal no pacote.
- **Conjunto de referência** (`__eval__/cases.ts`): 40 casos sintéticos por
  cenário, gate de CI com acerto de nível exato ≥ 90% e zero fatos sem
  evidência absoluto (`packages/core/test/context-eval.test.ts`).

## Decisões aplicadas (D-1–D-9)

| # | Decisão aplicada |
|---|---|
| D-1 | Snapshot por (org, contato); a 2.9 referencia o snapshot no candidato. `missing_neutral_template` não é avaliado (não há templates). |
| D-2 | Evidência tipada (`timeline_event`/`deal`/`field_observation`/`contact`/`company`), ≥ 1 por fato, validada na projeção e no banco antes de persistir. |
| D-3 | `inferences: []` na v1; tipo e regras prontos para a 2.10. `usableForMessage` só fatos (nenhum na estratégia neutra). |
| D-4 | Rubrica da arquitetura §5 versionada; golden de 40 casos; gate ≥ 90% + zero fatos sem evidência. |
| D-5 | Exclusão na projeção: sem `raw`, staging, `summary`/`body`/`author`, `loss_reason_raw`; eventos só `sensitivity='normal'`; marca sensível limita estratégia, exige revisão humana e omite fato/sinal de motivo de perda. |
| D-6 | Função pura + fingerprint com dedupe; construção sob demanda (2.9/lote); sem fila/schedule; `asOf` injetado. |
| D-7 | Só porta + fake vazio; a verificação de que o extrator malicioso não produz fato foi removida no SLOP-03 por ser tautológica (o resultado da extração era descartado e não comprovava a validação de evidências). |
| D-8 | FK CASCADE + dedupe; **pré-contagem do teto de exclusão não soma snapshots — follow-up registrado** (cascata não contada, dedupe limita a cadeia). Nenhum expurgo automático (PD-13 pendente). |
| D-9 | Nenhum check novo no monitor; benchmark abaixo. |

## Regras da construção

- Fatos do catálogo fechado v1, `statement` por template de valores
  estruturados; texto livre nunca é copiado (só a existência de conteúdo
  pontua). Conflitos entre fontes perdem o sinal de consistência e ficam
  registrados em `conflicts` — nunca resolvidos por inferência otimista.
- Sem histórico → score 0, `insufficient`, `neutral`,
  `strategyReason = no_history`, sem erro. Contato inexistente ou de outra
  organização é erro de chamada (`ContextError contact_not_found`).
- Timeline resumida: últimos 100 eventos normais (id, tipo, direção, data,
  deal), com `timelineTotal`. Teto parte da `engineVersion`.
- Determinismo: mesma entrada + mesmo `asOf` + mesma versão → pacote
  idêntico, inclusive com a ordem de leitura embaralhada (teste).

## Benchmark (D-9, sintético, função pura)

Medido localmente com `pnpm --filter @retorna/core bench:context`
(2026-12-12, máquina de desenvolvimento; ordem de grandeza, não promessa):

- contato com 1.000 eventos: média 6,29 ms/construção;
- contato com 10.000 eventos: média 43,54 ms/construção;
- lote de 1.000 contatos (20 eventos cada): média 134,72 ms/lote;
- pacote com 10.000 eventos: timeline 100/10.000, ~16 KB de JSON.

Sem índice novo: as leituras usam os índices existentes
(`timeline_events_contact_idx`, `deals_contact_idx`,
`field_observations_contact_idx`).

## Endurecimento pós-auditoria (2026-12-12, ordem de Marlon)

Os médios das duas auditorias da PR #35 foram corrigidos em PR própria,
com `engineVersion` nova **`context@1.1.0`** (a semântica do pacote mudou;
dedupe não reusa snapshot da semântica anterior):

1. **Evidência `contact`/`company` conferida por id no banco** — evidência
   forjada de outro uuid é recusada por construção.
2. **Forma do `package` no banco** (migration 0027): objeto com chaves
   essenciais e tipos, coerência pacote × colunas e fato/inferência sempre
   com evidência não vazia de tipo do catálogo e id uuid. Checks de forma,
   não de rubrica — chaves extras de versões futuras passam.
3. **`asOf` point-in-time**: eventos por `occurred_at`, deals por
   `coalesce(opened_at, created_at)`, observações por
   `coalesce(observed_at, recorded_at)`, sempre `<= asOf`; fechamento
   futuro não afirma desfecho. Limitação: campos de estado atual sem
   histórico (stage, owner, empresa) refletem o presente.
4. **Teto do lote de 5.000 também na lista explícita**, com erro
   `batch_too_large` (sem truncar em silêncio) e ids deduplicados.
5. **Limiares por dia-calendário UTC**: o limiar vira à meia-noite UTC, a
   mesma fronteira do fingerprint — snapshot reusado dentro do dia nunca
   está velho por limiar intradia. Trade-off: "7 dias" é diferença de datas
   UTC, não 168h exatas.
6. **Leitura só da versão corrente**: `getLatestContextSnapshot` filtra
   `engine_version` pela versão corrente — snapshot `context@1.0.0` como
   último não lança erro nem é devolvido; sem snapshot corrente, retorna
   `null` e o `buildContextSnapshot` substitui o antigo via
   `supersedes_id`. Pacote da versão corrente com forma inválida continua
   erro claro de parse, nunca `null` silencioso.

## Fora de escopo

Lista priorizada/candidato/tela (2.9), LLM real e extração verificada
(2.10, atrás de PD-08/PD-15), expurgo de snapshots substituídos (PD-13),
contagem de snapshots na exclusão (follow-up D-8), monitor M9, deploy e
fechamento de gates.

## Interface para a 2.9

`buildContextSnapshot` / `getLatestContextSnapshot` e o `ContextPackage`
validado por schema. Para a prioridade v1: fato `last_interaction`,
`stage`/`interruption`, `sufficiency.level`, `strategy`,
`requiresHumanReview`. Valor da oportunidade a 2.9 lê de `deals`.
