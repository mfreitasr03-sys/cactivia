/** Rótulos da abordagem WhatsApp: código estável → linguagem simples. */

export const WHATSAPP_STATUS_LABELS: Record<string, string> = {
  ready: 'Pronta para abordar',
  blocked: 'Bloqueada pela permissão',
  sending: 'Enviando…',
  awaiting_reply: 'Aguardando resposta',
  replied: 'Respondeu — revisar',
  handoff_ready: 'Interesse demonstrado — entregar ao vendedor',
  handed_off: 'Entregue ao vendedor',
  not_interested: 'Sem interesse',
  opted_out: 'Pediu para parar (opt-out)',
  cadence_exhausted: 'Cadência de 3 mensagens concluída',
  failed: 'Falha no envio — tentar de novo',
};

export const WHATSAPP_SIGNAL_LABELS: Record<string, string> = {
  interested: 'Sinal de interesse',
  not_interested: 'Sinal de sem interesse',
  opted_out: 'Pediu para parar',
  unknown: 'Resposta sem sinal claro — revisar',
};

export const WHATSAPP_MESSAGE_STATUS_LABELS: Record<string, string> = {
  blocked: 'Bloqueada no portão — não saiu',
  queued: 'Na fila do provedor',
  sent: 'Aceita pelo provedor',
  delivered: 'Entregue',
  read: 'Lida',
  received: 'Recebida',
  failed: 'Falhou',
};

export const WHATSAPP_BLOCK_LABELS: Record<string, string> = {
  sending_disabled: 'Envio desligado neste ambiente — nenhuma mensagem saiu.',
  provider_not_configured: 'Provedor de WhatsApp não configurado — nenhuma mensagem saiu.',
  cadence_exhausted: 'Cadência de 3 mensagens já concluída para este lead.',
  approach_terminal: 'Esta abordagem já foi encerrada ou entregue.',
  reply_received: 'O lead já respondeu — a cadência pausa para revisão humana.',
  eligibility_not_granted: 'Permissão não confirmada na revalidação do envio — mensagem bloqueada.',
};

/**
 * Rascunhos editáveis da cadência (o operador revisa antes de enviar).
 * Sem fato inventado sobre o lead: texto neutro, com saída fácil (opt-out).
 */
export const WHATSAPP_CADENCE_DRAFTS: readonly string[] = [
  'Olá! Tudo bem? Vi que conversamos um tempo atrás e queria retomar o contato. Ainda faz sentido falarmos sobre isso? Se preferir não receber mensagens, é só responder PARAR.',
  'Oi! Passando para saber se você conseguiu ver minha mensagem anterior. Quer que eu te mande mais detalhes por aqui? Se não quiser mais contato, responda PARAR.',
  'Última tentativa por aqui: se ainda tiver interesse, me responde que eu te passo os próximos passos. Se não fizer sentido, sem problema — responda PARAR que não chamo mais.',
];
