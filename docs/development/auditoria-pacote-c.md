# Auditoria — Pacote C (MFA, PII inbound, segredo, cadência por lead)

Fecha os médios restantes das auditorias da fase WhatsApp e da segurança
das telas que eram código viável. Sem envio real, sem conta nova, sem
dado real. Nenhum gate fecha com esta fatia.

## MFA TOTP completo (enrollment + guard)

- Tela **Conta**: ativar verificação em duas etapas (QR Code ou chave
  manual, confirmação com código de 6 dígitos), verificar a sessão
  (step-up) e remover o fator. Rotas `/api/me/mfa` (+ `enroll`,
  `verify`, `unenroll`), sempre na própria sessão revalidada, com rate
  limit próprio por IP+e-mail. Nenhum segredo TOTP é guardado por nós —
  o segredo do cadastro aparece uma vez, só ao próprio usuário.
- **Login com senha**: com fator verificado, a sessão nasce `aal1` e a
  tela pede o código antes de entrar (step-up para `aal2`). Sem
  conseguir confirmar o estado do MFA, o login **falha fechado** (503,
  sessão encerrada) — nunca entrega `aal1` utilizável no escuro.
- **aal1 com fator não acessa organização**: quem tem fator verificado
  e sessão `aal1` (senha sem código, magic link, sessão antiga) é
  recusado em página e API de organização (`requireUser`); só a tela
  **Conta** e as rotas de MFA abrem, para verificar a sessão. Magic
  link com step-up pendente cai na Conta. Erro ao consultar o nível
  também falha fechado.
- **Autenticação recente** (`amr` ≤ 10 min) para cadastrar fator novo,
  confirmar cadastro novo e remover fator; step-up de fator já
  verificado não exige (é a própria prova).
- **Guard liberável**: a trava de boot que recusava
  `AUTH_REQUIRE_MFA_FOR_ADMINS=true` fora de local/test foi removida —
  o enrollment que faltava agora existe. Com a política ligada,
  owner/admin sem sessão `aal2` recebe `mfa_required` nas ações
  sensíveis (convites/membros) e a tela Conta continua acessível para
  cadastrar/verificar. Ligar a política continua decisão operacional:
  cadastrar owner/admin antes ou logo após ligar.
- **Limite declarado**: perda do aparelho autenticador é recuperação
  operacional no painel do Supabase Auth (remover o fator do usuário);
  não há códigos de recuperação no produto nesta fatia.

## PII fora da fila inbound

- O webhook autenticado grava telefone/corpo em
  `app.whatsapp_inbound_events` (migration 0031), sob RLS forçada da
  organização da instância, e enfileira só
  `{ organizationId, inboundEventId }` — a fila pg-boss não tem RLS e
  não carrega mais PII em texto claro.
- O worker lê o evento, processa (conversa, sinal, opt-out atômico) e
  **apaga a linha** (DELETE só do papel worker): retenção mínima.
  Falha mantém o evento para o retry; replay é protegido pela
  idempotência de `whatsapp_messages`. Payload antigo com PII é
  descartado pelo handler novo (formato inválido, sem retry).
- Grants mínimos: web `SELECT, INSERT`; worker `SELECT, DELETE`;
  monitor sem acesso. Matriz de isolamento cobre a tabela nova.
- **Expurgo por idade**: evento staged com mais de **1 dia** sem
  processamento é apagado no tique do varredor (função controlada
  `purge_stale_whatsapp_inbound_events`, policy estreita do migrador
  só para eventos antigos; retry da fila é de minutos).
- **Webhook inválido é ignorado com 200** (JSON inválido, campos
  ausentes/fora dos limites): erro faria o provedor repetir um evento
  que nunca seria aceito. Segredo errado segue 401 e sem
  configuração segue 404.

## Segredo do webhook

- `WHATSAPP_WEBHOOK_SECRET` exige **mínimo de 32 caracteres** no boot
  (antes 16). Segredo configurado mais curto recusa o boot — trocar o
  segredo no provedor e no ambiente juntos ao atualizar.
- Segue aberto (declarado): rate limit na rota do webhook e prova de
  que a Z-API envia o header customizado — validar com evento real
  antes de ligar o recebimento.

## Cadência por lead

- A abordagem é única por **contato + canal** (unique
  `whatsapp_approaches_lead`), não por lista: nova lista do mesmo lead
  mostra a mesma conversa e a cadência de 3 **não reinicia**.
- A migration consolida duplicadas existentes (listas diferentes):
  mantém a de maior passo, move as mensagens, soma os passos
  consumidos (teto 3) e aplica **precedência de estados**: o estado
  mais terminal de qualquer duplicada vence (`handed_off` >
  `opted_out` > `handoff_ready` > `not_interested` > `replied` >
  `cadence_exhausted`), com qualificação coerente e `handed_off_by/at`
  preservados — fusão nunca devolve lead a `ready`. Policies
  temporárias do migrador só durante a consolidação, removidas na
  mesma migration.

## Ordem de deploy

Worker novo → migrate 0031 → web nova. Web antiga com worker novo
enfileiraria payload com PII, que o handler novo descarta; worker
antigo com web nova não entende o payload só-ids. Janela curta e sem
recebimento real ligado hoje (nenhuma conta/instância conectada).
