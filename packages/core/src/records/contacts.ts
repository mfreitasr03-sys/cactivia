import { sql } from 'drizzle-orm';
import { withMember, type Database, type Tx } from '@retorna/db';
import type { MemberCtx } from '../imports';
import { recordAudit } from '../audit';
import { RecordsError } from './errors';

/**
 * Consulta de contatos importados (Etapa 2.6c). Somente leitura, via
 * withMember, sobre o modelo canônico. Nunca seleciona `contacts.raw`,
 * conteúdo sensível ou valores de campos restritos — esses nunca saíram do
 * staging (D13). Permissões são lidas da cauda da cadeia (§10.3): o registro
 * sem sucessor por (destino, finalidade).
 */

export interface ContactChannelValue {
  id: string;
  channel: string;
  value: string;
  isValid: boolean;
}

export interface PermissionTail {
  contactChannelId: string;
  channel: string;
  purpose: string;
  status: string;
  legalBasis: string | null;
  capturedAt: string | null;
  expiresAt: string | null;
  source: string;
  hasAttestation: boolean;
  importJobId: string | null;
  recordedAt: string;
}

export interface ContactListItem {
  contactId: string;
  fullName: string | null;
  universe: string;
  companyName: string | null;
  lastInteractionAt: string | null;
  createdAt: string;
  channels: ContactChannelValue[];
  permissionTails: { channel: string; status: string; expiresAt: string | null }[];
  latestOrigin: { sourceName: string; jobId: string; at: string } | null;
}

export interface ContactListPage {
  contacts: ContactListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export async function listContacts(
  db: Database,
  ctx: MemberCtx,
  opts: { page?: number; pageSize?: number; universe?: string; query?: string } = {},
): Promise<ContactListPage> {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 20)));
  const universe = opts.universe === 'customer' || opts.universe === 'lead' ? opts.universe : null;
  // Busca (F2): nome ou empresa, somente leitura e parametrizada. Os
  // curingas do LIKE são escapados — o texto do usuário nunca vira padrão.
  const query = opts.query?.trim().slice(0, 100) || null;
  const pattern = query ? `%${query.replace(/[\\%_]/g, '\\$&')}%` : null;
  const search = pattern
    ? sql`(c.full_name ilike ${pattern} escape '\\' or co.name ilike ${pattern} escape '\\')`
    : sql`true`;
  return withMember(db, ctx, async (tx) => {
    const { rows: countRows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.contacts c
        left join app.companies co on co.id = c.company_id
       where ${universe ? sql`c.universe = ${universe}` : sql`true`}
         and ${search}`);
    const total = countRows[0]?.n ?? 0;

    const { rows } = await tx.execute<{
      contactId: string;
      fullName: string | null;
      universe: string;
      companyName: string | null;
      lastInteractionAt: string | null;
      createdAt: string;
      channels: ContactChannelValue[] | null;
      permissionTails: { channel: string; status: string; expiresAt: string | null }[] | null;
      latestOrigin: { sourceName: string; jobId: string; at: string } | null;
    }>(sql`
      select c.id as "contactId", c.full_name as "fullName", c.universe,
             co.name as "companyName",
             c.last_interaction_at::text as "lastInteractionAt",
             c.created_at::text as "createdAt",
             (select jsonb_agg(jsonb_build_object(
                      'id', ch.id, 'channel', ch.channel, 'value', ch.value_normalized,
                      'isValid', ch.is_valid) order by ch.channel, ch.id)
                from app.contact_channels ch where ch.contact_id = c.id) as channels,
             (select jsonb_agg(jsonb_build_object(
                      'channel', ch.channel, 'status', p.status,
                      'expiresAt', p.expires_at::text) order by ch.channel, p.purpose)
                from app.communication_permissions p
                join app.contact_channels ch on ch.id = p.contact_channel_id
               where ch.contact_id = c.id
                 and not exists (select 1 from app.communication_permissions s
                                  where s.supersedes_id = p.id)) as "permissionTails",
             (select jsonb_build_object('sourceName', ds.name, 'jobId', j.id,
                                         'at', latest.at::text)
                from (select fo.import_job_id as job_id, max(fo.recorded_at) as at
                        from app.field_observations fo
                       where fo.contact_id = c.id and fo.import_job_id is not null
                       group by fo.import_job_id
                       order by at desc limit 1) latest
                join app.import_jobs j on j.id = latest.job_id
                join app.data_sources ds on ds.id = j.data_source_id) as "latestOrigin"
        from app.contacts c
        left join app.companies co on co.id = c.company_id
       where ${universe ? sql`c.universe = ${universe}` : sql`true`}
         and ${search}
       order by c.created_at asc, c.id asc
       limit ${pageSize} offset ${(page - 1) * pageSize}`);
    return {
      contacts: rows.map((r) => ({
        ...r,
        channels: r.channels ?? [],
        permissionTails: r.permissionTails ?? [],
      })),
      total,
      page,
      pageSize,
    };
  });
}

export interface ContactDetail {
  contactId: string;
  fullName: string | null;
  firstName: string | null;
  universe: string;
  lifecycleStage: string | null;
  ownerName: string | null;
  companyName: string | null;
  lastInteractionAt: string | null;
  hasSensitiveData: boolean;
  createdAt: string;
  updatedAt: string;
  channels: ContactChannelValue[];
  permissions: PermissionTail[];
  origins: {
    jobId: string;
    sourceName: string;
    jobStatus: string;
    jobCreatedAt: string;
    fieldsObserved: number;
    firstObservedAt: string;
    lastObservedAt: string;
  }[];
  externalRefs: { sourceName: string; externalId: string; createdAt: string }[];
  deals: {
    total: number;
    items: {
      title: string | null;
      stage: string | null;
      status: string | null;
      amount: string | null;
      currency: string | null;
      openedAt: string | null;
      closedAt: string | null;
    }[];
  };
  timeline: {
    total: number;
    recent: { type: string; direction: string | null; occurredAt: string }[];
  };
}

export async function getContactDetail(
  db: Database,
  ctx: MemberCtx,
  contactId: string,
): Promise<ContactDetail> {
  return withMember(db, ctx, (tx) => contactDetailInTx(tx, contactId));
}

/**
 * Exportação de dados do titular (2.7c-4, porta mínima): somente
 * owner/admin da organização; contato de outra organização é
 * `contact_not_found` (RLS, sem vazar existência). A auditoria
 * `contact.exported` grava na MESMA transação da leitura, só com
 * contagens — nenhum dado pessoal no log. Os canais voltam completos
 * neste núcleo; a rota HTTP mascara conforme a política vigente
 * (PD-10: revelar canal exige fluxo próprio, ainda pendente).
 */
export async function exportContactData(
  db: Database,
  ctx: MemberCtx,
  contactId: string,
): Promise<ContactDetail> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{ role: string }>(sql`
      select role from app.memberships where user_id = ${ctx.userId} and status = 'active'`);
    const role = rows[0]?.role;
    if (role !== 'owner' && role !== 'admin') throw new RecordsError('forbidden');
    const detail = await contactDetailInTx(tx, contactId);
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: { type: 'user', id: ctx.userId },
      action: 'contact.exported',
      entityType: 'contact',
      entityId: contactId,
      metadata: {
        channelCount: detail.channels.length,
        permissionCount: detail.permissions.length,
      },
    });
    return detail;
  });
}

async function contactDetailInTx(tx: Tx, contactId: string): Promise<ContactDetail> {
  const { rows } = await tx.execute<{
    contactId: string;
    fullName: string | null;
    firstName: string | null;
    universe: string;
    lifecycleStage: string | null;
    ownerName: string | null;
    companyName: string | null;
    lastInteractionAt: string | null;
    hasSensitiveData: boolean;
    createdAt: string;
    updatedAt: string;
  }>(sql`
    select c.id as "contactId", c.full_name as "fullName", c.first_name as "firstName",
           c.universe, c.lifecycle_stage as "lifecycleStage", c.owner_name as "ownerName",
           co.name as "companyName",
           c.last_interaction_at::text as "lastInteractionAt",
           c.has_sensitive_data as "hasSensitiveData",
           c.created_at::text as "createdAt", c.updated_at::text as "updatedAt"
      from app.contacts c
      left join app.companies co on co.id = c.company_id
     where c.id = ${contactId}`);
  const contact = rows[0];
  if (!contact) throw new RecordsError('contact_not_found');

  const { rows: channels } = await tx.execute<{
    id: string;
    channel: string;
    value: string;
    isValid: boolean;
  }>(sql`
    select id, channel, value_normalized as value, is_valid as "isValid"
      from app.contact_channels where contact_id = ${contactId}
     order by channel, id`);

  const { rows: permissions } = await tx.execute<{
    contactChannelId: string;
    channel: string;
    purpose: string;
    status: string;
    legalBasis: string | null;
    capturedAt: string | null;
    expiresAt: string | null;
    source: string;
    hasAttestation: boolean;
    importJobId: string | null;
    recordedAt: string;
  }>(sql`
    select p.contact_channel_id as "contactChannelId",
           ch.channel, p.purpose, p.status, p.legal_basis as "legalBasis",
           p.captured_at::text as "capturedAt", p.expires_at::text as "expiresAt",
           p.source, (p.attestation_id is not null) as "hasAttestation",
           p.import_job_id as "importJobId", p.recorded_at::text as "recordedAt"
      from app.communication_permissions p
      join app.contact_channels ch on ch.id = p.contact_channel_id
     where ch.contact_id = ${contactId}
       and not exists (select 1 from app.communication_permissions s
                        where s.supersedes_id = p.id)
     order by ch.channel, p.purpose`);

  const { rows: origins } = await tx.execute<ContactDetail['origins'][number]>(sql`
    select fo.import_job_id as "jobId", ds.name as "sourceName",
           j.status as "jobStatus", j.created_at::text as "jobCreatedAt",
           count(distinct fo.field)::int as "fieldsObserved",
           min(fo.recorded_at)::text as "firstObservedAt",
           max(fo.recorded_at)::text as "lastObservedAt"
      from app.field_observations fo
      join app.import_jobs j on j.id = fo.import_job_id
      join app.data_sources ds on ds.id = j.data_source_id
     where fo.contact_id = ${contactId} and fo.import_job_id is not null
     group by fo.import_job_id, ds.name, j.status, j.created_at
     order by max(fo.recorded_at) desc`);

  const { rows: externalRefs } = await tx.execute<ContactDetail['externalRefs'][number]>(sql`
    select ds.name as "sourceName", er.external_id as "externalId",
           er.created_at::text as "createdAt"
      from app.external_refs er
      join app.data_sources ds on ds.id = er.data_source_id
     where er.contact_id = ${contactId}
     order by er.created_at asc`);

  const { rows: dealCount } = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from app.deals where contact_id = ${contactId}`);
  const { rows: dealItems } = await tx.execute<ContactDetail['deals']['items'][number]>(sql`
    select title, stage, status, amount::text as amount, currency,
           opened_at::text as "openedAt", closed_at::text as "closedAt"
      from app.deals where contact_id = ${contactId}
     order by opened_at desc nulls last, id asc limit 20`);

  const { rows: timelineCount } = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from app.timeline_events where contact_id = ${contactId}`);
  const { rows: timelineRecent } = await tx.execute<
    ContactDetail['timeline']['recent'][number]
  >(sql`
    select type, direction, occurred_at::text as "occurredAt"
      from app.timeline_events where contact_id = ${contactId}
     order by occurred_at desc, id asc limit 10`);

  return {
    ...contact,
    channels,
    permissions,
    origins,
    externalRefs,
    deals: { total: dealCount[0]?.n ?? 0, items: dealItems },
    timeline: { total: timelineCount[0]?.n ?? 0, recent: timelineRecent },
  };
}
