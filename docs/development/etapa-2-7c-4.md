# Etapa 2.7c-4 — Porta do titular, raw restrito, retenção e gate de autoconfirmação

Fatia cirúrgica sobre a `main` (006efa7), sem fundação nova: usa a cadeia
de exclusão existente (D12/2.7c-1/2.7c-5), a máscara de canais vigente
(PD-10) e os mecanismos de expurgo já parametrizados. Nenhum prazo
jurídico é embutido (PD-13 segue aberto) e nenhuma configuração
hospedada é afirmada sem verificação.

## 1. Porta mínima do titular (API, sem tela)

- `GET /api/organizations/:orgId/contacts/:contactId/export` — exporta os
  dados do contato em JSON (download). Somente `owner`/`admin`, e-mail
  confirmado e autenticação recente (`amr` ≤ 10 min, padrão das ações
  sensíveis). Canais **mascarados** conforme a política vigente (PD-10:
  nenhum papel recebe canal completo; revelar exige fluxo próprio ainda
  pendente — corte declarado). A exportação grava auditoria
  `contact.exported` na mesma transação, só com contagens (sem PII).
  Contato de outra organização ou UUID inválido: 404, sem vazar
  existência. **A exportação é parcial por desenho e declara os cortes
  no próprio payload** (`scope`): canais mascarados, permissões só as
  vigentes (substituídas fora), negócios até 20 e linha do tempo até
  10 eventos recentes (só tipo/direção/data), com `returned`/`total`/
  `truncated`; fora do payload ficam valores brutos de importação,
  valores restritos/sensíveis, staging, corpos de mensagens WhatsApp e
  abordagens, candidatos/snapshots de recuperação, log de auditoria e
  entradas de supressão. Não é cópia integral do que o sistema guarda.
- `POST /api/organizations/:orgId/contacts/:contactId/erasure` —
  solicita a exclusão reusando `eraseContact` (supressões
  anti-ressurreição, auditoria, expurgo de arquivos e executor
  assíncrono acima do teto síncrono). Corpo opcional:
  `{ reasonCode?, requestRef? }` (padrão `titular_request`). Mesmo
  papel/reauth da exportação. Idempotente: repetir após a exclusão
  responde `200 {status:"already_erased"}`; solicitação assíncrona ativa
  responde `202` com o mesmo `requestId`. Erros mapeados: 400 entrada,
  403 papel/reauth, 404 inexistente nesta organização, 409
  ocupado/instável (retry), 503 chave indisponível/timeout (fail-closed).
- **Corte:** sem tela nesta fatia — a porta é a API autenticada acima;
  a tela entra quando houver desenho aprovado, sem mudar o contrato.

## 2. Valor restrito fora do `raw` canônico

O `raw` do candidato incluía as colunas `restricted` e era persistido em
`contacts.raw`/`timeline_events.raw`, contra o D13 (restrito separado,
só staging + marca). Correção na origem: `rawValues` só leva colunas
mapeadas para campo canônico; o valor restrito vive apenas em
`restricted` (staging da importação, expurgável) e na marca
`has_sensitive_data`. A migration 0032 faz o scrub do legado: remove de
`contacts.raw`/`timeline_events.raw` as chaves classificadas
`restricted`/`sensitive` nas declarações de importação da organização.
Staging (`import_rows`) não é tocado pelo scrub — é a evidência
separada, com expurgo próprio.

## 3. Retenção executável parametrizada (PD-13)

O varredor roda no tique existente do executor assíncrono do worker e
só executa os prazos **explicitamente definidos por env**; sem env ou
com env vazia, nada executa (fail-closed). Valor inválido recusa o boot
do worker. Pisos de segurança contra prazo curto demais por engano
(validados na env, no núcleo e no banco; não são o prazo jurídico
PD-13, que pode ser maior): solicitações de exclusão ≥ 365 dias,
`raw` ≥ 30 dias, inbound ≥ 7 dias. As policies do migrador das funções
de retenção enxergam só linhas além do piso de idade correspondente
(e, nas de exclusão, só terminais sob o GUC sentinela da função).

| Env (worker) | Expurgo |
|---|---|
| `RETENTION_ERASURE_REQUESTS_DAYS` | `app.purge_erasure_requests(days)` (0029): solicitações de exclusão terminais além do prazo |
| `RETENTION_RAW_DAYS` | `app.purge_expired_raw(days)` (0032): limpa `contacts.raw`/`timeline_events.raw` antigos (canônico permanece) |
| `RETENTION_INBOUND_DAYS` | `app.purge_expired_inbound(days)` (0032): apaga eventos inbound do WhatsApp não processados além do prazo |

As funções validam o piso no banco e só o papel worker executa.
**Cortes:** partes/staging de importação seguem no expurgo próprio
parametrizado (`purge:imports --days`); corpo de `whatsapp_messages`
(evidência da cadência) não é apagado aqui. Definir os prazos é decisão
jurídica/operacional (PD-13), registrada fora do código.

## 4. Gate de autoconfirmação em produção

`AUTH_EMAIL_CONFIRMATION_REQUIRED` (web): declaração explícita de que o
provedor de Auth exige confirmação de e-mail no cadastro (autoconfirm
desligado no painel — configuração hospedada que o código não verifica
e não afirma). **Produção recusa o boot** sem `true` explícito. Staging
de demonstração pode declarar `false` e segue funcionando; local/test
não exigem declaração. Antes de qualquer deploy de produção: conferir o
painel do provedor e só então declarar `true`.

## Migration 0032

Allowlist de auditoria (`contact.exported`), scrub do `raw` legado,
policies estreitas do migrador e as duas funções de retenção. Sem
mudança de tabelas; journal crescente (idx 32).
