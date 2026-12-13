import type { Job } from 'pg-boss';
import type { SuppressionKeyring } from '@retorna/core/config';
import { processWhatsAppInboundEvent } from '@retorna/core/messaging';
import type { Database } from '@retorna/db';

/**
 * Handler da fila `retorna-whatsapp-inbound` (Pacote C): o payload só
 * tem ids — telefone/corpo vivem em `app.whatsapp_inbound_events` sob
 * RLS e são apagados após o processamento. Aqui, em contexto de sistema
 * (papel worker), a resposta é gravada, o sinal classificado e o opt-out
 * aplicado (revogação + supressão). Payload inválido (incl. formato
 * antigo com PII) é descartado sem retry; erro transitório lança para
 * o pg-boss repetir. Log sem PII (só desfecho e sinal).
 */

export interface WhatsAppInboundPayload {
  organizationId: string;
  inboundEventId: string;
}

function parsePayload(data: unknown): WhatsAppInboundPayload | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const fields = ['organizationId', 'inboundEventId'] as const;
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
      const result = await processWhatsAppInboundEvent(
        db,
        payload.organizationId,
        opts.keyring,
        payload.inboundEventId,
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
