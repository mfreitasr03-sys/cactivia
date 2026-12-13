/**
 * Porta do provedor de WhatsApp (fase WhatsApp).
 *
 * O domínio conhece só esta interface: trocar Z-API pela API oficial da
 * Meta é escrever outro adaptador, sem tocar cadência, portão de
 * qualificação ou tela. Nenhum adaptador é instanciado sem credenciais de
 * ambiente, e o envio nasce desligado (WHATSAPP_SENDING_ENABLED).
 */

export interface WhatsAppSendInput {
  /** Destino só com dígitos, com DDI (ex.: 5511999999999). */
  to: string;
  message: string;
  /** Chave da tentativa; provedor sem suporte ignora, o banco garante. */
  idempotencyKey: string;
}

export interface WhatsAppSendResult {
  providerMessageId: string | null;
}

export interface WhatsAppProvider {
  readonly name: string;
  sendText(input: WhatsAppSendInput): Promise<WhatsAppSendResult>;
}

export class WhatsAppProviderError extends Error {
  constructor(
    readonly code: 'provider_rejected' | 'provider_unavailable' | 'invalid_destination',
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppProviderError';
  }
}

/** Destino válido: 8–15 dígitos com DDI, sem máscara. */
export function normalizeWhatsAppDestination(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (!/^[1-9][0-9]{7,14}$/.test(digits)) {
    throw new WhatsAppProviderError(
      'invalid_destination',
      'Destino de WhatsApp inválido para envio.',
    );
  }
  return digits;
}

/**
 * Adaptador Z-API: POST /instances/{instanceId}/token/{token}/send-text
 * com header Client-Token e corpo { phone, message } (documentação pública
 * do provedor). A resposta HTTP só prova que a API aceitou/enfileirou —
 * entrega/leitura vêm por webhook e nunca são afirmadas aqui.
 * Erros nunca carregam corpo da resposta nem credencial.
 */
export class ZApiWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'zapi';
  private readonly baseUrl: string;

  constructor(
    private readonly config: {
      instanceId: string;
      instanceToken: string;
      clientToken: string;
      baseUrl?: string;
      /** Teto da chamada; estouro é falha AMBÍGUA (pode ter sido aceita). */
      timeoutMs?: number;
    },
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.baseUrl = (config.baseUrl ?? 'https://api.z-api.io').replace(/\/+$/, '');
  }

  async sendText(input: WhatsAppSendInput): Promise<WhatsAppSendResult> {
    const phone = normalizeWhatsAppDestination(input.to);
    const url =
      `${this.baseUrl}/instances/${encodeURIComponent(this.config.instanceId)}` +
      `/token/${encodeURIComponent(this.config.instanceToken)}/send-text`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Client-Token': this.config.clientToken,
        },
        body: JSON.stringify({ phone, message: input.message }),
        // Sem teto, provedor pendurado prenderia a abordagem em 'sending'
        // para sempre. Timeout/rede/5xx = provider_unavailable (ambíguo:
        // a mensagem pode ter sido aceita) — o serviço consome o passo da
        // cadência nesse caso e nunca reenvia o mesmo passo.
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
    } catch {
      throw new WhatsAppProviderError(
        'provider_unavailable',
        'Provedor de WhatsApp indisponível no momento.',
      );
    }
    if (!response.ok) {
      throw new WhatsAppProviderError(
        response.status >= 500 ? 'provider_unavailable' : 'provider_rejected',
        'Provedor de WhatsApp recusou o envio.',
      );
    }
    const body = (await response.json().catch(() => null)) as {
      zaapId?: unknown;
      messageId?: unknown;
      id?: unknown;
    } | null;
    const providerMessageId =
      typeof body?.messageId === 'string'
        ? body.messageId
        : typeof body?.zaapId === 'string'
          ? body.zaapId
          : typeof body?.id === 'string'
            ? body.id
            : null;
    return { providerMessageId };
  }
}

/** Provedor falso para testes: registra envios, nunca toca a rede. */
export class FakeWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'fake';
  readonly sent: WhatsAppSendInput[] = [];
  failNextWith: WhatsAppProviderError | null = null;

  async sendText(input: WhatsAppSendInput): Promise<WhatsAppSendResult> {
    normalizeWhatsAppDestination(input.to);
    if (this.failNextWith) {
      const error = this.failNextWith;
      this.failNextWith = null;
      throw error;
    }
    this.sent.push(input);
    return { providerMessageId: `fake-${this.sent.length}` };
  }
}
