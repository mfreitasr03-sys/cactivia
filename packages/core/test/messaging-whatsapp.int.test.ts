import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { evaluateContactEligibility } from '../src/policy';
import { calculateRecoveryList, createRecoveryList } from '../src/recovery';
import {
  FakeWhatsAppProvider,
  WhatsAppProviderError,
  WhatsAppError,
  getWhatsAppConversation,
  handOffWhatsAppApproach,
  processWhatsAppInboundEvent,
  purgeStaleWhatsAppInboundEvents,
  recordInboundWhatsAppMessage,
  stageWhatsAppInboundEvent,
  sendNextWhatsAppMessage,
  startWhatsAppApproach,
} from '../src/messaging';
import { urls } from './env';

/**
 * Fase WhatsApp ponta a ponta (provedor falso, nenhum envio real):
 * portão desligado bloqueia e registra, envio com elegibilidade
 * revalidada, idempotência, resposta com interesse libera handoff,
 * opt-out revoga + suprime, sem evidência nunca envia.
 */

const webDb = createDatabase(urls.app, 'test-core-whatsapp-web');
// Inbound roda no worker (contexto de sistema): auditoria system e
// supressão de opt-out são do papel retorna_worker.
const workerDb = createDatabase(urls.worker, 'test-core-whatsapp-worker');
const migrator = new pg.Pool({ connectionString: urls.migrator });
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 43).toString('base64')}`, 'v1');
const P = 'commercial_reactivation';

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `whatsapp-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org WhatsApp ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

async function seedContact(
  orgId: string,
  opts: { name: string; phone: string; permission?: 'granted' | 'revoked' },
): Promise<string> {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const { rows: ct } = await client.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, $2, 'lead') returning id`,
      [orgId, opts.name],
    );
    const contactId = ct[0]!.id;
    const { rows: ch } = await client.query<{ id: string }>(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       values ($1, $2, 'whatsapp', $3) returning id`,
      [orgId, contactId, opts.phone],
    );
    if (opts.permission) {
      await client.query(
        `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
            source, evidence, captured_at, revocation_source)
         values ($1, $2, 'whatsapp', $3, 'consent', $4, 'csv_import',
                 '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z', $5)`,
        [
          orgId,
          ch[0]!.id,
          P,
          opts.permission,
          opts.permission === 'revoked' ? 'subscriber_request' : null,
        ],
      );
    }
    return contactId;
  } finally {
    await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    client.release();
  }
}

async function makeList(ctx: { organizationId: string; userId: string }) {
  const list = await createRecoveryList(webDb, ctx, {
    name: 'Leads WhatsApp',
    universe: 'lead',
    channels: ['whatsapp'],
  });
  await calculateRecoveryList(webDb, ctx, ring, list.id);
  return list;
}

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('abordagem WhatsApp', () => {
  it('desligado bloqueia e registra; ligado envia com provedor falso; interesse libera handoff', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Interessada',
      phone: '+5511999991001',
      permission: 'granted',
    });
    const list = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();

    const started = await startWhatsAppApproach(webDb, ctx, list.id, contactId);
    expect(started.status).toBe('ready');
    expect(started.cadenceStep).toBe(0);
    // Idempotente: iniciar de novo devolve a mesma abordagem.
    expect((await startWhatsAppApproach(webDb, ctx, list.id, contactId)).id).toBe(started.id);

    // Handoff antes do interesse é recusado.
    await expect(handOffWhatsAppApproach(webDb, ctx, list.id, contactId)).rejects.toMatchObject({
      code: 'handoff_not_allowed',
    });

    // Envio desligado: bloqueia, registra a tentativa, nada sai.
    const blocked = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: false },
      {
        listId: list.id,
        contactId,
        body: 'Olá!',
        idempotencyKey: 'tentativa-desligada',
      },
    );
    expect(blocked.outcome).toBe('blocked');
    if (blocked.outcome === 'blocked') expect(blocked.block).toBe('sending_disabled');
    expect(fake.sent).toHaveLength(0);
    expect(blocked.approach.messages.at(-1)?.status).toBe('blocked');
    expect(blocked.approach.cadenceStep).toBe(0);

    // Ligado + provedor falso + elegibilidade revalidada: envia 1ª da cadência.
    const sent = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Olá! Ainda faz sentido conversarmos?',
        idempotencyKey: 'mensagem-1',
      },
    );
    expect(sent.outcome).toBe('sent');
    expect(fake.sent).toEqual([
      {
        to: '5511999991001',
        message: 'Olá! Ainda faz sentido conversarmos?',
        idempotencyKey: 'mensagem-1',
      },
    ]);
    expect(sent.approach.cadenceStep).toBe(1);
    expect(sent.approach.status).toBe('awaiting_reply');

    // Mesma chave de idempotência nunca reenvia.
    const duplicate = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      { listId: list.id, contactId, body: 'Olá!', idempotencyKey: 'mensagem-1' },
    );
    expect(duplicate.outcome).toBe('duplicate');
    expect(fake.sent).toHaveLength(1);

    // Resposta com interesse: sinal, portão de qualificação, handoff.
    const inbound = await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, {
      phone: '5511999991001',
      body: 'Sim, tenho interesse! Pode mandar detalhes?',
      provider: 'fake',
      providerMessageId: 'in-1',
    });
    expect(inbound).toEqual({ outcome: 'recorded', signal: 'interested' });
    const conversation = await getWhatsAppConversation(webDb, ctx, list.id, contactId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.status).toBe('handoff_ready');
    expect(conversation.approach?.qualification).toBe('interested');

    // Cadência pausa após resposta: nova mensagem é bloqueada.
    const afterReply = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      { listId: list.id, contactId, body: 'E aí?', idempotencyKey: 'mensagem-2' },
    );
    expect(afterReply.outcome).toBe('blocked');
    expect(fake.sent).toHaveLength(1);

    const handedOff = await handOffWhatsAppApproach(webDb, ctx, list.id, contactId);
    expect(handedOff.status).toBe('handed_off');
    expect(handedOff.handedOffAt).not.toBeNull();
  });

  it('opt-out revoga, suprime e encerra; sem evidência nunca envia', async () => {
    const { ctx } = await makeOrg();
    const optOutId = await seedContact(ctx.organizationId, {
      name: 'Opt Out',
      phone: '+5511999991002',
      permission: 'granted',
    });
    const noEvidenceId = await seedContact(ctx.organizationId, {
      name: 'Sem Evidência',
      phone: '+5511999991003',
    });
    const list = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();

    await startWhatsAppApproach(webDb, ctx, list.id, optOutId);
    const sent = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId: optOutId,
        body: 'Olá!',
        idempotencyKey: 'optout-1',
      },
    );
    expect(sent.outcome).toBe('sent');

    const inbound = await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, {
      phone: '5511999991002',
      body: 'PARAR',
      provider: 'fake',
      providerMessageId: 'in-optout',
    });
    expect(inbound).toEqual({ outcome: 'recorded', signal: 'opted_out' });

    // Elegibilidade revalidada depois do opt-out: bloqueada (supressão).
    const conversation = await getWhatsAppConversation(webDb, ctx, list.id, optOutId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.status).toBe('opted_out');
    const decision = await evaluateContactEligibility(webDb, ctx, ring, {
      contactChannelId: conversation.approach!.contactChannelId,
      purpose: P,
    });
    expect(decision.result).toBe('blocked');

    // Sem evidência de permissão: portão bloqueia mesmo ligado.
    await startWhatsAppApproach(webDb, ctx, list.id, noEvidenceId);
    const blocked = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId: noEvidenceId,
        body: 'Olá!',
        idempotencyKey: 'sem-evidencia-1',
      },
    );
    expect(blocked.outcome).toBe('blocked');
    if (blocked.outcome === 'blocked') expect(blocked.block).toBe('eligibility_not_granted');
    expect(fake.sent).toHaveLength(1);
  });

  it('cadência para em 3 e isolamento entre organizações', async () => {
    const { ctx } = await makeOrg();
    const other = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Cadência',
      phone: '+5511999991004',
      permission: 'granted',
    });
    const list = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();
    await startWhatsAppApproach(webDb, ctx, list.id, contactId);
    for (let step = 1; step <= 3; step++) {
      const result = await sendNextWhatsAppMessage(
        webDb,
        ctx,
        ring,
        fake,
        { sendingEnabled: true },
        { listId: list.id, contactId, body: `Mensagem ${step}`, idempotencyKey: `cad-${step}` },
      );
      expect(result.outcome).toBe('sent');
    }
    const fourth = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Quarta',
        idempotencyKey: 'cad-4',
      },
    );
    expect(fourth.outcome).toBe('blocked');
    if (fourth.outcome === 'blocked') expect(fourth.block).toBe('cadence_exhausted');
    expect(fake.sent).toHaveLength(3);

    // Outra organização não enxerga o candidato/abordagem.
    await expect(
      getWhatsAppConversation(webDb, other.ctx, list.id, contactId, {
        sendingEnabled: false,
        providerConfigured: false,
      }),
    ).rejects.toBeInstanceOf(WhatsAppError);
  });

  it('envios concorrentes: só um sai; falha ambígua consome passo, recusa devolve', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Concorrência',
      phone: '+5511999991005',
      permission: 'granted',
    });
    const list = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();
    await startWhatsAppApproach(webDb, ctx, list.id, contactId);

    // Provedor lento: primeiro envio fica em voo (status 'sending' com o
    // passo reservado) enquanto o segundo tenta — tem que ser bloqueado,
    // nunca enviar o mesmo passo duas vezes.
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const originalSend = fake.sendText.bind(fake);
    fake.sendText = async (input) => {
      await providerGate;
      return originalSend(input);
    };
    const first = sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Um',
        idempotencyKey: 'conc-1',
      },
    );
    for (let i = 0; i < 100; i++) {
      const conv = await getWhatsAppConversation(webDb, ctx, list.id, contactId, {
        sendingEnabled: true,
        providerConfigured: true,
      });
      if (conv.approach?.status === 'sending') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const second = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Dois',
        idempotencyKey: 'conc-2',
      },
    );
    expect(second.outcome).toBe('blocked');
    releaseProvider();
    expect((await first).outcome).toBe('sent');
    expect(fake.sent).toHaveLength(1);
    fake.sendText = originalSend;

    // Falha ambígua (timeout/rede): pode ter saído — passo 2 fica consumido.
    fake.failNextWith = new WhatsAppProviderError('provider_unavailable', 'timeout');
    const ambiguous = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Três',
        idempotencyKey: 'conc-3',
      },
    );
    expect(ambiguous.outcome).toBe('failed');
    expect(ambiguous.approach.cadenceStep).toBe(2);

    // Recusa definitiva: nada saiu — passo 3 é devolvido e pode repetir.
    fake.failNextWith = new WhatsAppProviderError('provider_rejected', 'recusou');
    const rejected = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Quatro',
        idempotencyKey: 'conc-4',
      },
    );
    expect(rejected.outcome).toBe('failed');
    expect(rejected.approach.cadenceStep).toBe(2);

    const last = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Cinco',
        idempotencyKey: 'conc-5',
      },
    );
    expect(last.outcome).toBe('sent');
    expect(last.approach.cadenceStep).toBe(3);
    expect(fake.sent).toHaveLength(2);
  });

  it('opt-out é terminal, replay repara e sem interesse rebaixa', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Terminal',
      phone: '+5511999991006',
      permission: 'granted',
    });
    const list = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();
    await startWhatsAppApproach(webDb, ctx, list.id, contactId);
    await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      {
        listId: list.id,
        contactId,
        body: 'Olá!',
        idempotencyKey: 'term-1',
      },
    );

    // Interesse, depois sem interesse: rebaixa e handoff fecha.
    await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, {
      phone: '5511999991006',
      body: 'Tenho interesse',
      provider: 'fake',
      providerMessageId: 't-in-1',
    });
    await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, {
      phone: '5511999991006',
      body: 'Não tenho interesse',
      provider: 'fake',
      providerMessageId: 't-in-2',
    });
    let conversation = await getWhatsAppConversation(webDb, ctx, list.id, contactId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.status).toBe('not_interested');
    await expect(handOffWhatsAppApproach(webDb, ctx, list.id, contactId)).rejects.toMatchObject({
      code: 'handoff_not_allowed',
    });

    // Opt-out e replay do mesmo evento: duplicate, supressão segue vigente.
    const optOut = {
      phone: '5511999991006',
      body: 'PARAR',
      provider: 'fake',
      providerMessageId: 't-in-3',
    };
    expect(
      (await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, optOut)).outcome,
    ).toBe('recorded');
    expect(
      (await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, optOut)).outcome,
    ).toBe('duplicate');

    // Interesse depois do opt-out não ressuscita.
    await recordInboundWhatsAppMessage(workerDb, ctx.organizationId, ring, {
      phone: '5511999991006',
      body: 'Tenho interesse, pode mandar',
      provider: 'fake',
      providerMessageId: 't-in-4',
    });
    conversation = await getWhatsAppConversation(webDb, ctx, list.id, contactId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.status).toBe('opted_out');
    expect(conversation.approach?.qualification).toBe('opted_out');
    const decision = await evaluateContactEligibility(webDb, ctx, ring, {
      contactChannelId: conversation.approach!.contactChannelId,
      purpose: P,
    });
    expect(decision.result).toBe('blocked');
  });

  it('cadência é por lead: nova lista não reinicia as 3 mensagens (Pacote C)', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Cadência Lead',
      phone: '+5511999991007',
      permission: 'granted',
    });
    const list1 = await makeList(ctx);
    const fake = new FakeWhatsAppProvider();
    for (let step = 1; step <= 3; step++) {
      const sent = await sendNextWhatsAppMessage(
        webDb,
        ctx,
        ring,
        fake,
        { sendingEnabled: true },
        { listId: list1.id, contactId, body: `Mensagem ${step}`, idempotencyKey: `lead-${step}` },
      );
      expect(sent.outcome).toBe('sent');
    }
    expect(fake.sent).toHaveLength(3);

    // Nova lista, mesmo contato: mesma abordagem, cadência esgotada.
    const list2 = await makeList(ctx);
    const conversation = await getWhatsAppConversation(webDb, ctx, list2.id, contactId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.cadenceStep).toBe(3);
    expect(conversation.approach?.status).toBe('cadence_exhausted');
    const fourth = await sendNextWhatsAppMessage(
      webDb,
      ctx,
      ring,
      fake,
      { sendingEnabled: true },
      { listId: list2.id, contactId, body: 'Quarta', idempotencyKey: 'lead-4' },
    );
    expect(fourth.outcome).toBe('blocked');
    expect(fake.sent).toHaveLength(3);
  });

  it('evento inbound staged: processa, apaga a PII e replay é duplicate (Pacote C)', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Evento Staged',
      phone: '+5511999991008',
      permission: 'granted',
    });
    const list = await makeList(ctx);
    await startWhatsAppApproach(webDb, ctx, list.id, contactId);

    const staged = await stageWhatsAppInboundEvent(webDb, ctx.organizationId, {
      phone: '5511999991008',
      body: 'Tenho interesse, pode mandar',
      provider: 'fake',
      providerMessageId: 'evt-1',
    });
    expect(staged.duplicate).toBe(false);
    // Reentrega do webhook: mesmo evento, sem duplicar.
    const again = await stageWhatsAppInboundEvent(webDb, ctx.organizationId, {
      phone: '5511999991008',
      body: 'Tenho interesse, pode mandar',
      provider: 'fake',
      providerMessageId: 'evt-1',
    });
    expect(again).toEqual({ inboundEventId: staged.inboundEventId, duplicate: true });

    const processed = await processWhatsAppInboundEvent(
      workerDb,
      ctx.organizationId,
      ring,
      staged.inboundEventId,
    );
    expect(processed.outcome).toBe('recorded');
    expect(processed.signal).toBe('interested');

    // PII apagada após processar; replay do mesmo evento é duplicate.
    const client = await migrator.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      const { rows } = await client.query(
        'select count(*)::int as n from app.whatsapp_inbound_events where id = $1',
        [staged.inboundEventId],
      );
      expect(rows[0].n).toBe(0);
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    const replay = await processWhatsAppInboundEvent(
      workerDb,
      ctx.organizationId,
      ring,
      staged.inboundEventId,
    );
    expect(replay.outcome).toBe('duplicate');

    const conversation = await getWhatsAppConversation(webDb, ctx, list.id, contactId, {
      sendingEnabled: true,
      providerConfigured: true,
    });
    expect(conversation.approach?.status).toBe('handoff_ready');
  });

  it('expurgo staged por idade: evento > 1 dia sai, recente fica (Pacote C)', async () => {
    const { ctx } = await makeOrg();
    const recent = await stageWhatsAppInboundEvent(webDb, ctx.organizationId, {
      phone: '5511999991009',
      body: 'recente',
      provider: 'fake',
      providerMessageId: 'evt-recent',
    });
    const client = await migrator.connect();
    let oldId: string;
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      const { rows } = await client.query(
        `insert into app.whatsapp_inbound_events
           (organization_id, provider, provider_message_id, phone, body, created_at)
         values ($1, 'fake', 'evt-old', '5511999991009', 'antigo', now() - interval '2 days')
         returning id`,
        [ctx.organizationId],
      );
      oldId = rows[0].id;
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    const purged = await purgeStaleWhatsAppInboundEvents(workerDb);
    expect(purged).toBeGreaterThanOrEqual(1);
    const check = await migrator.connect();
    try {
      await check.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      const { rows } = await check.query(
        'select id from app.whatsapp_inbound_events where organization_id = $1',
        [ctx.organizationId],
      );
      expect(rows.map((r: { id: string }) => r.id)).toEqual([recent.inboundEventId]);
      expect(rows.map((r: { id: string }) => r.id)).not.toContain(oldId);
    } finally {
      await check.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      check.release();
    }
  });
});
