import { z } from 'zod';
import {
  ACTIVITY_IDENTITY_FIELDS,
  CONTACT_IDENTITY_FIELDS,
  DEFAULT_VALUE_MAPS,
  FIELDS,
  WHITELIST_FIELDS,
  isWhitelistedField,
  SYNONYMS,
  isRestrictedHeader,
  isSpecialCategoryHeader,
  type CanonicalField,
} from './catalog';
import { comparisonKey } from './normalize/text';
import { IngestionError, type ImportKind } from './types';

export const COLUMN_CLASSES = ['standard', 'restricted', 'sensitive', 'ignored'] as const;
export type ColumnClass = (typeof COLUMN_CLASSES)[number];

const EVENT_TYPES = [
  'call',
  'email',
  'message',
  'meeting',
  'proposal',
  'note',
  'stage_change',
  'purchase',
  'other',
] as const;

/** Formato de `mapping_profiles.column_map` (versão 1). */
const MAX_MAP_KEYS = 200; // teto de colunas do arquivo (limits.maxColumns)
const cappedRecord = <V extends z.ZodType>(value: V) =>
  z
    .record(z.string().max(200), value)
    .refine((r) => Object.keys(r).length <= MAX_MAP_KEYS, 'mapeamento com chaves demais');

export const columnMapSchema = z
  .object({
    version: z.literal(1),
    /** campo canônico → nome exato da coluna no arquivo (só colunas `standard`) */
    fields: cappedRecord(z.string().min(1).max(200)),
    /**
     * A9: classificação explícita e confirmada de **todas** as colunas do arquivo.
     * standard: mapeada para campo canônico · restricted: informação comercial restrita
     * (D13) · sensitive: dado pessoal sensível (rejeita a importação) · ignored: descartada.
     */
    columns: cappedRecord(z.enum(COLUMN_CLASSES)),
    /**
     * B2: justificativa obrigatória para classificar como `ignored` uma coluna com alerta
     * de cabeçalho sensível. Auditável (vai no mapeamento declarado); nunca contém valores.
     */
    alertJustifications: cappedRecord(z.string().trim().min(10).max(1000)).default({}),
    options: z
      .object({
        encoding: z.enum(['utf-8', 'windows-1252', 'utf-16le', 'utf-16be']).optional(),
        delimiter: z.enum([';', ',', '\t', '|']).optional(),
        dateFormat: z.enum(['dmy', 'mdy', 'ymd']).default('dmy'),
        decimal: z.enum(['comma', 'dot']).default('comma'),
        /** Regra explícita e auditável de moeda (C3); registrada como suposição. */
        defaultCurrency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        /** Regra explícita para linhas sem universo. */
        universeDefault: z.enum(['customer', 'lead']).optional(),
        valueMaps: z
          .object({
            universe: cappedRecord(z.enum(['customer', 'lead'])),
            dealStatus: cappedRecord(z.enum(['open', 'won', 'lost'])),
            activityType: cappedRecord(z.enum(EVENT_TYPES)),
            direction: cappedRecord(z.enum(['inbound', 'outbound'])),
            purpose: cappedRecord(z.enum(['commercial_reactivation', 'service_followup'])),
            legalBasis: cappedRecord(z.enum(['consent', 'legitimate_interest', 'contract'])),
          })
          .partial()
          .default({}),
      })
      .strict()
      .default({ dateFormat: 'dmy', decimal: 'comma', valueMaps: {} }),
  })
  .strict();

export type ColumnMap = z.input<typeof columnMapSchema>;
type ParsedMap = z.output<typeof columnMapSchema>;
type ValueMapName = keyof typeof DEFAULT_VALUE_MAPS;

export interface ResolvedMapping {
  kind: ImportKind;
  /** campo canônico → índice da coluna */
  fieldColumn: Map<string, string>;
  /** Colunas `restricted` (D13). */
  restricted: string[];
  options: ParsedMap['options'];
  /** Colunas `ignored` + descartadas pela lista branca: nunca alimentam candidato nem gravação. */
  ignoredColumns: string[];
  /** Descarte na fronteira (lista branca), só nomes/campo/motivo — nunca valores. */
  discardedColumns: { column: string; field: string | null; reason: string }[];
  /** Alertas de cabeçalho (proteção adicional), sem valores de células. */
  alerts: { sensitive: string[]; restricted: string[] };
  /** Justificativas de colunas com alerta sensível classificadas como `ignored` (B2). */
  alertJustifications: Record<string, string>;
  /** dicionários efetivos (padrão + mapeamento), com chaves por `comparisonKey` */
  valueMaps: Record<ValueMapName, Map<string, string>>;
}

/**
 * Valida o mapeamento contra os cabeçalhos do arquivo. Qualquer problema estrutural
 * interrompe a importação (`IngestionError`) e pede configuração explícita.
 */
export function resolveMapping(
  kind: ImportKind,
  headers: readonly string[],
  input: unknown,
): ResolvedMapping {
  const parsed = columnMapSchema.safeParse(input);
  if (!parsed.success) {
    throw new IngestionError('invalid_mapping', {
      issues: parsed.error.issues.map((i) => i.message),
    });
  }
  const map = parsed.data;
  const allowed = new Set(FIELDS[kind]);
  const headerSet = new Set(headers);
  const cls = map.columns;

  // Todas as colunas classificadas; nada presumido.
  const unknown = Object.keys(cls).filter((c) => !headerSet.has(c));
  if (unknown.length) throw new IngestionError('unknown_column', { columns: unknown });
  const unclassified = headers.filter((h) => !(h in cls));
  if (unclassified.length)
    throw new IngestionError('column_unclassified', { columns: unclassified });

  // `sensitive` rejeita a importação, mapeada ou não.
  const sensitive = headers.filter((h) => cls[h] === 'sensitive');
  if (sensitive.length)
    throw new IngestionError('sensitive_column_declared', { columns: sensitive });

  const fieldOf = new Map<string, string>();
  const discardedColumns: ResolvedMapping['discardedColumns'] = [];
  for (const [field, column] of Object.entries(map.fields)) {
    if (!allowed.has(field)) throw new IngestionError('unknown_field', { field, kind });
    // Lista branca: campo fora dela é descartado na fronteira — o valor nunca
    // é lido para candidato, staging ou raw; só o nome entra no relatório.
    if (!isWhitelistedField(kind, field)) {
      if (!headerSet.has(column)) throw new IngestionError('missing_column', { field, column });
      discardedColumns.push({ column, field, reason: 'outside_whitelist' });
      continue;
    }
    if (!headerSet.has(column)) throw new IngestionError('missing_column', { field, column });
    if (fieldOf.has(column)) throw new IngestionError('column_mapped_twice', { column });
    if (cls[column] !== 'standard') {
      throw new IngestionError('field_on_non_standard_column', {
        field,
        column,
        class: cls[column],
      });
    }
    fieldOf.set(column, field);
  }
  const discardedSet = new Set(discardedColumns.map((d) => d.column));
  const unmappedStandard = headers.filter(
    (h) => cls[h] === 'standard' && !fieldOf.has(h) && !discardedSet.has(h),
  );
  if (unmappedStandard.length)
    throw new IngestionError('standard_column_unmapped', { columns: unmappedStandard });

  // B2 — alertas de cabeçalho (proteção adicional; o conteúdo não é inspecionado).
  const alerts = { sensitive: headers.filter(isSpecialCategoryHeader), restricted: [] as string[] };
  alerts.restricted = headers.filter((h) => !alerts.sensitive.includes(h) && isRestrictedHeader(h));
  for (const column of alerts.sensitive) {
    // Justificativa nunca converte coluna potencialmente sensível em `standard` ou `restricted`.
    if (cls[column] !== 'ignored') {
      throw new IngestionError('sensitive_alert_not_ignored', { column, class: cls[column] });
    }
    if (!map.alertJustifications[column]) {
      throw new IngestionError('sensitive_alert_justification_required', { column });
    }
  }
  const stray = Object.keys(map.alertJustifications).filter((c) => !alerts.sensitive.includes(c));
  if (stray.length) throw new IngestionError('justification_without_alert', { columns: stray });
  // Coluna com termo restrito não pode ser `standard` (D13): restrita ou ignorada.
  for (const column of alerts.restricted) {
    if (cls[column] === 'standard')
      throw new IngestionError('restricted_column_unclassified', { column });
  }

  const has = (f: string) => [...fieldOf.values()].includes(f);
  if (kind === 'contacts') {
    if (!CONTACT_IDENTITY_FIELDS.some(has)) throw new IngestionError('identity_unmapped', { kind });
    if (!has('universe') && !map.options.universeDefault)
      throw new IngestionError('universe_unresolved');
  } else {
    if (!ACTIVITY_IDENTITY_FIELDS.some(has))
      throw new IngestionError('identity_unmapped', { kind });
    if (!has('occurred_at')) throw new IngestionError('occurred_at_unmapped');
  }

  const valueMaps = {} as ResolvedMapping['valueMaps'];
  for (const name of Object.keys(DEFAULT_VALUE_MAPS) as ValueMapName[]) {
    const m = new Map<string, string>();
    for (const [k, v] of Object.entries(DEFAULT_VALUE_MAPS[name])) m.set(comparisonKey(k), v);
    for (const [k, v] of Object.entries(map.options.valueMaps[name] ?? {}))
      m.set(comparisonKey(k), v);
    valueMaps[name] = m;
  }

  // Coluna restrita também está fora da lista branca: descartada na
  // fronteira, sem gravar valor em staging (antes vivia separada, D13).
  for (const column of headers.filter((h) => cls[h] === 'restricted')) {
    discardedColumns.push({ column, field: null, reason: 'restricted_outside_whitelist' });
  }
  const ignoredColumns = headers.filter(
    (h) => cls[h] === 'ignored' || discardedColumns.some((d) => d.column === h),
  );
  return {
    kind,
    fieldColumn: new Map([...fieldOf.entries()].map(([column, field]) => [field, column])),
    restricted: [],
    options: map.options,
    ignoredColumns,
    discardedColumns,
    alerts,
    alertJustifications: map.alertJustifications,
    valueMaps,
  };
}

export interface ColumnSuggestion {
  /** Sugestão; **nunca** confirmada. A confirmação é o `column_map` enviado depois. */
  suggestedClass: ColumnClass | null;
  suggestedField: string | null;
  /** Alerta de cabeçalho (proteção adicional; o conteúdo não é inspecionado). */
  alert: 'sensitive' | 'restricted' | null;
}

/**
 * Sugestões por coluna (A8, A9). O formato é diferente do `column_map` de propósito:
 * uma sugestão não pode ser enviada como mapeamento confirmado. Coluna com alerta
 * sensível é sugerida como `sensitive` (o mais protetor); com alerta restrito, como
 * `restricted`; por sinônimo, como `standard`; sem pista, sem sugestão.
 */
export function suggestMapping(
  kind: ImportKind,
  headers: readonly string[],
): Record<string, ColumnSuggestion> {
  const out: Record<string, ColumnSuggestion> = {};
  for (const h of headers) {
    const alert = isSpecialCategoryHeader(h)
      ? 'sensitive'
      : isRestrictedHeader(h)
        ? 'restricted'
        : null;
    out[h] = {
      suggestedClass: alert === 'restricted' ? 'ignored' : alert,
      suggestedField: null,
      alert,
    };
  }
  const taken = new Set<string>();
  for (const field of WHITELIST_FIELDS[kind] as readonly CanonicalField[]) {
    const keys = [field.replace(/_/g, ' '), ...(SYNONYMS[field] ?? [])].map(comparisonKey);
    const hit = headers.find(
      (h) => !taken.has(h) && out[h]!.alert === null && keys.includes(comparisonKey(h)),
    );
    if (hit) {
      out[hit] = { suggestedClass: 'standard', suggestedField: field, alert: null };
      taken.add(hit);
    }
  }
  return out;
}
