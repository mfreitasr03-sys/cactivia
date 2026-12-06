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
| **2.5** | Pipeline: upload, filas, staging, consolidação idempotente, permissões, relatório | Reimportar não duplica; queda do worker não duplica nem perde; conflito não mescla; D5 respeitado; atestado inválido recusado | Integração com SIGKILL; importações concorrentes; reprocessamento de lote |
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

