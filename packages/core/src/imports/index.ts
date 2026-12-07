// Módulo `imports` — serviço web da importação (Etapa 2, PR 2.5b) e
// consolidação pelo worker (PR 2.5c).
export { ImportError, type ImportErrorCode } from './errors';
export {
  IMPORT_QUEUE_SCOPE,
  processImport,
  type ImportJobPayload,
  type ImportJobStats,
  type ProcessImportOptions,
  type ProcessImportOutcome,
} from './consolidate';
export {
  IMPORT_RETENTION_DAYS,
  purgeExpiredImportData,
  type PurgeExpiredImportsOptions,
  type PurgedImportJob,
} from './purge';
export {
  appendPart,
  cancelImport,
  createImport,
  declareImport,
  ensureImportEnqueued,
  finalizeImport,
  getImportStatus,
  listImports,
  type AppendPartResult,
  type CreateImportInput,
  type DeclarationVersion,
  type DeclareInput,
  type DeclareResult,
  type EnsureOptions,
  type EnsureOutcome,
  type EnsureResult,
  type FinalizeResult,
  type ImportListItem,
  type ImportPublisher,
  type ImportPublisherJob,
  type ImportStatus,
  type MemberCtx,
} from './service';
export {
  getImportDiagnostics,
  listImportProblemRows,
  type ImportDiagnostics,
  type ImportProblemRow,
  type ImportProblemRowsPage,
} from './diagnostics';
