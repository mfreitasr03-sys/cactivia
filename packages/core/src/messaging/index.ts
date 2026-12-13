// Módulo `messaging` — abordagem WhatsApp do candidato priorizado:
// cadência de até 3 mensagens, portão de envio com elegibilidade
// revalidada, sinais de interesse, handoff só com interesse e porta de
// provedor substituível (Z-API hoje, oficial depois). Envio desligado
// por padrão; nada sai sem flag, credencial e permissão vigentes.
export {
  FakeWhatsAppProvider,
  WhatsAppProviderError,
  ZApiWhatsAppProvider,
  normalizeWhatsAppDestination,
  type WhatsAppProvider,
  type WhatsAppSendInput,
  type WhatsAppSendResult,
} from './provider';
export {
  WHATSAPP_CADENCE_MAX_STEPS,
  classifyInterestSignal,
  decideWhatsAppSendGate,
  type InterestSignal,
  type SendGateBlock,
  type SendGateInput,
} from './signals';
export {
  WHATSAPP_WRITE_ROLES,
  WhatsAppError,
  getWhatsAppConversation,
  handOffWhatsAppApproach,
  processWhatsAppInboundEvent,
  purgeStaleWhatsAppInboundEvents,
  recordInboundWhatsAppMessage,
  stageWhatsAppInboundEvent,
  sendNextWhatsAppMessage,
  startWhatsAppApproach,
  type InboundWhatsAppResult,
  type WhatsAppApproachView,
  type WhatsAppConversationView,
  type WhatsAppErrorCode,
  type WhatsAppMessageView,
  type WhatsAppSendOutcome,
} from './service';
