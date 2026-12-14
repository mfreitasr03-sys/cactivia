// Módulo `ingestion` — API pública (Etapa 2, PR 2.4). Lógica pura: sem banco, filas ou rotas.
export * from './types';
export { LIMITS } from './limits';
export {
  ACTIVITY_FIELDS,
  CONTACT_FIELDS,
  WHITELIST_FIELDS,
  isWhitelistedField,
  isRestrictedHeader,
  isSpecialCategoryHeader,
  type CanonicalField,
} from './catalog';
export {
  COLUMN_CLASSES,
  columnMapSchema,
  resolveMapping,
  suggestMapping,
  type ColumnClass,
  type ColumnMap,
  type ColumnSuggestion,
  type ResolvedMapping,
} from './mapping';
export {
  detectDelimiter,
  detectEncoding,
  inspectCsv,
  readCsvRecords,
  type ByteSource,
  type CsvHeader,
  type Delimiter,
  type Encoding,
} from './csv';
export { toCandidate, type CandidateContext } from './candidate';
export { IdentityTracker, eventDedupKey, identityKeyList, stableStringify } from './identity';
export {
  CoverageAccumulator,
  neutralizeCell,
  type CoverageReport,
  type Limitation,
} from './report';
export { readCsvImport, toCandidates, type CsvImport } from './pipeline';
export { normalizeEmail } from './normalize/email';
export { normalizePhone } from './normalize/phone';
export { normalizeDate, isValidTimeZone } from './normalize/date';
export { normalizeAmount, normalizeCurrency } from './normalize/money';
export { normalizeCnpj } from './normalize/document';
export { comparisonKey, normalizeCompanyName, normalizeText } from './normalize/text';
