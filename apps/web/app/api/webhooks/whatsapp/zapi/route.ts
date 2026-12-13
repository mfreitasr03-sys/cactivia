import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { recordInboundWhatsAppMessage } from '@retorna/core/messaging';
import { getDb } from '../../../../../lib/db';
import { getEnv } from '../../../../../lib/env';
import { readJson } from '../../../../../lib/http';
import { getSuppressionKeyring } from '../../../../../lib/suppression';

/**
 * Webhook de recebimento Z-API. Sem segredo + organização configurados no
 * ambiente, responde 404 (fail-closed): nenhuma resposta de lead entra sem
 * autenticação do canal. O segredo vai no header x-webhook-secret,
 * configurado no provedor junto da URL; comparação em tempo constante.
 * Mensagens próprias (fromMe) e de grupo são ignoradas.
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
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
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
  if (!phone || typeof text !== 'string' || !text.trim() || !providerMessageId) {
    return NextResponse.json({ outcome: 'ignored' });
  }
  try {
    const result = await recordInboundWhatsAppMessage(
      getDb(),
      organizationId,
      getSuppressionKeyring(),
      { phone, body: text, provider: 'zapi', providerMessageId },
    );
    return NextResponse.json(result);
  } catch (e) {
    console.error('Erro no webhook WhatsApp:', (e as Error)?.name ?? 'desconhecido');
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
