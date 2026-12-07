// Módulo `imports` — serviço web da importação (Etapa 2, PR 2.5b).
export { ImportError, type ImportErrorCode } from './errors';
export {
  appendPart,
  cancelImport,
  createImport,
  declareImport,
  ensureImportEnqueued,
  finalizeImport,
  getImportStatus,
  type AppendPartResult,
  type CreateImportInput,
  type DeclarationVersion,
  type DeclareInput,
  type DeclareResult,
  type EnsureOptions,
  type EnsureOutcome,
  type EnsureResult,
  type FinalizeResult,
  type ImportPublisher,
  type ImportPublisherJob,
  type ImportStatus,
  type MemberCtx,
} from './service';
