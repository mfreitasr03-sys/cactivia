import type { Job } from 'pg-boss';
import type { SuppressionKeyring } from '@retorna/core/config';
import { recordInboundWhatsAppMessage } from '@retorna/core/messaging';
import type { Database } from '@retorna/db';

/**
 * Handler da fila `retorna-whatsapp-inbound`: o webhook autenticado só
 * enfileira; aqui, em contexto de sistema (papel worker), a resposta do
 * lead é gravada, o sinal classificado e o opt-out aplicado (revogação +
 * supressão). Payload inválido é descartado sem retry; erro transitório
 * lança para o pg-boss repetir. Log sem PII (só desfecho e sinal).
 */

export interface WhatsAppInboundPayload {
  organizationId: string;
  phone: string;
  body: string;
  provider: string;
  providerMessageId: string;
}

function parsePayload(data: unknown): WhatsAppInboundPayload | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const fields = ['organizationId', 'phone', 'body', 'provider', 'providerMessageId'] as const;
  for (const field of fields) {
    if (typeof d[field] !== 'string' || !(d[field] as string).trim()) return null;
  }
  return d as unknown as WhatsAppInboundPayload;
}

export function whatsappInboundHandler(db: Database, opts: { keyring: SuppressionKeyring }) {
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const payload = parsePayload(job.data);
      if (!payload) {
        console.error(JSON.stringify({ event: 'whatsapp_inbound_invalid_payload' }));
        continue;
      }
      const result = await recordInboundWhatsAppMessage(
        db,
        payload.organizationId,
        opts.keyring,
        payload,
      );
      console.info(
        JSON.stringify({
          event: 'whatsapp_inbound_processed',
          outcome: result.outcome,
          signal: result.signal,
        }),
      );
    }
  };
}
