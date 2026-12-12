# Etapa 2 — Núcleo Operacional

> Status: **aprovada com ajustes** (PR 2.1). Implementação em PRs 2.2 a 2.10, cada um com aprovação própria.
> Referência: `main` em `274eb41` (Etapa 1 concluída).

## 1. Objetivo e escopo

Primeiro fluxo operacional completo, **sem envio de mensagens**: importar uma base por CSV, levá-la ao modelo canônico com origem preservada, registrar permissões com evidência, reconstruir o histórico comercial, decidir elegibilidade de forma determinística e produzir uma lista de reativação priorizada e explicada.

Fora do escopo: envio (simulado ou real), cadência, janelas de contato e limites (Etapa 5), ativação de campanhas e autonomia (Etapa 3), LLM real (PR 2.10, após PD-08/PD-15), exportação de dados do titular, n8n.

Corresponde às antigas etapas 2 a 5 do roadmap e à priorização da antiga etapa 6 (renumeração em [`roadmap.md`](roadmap.md)).

## 2. Regras de produto (invariantes)

1. Nada é inventado: histórico, motivos de perda e informações comerciais só existem se vierem de um evento importado.
2. Toda saída distingue **fato** (com evidência), **inferência** (com evidência e confiança) e **desconhecido**.
3. Histórico insuficiente leva à estratégia **neutra**, nunca a bloqueio ou invenção — desde que haja permissão válida.
4. **Ausência de histórico não é autorização.** Relacionamento comercial também não. Permissão é registro próprio, por destino, canal e finalidade.
5. Consentimento, supressão e elegibilidade são **determinísticos** (função pura, `now` injetado). IA interpreta e ajuda a priorizar; nunca decide se alguém pode ser contatado.
6. Dados sensíveis (D13) têm tratamento restritivo: minimização, revisão humana e **exclusão de inferências e da priorização**.
7. Arquitetura modular e multi-tenant da Etapa 1 preservada; sem n8n.

## 3. Arquitetura

```
Web (rotas com withMember)
  ├─ upload em partes ───────────────► import_files
  ├─ cria import_job + mapeamento ───► fila retorna-import
  └─ atestado (reautenticado) ───────► permission_attestations
Worker (withTenant, ator sistema)
  ├─ leitura em streaming ───────────► import_rows (staging)
  ├─ validação · normalização · deduplicação
  ├─ gravação canônica ──────────────► contacts · companies · contact_channels · deals · timeline_events
  │                                     external_refs · field_observations
  ├─ permissões ─────────────────────► communication_permissions
  └─ por lista: contexto + elegibilidade + prioridade ─► context_snapshots · recovery_candidates
```

| Módulo (`packages/core`) | Responsabilidade |
|---|---|
| `ingestion` | Leitura de CSV, detecção de codificação/separador, mapeamento, normalização, validação, chaves de deduplicação. Funções puras |
| `records` | Contatos, empresas, canais, oportunidades; regra de atualização por observação (D5) |
| `history` | Eventos da linha do tempo (imutáveis) |
| `policy` | Permissões, atestados, supressão, avaliador de elegibilidade |
| `context` | Context Engine v1 (determinístico) |
| `recovery` | Lista de reativação (rascunho), candidatos, prioridade |
| `ai` | Porta `LlmProvider` + `FakeLlm` (sem provedor real nesta etapa) |

- Serviços do `core` recebem uma transação já restrita à organização. A web abre com `withMember`; o worker com `withTenant`. A lista de exceções do lint para `withTenant` não muda.
- O worker **nunca confia no `organization_id` do job**: recarrega o `import_job` dentro do contexto da organização; a RLS garante que ele não existe para outra.
- Auditoria: criação de importação, atestado, conclusão de importação, exclusão de contato e criação de lista geram um evento cada (sem dados pessoais nos metadados).

## 4. Fluxo operacional ponta a ponta

1. **Upload** — usuário com permissão (D6) envia o CSV em partes; o servidor calcula o SHA-256 do arquivo completo e aplica os limites (D3).
2. **Mapeamento** — escolhe o tipo de arquivo (D2), mapeia colunas (perfil reutilizável) e informa a data de referência da base, se houver (D5).
3. **Prévia** — amostra normalizada com erros por linha; nada é gravado no modelo canônico.
4. **Permissões** — por colunas de evidência por linha **ou** por atestado da controladora ([`security.md`](../architecture/security.md) §4.1). Sem evidência válida, os contatos entram **sem** permissão: podem ser analisados, não contatados.
5. **Importação** — o worker grava em staging, normaliza, deduplica e consolida, de forma idempotente (§7).
6. **Relatório** — criados, atualizados, ignorados por dado mais recente já existente, duplicados no arquivo, inválidos e em conflito, com motivo por linha.
7. **Contato** — linha do tempo com origem de cada evento; fatos, inferências e desconhecidos; elegibilidade por canal e finalidade com motivos.
8. **Lista de reativação** — rascunho com universo, finalidade e canais. O sistema monta candidatos: elegíveis ordenados por prioridade explicada e estratégia (contextual, parcial, neutra); bloqueados com motivo, sem prioridade.
9. **Fim da etapa** — nenhuma mensagem é enviada.

## 5. Decisões registradas (D1–D13)

| # | Decisão |
|---|---|
| **D1** | Etapa 2 = núcleo operacional sem envio (antigas 2–5 + priorização da 6). Roadmap renumerado |
| **D2** | Formato de CSV (resolve PD-17): arquivo de **contatos** com oportunidade na mesma linha + arquivo de **atividades** separado, ligado por id externo, e-mail ou telefone |
| **D3** | Arquivo guardado em partes no Postgres (`import_files`), privado à organização. Limites provisórios: 20 MB e 100 mil linhas por arquivo. Arquivo bruto expurgado 30 dias após a conclusão (provisório até PD-13); staging segue o mesmo prazo |
| **D4** | Deduplicação só por chave exata, nesta ordem: id externo da fonte → e-mail normalizado → telefone E.164. Chaves que apontam para registros diferentes = **conflito**: nada é mesclado, a linha vai ao relatório. Empresas: CNPJ ou nome normalizado idêntico. Sem correspondência aproximada |
| **D5** | **Reimportação não sobrescreve dado comprovadamente mais recente.** Cada valor recebido vira uma observação com origem e data de referência (`field_observations`, só inserção). O valor canônico só muda se a nova observação tiver data de referência igual ou posterior à do valor atual; observação sem data não substitui valor com data. Divergências ficam no histórico e no relatório. Eventos da linha do tempo nunca mudam |
| **D6** | Importar: `owner`, `admin`, `operator`. Atestar: `owner`, `admin`, com reautenticação de no máximo 10 minutos. Evidência do atestado: referência obrigatória; anexo opcional adiado para etapa posterior (P7, PR 2.3) |
| **D7** | Data sem fuso: fuso da organização. Telefone sem DDI: Brasil (+55). Ambos registrados como suposição na observação |
| **D8** | **Opt-out respeita o alcance pedido**: canal e finalidade registrados na solicitação. Bloqueio universal (todos os canais e finalidades) só com justificativa registrada: pedido explícito do titular para cessar todo contato, reclamação, determinação legal ou decisão da controladora. Pedido ambíguo é tratado como universal até revisão humana (resolve PD-12) |
| **D9** | Context Engine v1 sem LLM real: porta `LlmProvider` + `FakeLlm`. Extração por IA no PR 2.10, após PD-08 e PD-15 |
| **D10** | Prioridade v1 determinística, com fatores explicados e reproduzível. IA entra depois apenas como fator de peso limitado, nunca sobre elegibilidade, nunca usando dados sensíveis |
| **D11** | Lista de reativação = campanha mínima em rascunho, sem ativação nesta etapa |
| **D12** | Exclusão de contato: remoção física dos dados pessoais (contato, canais, eventos, observações, linhas de staging e snapshots ligados a ele) + auditoria sem dados pessoais. Retém-se **apenas** o identificador de supressão (HMAC) e o mínimo para comprovar a exclusão, pelo prazo que a justificativa jurídica definir (PD-13). Exportação dos dados do titular fica para etapa posterior |
| **D13** | Dados sensíveis: lista provisória (§8). Tratamento restritivo: importados só se mapeados, marcados, exibidos com aviso, **excluídos de inferências e da priorização**, e qualquer contato com esse marcador exige revisão humana antes de abordagem (estratégia máxima `partial_contextual`) |

## 6. Sequência de PRs

| PR | Entrega | Critérios de aceite | Testes |
|---|---|---|---|
| **2.1** | Esta especificação; atualização de `data-model.md`, `context-engine.md`, `security.md`, roadmap e decisões | Documentos consistentes | Formatação e lint no CI |
| **2.2** | Esquema de entrada e canônico (incl. `field_observations`) com RLS e grants mínimos | Org A não lê nem altera nada da org B, nem sem contexto; toda unicidade inclui a organização | Matriz de isolamento estendida; grants por papel; `drizzle-kit check` |
| **2.3** | Esquema de política (permissões, atestados, supressão) só com inserção | Nenhum papel faz `UPDATE`/`DELETE`; vínculos do atestado obrigatórios | Integração Postgres 17 e Supabase local |
| **2.4** | `ingestion`: leitura em streaming, codificação, separador, mapeamento, normalização, chaves | Latin-1 com `;` lido corretamente; 50 mil linhas com memória limitada | Unidade com arquivos de exemplo; propriedades de normalização |
| **2.5** | Pipeline: upload, filas, staging, consolidação idempotente, permissões, relatório (especificação consolidada no §12) | Reimportar não duplica; queda do worker não duplica nem perde; conflito não mescla; D5 respeitado; atestado inválido recusado | Integração com SIGKILL; importações concorrentes; reprocessamento de lote |
| **2.6** | Telas de importação (upload, mapeamento, prévia, atestado, relatório) | Controles por papel; servidor decide | Playwright |
| **2.7** | Elegibilidade + tela do contato + exclusão de contato (D12) | Cobertura ≥ 95% em `policy`; suprimido nunca elegível; histórico sem permissão bloqueado; exclusão mantém só o HMAC | Unidade (positivo/negativo por motivo); integração da exclusão |
| **2.8** | Context Engine v1 determinístico + `context_snapshots` | Zero fatos sem evidência; acerto de suficiência ≥ 90%; sem histórico → `neutral` sem erro; sensíveis fora de inferências | Conjunto de referência ≥ 30 casos sintéticos no CI |
| **2.9** | Lista de reativação, candidatos, prioridade e tela | Bloqueado sem prioridade; mesma entrada → mesma ordem; sensíveis fora da prioridade | Unidade; Playwright do fluxo §4 |
| **2.10** | Extração por LLM (após PD-08/PD-15) | Itens sem evidência verificada descartados; falha de IA não bloqueia | Conjunto de referência com `FakeLlm` e provedor real em modo avaliação |

## 7. Idempotência e concorrência

| Situação | Proteção |
|---|---|
| Job reentregue ou reprocessado | Chave de negócio por (job, lote) via `runIdempotent`; linha só passa de `pending` para `committed` na mesma transação que grava o efeito (`UPDATE … WHERE status = 'pending'`) |
| Mesmo arquivo importado de novo | `file_sha256` avisa reimportação; mesmo assim nada duplica: `external_refs`, canais e eventos têm unicidade por organização; observações repetidas (mesma origem, campo, valor e data) são ignoradas |
| Eventos da linha do tempo | Chave de deduplicação por organização: (fonte, referência de origem) ou, sem referência, hash de (contato, tipo, data, conteúdo normalizado) |
| Importações concorrentes no mesmo contato | Trava transacional consultiva sobre as chaves de deduplicação normalizadas da linha, em ordem fixa (evita impasse); unicidade do banco como última barreira; violação ou impasse → `concurrent_modification` e nova tentativa do lote |
| Queda do worker no meio | Linhas `pending` são retomadas; as `committed` não são regravadas |
| Lista de reativação recalculada | Candidato único por (lista, contato); snapshot novo a cada análise, anterior preservado |

## 8. Dados sensíveis (lista provisória, D13)

Dois níveis, distintos (A9, PR 2.4):

- **Dado pessoal sensível** — categorias especiais da LGPD (art. 5º, II): origem racial ou étnica, convicção religiosa, opinião política, filiação a sindicato ou organização de caráter religioso, filosófico ou político, **saúde**, vida sexual, dado genético ou biométrico. **Não podem ser mapeados.** "Dados de saúde", antes citados na lista de restritos, pertencem a este nível.
- **Informação comercial restrita (D13)** — reclamação formal, disputa ou litígio, cobrança e inadimplência, cancelamento por insatisfação, e qualquer coluna marcada como restrita no mapeamento. Só entram **classificadas explicitamente** como restritas (`restricted` no mapeamento), ficam separadas dos dados do contato e **não** alimentam inferência, priorização nem prompts; o contato recebe `has_sensitive_data` e exige revisão humana.

Como o PR 2.4 aplica cada nível (classificação por **coluna**; o conteúdo das células não é inspecionado):

- **Classificação explícita de todas as colunas** (mecanismo principal): `standard` (mapeada para campo canônico), `restricted` (D13), `sensitive` (dado pessoal sensível: **rejeita a importação**, mapeada ou não) ou `ignored` (descartada). Coluna sem classificação → erro; nada é presumido.
- **Alertas de cabeçalho** (proteção adicional; palavra inteira, sem acentos):
  - termo de categoria especial → a coluna só pode ser `sensitive` (rejeita) ou `ignored` com **justificativa obrigatória** (B2); `standard` e `restricted` são recusados — justificativa nunca torna a coluna utilizável;
  - termo restrito → `restricted` ou `ignored`; `standard` é recusado.
- Classificações, alertas e justificativas ficam no mapeamento declarado (auditável), sem valores de células.

**Limitação:** coluna de categoria especial com cabeçalho neutro não é detectada; a proteção depende da classificação e da declaração do responsável (PR 2.5). As listas de termos são configuração versionada e precisam de validação jurídica antes de produção.

## 9. Limites e dependências provisórias

| Item | Valor provisório | Depende de |
|---|---|---|
| Tamanho do arquivo | 20 MB, 100 mil linhas | Medição no PR 2.5 |
| Retenção do arquivo bruto e staging | 30 dias após conclusão | PD-13 |
| Retenção do HMAC de supressão | Enquanto houver justificativa jurídica | PD-13, PD-01 |
| Reautenticação para atestado | ≤ 10 minutos | — |
| Lista de dados sensíveis | §8 | Jurídico |
| Bibliotecas | `csv-parse`, `libphonenumber-js` (introduzidas no PR 2.4) | Aprovação do PR |
| Segredo novo | `SUPPRESSION_HMAC_KEYS` (versionado), cálculo da HMAC e rotação de chaves | **PR 2.7** (o PR 2.3 só cria o esquema) |
| Base legal | Registrada como informada pela controladora | PD-01 (bloqueia só envio) |
| LLM | Nenhum nesta etapa até o PR 2.10 | PD-08, PD-15 |

## 10. PR 2.3 — esquema de política (especificação consolidada)

Decisões P1–P9 e R1–R5, com os refinamentos A–C. Somente esquema, RLS, privilégios e testes de banco; sem serviços, rotas, worker, telas, segredo ou cálculo de HMAC.

### 10.1 Regras comuns

- Três tabelas em `app`: `permission_attestations`, `communication_permissions`, `suppression_entries`. RLS habilitada e forçada; isolamento por organização.
- **Imutáveis:** somente `SELECT` e `INSERT`, por privilégio **e** por política. Nenhum `UPDATE` ou `DELETE`. Mudança de estado = novo registro.
- FK composta em toda relação entre registros da organização (padrão do PR 2.2).
- Quem grava: web → atestados; worker → permissões e supressões.

| Tabela | Web (`retorna_app`) | Worker (`retorna_worker`) |
|---|---|---|
| `permission_attestations` | SELECT, INSERT | SELECT |
| `communication_permissions` | SELECT | SELECT, INSERT |
| `suppression_entries` | SELECT | SELECT, INSERT |

### 10.2 `permission_attestations`

- Vínculo ao arquivo: FK composta `(organization_id, import_job_id, file_sha256) → import_jobs (organization_id, id, file_sha256)`; `file_sha256` obrigatório (em FK composta, nulo desligaria a verificação). Hash divergente do job é recusado pelo banco.
- `row_scope`: `{"type":"all"}` ou `{"type":"rows","from":n,"to":m}` (P6). `channels`: não vazio, em `email`/`whatsapp`/`phone`. `purpose`: `commercial_reactivation` ou `service_followup` (P9). `legal_basis`: `consent`, `legitimate_interest`, `contract`.
- `source_description` e `evidence_refs` (array com ≥ 1 item) obrigatórios; anexo de evidência adiado (P7). `declaration_text_version` e `declaration_text_sha256` obrigatórios.
- **Política de inserção** — todas as condições:
  1. `attested_by = app.current_user_id()` (usuário autenticado da transação) e papel de banco `retorna_app`;
  2. `organization_id = app.current_organization_id()`;
  3. membership **ativo** desse usuário nessa organização com papel efetivo `owner` ou `admin`;
  4. `attester_role` igual ao papel efetivo;
  5. `now() - 10 min ≤ reauthenticated_at ≤ now()` (timestamp futuro recusado);
  6. `attested_at` é o horário do banco.

### 10.3 `communication_permissions` (refinamento A)

- Destino e canal coerentes: FK composta `(organization_id, contact_channel_id, channel) → contact_channels (organization_id, id, channel)`, `ON DELETE CASCADE` (P8).
- `purpose` (P9), `legal_basis`, `status` (`granted`/`revoked`), `source` (`csv_import`, `crm_sync`, `whatsapp_inbound`, `web_form`, `manual`).
- `granted` exige `evidence` não vazia e `captured_at` não futuro; `revoked` exige `revocation_source`. Sem `revoked_at` (R1).
- **`whatsapp_inbound`:** só gera concessão com evidência explícita de autorização para a mesma finalidade (`evidence.kind = 'explicit_opt_in'`, id da mensagem no provedor, `evidence.purpose = purpose`), verificado por `CHECK`. Mensagem recebida ou interação genérica não autoriza campanha; revogação por essa origem é aceita.
- Origem: `attestation_id` (FK composta, opcional), `import_job_id` + `source_row_number` permanentes, `import_row_id` com `ON DELETE SET NULL (import_row_id)`.
- **Cadeia por destino e finalidade:**
  - `supersedes_id` com FK composta `(organization_id, contact_channel_id, purpose, supersedes_id) → (organization_id, contact_channel_id, purpose, id)`: o substituto pertence à mesma organização, ao mesmo destino e à mesma finalidade;
  - um único registro raiz por destino e finalidade (índice único parcial onde `supersedes_id` é nulo);
  - no máximo um sucessor por registro (índice único parcial em `supersedes_id`);
  - sem autorreferência (`CHECK supersedes_id <> id`);
  - estado vigente = o único registro não substituído; `seq` (identidade) ordena o histórico para auditoria (R2). Gravações concorrentes sobre o mesmo registro: a segunda falha e é refeita sobre o estado novo.

### 10.4 `suppression_entries` (refinamentos B e C)

- Alcance: `channel` (canal ou `all`) e `purpose` (finalidade ou `all`); qualquer `all` exige `scope_justification` (D8).
- Identificador: `value_kind` (`email`/`phone`), `value_hmac` (32 bytes), `key_version`. A HMAC usa o **tipo de identificador**, não o canal (P1): WhatsApp e telefone do mesmo número geram o mesmo identificador.
- `effect` (`block`/`release`), `reason` (`opt_out`, `bounce`, `complaint`, `manual`, `legal`, `erasure`), `source`, `created_by`, `retain_until` (opcional até PD-13).
- Revisão: `pending_review` (pedido ambíguo tratado como universal), `reviewed_by`, `reviewed_at`, `review_justification`.
- **Cadeia (C):**
  - `supersedes_id` com FK composta `(organization_id, supersedes_id, value_kind, value_hmac, key_version, supersedes_pending_review) → (organization_id, id, value_kind, value_hmac, key_version, pending_review)`: mesma organização, **mesma identidade do valor** e cópia verificada da condição de revisão do original;
  - `supersedes_pending_review` preenchido se e somente se `supersedes_id` for preenchido (`CHECK`), para a FK nunca ser ignorada; registra, verificada pelo banco, se o original estava pendente de revisão;
  - **toda substituição exige revisão registrada:** qualquer registro com `supersedes_id` preenchido, seja `block` ou `release`, e esteja o original pendente de revisão ou não, exige `reviewed_by`, `reviewed_at` e `review_justification` (`CHECK`). Isso inclui um `block` que substitui outro `block` para revisar o alcance;
  - no máximo um sucessor por registro; sem autorreferência; cadeia imutável e auditável (quem, quando, por quê).
- **`release` (B):**
  - exige `supersedes_id` (`CHECK`) e, como toda substituição, `reviewed_by`, `reviewed_at` e `review_justification`;
  - encerra **somente** o bloqueio identificado em `supersedes_id`, que precisa ser `block`;
  - **igualdade exata de alcance:** `channel` e `purpose` do `release` são exatamente iguais aos do `block` referenciado (`all` só libera um bloqueio `all` no mesmo campo). Mecanismo previsto: colunas geradas que só têm valor quando `effect = 'release'` (`release_target_id` = `supersedes_id`, `release_target_effect` = `'block'`) e FK composta `(organization_id, release_target_id, channel, purpose, release_target_effect) → (organization_id, id, channel, purpose, effect)`;
  - **não existe `release` parcial.** Qualquer mudança de alcance é um novo `block` com o escopo revisado substituindo o anterior (com revisão registrada, como toda substituição);
  - o histórico anterior permanece.
  - **Ponto técnico a verificar na implementação:** a aceitação, pelo PostgreSQL, de colunas geradas como colunas de referência dessa FK composta ainda não foi validada. O PR 2.3 deve comprová-la com teste específico; se não for aceita, a garantia de igualdade exata terá de ser reproposta antes de seguir, sem enfraquecer a regra.
- **Prevalência:** `block` vigente (não substituído) cujo alcance cubra canal e finalidade bloqueia, mesmo com concessão vigente, até substituição explícita e autorizada.

### 10.5 Migrações previstas

- **0008** (Drizzle): três tabelas, CHECKs, colunas geradas, índices (estado vigente por organização, destino e finalidade; busca por organização, HMAC e versão), unicidades-alvo das FKs compostas e os `UNIQUE` aditivos em tabelas do PR 2.2: `import_jobs (organization_id, id, file_sha256)` e `contact_channels (organization_id, id, channel)`.
- **0009** (manual): RLS, políticas (incl. a de atestado), privilégios e FKs com `SET NULL (import_row_id)`.

### 10.6 Limitações e responsabilidades dos PRs seguintes

| # | Limitação no banco | Responsável |
|---|---|---|
| I4 | **Rotação de chave** muda `value_hmac`/`key_version`, o que a FK de identidade (C) não permite substituir; a rotação terá mecanismo, evidências e testes próprios, **sem exceção que dispense auditoria** | PR 2.7 |
| I5 | "Evidência nova e posterior à revogação" compara com o registro anterior; uma política não pode consultar a própria tabela (recursão) | Serviço que grava permissões (PRs 2.5 e 2.7) |
| I6 | `reviewed_by` é exigido, mas o worker grava: a autenticidade do revisor vem da ação autenticada e auditada na web | PR 2.7 |
| I7 | Os `UNIQUE` novos em `import_jobs` e `contact_channels` são aditivos, sem mudança de dados | PR 2.3 (registro) |
| I8 | Permissão com `attestation_id` deve usar canal presente em `permission_attestations.channels`. **Nenhuma FK garante isso** (lista de canais) | Serviço que grava permissões (PR 2.5) |

### 10.7 Critérios de aceite

1. Três tabelas com RLS forçada, na matriz de isolamento; guarda de RLS e cobertura da matriz passam.
2. FKs compostas recusam referências entre organizações (destino, atestado, linha, job, `supersedes_id`).
3. Atestado com hash divergente do job ou hash nulo é recusado.
4. Política de atestado recusa: usuário diferente do autenticado; membership suspenso ou ausente; papel `operator`/`sales`/`viewer`; papel registrado divergente; reautenticação > 10 min ou futura; gravação pelo worker. Aceita `owner` e `admin` na janela.
5. Canal da permissão diverge do destino → recusado.
6. `whatsapp_inbound` concedido sem evidência explícita da mesma finalidade → recusado; revogação aceita.
7. Permissões: substituto com outro destino ou outra finalidade recusado; segunda raiz recusada; segundo sucessor recusado; autorreferência recusada; estado vigente único e determinístico.
8. Supressões: substituto com outro `value_kind`/HMAC/versão recusado; segundo sucessor e autorreferência recusados; `all` sem justificativa recusado; HMAC ≠ 32 bytes recusada.
9. Revisão em toda substituição — validação **estrutural** pelo banco: sem `reviewed_by`, `reviewed_at` ou `review_justification`, a substituição é recusada nos quatro casos — `block` substituindo `block` pendente, `block` substituindo `block` **não pendente**, `release` sobre `block` pendente e `release` sobre `block` não pendente; com os três campos, aceita. `supersedes_pending_review` divergente do original recusado. O banco valida apenas a presença e a consistência estrutural desses campos: **a presença dos três campos não comprova a autenticidade nem a autorização do revisor**. A identidade e a autorização do revisor serão verificadas pela aplicação, nos serviços futuros, por fluxo autenticado e auditado (I6, PR 2.7); o PR 2.3 não testa nem afirma essa autenticidade.
10. `release`: sem `supersedes_id` recusado; alvo `release` recusado; `channel` ou `purpose` diferente do alvo recusado (inclusive `release` específico sobre `block` `all` e vice-versa); alcance idêntico aceito. `block` com escopo revisado substituindo o anterior (com revisão) aceito.
11. Teste específico confirma que o PostgreSQL aceita a FK composta com colunas geradas do `release`; se falhar, o PR para e a garantia é reproposta.
12. `UPDATE` e `DELETE` recusados nas três tabelas para os dois papéis, por privilégio e por política; matriz exata de privilégios.
13. Expurgo do staging preserva a origem permanente; exclusão do destino remove permissões em cascata e a supressão permanece.
14. `db:reset`, migração duas vezes, `drizzle-kit check` e `generate` sem mudanças, FKs manuais no catálogo, quatro checks obrigatórios verdes.
15. Sem serviços, rotas, worker, telas, segredo ou cálculo de HMAC.


### 10.8 Notas de implementação (PR 2.3)

Detalhes técnicos da implementação, sem mudança de decisão:

- **Validação de FKs nas migrações:** criar FK que referencia tabela com RLS forçada faz o Postgres avaliar as políticas, que exigem contexto de organização. As migrações 0008 e 0009 definem um contexto neutro apenas na própria transação (`set_config(..., true)`); o papel de migração continua sem `BYPASSRLS`. As tabelas que recebem as FKs são novas e vazias.
- **Ordem na 0008:** os `UNIQUE` aditivos (I7) vêm antes das FKs que os referenciam (o Drizzle os gerava depois).
- **NULL em CHECK:** em `CHECK`, resultado `NULL` aceita a linha. As regras de `whatsapp_inbound` e `row_scope` usam `coalesce`, para que campo ausente seja recusado.
- **Coerência estrutural adicional:** `suppression_entries.channel` diferente de `all` precisa ser compatível com `value_kind` (`email` ↔ e-mail; `whatsapp`/`phone` ↔ telefone); `key_version` no formato `vN`; `reviewed_at` não posterior ao registro; `legal_basis` obrigatória na concessão (opcional na revogação).
- **Horário do banco:** as políticas de inserção exigem `recorded_at = now()` (permissões) e `created_at = now()` (supressões), além de `attested_at = now()` (atestados), para impedir datas forjadas.

## 11. PR 2.4 — leitura, validação e normalização do CSV (especificação)

Lógica pura no módulo `ingestion`: sem banco, filas, rotas, telas, migrações ou deploy.

### 11.1 Arquitetura independente da origem

```
[1] adaptador de origem → SourceRecord → [2] mapeamento + normalização + validação
    → CanonicalCandidate → [3] persistência (PR 2.5) → [4] Context Engine (PR 2.8)
```

- `SourceRecord`: tipo de arquivo, origem (`{ dataSourceId, ref }`, com `ref` de arquivo ou de API), campos brutos por nome, problemas estruturais da linha.
- `CanonicalCandidate`: dados normalizados (contato, canais, empresa, negócio, evidência de permissão; ou atividade), valores originais, problemas, suposições, data de referência (D5), valores restritos separados (D13) e situação no arquivo (D4).
- O CSV é o primeiro adaptador. Um conector de CRM futuro produz `SourceRecord` e reaproveita o restante; não há interface genérica de conector nem registro de adaptadores.
- Para conectores, faltam apenas acréscimos (fora desta etapa): tipos em `data_sources.type`, credenciais cifradas por organização, tabela de execuções e cursores de sincronização, coluna de origem da sincronização ao lado de `import_job_id`.

### 11.2 Decisões (A1–A14, com os ajustes da revisão)

| # | Decisão |
|---|---|
| A1 | Dependências `csv-parse` e `libphonenumber-js` (MIT) no `core`; datas e fusos com `Intl` |
| A2 | UTF-8 com ou sem BOM, Windows-1252, UTF-16 com BOM. Sem BOM: UTF-8 estrito validado no arquivo inteiro; se falhar, releitura completa em Windows-1252 (nunca troca no meio) |
| A3 | Separadores `;`, `,`, tab, `|`. Detecção pelo cabeçalho (> 1 campo) e consistência das linhas amostradas. **Mais de uma interpretação ou nenhuma → erro estrutural**; o mapeamento pode declarar o separador |
| A4 | Datas `dd/mm/aaaa` (com ou sem hora) e ISO; `mdy`/`ymd` só declarados. Ano com 2 dígitos, número serial e formato fora do declarado → erro. Sem fuso: fuso da organização, registrado (D7) |
| A5 | Separador decimal pt-BR por padrão, alterável no mapeamento; milhar só em grupos de 3; até 2 casas; ambiguidade → erro |
| A6 | Contatos: pelo menos uma chave de identidade válida (id externo, e-mail ou telefone). Atividades: chave do contato e data |
| A7 | Tipo de atividade sem correspondência → `other`, com o valor original |
| A8 | Sugestões por coluna (classe, campo, alerta) por sinônimos (pt/en) e alertas, **sempre pendentes de confirmação**; formato diferente do `column_map`, para não ser enviado como mapeamento confirmado |
| A9 | Classificação explícita de todas as colunas (`standard`, `restricted`, `sensitive`, `ignored`) e alertas de cabeçalho com B2 (§8). `sensitive` rejeita; `ignored` não alimenta nada; restrita separada e fora de inferência, priorização e prompts. Conteúdo não é inspecionado |
| A10 | Diagnóstico do material como função pura (exibição no PR 2.6): preenchimento por campo, campos ausentes, colunas descartadas, problemas, suposições, período das datas e limitações (ex.: sem evidência de permissão → contatos sem permissão) |
| A11 | Nome de empresa: sem acentos, minúsculas, pontuação e espaços colapsados; sufixos mantidos |
| A12 | E-mail inválido com outra chave válida: linha válida, e-mail descartado com erro de campo |
| A13 | Sem aborto por percentual de linhas inválidas; só erros estruturais interrompem |
| A14 | 200 colunas; 10 mil caracteres por campo; **64 KB por registro CSV lógico**, medidos em bytes UTF-8 do conteúdo decodificado (campos, inclusive quebras de linha entre aspas, + um byte por separador; sem aspas nem a quebra final), como erro da linha. Corte de proteção do leitor (`max_record_size` do csv-parse, 1.048.576): soma dos campos concluídos em caracteres + campo em leitura em bytes, sem separadores nem aspas; acima dele a leitura inteira é interrompida. **Não é garantia de memória**: o consumo depende também dos buffers de decodificação e do fluxo |

### 11.3 Regras

- **Minimização:** o original guardado (`raw`) contém só colunas `standard` e `restricted`, com o valor exatamente como veio (só decodificado). Colunas `ignored` aparecem apenas pelo nome no diagnóstico.
- **Erros:** estruturais (`IngestionError`) interrompem a importação — arquivo vazio, cabeçalho vazio ou duplicado, colunas acima do limite, separador ambíguo ou não detectado, aspas não fechadas, registro acima do corte de proteção do leitor, mais de 100 mil linhas, mapeamento inválido, coluna inexistente, coluna em dois campos, chave de identidade ou data não mapeada, universo sem coluna nem regra explícita, coluna sem classificação ou inexistente, coluna `sensitive`, `standard` sem campo, campo em coluna não `standard`, alerta sensível sem `ignored` ou sem justificativa, justificativa sem alerta, coluna restrita como `standard`, fuso inválido. Erros de linha invalidam só a linha; erros de campo descartam só o valor.
- **Moeda (C3):** coluna de moeda, símbolo no valor (`R$`, `US$`, `€`) ou regra explícita do mapeamento, registrada como suposição. Sem moeda, o valor é descartado com erro de campo.
- **Dicionários:** universo, status do negócio, tipo e direção da atividade, finalidade e base legal têm valores padrão (pt/en) ampliáveis no mapeamento. Status sem correspondência fica nulo (nunca `open`); direção só quando informada.
- **Evidência de permissão:** só normalizada; nada no PR 2.4 concede permissão. Incompleta → descartada com aviso.
- **D4 no arquivo:** chaves exatas na ordem id externo → e-mail → telefone. Chaves que levam a identidades diferentes, ou mesma identidade com id externo diferente → `conflict`, sem mescla, com as linhas envolvidas. Registro idêntico a um anterior → `duplicate_in_file`. A mesma identidade em outra linha (ex.: outro negócio do mesmo contato) é permitida. A comparação com registros persistidos é do PR 2.5.
- **`dedup_key` de evento:** função pura — (fonte, referência de origem) quando houver; senão hash de (contato resolvido, tipo, data, conteúdo). O contato é resolvido no PR 2.5, que chama a função.
- **Determinismo:** mesmos bytes e mapeamento → saída idêntica.
- **Relatório:** células iniciadas por `=`, `+`, `-`, `@`, tab ou CR são neutralizadas.
- **Numeração:** `rowNumber` é o índice do registro de dados (1 = primeiro após o cabeçalho); linha vazia vira `skipped`.

### 11.4 Fora do PR 2.4

Upload e limite de 20 MB do arquivo, filas, gravação em `import_rows` e no modelo canônico, deduplicação contra o banco, aplicação do D5, permissões e atestado, privilégios de gravação dos dados do job (pendência do PR 2.2) — PR 2.5. Telas de mapeamento, prévia e diagnóstico — PR 2.6. Detecção de conteúdo restrito pelo valor (ex.: motivo de perda "insatisfação") não é feita: a classificação é por coluna.

### 11.5 Contrato para as telas do PR 2.6 (sem implementação no PR 2.4)

- `inspectCsv` → codificação, separador e cabeçalhos.
- `suggestMapping(kind, headers)` → por coluna: `suggestedClass`, `suggestedField`, `alert`. Tudo **pendente**: a tela mostra sem pré-confirmar, e o usuário escolhe a classe de cada coluna (sem valor padrão).
- O usuário envia o `column_map` (versão 1): `fields` (campo → coluna `standard`), `columns` (classe de **todas** as colunas), `alertJustifications` (coluna com alerta sensível classificada como `ignored` → justificativa de 10 a 1.000 caracteres) e `options`.
- `resolveMapping` no servidor é a validação definitiva; seus códigos de erro (§11.3) são exibidos ao usuário. Coluna `sensitive` bloqueia a importação.
- Depois do mapeamento válido: **declaração do responsável** (PR 2.5, tabela `import_declarations`), independente do **atestado de permissão de contato** (PR 2.3), que é uma etapa separada e opcional.


## 12. PR 2.5 — pipeline de importação (especificação consolidada)

> Estado na consolidação: PRs 2.2, 2.3 e 2.4 integrados à `main` (`7e809384`). Este §12 é a **fonte de verdade do PR 2.5**. Ele consolida o que já está decidido em §3–§5, §7, §9, §10, §11, [`security.md`](../architecture/security.md) §4.4 e [`data-model.md`](../architecture/data-model.md) §2 — **não cria decisões novas**. Pontos sem decisão registrada estão listados no §12.15 como pendências, nunca preenchidos por inferência. Em caso de divergência entre este §12 e as seções originais, prevalecem D1–D13, A1–A14 e o §10.

### 12.1 Arquitetura do pipeline

```
[Web — sessão + withMember + permissão de importação (D6)]
  1. cria data_source/mapping_profile (ou reutiliza) e o import_job (status uploading)
  2. recebe as partes do arquivo ──────────────► import_files (≤ 4 MiB/parte, no banco, sob RLS)
  3. ao completar: confere os limites (D3) e o SHA-256 calculado de forma
     incremental sobre as partes, no servidor (§12.2)
     e grava file_sha256/byte_size no import_job ──► status queued
  4. registra a declaração do responsável ─────► import_declarations (§12.9)
  5. (opcional, owner/admin reautenticado) ────► permission_attestations (§10.2)
  6. enfileira { importJobId, organizationId } ─► fila retorna-import (pg-boss)

[Worker — papel retorna_worker, withTenant, ator sistema]
  7. recarrega o import_job dentro do contexto da organização (§12.10) ──► status processing
  8. lê as partes em streaming e roda o módulo ingestion (PR 2.4)
     erros estruturais (§11.3) ──► job failed, com motivo; nada é consolidado
  9. grava o staging linha a linha ─────────────► import_rows (pending, com raw/normalized/erros)
 10. consolida por lotes idempotentes (§12.11):
     identidade (D4) → records (D5) → eventos → permissões por evidência (§12.8)
     cada linha sai de pending para o estado final na mesma transação do efeito
 11. grava stats e o relatório por linha ───────► status completed (+ completed_at) e auditoria

[Expurgo — tarefa administrativa explícita, §12.13]
 12. 30 dias após a conclusão: apaga partes e staging; a origem permanente permanece
```

- Componentes: rotas web em `apps/web` (upload e comandos do job); serviços em `packages/core` (`ingestion` já entregue; `records`, `history` e `policy` neste PR); handler do worker em `apps/worker`; definição da fila em `packages/config` (§12.3). Nenhum componente novo de infraestrutura.
- O processamento é **assíncrono e fora do request** (`security.md` §7): a rota de upload nunca consolida.

### 12.2 Upload em partes, SHA-256 e limites

- **Partes:** enviadas por rotas da própria aplicação, com sessão verificada e `withMember`; cada parte é gravada em `import_files` pela web (`INSERT` é só da web, §12.10). O banco já garante `part_number` e o tamanho de cada parte: **≤ 4 MiB**, com `octet_length(content) = byte_size` (migração 0006). Parte acima de 4 MiB é recusada pelo banco e pela rota.
- **Arquivo completo:** ao receber a última parte, a web calcula o **SHA-256 no servidor** e grava `file_sha256` e `byte_size` no `import_job`. Hash informado pelo cliente nunca é aceito como prova: divergência entre o hash calculado e qualquer hash declarado invalida a conclusão do upload.
- **Hash em streaming:** o cálculo é **incremental**, parte a parte, na ordem (`part_number`): cada parte de até 4 MiB alimenta a função de hash e é liberada em seguida. O arquivo inteiro **nunca** é montado nem carregado de uma vez na memória do processo web — a memória de trabalho é a de uma parte mais os buffers do cálculo. O mesmo vale para a leitura pelo worker, que já é em streaming (§11, A14) — com a ressalva do próprio A14: buffers de decodificação e do fluxo fazem parte do consumo, e o limite não é apresentado como garantia absoluta de memória.
- **Limite de 20 MB (D3):** o limite do arquivo inteiro é da aplicação (`data-model.md` §2). A web soma os `byte_size` das partes recebidas e recusa novas partes quando o total excederia 20 MB; na conclusão, `byte_size` acima do limite impede a transição para `queued` e o job vai a `failed` com motivo registrado. A constante `maxFileBytes` já existe no módulo `ingestion` (PR 2.4) e é a mesma para web e worker.
- **Limite de 100 mil linhas (D3):** verificado pelo worker na leitura (§11.3 já trata "mais de 100 mil linhas" como erro estrutural). Arquivo acima do limite → job `failed`, nenhuma linha consolidada.
- **Reimportação do mesmo arquivo:** `file_sha256` igual ao de um job anterior da mesma organização gera **aviso** ao usuário antes de enfileirar (§7); não impede a importação, e a idempotência (§12.11) garante que nada duplica.
- **Ciclo de vida do `import_job`** (estados já definidos no esquema): `uploading → queued → processing → completed | failed`; `canceled` apenas por ação do usuário na web antes do processamento. Quem move cada transição está na matriz (§12.10); a regra estrita de `completed` (zero linhas pendentes) está no §12.11. `stats` (contadores do relatório, §12.12) e `completed_at` são gravados só pelo worker.

### 12.3 Fila `retorna-import`

- Definição em `packages/config/src/queues.ts`, no mesmo padrão da fila `ops-example`: **só dados**; a fila é criada pelo papel de migração; **o worker não cria filas** (`migrate`/`createSchema` desligados, como já é hoje).
- Nome: `retorna-import`. Opções (expiração, tentativas, atraso, backoff) seguem o padrão da fila existente e são fixadas na implementação, sem decisão nova de produto.
- **Payload mínimo:** o id do job (`importJobId`) e o `organizationId` como **localizador** — o mesmo padrão do aceite de convite (§1.1 de `security.md`): o valor vem de fora, não autoriza nada por si e tudo é revalidado dentro do contexto (§12.10). Nenhum dado pessoal, nenhum conteúdo do arquivo e nenhuma credencial viajam na fila.
- **Premissa do produtor (explícita):** publicar na fila é ato **exclusivo do backend**. Só processos com as credenciais de banco dos papéis de execução enfileiram (a web, como `retorna_app`, via `boss.send` nas próprias rotas — grants no §12.10). O cliente **não** tem acesso ao banco nem à fila: não há cliente Supabase no navegador (`security.md` §2.0) e nenhuma rota aceita payload de fila do usuário. Ao enfileirar, o backend compõe o par (`importJobId`, `organizationId`) a partir do **contexto de membro já validado** (`withMember`) e do registro do job criado nesse contexto — nunca de campos livres enviados pelo cliente.
- Entrega do pg-boss é *at-least-once*: reentrega é esperada e absorvida pela idempotência (§12.11), nunca tratada como erro.

### 12.4 Staging em `import_rows`

- O worker lê as partes de `import_files` em streaming (memória limitada, §11 A14) e executa o pipeline puro do PR 2.4: detecção de codificação/separador, mapeamento resolvido (`resolveMapping`), normalização e validações.
- Cada registro de dados vira uma linha em `import_rows` com `row_number` (§11.3), `raw` (só colunas `standard`/`restricted`, minimização do §11.3), `normalized`, `errors` e o estado inicial `pending`. Linhas vazias viram `skipped` já na leitura.
- A gravação do staging é retomável: único (`import_job_id`, `row_number`) impede duplicar linhas se a leitura for refeita após uma queda (§12.11).
- Erro estrutural (§11.3) interrompe a importação **antes** de qualquer consolidação: job `failed`, motivo registrado em `stats`, e as linhas já encenadas permanecem apenas como evidência até o expurgo — nenhum efeito canônico é gravado.

### 12.5 Consolidação

Por linha `pending`, na ordem do arquivo, chamando os serviços do `core` dentro da transação restrita à organização:

0. **Anti-ressurreição (2.7c-2, §12.19):** antes de qualquer escrita da linha, o gate `isErasureSuppressed` verifica se algum identificador da linha (e-mail, telefone, `external_ref` da mesma origem) tem block vigente com `reason = 'erasure'`; se sim, a linha termina `erasure_suppressed` (terminal) com `raw = '{}'`, `normalized = NULL` e `errors = [{ level: 'row', code: 'erasure_suppressed' }]`, sem nenhum efeito canônico. O gate roda depois dos advisory locks em lote (§12.11) e dentro da mesma transação.
1. **Identidade (D4, §12.6):** resolve contato/empresa/negócio pelas chaves exatas; conflito encerra a linha como `conflict`, sem gravar efeito parcial da identidade.
2. **Registros (`records`, D5, §12.7):** cria ou atualiza `contacts`, `companies`, `contact_channels`, `deals` a partir do `CanonicalCandidate`, sempre via observações.
3. **Eventos (`history`):** atividades viram `timeline_events` com a `dedup_key` do PR 2.4 (contato já resolvido); eventos nunca são alterados (D5).
4. **Valores restritos (D13):** gravados separados dos dados do contato, fora de inferência e priorização; o contato recebe `has_sensitive_data` (§8).
5. **Permissões (`policy`, §12.8):** evidência por linha ou atestado geram `communication_permissions`; sem evidência válida, nenhum registro é criado.
6. **Fecho da linha:** `import_rows.status` final (`committed`, `invalid`, `conflict`, `duplicate_in_file`, `erasure_suppressed`) e as referências (`contact_id`, `company_id`, `deal_id`) são gravados **na mesma transação** dos efeitos (regra do §7). Linha `invalid` (erro de linha do §11.3) não grava efeito canônico. Linha `erasure_suppressed` grava ids nulos e conteúdo limpo (§12.19).

### 12.6 Deduplicação contra o banco e conflitos (D4)

- Ordem das chaves exatas: **id externo da fonte → e-mail normalizado → telefone E.164**; empresas por CNPJ ou nome normalizado idêntico. Sem correspondência aproximada.
- As chaves consultam `external_refs` (único por organização, fonte, tipo e id externo) e `contact_channels` (único por organização, canal e valor normalizado) — as unicidades do banco são a última barreira (§7).
- **Conflito:** chaves da mesma linha apontando para registros diferentes, ou id externo diferente para a mesma identidade → a linha é `conflict`, **nada é mesclado**, e o relatório registra as chaves e os registros envolvidos (§12.12). Conflito nunca é resolvido automaticamente nem por "última escrita".
- Mesmo contato em várias linhas (ex.: outro negócio) não é duplicidade: é a mesma identidade com efeitos complementares, como já definido no §11.3.
- Dentro do arquivo, valem as regras do PR 2.4 (`duplicate_in_file`, `conflict` intra-arquivo); o PR 2.5 acrescenta apenas a comparação com o que já está persistido.

### 12.7 D5 e `field_observations`

- Todo valor recebido vira uma linha em `field_observations` (só inserção): entidade, campo, valor, origem (`import_job_id`, `source_row_number`, `import_row_id`), `observed_at` = **data de referência** declarada da base (`import_jobs.reference_date`, quando houver) ou a data do próprio dado, e `assumptions` (fuso/DDI/moeda, D7 e §11.3).
- O valor canônico só muda quando a nova observação tem `observed_at` **igual ou posterior** à do valor vigente; observação **sem data não substitui** valor com data. O campo `applied` registra se a observação virou o valor canônico.
- Observação repetida (mesma origem, campo, valor e data) é ignorada (§7) — reimportar o mesmo arquivo não infla o histórico.
- Divergência sem aplicação (dado mais antigo recebido depois) **não é erro**: fica no histórico de observações e conta no relatório como "ignorada por dado mais recente já existente" (§4, passo 6).
- Eventos da linha do tempo **nunca** mudam por reimportação (D5); evento repetido é absorvido pela `dedup_key`.

### 12.8 Permissões e evidências de autorização (D6)

- **Quem importa:** `owner`, `admin`, `operator` (D6), verificado no serviço via `withMember` — nunca só na interface.
- **Evidência por linha:** colunas mapeadas de evidência (origem e data da autorização, §11.3) normalizadas pelo PR 2.4 viram `communication_permissions` com `source = csv_import`, `import_job_id` e `source_row_number` permanentes. Evidência incompleta é descartada com aviso (§11.3) e a linha consolida **sem** permissão.
- **Atestado:** quando existe `permission_attestations` válido para o job (vínculos do §10.2, gravado pela web com reautenticação ≤ 10 min, papéis `owner`/`admin`), as permissões derivadas apontam `attestation_id` para ele. Atestado inválido ou divergente é recusado pelo banco (§10.7) — o worker só lê atestados já gravados; ele nunca os cria nem os valida por conta própria.
- **Obrigações do serviço que grava permissões** (sem garantia por FK — §10.6):
  - **I8:** permissão com `attestation_id` só pode usar canal presente em `permission_attestations.channels` do atestado referenciado; o serviço confere a lista antes de inserir e recusa canal fora dela.
  - **I5:** concessão após revogação exige evidência **nova e posterior** à revogação vigente do mesmo destino/finalidade; o serviço consulta a cadeia (§10.3) na mesma transação e recusa evidência anterior ou igual.
- Sem evidência válida, os contatos entram **sem permissão**: podem ser analisados, não contatados (§4, passo 4). Ausência de histórico ou de relacionamento não autoriza nada (§2, regra 4).

### 12.9 `import_declarations` — declaração do responsável

- **O que é:** a declaração formal de quem importa, registrada depois do mapeamento válido e antes do enfileiramento (§11.5). É **independente** do atestado de permissão de contato (§10.2): a declaração cobre a responsabilidade sobre a base e suas classificações; o atestado cobre a autorização de contato e é uma etapa separada e opcional.
- **Por que existe:** a classificação de dados sensíveis é por coluna e depende de declaração (§8): cabeçalho neutro em coluna de categoria especial não é detectável pela máquina. A declaração é o registro auditável de que o responsável classificou todas as colunas, respondeu aos alertas e justificou os descartes.
- **Conteúdo mínimo** (desenho da tabela; a migração é do PR de implementação, §12.18):
  - vínculo com a organização, o `import_job` e o `file_sha256` do arquivo, no mesmo padrão de FK composta do atestado — hash divergente do job é recusado;
  - declarante: usuário autenticado da transação e seu papel efetivo (papéis de importação, D6);
  - referência ao mapeamento declarado (`mapping_profile_id` e o `column_map` efetivamente usado, com as classificações e as `alertJustifications`);
  - versão e hash do texto da declaração aceita (mesmo padrão do atestado, §10.2);
  - `declared_at` = horário do banco.
- **Regras:** somente inserção; grava **só a web** (o worker apenas lê, se precisar exibir no relatório). Sem declaração registrada, o job não sai de `uploading` para `queued`. A declaração **não** concede permissão de contato e **não** substitui evidência de autorização (§12.8).
- **Trava do texto provisório:** as versões de texto **aprovadas** (produto + jurídico) são uma lista de configuração do servidor (`packages/config`), e o serviço da web só registra declaração cuja `declaration_text_version` esteja nessa lista. O texto provisório **não** entra na lista: enquanto não houver versão aprovada, o registro da declaração é recusado e o job permanece em `uploading` — o uso real fica impedido pelo fluxo, não por convenção. Aprovar um texto é ato externo ao código: incluir a versão (e o hash correspondente) na lista, com registro da aprovação.
- **Versão `demo-v1` (demonstração, escopo `demo`):** aprovada por Marlon em 2026-12-12 somente para o staging de demo com dados sintéticos; o resolvedor a exclui em `production` e em ambiente desconhecido, então subir o mesmo código para produção não a habilita lá. Não é texto jurídico para base real — produção com dado real continua exigindo texto próprio aprovado (PD-01) e nenhuma versão de escopo `official` existe ainda. Texto integral (sha256 `29f0aa33e621b6c0a9c3eb50b7d750e6195b0c8b5de66d1ac0ed8aa1ae486d67` do texto exato em UTF-8, sem quebra de linha final): "Declaro, como responsável por esta importação no ambiente de demonstração da CactivIA, que os dados importados são sintéticos, criados apenas para demonstração do produto, e não correspondem a pessoas reais. Confirmo as classificações de colunas feitas no mapeamento. Esta declaração vale somente para o ambiente de demonstração e não autoriza o tratamento de dados pessoais reais, que exige base legal e texto próprio aprovados."

### 12.10 Matriz de privilégios web × worker

Matriz **real**, extraída das migrações 0007 e 0009 (papéis `retorna_app` = web, `retorna_worker` = worker). Nenhum dos dois papéis tem `DELETE` nesta etapa, e nenhum tem `BYPASSRLS`.

| Tabela | Web (`retorna_app`) | Worker (`retorna_worker`) |
|---|---|---|
| `data_sources` | SELECT, INSERT, UPDATE (`name`, `config`, `updated_at`) | SELECT |
| `mapping_profiles` | SELECT, INSERT, UPDATE (`name`, `column_map`, `updated_at`) | SELECT |
| `import_jobs` | SELECT, INSERT, UPDATE (`status`, `updated_at`) | SELECT, UPDATE (`status`, `stats`, `row_count`, `completed_at`, `updated_at`) |
| `import_files` | SELECT, INSERT | SELECT |
| `import_rows` | SELECT | SELECT, INSERT, UPDATE |
| `external_refs` | SELECT | SELECT, INSERT |
| `companies`, `contacts`, `contact_channels`, `deals` | SELECT | SELECT, INSERT, UPDATE |
| `timeline_events`, `field_observations` | SELECT | SELECT, INSERT |
| `permission_attestations` | SELECT, INSERT | SELECT |
| `communication_permissions` | SELECT | SELECT, INSERT |
| `suppression_entries` | SELECT | SELECT, INSERT |
| `import_declarations` (nova, §12.9) | SELECT, INSERT | SELECT |

- **Exclusivo da web:** criar fontes, mapeamentos e jobs; enviar partes; declarar (§12.9); atestar (§10.2); cancelar um job ainda não processado (`UPDATE status` da web serve a esse comando — o worker não recebe comandos de usuário). A web **não** grava staging, registros canônicos, eventos, observações nem permissões.
- **Exclusivo do worker:** staging, consolidação, registros canônicos, eventos, observações, permissões derivadas de evidência e os contadores/resultado do job (`stats`, `row_count`, `completed_at`). O worker **não** cria jobs, não altera mapeamentos nem fontes, não atesta e não declara.
- **Sobreposição delimitada:** `import_jobs.status` é atualizável pelos dois papéis porque o ciclo de vida tem donos por transição (§12.2): a web move `uploading → queued` e `→ canceled`; o worker move `queued → processing → completed | failed`. Nenhum dos dois apaga o job.
- **Como o worker valida a autorização e o escopo do job** (`withTenant` em si só define o contexto da transação e não verifica nada além do formato — `packages/db/src/tenant.ts`; a segurança vem da combinação abaixo, que é o padrão já usado no aceite de convite):
  1. o payload da fila contém `importJobId` e `organizationId` (§12.3) — são apontadores, não credenciais: o `organizationId` serve apenas para **abrir** o contexto da transação;
  2. dentro desse contexto, o handler **recarrega o `import_job`** (§3). A RLS forçada só enxerga jobs da organização do contexto: se o `importJobId` for de outra organização, o job **não existe** para essa transação e o processamento é recusado sem ler nem gravar nenhum dado;
  3. o job recarregado é a única autoridade: dele saem `data_source_id`, `mapping_profile_id`/`column_map`, `file_sha256`, `reference_date` e o estado. Qualquer divergência entre payload e registro não tem efeito — o payload não carrega nenhum outro parâmetro de processamento;
  4. job fora de `queued` (já processado, cancelado ou em andamento por outro lote) não é reprocessado — a transição para `processing` é condicional ao estado.
  
  **O que a RLS garante — e o que ela não garante:** a RLS **não autentica** o payload nem quem o publicou; `withTenant` apenas define o contexto. A autenticidade do produtor vem da premissa do §12.3 (publicação restrita ao backend, sob credenciais de banco que o cliente não possui) e da camada de rotas (sessão, `withMember`, CSRF). O que a RLS garante é o **confinamento**: com organização divergente da do job, o job é invisível e nada acontece; e nenhum payload — legítimo ou não — faz o worker ler ou gravar dados fora da organização do job recarregado, porque todas as tabelas estão sob RLS forçada e FKs compostas. Um payload hipoteticamente injetado no nível do banco com um par válido de outra organização não produziria acesso cruzado: no máximo dispararia o processamento legítimo daquele job, na sua própria organização, ainda sujeito à transição condicional de estado (§12.10, item 4) e à idempotência (§12.11). Não se afirma, portanto, que a RLS sozinha impeça a publicação forjada — ela impede que qualquer publicação, forjada ou não, tenha efeito fora da organização do job.
- **Isolamento entre organizações:** todas as tabelas têm RLS forçada com `organization_id` e FKs compostas entre registros da mesma organização (padrão dos PRs 2.2/2.3); o papel do worker não tem `BYPASSRLS`; um job, portanto, só enxerga e só grava dados da própria organização — para processar dados de outra, seria preciso um job **daquela** organização, criado pela web dela.
- **Privilégio mínimo do worker:** os grants acima são o teto. O worker não tem `INSERT` em `import_files` (não pode forjar arquivo), não tem `UPDATE` em eventos/observações/atestados (são só inserção ou leitura), não tem grant algum em tabelas de tenancy além do necessário ao contexto e não executa migrações nem cria filas (§12.3).
- **I5 e I8** não têm garantia de banco (recursão e lista de canais, §10.6): são obrigações do serviço de permissões, executadas na mesma transação da gravação e cobertas por teste (§12.14). É o único ponto da matriz em que a garantia é de aplicação, e está registrado como tal.
- **Permissões sobre a fila (schema `pgboss`, grants do script de migração):** o schema e as filas são criados pelo papel de migração, que concede: `retorna_worker` — SELECT, INSERT, UPDATE, DELETE nas tabelas do schema; `retorna_app` — **SELECT e INSERT** (é o que permite à web enfileirar via `boss.send`, já exercido no teste de integração do worker da Etapa 0); nenhum outro papel tem acesso, e nenhum usuário da aplicação é um papel de banco — o acesso é sempre mediado pelos processos de backend.

### 12.11 Transações, idempotência, concorrência e recuperação

- **Unidade de trabalho:** o lote. Cada lote roda em **uma transação** restrita à organização, aberta pelo worker com `withTenant`, e usa `runIdempotent` (`packages/db`) com chave de negócio por (job, lote): efeito já aplicado não se repete.
- **Transição atômica de linha:** a linha só passa de `pending` para o estado final na mesma transação que grava o efeito (§7). Não existe estado "efeito gravado, linha pendente" fora de uma transação abortada — e transação abortada não grava nada.
- **Camadas de idempotência:** (1) staging único por (job, `row_number`); (2) `runIdempotent` por lote; (3) unicidades do banco — `external_refs`, `contact_channels`, `timeline_events.dedup_key`, observações repetidas ignoradas; (4) reimportação do mesmo arquivo avisada por `file_sha256`, sem duplicar (§7).
- **Concorrência:** importações simultâneas que tocam o mesmo contato usam trava transacional consultiva sobre as chaves de deduplicação normalizadas da linha, adquiridas **em ordem fixa** (evita impasse); violação de unicidade ou impasse vira `concurrent_modification` e o lote é tentado de novo, sem efeito parcial (§7). Jobs da mesma organização são independentes; jobs de organizações diferentes não compartilham travas nem dados.
- **Recuperação após queda (inclusive SIGKILL):** o pg-boss reentrega o job não confirmado; na retomada, o worker relê o estado persistido: linhas em estado final são ignoradas, linhas `pending` são reprocessadas, e o staging parcial é completado pela unicidade (job, `row_number`). Resultado exigido: **nenhuma duplicação e nenhuma perda silenciosa** — toda linha termina em exatamente um estado final, e os contadores de `stats` fecham com o total de linhas do arquivo.
- **Falha definitiva:** esgotadas as tentativas da fila, o job vai a `failed` com o motivo em `stats`; linhas já consolidadas permanecem (são fatos com origem), e o relatório parcial fica disponível. Falha nunca apaga efeito já consolidado.
- **`completed` é um estado estrito:** um job só recebe `completed` quando **nenhuma** linha permanece `pending` — todas terminaram em exatamente um estado final. Qualquer término com linhas pendentes é `failed`, com `failure_stage` (`reading` ou `consolidation`) e o motivo em `stats`. Uma importação parcialmente consolidada **nunca** é apresentada como concluída — nem no estado do job, nem nos contadores, nem no relatório (§12.12).

### 12.12 Relatório por linha e auditoria

- **Por linha** (de `import_rows` + `errors`): número da linha, situação final e motivo — criada, atualizada, ignorada por dado mais recente (D5), duplicada no arquivo, inválida (com os erros de campo/linha do §11.3) ou em conflito (com as chaves e os registros envolvidos, §12.6). Células exportadas são neutralizadas contra fórmulas (§11.3).
- **Do job** (`stats`): totais **por estado final de linha** (`committed`, `invalid`, `conflict`, `duplicate_in_file`, `skipped`) e, sempre, o total de linhas ainda `pending` — que é zero em qualquer job `completed` (§12.11). Em job `failed`, `stats` traz também `failure_stage` e o motivo, distinguindo falha na leitura (zero linhas consolidadas) de falha na consolidação (relatório parcial, com os dois grupos visíveis: o que consolidou e o que não consolidou). Completam: total de linhas, tamanho e hash do arquivo e avisos (reimportação, colunas descartadas, contatos sem permissão, limitações de reconstrução temporal dos eventos, §12.17). Sem dados pessoais nos metadados (§3).
- **Auditoria** (`audit_log`, somente inserção): criação da importação, declaração registrada, atestado (quando houver), conclusão ou falha da importação — um evento por ação (§3), com ator correto: `user` só pela web, `system` só pelo worker (`security.md` §1.1).

### 12.13 Expurgo e retenção

- **Prazo provisório (D3, até PD-13):** 30 dias após a conclusão do job, expurgam-se as **partes** (`import_files`) e o **staging** (`import_rows`).
- **Quem executa:** nenhum papel de execução tem `DELETE` nesta etapa (§12.10). O expurgo é **tarefa administrativa explícita** (papel de migração/administração, o mesmo canal das migrações — `security.md` §1), agendada e registrada em auditoria; não é atribuição da web nem do worker do pipeline.
- **O que permanece:** `import_jobs` é permanente e sem dados pessoais; a **origem permanente** (`import_job_id` + `source_row_number` em eventos, observações e permissões) sobrevive ao expurgo — `import_row_id` vira nulo pelas FKs `SET NULL` já definidas, sem manter dados da linha (§10.7, item 13 do §10.6). Declarações e atestados são registros de auditoria e **não** entram no expurgo de 30 dias.
- Prazos definitivos de retenção e o destino dos dados ao fim do contrato dependem de **PD-13** (§12.15); o desenho acima não presume prazo diferente do provisório.

### 12.14 Testes e critérios de aceite

Testes de unidade (funções puras e serviços com banco de teste), integração (Postgres 17 e Supabase local, como nos PRs anteriores) e segurança (matriz de isolamento e de privilégios). Critérios verificáveis:

1. **Arquivo acima de 20 MB:** a conclusão do upload é recusada; o job não chega a `queued`; nenhuma parte além do limite é aceita.
2. **Parte acima de 4 MiB:** recusada pela rota e pelo banco.
3. **Integridade do SHA-256:** parte adulterada após o envio (hash recalculado incrementalmente sobre as partes diverge) invalida o upload; hash declarado pelo cliente divergente do calculado no servidor não é aceito.
4. **Arquivo acima de 100 mil linhas:** erro estrutural; job `failed`; zero linhas consolidadas.
5. **Reprocessamento idempotente:** processar o mesmo job duas vezes (e reimportar o mesmo arquivo em job novo) produz exatamente um conjunto de contatos, canais, negócios, eventos e observações aplicadas; contadores idênticos.
6. **SIGKILL no worker:** matar o processo no meio de um lote e reiniciar resulta em: nenhuma duplicação, nenhuma linha perdida, toda linha em exatamente um estado final e `stats` fechando com o total do arquivo.
7. **Importações concorrentes:** dois jobs simultâneos com linhas para o mesmo contato terminam sem duplicação e sem impasse definitivo; o lote perdedor é refeito sobre o estado novo (`concurrent_modification`).
8. **D4:** linha cujas chaves apontam para registros diferentes termina `conflict`, sem mescla e sem efeito parcial; o relatório identifica chaves e registros. Reimportação com id externo divergente para a mesma identidade também é conflito.
9. **D5:** reimportar base com data de referência mais antiga não altera nenhum valor canônico (fica observação com `applied = false` e conta no relatório); com data igual ou posterior, atualiza; observação sem data não substitui valor com data.
10. **Evidência inválida ou ausente:** evidência por linha incompleta não gera permissão; canal fora de `permission_attestations.channels` é recusado pelo serviço (I8); concessão após revogação com evidência anterior à revogação é recusada (I5); contato sem evidência é importado **sem** permissão.
11. **Isolamento entre organizações:** usuário ou worker da org A não lê nem altera jobs, arquivos, linhas ou registros da org B; job com id de outra organização é inexistente no contexto (RLS) e o processamento é recusado; a matriz de privilégios do §12.10 é verificada papel a papel (grant a mais reprova o teste).
12. **Expurgo:** após o prazo provisório, partes e staging do job concluído são removidos pela tarefa administrativa; origem permanente, declarações, atestados e o próprio job permanecem; `import_row_id` das referências vira nulo sem perda da origem.
13. **Declaração:** job sem `import_declarations` não transita para `queued`; declaração com hash divergente do job é recusada; declaração com versão de texto fora da lista de aprovadas (§12.9) é recusada; worker não consegue inserir declaração (sem grant).
14. **Falha parcial:** job interrompido na consolidação com linhas pendentes termina `failed` (nunca `completed`), com `failure_stage`, contadores por estado incluindo `pending` e relatório parcial coerente com as linhas efetivamente consolidadas.
15. Validações locais completas (formato, lint, tipos, unidade) e os quatro checks do CI verdes, como nos PRs anteriores.

### 12.15 Dependências e decisões pendentes

| Item | Natureza | Bloqueia o PR 2.5? |
|---|---|---|
| PD-13 — prazos definitivos de retenção | Jurídico | **Não.** Vale o provisório de 30 dias (D3); o expurgo é desenhado sobre o prazo configurável, não sobre o número |
| PD-01 — base legal LGPD | Jurídico + produto | **Não.** Bloqueia só envios `live`; a importação registra a base informada pela controladora |
| Validação jurídica das listas de termos sensíveis (§8) | Jurídico | **Não.** Listas seguem configuração versionada e provisória |
| PD-07 — onde roda o worker | Tech lead | **Não** para o pipeline (o worker já roda local/CI desde a Etapa 0); bloqueia o deploy em staging da Etapa 5 |
| PD-08 / PD-15 — LLM | Tech lead + jurídico | **Não.** Só afetam o PR 2.10 |
| Texto oficial da declaração do responsável (§12.9) | Produto + jurídico | **Parcialmente:** a tabela e o fluxo não dependem do texto, mas o uso real exige uma versão aprovada na lista de configuração do servidor (§12.9); sem nenhuma versão aprovada, declarações não são registradas e jobs não avançam para `queued` |

Nenhuma decisão nova é necessária para implementar o PR 2.5 dentro do que já está aprovado. Divergências encontradas na implementação voltam como proposta de ajuste a este §12, com justificativa — nunca como mudança silenciosa.

### 12.16 Compatibilidade com a arquitetura atual

- **ADRs respeitados:** ADR-002 (web Next.js + worker Node dedicado), ADR-003 (Postgres/Supabase + Drizzle), ADR-004 (multi-tenancy com `organization_id` + RLS), ADR-005 (fila em Postgres com pg-boss), ADR-008 (decisões determinísticas separadas de IA — o pipeline não usa IA), ADR-009 (modelo canônico independente de CRM — o CSV continua sendo só o primeiro adaptador de `SourceRecord`, §11.1).
- **Sem infraestrutura nova:** a fila `retorna-import` usa o mesmo pg-boss, o mesmo `packages/config` e o mesmo `runIdempotent` da Etapa 0. Nenhum bucket, serviço externo ou interface genérica de conector é criado (§11.1).
- **Esquema:** o PR 2.5 precisa de **uma** tabela nova (`import_declarations`, §12.9) e dos grants correspondentes; todo o restante do esquema já existe dos PRs 2.2/2.3. Nenhuma tabela existente muda de significado.
- **Contratos preservados:** `SourceRecord`/`CanonicalCandidate` do PR 2.4 são consumidos sem alteração; as telas do PR 2.6 continuam devendo apenas o contrato do §11.5, acrescido da declaração (§12.9) — nenhuma tela é antecipada aqui.

### 12.17 Fundação de dados e a futura Conversion Intelligence

Análise de preservação — **nada é implementado nesta etapa**; o objetivo é registrar o que o pipeline já guarda, o que ele não guarda e o que fica como dependência futura, sem inventar entidades.

**O que a fundação já preserva (evidência, não hipótese):**

- **Histórico de estágios e resultados por oportunidade:** `deals` guarda `stage`, `status` (`open`/`won`/`lost`), `amount`, `currency`, `opened_at`, `closed_at`, `loss_reason_raw`/`loss_reason_code` e produtos como texto; `timeline_events` guarda os fatos da jornada (tipos incluem `proposal`, `stage_change`, `purchase`, `meeting`, `call`, `email`, `message`), cada um com origem permanente e data — é a matéria-prima para, no futuro, estudar **padrões observados** em jornadas que avançaram até proposta, negociação e fechamento.
- **Evolução de valores no tempo:** `field_observations` (D5) preserva cada valor recebido com data de referência e origem, inclusive os que não foram aplicados — sem ela, só restaria o valor atual e a trajetória se perderia.
- **Contexto e origem íntegros:** `raw` minimizado por linha, suposições registradas (fuso, DDI, moeda) e a distinção fato/inferência/desconhecido (§2) permitem auditar de onde qualquer padrão futuro foi derivado.
- **Datas, sequência e origem dos eventos:** cada evento (`stage_change`, `proposal`, `purchase` e demais tipos) é gravado com `occurred_at` (obrigatório no esquema; atividade sem data é linha inválida já no PR 2.4, nunca um evento sem tempo), `occurred_at_assumed_tz` quando o fuso foi presumido (D7), e a origem permanente (`source`, `source_ref`, `import_job_id`, `source_row_number`). A ordem de leitura é determinística: `occurred_at`, com o número da linha na fonte como desempate — ou seja, a sequência preservada é **a que a fonte apresenta**, nem mais nem menos.
- **Limitação registrada, nunca sequência inventada:** quando a fonte não permite reconstruir uma trajetória confiável — datas sem horário, vários eventos com o mesmo carimbo de tempo, fuso presumido —, o diagnóstico da importação (A10, exibido no relatório do job) registra a limitação explicitamente (ex.: "ordem intra-dia segue a ordem do arquivo; precisão temporal limitada à data"). Nenhum carimbo, ordem ou estágio intermediário é fabricado para completar a trajetória: o que a fonte não diz permanece **desconhecido** (§2, regra 2), e qualquer análise futura precisa tratar esses trechos como trajetória parcial.

**Lacunas registradas como dependências futuras (não resolvidas aqui):**

- Não existe entidade de **proposta** nem de **histórico de estágios** estruturado: proposta é um *tipo de evento* e estágio é o valor corrente do negócio, com mudanças inferíveis dos eventos `stage_change`. Se a futura Conversion Intelligence precisar de propostas como objeto (valor, itens, versões), isso exigirá decisão e migração próprias, em etapa futura.
- **Atribuição de resultado** depende de PD-11 (Etapa 8) e dos `outcomes` (fora da Etapa 2): sem desfecho registrado, não há "jornada que converteu" validada — apenas jornadas encerradas em `won`/`lost` na base importada.
- Padrões extraídos dessas jornadas serão, no máximo, **padrões observados** (correlações no histórico da própria empresa). Tratá-los como causa de conversão exigirá método e validação próprios, fora desta etapa; a fundação preserva os dados, não as conclusões.

**Conclusão da análise:** o pipeline do PR 2.5, sem nenhum campo adicional, já preserva o necessário para a análise futura de evolução comercial (estágios, propostas como eventos, resultados e trajetória de valores), desde que a importação capture os arquivos de atividades (D2) e não apenas o cadastro. As lacunas acima ficam registradas para as etapas que forem desenhar a Conversion Intelligence — nenhuma é bloqueante para o PR 2.5.

### 12.18 Plano de implementação em PRs

O §6 define o PR 2.5 como uma entrega; para manter o padrão do projeto (PRs pequenos, verificáveis e com aprovação própria), a implementação se divide em quatro PRs sequenciais. Cada um exige aprovação explícita antes do merge, como nos PRs anteriores.

| PR | Entrega | Critérios objetivos de aceite |
|---|---|---|
| **2.5a** | Esquema: tabela `import_declarations` (FK composta com hash, só inserção, RLS) + grants do §12.10; definição da fila `retorna-import` em `packages/config` | Matriz de isolamento inclui a tabela nova; declaração com hash divergente recusada; worker sem `INSERT` em declarações; `drizzle-kit check` e CI verdes |
| **2.5b** | Web: criação do job, upload em partes, SHA-256 incremental no servidor, limites de 20 MB e de parte, declaração do responsável, enfileiramento; cancelamento pelo usuário | Critérios 1, 2, 3 e 13 do §12.14 em teste de integração; job sem declaração não enfileira; declaração com versão de texto fora da lista de aprovadas não enfileira; hash do cliente nunca é aceito sem recálculo |
| **2.5c** | Worker: leitura em streaming, staging retomável, consolidação idempotente (D4, D5, eventos, restritos), relatório e `stats` | Critérios 4 a 9 e 14 do §12.14, incluindo SIGKILL e concorrência; reimportação sem duplicar; conflito sem mescla |
| **2.5d** | Permissões na consolidação: evidência por linha, atestado, obrigações I5/I8 no serviço `policy`; expurgo administrativo de partes e staging | Critérios 10, 11 e 12 do §12.14; contato sem evidência importado sem permissão; expurgo preserva origem permanente e registros de auditoria |

Fora destes PRs: telas (PR 2.6 — o 2.5b entrega só rotas e serviços), elegibilidade (2.7), Context Engine (2.8) e qualquer uso de LLM (2.10).

### 12.19 Anti-ressurreição (Etapa 2.7c-2)

Documento próprio: `docs/development/etapa-2-7c-2.md`.

- **Gate `isErasureSuppressed`** (`packages/core/src/policy/suppression.ts`): primeira instrução de `consolidateContactRow` (antes de `resolveContact` e `resolveCompany`) e de `consolidateActivityRow` (antes de `resolveContact` e de qualquer escrita em `timeline_events`). Bloqueia a linha inteira se QUALQUER identificador (e-mail, telefone, `external_ref` da mesma origem) tiver block vigente com `effect = 'block'`, `channel = 'all'`, `purpose = 'all'`, `reason = 'erasure'`, em qualquer versão do keyring. Blocks de outros motivos (`opt_out`, `legal`) não bloqueiam a consolidação; só blocks vigentes contam.
- **Linearização:** o gate roda DEPOIS dos advisory locks em lote da consolidação (mesmas chaves e ordem de D12, `pg_advisory_xact_lock(hashtext('import:' || key))`) e DENTRO da mesma transação, em `READ COMMITTED` — a releitura pós-lock vê toda supressão confirmada antes dele. Erro no gate aborta a transação inteira (rollback total, nunca pular a linha).
- **Status terminal `erasure_suppressed`** (migration 0020): `pending → erasure_suppressed`, sem saída. A linha bloqueada tem ids nulos, `errors = [{ level: 'row', code: 'erasure_suppressed' }]`, `raw = '{}'`, `normalized = NULL`. `stats.erasureSuppressed` conta as linhas; o audit `import.completed` carrega só a contagem agregada. Diagnóstico (2.6b) exibe status + código, sem conteúdo.
- **Keyring do worker:** `SUPPRESSION_HMAC_KEYS` e `SUPPRESSION_HMAC_CURRENT_VERSION` são obrigatórias em `workerEnvSchema`; o worker falha rápido na inicialização sem elas (`EnvValidationError` / `SuppressionKeysError`) e nunca roda sem keyring válido. O keyring é o mesmo objeto do parse na inicialização até o gate. Rotação: adição worker-primeiro, remoção web-primeiro após prova por consulta (ver o documento próprio, § "Rotação de keyring").
- **Fronteira de staging:** `stageImport` ocorre ANTES da transação que adquire os locks; o gate protege a consolidação canônica e limpa o conteúdo das linhas bloqueadas, mas NÃO elimina imediatamente staging de jobs abandonados nem bytes de arquivos — isso é a 2.7c-3 + PD-13. Não afirmar que D12 elimina bytes de jobs futuros ou abandonados.
- **Testes:** 14 funcionais (§8.1 da especificação, com o 13 dividido em 13/13b) + 3 concorrentes (A, B1, B2) com prova via `pg_locks`, sem `sleep` arbitrário, em `packages/core/test/import-consolidation.int.test.ts`.
