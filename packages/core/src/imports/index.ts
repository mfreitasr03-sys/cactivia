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
  findErasedContactsWithoutIntent,
  oldestPendingPurgeIntent,
  purgeExpiredImportData,
  recordPendingPurgeAudits,
  type PurgeExpiredImportsOptions,
  type PurgedImportJob,
} from './purge';
export {
  FILE_PURGE_SWEEP_LIMITS,
  getLastSweepSuccess,
  getOldestStuckSweepJob,
  getRecentClockSkewWarnings,
  getSweepQueueStats,
  getSweepWorkerHeartbeat,
  listFailedSweepJobs,
  listPendingPurgeIntents,
  listPendingPurgeOrgs,
  reconcilePendingPurgeRegistry,
  sweepPendingPurges,
  type FilePurgeSweepLimits,
  type PendingPurgeCandidate,
  type PendingPurgeOrg,
  type PendingPurgeRegistryReconciliation,
  type PurgedJobCounts,
  type SweepPendingPurgesResult,
} from './file-purge-sweep';
export {
  runMonitorCheck,
  type MonitorCheckOutcome,
  type MonitorCheckStatus,
  type MonitorChecks,
  type MonitorEvent,
  type MonitorVerdict,
  type RunMonitorCheckOptions,
} from './monitor';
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
