import { describe, expect, it, vi } from 'vitest';
import {
  FakeWhatsAppProvider,
  WhatsAppProviderError,
  ZApiWhatsAppProvider,
  classifyInterestSignal,
  decideWhatsAppSendGate,
  normalizeWhatsAppDestination,
} from '../src/messaging';

describe('sinais de interesse', () => {
  it.each([
    ['Sim, tenho interesse!', 'interested'],
    ['Pode mandar mais detalhes?', 'interested'],
    ['Quanto custa?', 'interested'],
    ['Não tenho interesse, obrigado', 'not_interested'],
    ['Agora não', 'not_interested'],
    ['PARAR', 'opted_out'],
    ['Não quero receber mais mensagens', 'opted_out'],
    ['Quem é você?', 'unknown'],
    ['Sim', 'unknown'],
    ['Quero', 'unknown'],
    ['Interesse', 'unknown'],
    ['Quero que parem de me mandar', 'opted_out'],
    ['Perdi o interesse', 'not_interested'],
    ['Sim, pode mandar', 'interested'],
    ['Quero receber detalhes', 'interested'],
    ['', 'unknown'],
  ])('%s → %s', (text, expected) => {
    expect(classifyInterestSignal(text)).toBe(expected);
  });

  it('opt-out tem precedência sobre interesse na mesma frase', () => {
    expect(classifyInterestSignal('tinha interesse, mas pode parar')).toBe('opted_out');
  });
});

describe('portão de envio', () => {
  const base = {
    sendingEnabled: true,
    providerConfigured: true,
    approachStatus: 'ready',
    cadenceStep: 0,
    hasInboundReply: false,
    eligibilityResult: 'eligible',
  };

  it('permite só com flag, provedor, cadência livre e elegibilidade revalidada', () => {
    expect(decideWhatsAppSendGate(base)).toEqual({ allowed: true });
  });

  it.each([
    [{ sendingEnabled: false }, 'sending_disabled'],
    [{ providerConfigured: false }, 'provider_not_configured'],
    [{ approachStatus: 'handed_off' }, 'approach_terminal'],
    [{ hasInboundReply: true }, 'reply_received'],
    [{ cadenceStep: 3 }, 'cadence_exhausted'],
    [{ eligibilityResult: 'blocked' }, 'eligibility_not_granted'],
    [{ eligibilityResult: 'unknown' }, 'eligibility_not_granted'],
    [{ eligibilityResult: null }, 'eligibility_not_granted'],
  ])('bloqueia %o', (patch, block) => {
    expect(decideWhatsAppSendGate({ ...base, ...patch })).toEqual({ allowed: false, block });
  });
});

describe('provedor falso', () => {
  it('registra envio sem rede e falha sob demanda', async () => {
    const fake = new FakeWhatsAppProvider();
    await expect(
      fake.sendText({ to: '+55 11 99999-0001', message: 'oi', idempotencyKey: 'k1' }),
    ).resolves.toEqual({ providerMessageId: 'fake-1' });
    expect(fake.sent).toHaveLength(1);
    fake.failNextWith = new WhatsAppProviderError('provider_rejected', 'recusou');
    await expect(
      fake.sendText({ to: '5511999990001', message: 'oi', idempotencyKey: 'k2' }),
    ).rejects.toMatchObject({ code: 'provider_rejected' });
    expect(fake.sent).toHaveLength(1);
  });

  it('destino inválido nunca envia', async () => {
    const fake = new FakeWhatsAppProvider();
    await expect(
      fake.sendText({ to: '123', message: 'oi', idempotencyKey: 'k' }),
    ).rejects.toMatchObject({ code: 'invalid_destination' });
    expect(normalizeWhatsAppDestination('+55 (11) 99999-0001')).toBe('5511999990001');
  });
});

describe('adaptador Z-API', () => {
  it('POST send-text com Client-Token, phone só dígitos e message', async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ zaapId: 'z1', messageId: 'm1' }, { status: 200 }),
    );
    const provider = new ZApiWhatsAppProvider(
      { instanceId: 'inst', instanceToken: 'tok', clientToken: 'cli' },
      fetchFn as typeof fetch,
    );
    await expect(
      provider.sendText({ to: '+5511999990001', message: 'Olá', idempotencyKey: 'k' }),
    ).resolves.toEqual({ providerMessageId: 'm1' });
    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('https://api.z-api.io/instances/inst/token/tok/send-text');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Client-Token']).toBe('cli');
    expect(JSON.parse(String(init.body))).toEqual({ phone: '5511999990001', message: 'Olá' });
  });

  it('erro do provedor não carrega corpo nem credencial', async () => {
    const fetchFn = vi.fn(async () => new Response('segredo-interno', { status: 401 }));
    const provider = new ZApiWhatsAppProvider(
      { instanceId: 'inst', instanceToken: 'tok-secreto', clientToken: 'cli-secreto' },
      fetchFn as typeof fetch,
    );
    const error = await provider
      .sendText({ to: '5511999990001', message: 'oi', idempotencyKey: 'k' })
      .then(
        () => new Error('deveria ter falhado'),
        (e: unknown) => e as Error,
      );
    expect(error).toMatchObject({ code: 'provider_rejected' });
    expect(error.message).not.toContain('segredo');
    expect(error.message).not.toContain('tok-secreto');
  });

  it('timeout vira provider_unavailable (ambíguo) e passa AbortSignal', async () => {
    let seenSignal: AbortSignal | undefined;
    const provider = new ZApiWhatsAppProvider(
      { instanceId: 'i', instanceToken: 't', clientToken: 'c', timeoutMs: 5 },
      ((_url: string, init: RequestInit) => {
        seenSignal = init.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('abort')));
        });
      }) as typeof fetch,
    );
    await expect(
      provider.sendText({ to: '5511999990001', message: 'oi', idempotencyKey: 'k' }),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });

  it('falha de rede vira provider_unavailable', async () => {
    const provider = new ZApiWhatsAppProvider(
      { instanceId: 'i', instanceToken: 't', clientToken: 'c' },
      (async () => {
        throw new Error('rede');
      }) as typeof fetch,
    );
    await expect(
      provider.sendText({ to: '5511999990001', message: 'oi', idempotencyKey: 'k' }),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
});
