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
| **D6** | Importar: `owner`, `admin`, `operator`. Atestar: `owner`, `admin`, com reautenticação de no máximo 10 minutos. Evidência do atestado: referência obrigatória; anexo opcional |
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

Reclamação formal, disputa ou litígio, cobrança e inadimplência, cancelamento por insatisfação, dados de saúde, e qualquer coluna marcada como sensível no mapeamento. A lista é configuração versionada e precisa de validação jurídica antes de produção. Dados das categorias especiais da LGPD (art. 5º, II) **não** devem ser mapeados; se detectados, a coluna é rejeitada no mapeamento.

## 9. Limites e dependências provisórias

| Item | Valor provisório | Depende de |
|---|---|---|
| Tamanho do arquivo | 20 MB, 100 mil linhas | Medição no PR 2.5 |
| Retenção do arquivo bruto e staging | 30 dias após conclusão | PD-13 |
| Retenção do HMAC de supressão | Enquanto houver justificativa jurídica | PD-13, PD-01 |
| Reautenticação para atestado | ≤ 10 minutos | — |
| Lista de dados sensíveis | §8 | Jurídico |
| Bibliotecas | `csv-parse`, `libphonenumber-js` (introduzidas no PR 2.4) | Aprovação do PR |
| Segredo novo | `SUPPRESSION_HMAC_KEYS` (versionado) | PR 2.3 |
| Base legal | Registrada como informada pela controladora | PD-01 (bloqueia só envio) |
| LLM | Nenhum nesta etapa até o PR 2.10 | PD-08, PD-15 |
