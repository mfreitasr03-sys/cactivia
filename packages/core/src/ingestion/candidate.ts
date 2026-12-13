import { LIMITS } from './limits';
import type { ResolvedMapping } from './mapping';
import { normalizeDate } from './normalize/date';
import { normalizeCnpj } from './normalize/document';
import { normalizeEmail } from './normalize/email';
import { normalizeAmount, normalizeCurrency } from './normalize/money';
import { normalizePhone } from './normalize/phone';
import { comparisonKey, normalizeCompanyName, normalizeText } from './normalize/text';
import type {
  ActivityCandidate,
  Assumption,
  CanonicalCandidate,
  Channel,
  ContactCandidate,
  ContactData,
  DealStatus,
  Direction,
  EventType,
  IdentityKeys,
  InFileResult,
  Issue,
  LegalBasis,
  Purpose,
  SourceRecord,
  Universe,
} from './types';

export interface CandidateContext {
  /** Fuso IANA da organização (D7). */
  timeZone: string;
}

const NO_FILE_RESULT: InFileResult = {
  status: 'unique',
  identityGroup: null,
  duplicateOfRow: null,
  conflictingRows: [],
};

/** Acesso aos campos mapeados de um registro, acumulando problemas e suposições. */
class RowReader {
  readonly issues: Issue[] = [];
  readonly assumptions: Assumption[] = [];
  constructor(
    private readonly rec: SourceRecord,
    private readonly m: ResolvedMapping,
    private readonly ctx: CandidateContext,
  ) {}

  raw(field: string): string | null {
    const column = this.m.fieldColumn.get(field);
    if (!column) return null;
    const v = this.rec.fields[column];
    return v === undefined || v === null || v.trim() === '' ? null : v;
  }
  fieldError(field: string, code: string) {
    this.issues.push({ level: 'field', code, field });
  }
  text(field: string, multiline = false): string | null {
    const r = normalizeText(this.raw(field), multiline);
    if (!r.ok) {
      this.fieldError(field, r.code);
      return null;
    }
    return r.value;
  }
  externalId(field: string): string | null {
    const v = this.text(field);
    if (v !== null && v.length > LIMITS.externalIdChars) {
      this.fieldError(field, 'external_id_too_long');
      return null;
    }
    return v;
  }
  email(field: string): string | null {
    const v = this.raw(field);
    if (v === null) return null;
    const r = normalizeEmail(v);
    if (!r.ok) {
      this.fieldError(field, r.code);
      return null;
    }
    return r.value;
  }
  phone(field: string): string | null {
    const v = this.raw(field);
    if (v === null) return null;
    const r = normalizePhone(v);
    if (!r.ok) {
      this.fieldError(field, r.code);
      return null;
    }
    if (r.assumedCountry) this.assumptions.push({ field, kind: 'country_code', value: '+55' });
    return r.value;
  }
  date(field: string): string | null {
    const v = this.raw(field);
    if (v === null) return null;
    const r = normalizeDate(v, this.m.options.dateFormat, this.ctx.timeZone);
    if (!r.ok) {
      this.fieldError(field, r.code);
      return null;
    }
    if (r.assumedTimezone)
      this.assumptions.push({ field, kind: 'timezone', value: this.ctx.timeZone });
    return r.value;
  }
  /** Valor de dicionário (padrão + mapeamento). Sem correspondência → null + aviso. */
  mapped<T extends string>(field: string, dict: keyof ResolvedMapping['valueMaps']): T | null {
    const v = this.raw(field);
    if (v === null) return null;
    const hit = this.m.valueMaps[dict].get(comparisonKey(v));
    if (!hit) {
      this.fieldError(field, 'unmapped_value');
      return null;
    }
    return hit as T;
  }
}

function restrictedValues(rec: SourceRecord, m: ResolvedMapping) {
  const out: Record<string, string> = {};
  for (const column of m.restricted) {
    const v = rec.fields[column];
    if (v !== null && v !== undefined && v.trim() !== '') out[column] = v;
  }
  return out;
}

/**
 * Minimização (D13): só colunas mapeadas para campo canônico, com o valor
 * original. Colunas `restricted`/`sensitive` NUNCA entram no `raw` — ele é
 * persistido no registro canônico (`contacts.raw`, `timeline_events.raw`),
 * onde valor restrito não pode permanecer. O valor restrito vive só em
 * `restricted` (staging da importação, expurgável) + marca no contato.
 */
function rawValues(rec: SourceRecord, m: ResolvedMapping) {
  const out: Record<string, string> = {};
  for (const column of m.fieldColumn.values()) {
    const v = rec.fields[column];
    if (v !== null && v !== undefined) out[column] = v;
  }
  return out;
}

function splitList(v: string | null): string[] {
  if (v === null) return [];
  return [
    ...new Set(
      v
        .split(/[|;,]/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean),
    ),
  ];
}

function contactCandidate(rec: SourceRecord, m: ResolvedMapping, r: RowReader): ContactCandidate {
  const externalId = r.externalId('external_id');
  const channels: { channel: Channel; value: string }[] = [];
  const add = (channel: Channel, value: string | null) => {
    if (value && !channels.some((c) => c.channel === channel && c.value === value))
      channels.push({ channel, value });
  };
  add('email', r.email('email'));
  add('email', r.email('email_secondary'));
  add('phone', r.phone('phone'));
  add('phone', r.phone('phone_secondary'));
  add('whatsapp', r.phone('whatsapp'));

  const identity: IdentityKeys = {
    externalId,
    emails: channels.filter((c) => c.channel === 'email').map((c) => c.value),
    phones: [...new Set(channels.filter((c) => c.channel !== 'email').map((c) => c.value))],
  };
  if (!identity.externalId && identity.emails.length === 0 && identity.phones.length === 0) {
    r.issues.push({ level: 'row', code: 'identity_missing' });
  }

  let universe: Universe | null = null;
  if (r.raw('universe') !== null) {
    universe = r.mapped<Universe>('universe', 'universe');
    if (!universe)
      r.issues.push({ level: 'row', code: 'universe_unrecognized', field: 'universe' });
  } else if (m.options.universeDefault) {
    universe = m.options.universeDefault;
  } else {
    r.issues.push({ level: 'row', code: 'universe_missing', field: 'universe' });
  }

  // Empresa: nome obrigatório na tabela; CNPJ inválido é descartado (aviso).
  let company: ContactData['company'] = null;
  const companyName = r.text('company_name');
  let document: string | null = null;
  const docRaw = r.raw('company_document');
  if (docRaw !== null) {
    const d = normalizeCnpj(docRaw);
    if (d.ok) document = d.value;
    else r.fieldError('company_document', d.code);
  }
  if (companyName) {
    company = {
      externalId: r.externalId('company_external_id'),
      name: companyName,
      nameNormalized: normalizeCompanyName(companyName),
      document,
      segment: r.text('company_segment'),
    };
  } else if (document || r.raw('company_external_id') || r.raw('company_segment')) {
    r.fieldError('company_name', 'company_name_missing');
  }

  // Negócio: só se algum campo de negócio vier preenchido.
  const dealFields = [...m.fieldColumn.keys()].filter((f) => f.startsWith('deal_'));
  let deal: ContactData['deal'] = null;
  if (dealFields.some((f) => r.raw(f) !== null)) {
    let amount: string | null = null;
    let currency: string | null = null;
    const amountRaw = r.raw('deal_amount');
    const currencyRaw = r.raw('deal_currency');
    if (currencyRaw !== null) {
      const c = normalizeCurrency(currencyRaw);
      if (c.ok) currency = c.value;
      else r.fieldError('deal_currency', c.code);
    }
    if (amountRaw !== null) {
      const a = normalizeAmount(amountRaw, m.options.decimal);
      if (!a.ok) r.fieldError('deal_amount', a.code);
      else {
        currency ??= a.currencyFromSymbol;
        if (!currency && m.options.defaultCurrency) {
          // C3: só por regra explícita do mapeamento, registrada como suposição.
          currency = m.options.defaultCurrency;
          r.assumptions.push({ field: 'deal_currency', kind: 'currency', value: currency });
        }
        if (currency) amount = a.value;
        else r.fieldError('deal_amount', 'currency_missing');
      }
    }
    const statusRaw = r.text('deal_status');
    deal = {
      externalId: r.externalId('deal_external_id'),
      title: r.text('deal_title'),
      stage: r.text('deal_stage'),
      // Status sem correspondência fica nulo: nunca vira `open` por padrão.
      status: r.mapped<DealStatus>('deal_status', 'dealStatus'),
      statusRaw,
      amount,
      currency: amount ? currency : null,
      productNames: splitList(r.text('deal_products')),
      lossReasonRaw: r.text('deal_loss_reason', true),
      openedAt: r.date('deal_opened_at'),
      closedAt: r.date('deal_closed_at'),
    };
  }

  // Evidência de permissão: normalizada, nunca concedida aqui.
  let permissionEvidence: ContactData['permissionEvidence'] = null;
  const permFields = [
    'permission_purpose',
    'permission_legal_basis',
    'permission_captured_at',
    'permission_evidence',
  ];
  if (permFields.some((f) => r.raw(f) !== null)) {
    const purpose = r.mapped<Purpose>('permission_purpose', 'purpose');
    const legalBasis = r.mapped<LegalBasis>('permission_legal_basis', 'legalBasis');
    const capturedAt = r.date('permission_captured_at');
    const evidence = r.text('permission_evidence');
    if (purpose && legalBasis && capturedAt && evidence) {
      permissionEvidence = { purpose, legalBasis, capturedAt, evidence };
    } else {
      r.issues.push({ level: 'field', code: 'permission_evidence_incomplete' });
    }
  }

  return {
    kind: 'contacts',
    origin: rec.origin,
    raw: rawValues(rec, m),
    status: 'valid',
    issues: r.issues,
    assumptions: r.assumptions,
    observedAt: r.date('updated_at'),
    restricted: {},
    hasRestrictedData: false,
    inFile: NO_FILE_RESULT,
    identity,
    contact: {
      externalId,
      fullName: r.text('full_name'),
      firstName: r.text('first_name'),
      universe,
      lifecycleStage: r.text('lifecycle_stage'),
      ownerName: r.text('owner_name'),
      lastInteractionAt: r.date('last_interaction_at'),
      channels,
      company,
      deal,
      permissionEvidence,
    },
  };
}

function activityCandidate(rec: SourceRecord, m: ResolvedMapping, r: RowReader): ActivityCandidate {
  const contactRef: IdentityKeys = {
    externalId: r.externalId('contact_external_id'),
    emails: [r.email('contact_email')].filter((v): v is string => v !== null),
    phones: [r.phone('contact_phone')].filter((v): v is string => v !== null),
  };
  if (!contactRef.externalId && contactRef.emails.length === 0 && contactRef.phones.length === 0) {
    r.issues.push({ level: 'row', code: 'identity_missing' });
  }
  const occurredAt = r.date('occurred_at');
  if (!occurredAt)
    r.issues.push({ level: 'row', code: 'occurred_at_missing', field: 'occurred_at' });
  const assumedTz = r.assumptions.some((a) => a.field === 'occurred_at' && a.kind === 'timezone');

  // Tipo sem correspondência → `other` (A7), com o valor original preservado.
  const typeRaw = r.text('type');
  const type =
    typeRaw === null
      ? 'other'
      : ((m.valueMaps.activityType.get(comparisonKey(typeRaw)) as EventType | undefined) ??
        'other');
  // Direção só quando informada e reconhecida: nunca atribuída artificialmente.
  const direction =
    r.raw('direction') === null ? null : r.mapped<Direction>('direction', 'direction');

  return {
    kind: 'activities',
    origin: rec.origin,
    raw: rawValues(rec, m),
    status: 'valid',
    issues: r.issues,
    assumptions: r.assumptions,
    observedAt: r.date('updated_at'),
    restricted: {},
    hasRestrictedData: false,
    inFile: NO_FILE_RESULT,
    activity: occurredAt
      ? {
          contactRef,
          type,
          typeRaw,
          direction,
          occurredAt,
          occurredAtAssumedTz: assumedTz,
          author: r.text('author'),
          summary: r.text('summary'),
          body: r.text('body', true),
          sourceRef: r.externalId('activity_external_id'),
          dealExternalId: r.externalId('deal_external_id'),
        }
      : null,
  };
}

/** SourceRecord → CanonicalCandidate (sem a situação no arquivo, que é do `IdentityTracker`). */
export function toCandidate(
  rec: SourceRecord,
  m: ResolvedMapping,
  ctx: CandidateContext,
): CanonicalCandidate {
  const r = new RowReader(rec, m, ctx);
  const c = m.kind === 'contacts' ? contactCandidate(rec, m, r) : activityCandidate(rec, m, r);
  c.issues.unshift(...(rec.issues ?? []));
  c.restricted = restrictedValues(rec, m);
  c.hasRestrictedData = Object.keys(c.restricted).length > 0;
  if (rec.empty) {
    c.status = 'skipped';
    c.issues = [{ level: 'row', code: 'empty_row' }];
  } else if (c.issues.some((i) => i.level === 'row')) {
    c.status = 'invalid';
  }
  return c;
}
