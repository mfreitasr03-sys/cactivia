import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { getEnv } from '../../../../../lib/env';
import { readJson } from '../../../../../lib/http';
import { stageWhatsAppInboundEvent } from '@retorna/core/messaging';
import { getDb } from '../../../../../lib/db';
import { publishWhatsAppInbound } from '../../../../../lib/queue';

/**
 * Webhook de recebimento Z-API. Sem segredo + organização configurados no
 * ambiente, responde 404 (fail-closed): nenhuma resposta de lead entra sem
 * autenticação do canal. O segredo vai no header x-webhook-secret,
 * configurado no provedor junto da URL; comparação em tempo constante.
 * Mensagens próprias (fromMe) e de grupo são ignoradas. Telefone/corpo
 * são gravados em `app.whatsapp_inbound_events` sob RLS (Pacote C) e a
 * fila carrega só ids: quem grava conversa, sinal e opt-out é o worker,
 * em contexto de sistema (auditoria system e supressão são do worker).
 */
export async function POST(request: NextRequest) {
  const env = getEnv();
  const secret = env.WHATSAPP_WEBHOOK_SECRET;
  const organizationId = env.WHATSAPP_WEBHOOK_ORGANIZATION_ID;
  if (!secret || !organizationId) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const provided = request.headers.get('x-webhook-secret') ?? '';
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try {
    body = await readJson(request);
  } catch {
    // Payload inválido é ignorado com 200: erro faria o provedor repetir
    // um evento que nunca vai ser aceito (retry infinito sem ganho).
    return NextResponse.json({ outcome: 'ignored' });
  }
  if (body.fromMe === true || body.isGroup === true) {
    return NextResponse.json({ outcome: 'ignored' });
  }
  const text =
    body.text && typeof body.text === 'object'
      ? ((body.text as { message?: unknown }).message ?? '')
      : '';
  const phone = typeof body.phone === 'string' ? body.phone : '';
  const providerMessageId = typeof body.messageId === 'string' ? body.messageId : '';
  if (
    !phone ||
    phone.length < 8 ||
    phone.length > 32 ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.trim().length > 4096 ||
    !providerMessageId ||
    providerMessageId.length > 200
  ) {
    return NextResponse.json({ outcome: 'ignored' });
  }
  try {
    const { inboundEventId } = await stageWhatsAppInboundEvent(getDb(), organizationId, {
      phone,
      body: text,
      provider: 'zapi',
      providerMessageId,
    });
    await publishWhatsAppInbound({ organizationId, inboundEventId });
    return NextResponse.json({ outcome: 'queued' });
  } catch (e) {
    console.error('Erro no webhook WhatsApp:', (e as Error)?.name ?? 'desconhecido');
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
