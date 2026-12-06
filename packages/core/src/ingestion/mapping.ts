import { z } from 'zod';
import {
  ACTIVITY_IDENTITY_FIELDS,
  CONTACT_IDENTITY_FIELDS,
  DEFAULT_VALUE_MAPS,
  FIELDS,
  SYNONYMS,
  isRestrictedHeader,
  isSpecialCategoryHeader,
  type CanonicalField,
} from './catalog';
import { comparisonKey } from './normalize/text';
import { IngestionError, type ImportKind } from './types';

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
export const columnMapSchema = z
  .object({
    version: z.literal(1),
    /** campo canônico → nome exato da coluna no arquivo */
    fields: z.record(z.string(), z.string().min(1)),
    /** colunas classificadas explicitamente como informação comercial restrita (D13) */
    restricted: z.array(z.string().min(1)).default([]),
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
            universe: z.record(z.string(), z.enum(['customer', 'lead'])),
            dealStatus: z.record(z.string(), z.enum(['open', 'won', 'lost'])),
            activityType: z.record(z.string(), z.enum(EVENT_TYPES)),
            direction: z.record(z.string(), z.enum(['inbound', 'outbound'])),
            purpose: z.record(z.string(), z.enum(['commercial_reactivation', 'service_followup'])),
            legalBasis: z.record(
              z.string(),
              z.enum(['consent', 'legitimate_interest', 'contract']),
            ),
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
  restricted: string[];
  options: ParsedMap['options'];
  /** Colunas fora do mapeamento: não são armazenadas (minimização). */
  unmappedColumns: string[];
  /** Colunas de categoria especial presentes e descartadas (não mapeadas). */
  droppedSpecialColumns: string[];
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
  const used = new Map<string, string>();

  for (const [field, column] of Object.entries(map.fields)) {
    if (!allowed.has(field)) throw new IngestionError('unknown_field', { field, kind });
    if (!headerSet.has(column)) throw new IngestionError('missing_column', { field, column });
    if (used.has(column)) throw new IngestionError('column_mapped_twice', { column });
    used.set(column, field);
  }
  for (const column of map.restricted) {
    if (!headerSet.has(column)) throw new IngestionError('missing_column', { column });
    if (used.has(column)) throw new IngestionError('column_mapped_twice', { column });
    used.set(column, '(restricted)');
  }

  // A9: categoria especial nunca é mapeada nem marcada.
  for (const column of used.keys()) {
    if (isSpecialCategoryHeader(column))
      throw new IngestionError('special_category_column', { column });
  }
  // A9: coluna comercial restrita só entra classificada como restrita (D13).
  for (const [column, field] of used) {
    if (field !== '(restricted)' && isRestrictedHeader(column)) {
      throw new IngestionError('restricted_column_unclassified', { column, field });
    }
  }

  const has = (f: string) => f in map.fields;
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

  const unmapped = headers.filter((h) => !used.has(h));
  return {
    kind,
    fieldColumn: new Map(Object.entries(map.fields)),
    restricted: map.restricted,
    options: map.options,
    unmappedColumns: unmapped.filter((h) => !isSpecialCategoryHeader(h)),
    droppedSpecialColumns: unmapped.filter(isSpecialCategoryHeader),
    valueMaps,
  };
}

/**
 * Sugestão de mapeamento por sinônimos de cabeçalho (A8). Não marca colunas restritas
 * nem de categoria especial; essas exigem decisão explícita.
 */
export function suggestMapping(
  kind: ImportKind,
  headers: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const taken = new Set<string>();
  for (const field of FIELDS[kind] as readonly CanonicalField[]) {
    const keys = [field.replace(/_/g, ' '), ...(SYNONYMS[field] ?? [])].map(comparisonKey);
    const hit = headers.find(
      (h) =>
        !taken.has(h) &&
        !isSpecialCategoryHeader(h) &&
        !isRestrictedHeader(h) &&
        keys.includes(comparisonKey(h)),
    );
    if (hit) {
      out[field] = hit;
      taken.add(hit);
    }
  }
  return out;
}
