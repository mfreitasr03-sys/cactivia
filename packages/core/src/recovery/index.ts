// Módulo `recovery` — lista de reativação, candidatos e prioridade (Etapa
// 2.9, decisões D-1–D-9 aprovadas por Marlon em 2026-12-12). Lista em
// rascunho, sem ativação nem envio (D11); prioridade determinística e
// explicada só para elegíveis (D10); sensível fora da prioridade (D13).
export {
  PRIORITY_CONFIG_V2,
  completenessScore,
  PRIORITY_VERSION,
  aggregateEligibility,
  compareCandidates,
  computePriority,
  followupContextScore,
  daysBetweenUtc,
  predominantCurrency,
  valuePercentiles,
  valuePercentilesByContact,
  type AggregatedEligibility,
  type PriorityConfig,
  type PriorityFactor,
  type PriorityInput,
  type PriorityResult,
} from './priority';
export {
  RECOVERY_CALCULATION_MAX_CONTACTS,
  RECOVERY_CHANNELS,
  RECOVERY_PURPOSE,
  RECOVERY_WRITE_ROLES,
  RecoveryError,
  calculateRecoveryList,
  createRecoveryList,
  getRecoveryCandidate,
  getRecoveryList,
  listRecoveryLists,
  type RecoveryCalculationSummary,
  type RecoveryCandidateDetail,
  type RecoveryCandidateView,
  type RecoveryChannel,
  type RecoveryErrorCode,
  type RecoveryListDetail,
  type RecoveryListSummary,
} from './service';
