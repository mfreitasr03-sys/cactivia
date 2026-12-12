// Módulo `context` — Context Engine v1 determinístico (Etapa 2.8, D-1–D-9).
export { CONTEXT_CONFIG_V1, type ContextEngineConfig } from './config';
export { canonicalJson, contextFingerprint, sortProjection } from './fingerprint';
export { buildContextPackage, validatePackageEvidence } from './package';
export {
  ContextError,
  buildContextSnapshot,
  buildContextSnapshotForMember,
  buildContextSnapshotSystem,
  buildContextSnapshotsForOrg,
  getLatestContextSnapshot,
  getLatestContextSnapshotForMember,
  type BuildContextOptions,
  type ContextBatchSummary,
  type ContextSnapshot,
} from './service';
export {
  CONTEXT_ENGINE_VERSION,
  FACT_KINDS,
  contextPackageSchema,
  evidenceSchema,
  factSchema,
  inferenceSchema,
  timelineItemSchema,
  unknownSchema,
  type CompanyProjection,
  type ContactProjection,
  type ContextPackage,
  type ContextProjection,
  type DealProjection,
  type EventProjection,
  type EvidenceRef,
  type Fact,
  type FactKind,
  type Inference,
  type ObservationProjection,
  type TimelineItem,
  type Unknown,
} from './types';
