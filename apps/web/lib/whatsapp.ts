import { ZApiWhatsAppProvider, type WhatsAppProvider } from '@retorna/core/messaging';
import { getEnv } from './env';

/**
 * Provedor de WhatsApp do processo web, montado só do ambiente.
 * Sem flag ligada + provedor + credenciais completas, devolve null e o
 * portão de envio bloqueia — nunca um provedor pela metade.
 */
export function getWhatsAppProvider(): WhatsAppProvider | null {
  const env = getEnv();
  if (
    !env.WHATSAPP_SENDING_ENABLED ||
    env.WHATSAPP_PROVIDER !== 'zapi' ||
    !env.ZAPI_INSTANCE_ID ||
    !env.ZAPI_INSTANCE_TOKEN ||
    !env.ZAPI_CLIENT_TOKEN
  ) {
    return null;
  }
  return new ZApiWhatsAppProvider({
    instanceId: env.ZAPI_INSTANCE_ID,
    instanceToken: env.ZAPI_INSTANCE_TOKEN,
    clientToken: env.ZAPI_CLIENT_TOKEN,
    baseUrl: env.ZAPI_BASE_URL,
  });
}

export function whatsappConfig(): { sendingEnabled: boolean; providerConfigured: boolean } {
  return {
    sendingEnabled: getEnv().WHATSAPP_SENDING_ENABLED,
    providerConfigured: getWhatsAppProvider() !== null,
  };
}
