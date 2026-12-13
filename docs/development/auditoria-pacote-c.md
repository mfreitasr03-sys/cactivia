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
  tela pede o código antes de entrar (step-up para `aal2`).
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
  consumidos (teto 3) e opt-out de qualquer uma prevalece, salvo
  handoff já feito. Policies temporárias do migrador só durante a
  consolidação, removidas na mesma migration.

## Ordem de deploy

Worker novo → migrate 0031 → web nova. Web antiga com worker novo
enfileiraria payload com PII, que o handler novo descarta; worker
antigo com web nova não entende o payload só-ids. Janela curta e sem
recebimento real ligado hoje (nenhuma conta/instância conectada).
