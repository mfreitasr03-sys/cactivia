# Fase WhatsApp — abordagem, cadência e qualificação

Decisão de Marlon: construir a fase de abordagem por WhatsApp com tela e
provedor Z-API, **sem envio real** nesta fatia — sem conta, sem QR, sem
segredo no repositório. O envio nasce **desligado por padrão** e só liga
com flag explícita + provedor + credenciais completas no ambiente.

## O que foi construído

- **Tela de conversa** no candidato da lista priorizada
  (`/o/[orgId]/reativacao/[listId]/[contactId]`): estado da abordagem,
  cadência de até 3 mensagens com estado por mensagem, balões de ida e
  volta, sinais de interesse da resposta, rascunhos editáveis e entrega
  ao vendedor.
- **Cadência de 3 mensagens por lead** (regra de Marlon, agora registrada
  no código e no banco): a quarta tentativa é bloqueada no portão.
  Qualquer resposta do lead pausa a cadência para revisão humana.
- **Sinais de interesse** determinísticos e conservadores
  (`classifyInterestSignal`): interesse claro, sem interesse, opt-out
  (precedência total) ou desconhecido. Ambiguidade nunca vira interesse.
- **Portão de qualificação**: handoff ao vendedor só com interesse
  demonstrado — imposto no serviço e por check no banco. Proposta e
  fechamento continuam do vendedor; a CactivIA não cria propostas.
- **Porta de provedor substituível** (`WhatsAppProvider`): adaptador
  Z-API (`POST /instances/{id}/token/{token}/send-text`, header
  `Client-Token`, corpo `{phone, message}`) e provedor falso para
  testes. Trocar pela API oficial da Meta é outro adaptador, sem tocar
  cadência, portão ou tela.
- **Webhook de recebimento** (`/api/webhooks/whatsapp/zapi`): exige
  segredo compartilhado (`x-webhook-secret`) + organização da instância
  no ambiente; sem isso responde 404. Ignora mensagens próprias e de
  grupo; idempotente pelo id do provedor. Opt-out revoga a permissão e
  cria supressão no mesmo ato.
- **Persistência** (migration 0030): `app.whatsapp_approaches` e
  `app.whatsapp_messages`, RLS forçada, FKs compostas por organização,
  grants só de `retorna_app`, sem DELETE (exclusão do titular apaga por
  cascata do contato).

## Portão de envio (toda mensagem, sem exceção)

1. `WHATSAPP_SENDING_ENABLED=true` explícito (padrão: desligado);
2. provedor configurado com credenciais completas;
3. abordagem não terminal e sem resposta do lead;
4. cadência abaixo de 3;
5. **elegibilidade revalidada no instante** (permissão vigente,
   supressão e opt-out) — a foto da lista nunca autoriza envio.

Tentativa bloqueada ou falha fica registrada com a decisão de
elegibilidade e auditoria (`whatsapp_message.blocked/attempted/sent/
failed/received`, `whatsapp_approach.started/handed_off`), sem destino
completo. Idempotência por chave da tentativa: repetir a chave nunca
reenvia. Decisão e registro acontecem na mesma transação sob trava da
abordagem, com o passo da cadência reservado antes da chamada ao
provedor: envio concorrente é bloqueado, resposta/opt-out serializa com
o envio, e falha ambígua do provedor (timeout de 10s, rede, 5xx — pode
ter aceitado) consome o passo reservado, sem reenviar o mesmo passo nem
furar o teto de 3; recusa definitiva devolve o passo. Opt-out grava
mensagem, revogação e supressão atomicamente, é terminal (interesse
posterior não ressuscita) e replay reaplica a revogação. Palavra solta
('sim', 'quero', 'interesse') não é interesse — vira desconhecido para
revisão humana. A resposta HTTP do provedor só prova aceite/fila — entrega e
leitura vêm por webhook e não são afirmadas na tela.

## Variáveis de ambiente (só nomes)

- `WHATSAPP_SENDING_ENABLED` — `true`/`false`; ausente = desligado.
- `WHATSAPP_PROVIDER` — hoje só `zapi`.
- `ZAPI_INSTANCE_ID`, `ZAPI_INSTANCE_TOKEN`, `ZAPI_CLIENT_TOKEN` —
  credenciais da instância/conta, só no gerenciador da plataforma.
- `ZAPI_BASE_URL` — opcional (padrão do provedor).
- `WHATSAPP_WEBHOOK_SECRET` (≥32) e `WHATSAPP_WEBHOOK_ORGANIZATION_ID`
  — juntos ou nenhum; sem eles o webhook responde 404.

Flag ligada sem provedor/credencial completa recusa o boot.

## O que NÃO está pronto (precisão)

- **Conta/instância Z-API**: não criada, nenhum QR lido, nenhum número
  conectado, nenhum envio real feito ou testado contra o provedor.
- **Base legal (PD-01)** e texto oficial de declaração para dado real:
  pendentes. Sem eles, ligar a flag em ambiente com dado real não é
  autorizado por esta fatia.
- **Aprovação Meta / API oficial**: não iniciada; o adaptador é
  substituível justamente para essa troca futura.
- Agendamento automático da cadência (intervalos entre as 3 mensagens),
  janela de 24h/templates oficiais, mídia/áudio, multi-instância por
  organização e status entregue/lido por webhook: fora desta fatia.
- Retenção das mensagens: depende de PD-13, como o resto da Etapa 2.

## Testes

- Unidade: sinais, portão, provedor falso, adaptador Z-API com fetch
  injetado (URL, header, corpo, erro sem segredo), ambiente desligado
  por padrão e boot recusado com flag sem credencial.
- Integração (Postgres): desligado bloqueia e registra; ligado com
  provedor falso envia; idempotência; interesse libera handoff e pausa
  a cadência; opt-out revoga + suprime; sem evidência nunca envia;
  cadência para em 3; isolamento entre organizações.
