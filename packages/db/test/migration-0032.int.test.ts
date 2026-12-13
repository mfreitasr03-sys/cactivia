import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { urls } from './env';

/**
 * 2.7c-4 (migration 0032): retenção parametrizada de `raw`/inbound só do
 * worker e com prazo explícito (PD-13), e allowlist de auditoria da
 * exportação do titular (`contact.exported`, só contagens).
 */

const migrator = new pg.Client({ connectionString: urls.migrator });
const worker = new pg.Client({ connectionString: urls.worker });
const app = new pg.Client({ connectionString: urls.app });

const orgId = randomUUID();
const ownerId = randomUUID();
const oldContactId = randomUUID();
const newContactId = randomUUID();

beforeAll(async () => {
  await Promise.all([migrator.connect(), worker.connect(), app.connect()]);
  await migrator.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
  await migrator.query(`select set_config('app.user_id', $1, false)`, [ownerId]);
  await migrator.query(
    `insert into app.organizations (id, name, timezone, created_by)
     values ($1, 'Org 0032', 'America/Sao_Paulo', $2)`,
    [orgId, ownerId],
  );
  await migrator.query(
    `insert into app.memberships (organization_id, user_id, email, role, status)
     values ($1, $2, 'owner@x.test', 'owner', 'active')`,
    [orgId, ownerId],
  );
  await migrator.query(
    `insert into app.contacts (id, organization_id, universe, raw, created_at) values
       ($1, $3, 'lead', '{"Nome":"Antigo","Reclamacoes":"segredo"}'::jsonb, now() - interval '400 days'),
       ($2, $3, 'lead', '{"Nome":"Novo"}'::jsonb, now())`,
    [oldContactId, newContactId, orgId],
  );
  await migrator.query(
    `insert into app.timeline_events
       (organization_id, contact_id, type, occurred_at, source, dedup_key, raw, created_at)
     values ($1, $2, 'note', now() - interval '400 days', 'csv_import', $3,
             '{"Resumo":"antigo"}'::jsonb, now() - interval '400 days')`,
    [orgId, oldContactId, `dedup-0032-${randomUUID()}`],
  );
  await migrator.query(
    `insert into app.whatsapp_inbound_events
       (organization_id, provider, provider_message_id, phone, body, created_at) values
       ($1, 'zapi', $2, '+5511987654321', 'velho', now() - interval '400 days'),
       ($1, 'zapi', $3, '+5511987654321', 'novo', now())`,
    [orgId, `msg-old-${randomUUID()}`, `msg-new-${randomUUID()}`],
  );
});

afterAll(async () => {
  await Promise.all([migrator.end(), worker.end(), app.end()]);
});

describe('migration 0032 — retenção parametrizada e auditoria da exportação', () => {
  it('purge_expired_raw: só worker, prazo explícito, limpa só o antigo', async () => {
    await expect(app.query(`select app.purge_expired_raw(365)`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(worker.query(`select app.purge_expired_raw(29)`)).rejects.toMatchObject({
      code: '22023',
    });
    const { rows } = await worker.query<{
      r: { contactsCleared: number; timelineCleared: number };
    }>(`select app.purge_expired_raw(365) as r`);
    expect(rows[0]!.r.contactsCleared).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.r.timelineCleared).toBeGreaterThanOrEqual(1);

    const old = await migrator.query<{ raw: Record<string, string> }>(
      `select raw from app.contacts where id = $1`,
      [oldContactId],
    );
    expect(old.rows[0]!.raw).toEqual({});
    const fresh = await migrator.query<{ raw: Record<string, string> }>(
      `select raw from app.contacts where id = $1`,
      [newContactId],
    );
    expect(fresh.rows[0]!.raw).toEqual({ Nome: 'Novo' });
  });

  it('purge_expired_inbound: só worker, prazo explícito, apaga só o antigo', async () => {
    await expect(app.query(`select app.purge_expired_inbound(365)`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(worker.query(`select app.purge_expired_inbound(null)`)).rejects.toMatchObject({
      code: '22023',
    });
    await expect(worker.query(`select app.purge_expired_inbound(6)`)).rejects.toMatchObject({
      code: '22023',
    });
    await expect(worker.query(`select app.purge_erasure_requests(364)`)).rejects.toMatchObject({
      code: '22023',
    });
    const { rows } = await worker.query<{ r: { deleted: number } }>(
      `select app.purge_expired_inbound(365) as r`,
    );
    expect(rows[0]!.r.deleted).toBeGreaterThanOrEqual(1);
    await app.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const left = await app.query(
      `select body from app.whatsapp_inbound_events where organization_id = $1`,
      [orgId],
    );
    expect(left.rows.map((r: { body: string }) => r.body)).toEqual(['novo']);
  });

  it('auditoria contact.exported: contagens passam, chave com PII é recusada', async () => {
    await app.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await app.query(`select set_config('app.user_id', $1, false)`, [ownerId]);
    await app.query(
      `insert into app.audit_log
         (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
       values ($1, 'user', $2, 'contact.exported', 'contact', $3,
               '{"channelCount":2,"permissionCount":1}'::jsonb)`,
      [orgId, ownerId, newContactId],
    );
    await expect(
      app.query(
        `insert into app.audit_log
           (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
         values ($1, 'user', $2, 'contact.exported', 'contact', $3,
                 '{"email":"pessoa@empresa.com"}'::jsonb)`,
        [orgId, ownerId, newContactId],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
