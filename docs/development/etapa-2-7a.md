# Etapa 2.7a — Infraestrutura HMAC e serviço de supressão

Implementação do desenho de `docs/architecture/security.md` §§4.1/4.2 sobre o
esquema do PR 2.3 (`suppression_entries`, migrações 0008/0009). Sem motor de
elegibilidade (2.7b) e sem exclusão de contato (2.7c).

## Configuração das chaves

| Variável | Formato |
|---|---|
| `SUPPRESSION_HMAC_KEYS` | `v1:<base64>,v2:<base64>` — cada chave com exatamente 32 bytes |
| `SUPPRESSION_HMAC_CURRENT_VERSION` | a versão usada nas gravações novas, ex.: `v2` |

Definidas no cofre de segredos do ambiente (nunca no repositório). Sem as
duas variáveis, o keyring é nulo e **todo o serviço de supressão falha
fechado** (`keys_unavailable`): nada é criado nem resolvido. Gerar uma chave
local: `openssl rand -base64 32`.

## Identidade e normalização

`HMAC-SHA256(chave[versão], "suppression" | organization_id | tipo | valor)`
— o canal não entra: `whatsapp` e `phone` do mesmo número compartilham o
identificador (tipo `phone`); `email` é tipo separado.

- **E-mail**: NFC, sem espaços nas pontas, minúsculas integrais (a regra do
  banco para `contact_channels`). Pontos e aliases (`+tag`) são preservados.
- **Telefone**: E.164 via o normalizador canônico da ingestão, **sem** a
  suposição de país da D7 — número sem código de país explícito (`+` ou `00`)
  é recusado. Uma supressão não nasce de número presumido.

## Rotação de chaves

`value_hmac` e `key_version` são a identidade da cadeia (FK composta de
`supersedes_id`): **recalcular HMACs históricos é proibido**. A estratégia
implementada é a convivência de versões:

- gravações novas usam a versão atual;
- substituições (block revisado, release) herdam HMAC e versão do alvo;
- a resolução calcula o HMAC em **todas** as versões configuradas e reconhece
  entradas antigas enquanto a versão delas estiver no keyring;
- aposentar uma versão só é seguro quando nenhuma entrada vigente a usa ou
  quando todas as suas entradas expiraram (`retain_until`). Migrar a
  identidade de uma cadeia existente (nova raiz vinculada por auditoria)
  exigirá desenho e PR próprios — não implementado aqui, por decisão de
  escopo. Uma rotação nunca transforma bloqueado em liberado: sem a versão
  da entrada, a resolução não a encontra e o consumidor deve falhar fechado.

## Fluxos

- **Block (web)**: membro `owner`/`admin`/`operator`, ator do contexto
  autenticado; a migração 0013 concede INSERT à web sob política que exige
  `created_by` = usuário da transação e, em substituições, `reviewed_by` =
  o próprio usuário. Auditoria `suppression.block_created` sem destino, sem
  HMAC e sem chave nos metadados.
- **Block (sistema)**: fluxos do worker (ex.: opt-out inbound) com ator
  `system`, sob a política original do worker.
- **Release (web)**: referencia o block, copia canal/finalidade dele
  (igualdade exata também pela FK), exige justificativa; o revisor é o
  usuário autenticado. Release não concede permissão nem apaga histórico.
- **Revogação → supressão**: `revokePermissionWithSuppression` (sistema)
  anexa a revogação à cadeia de permissões, cria o block do alcance pedido
  e grava as duas auditorias **na mesma transação** — qualquer falha desfaz
  tudo.
