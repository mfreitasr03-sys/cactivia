// Módulo `policy` — API pública.
export {
  applyImportPermissions,
  attestationCoversRow,
  type ApplyImportPermissionsInput,
  type ApplyImportPermissionsResult,
  type CoveringAttestation,
  type ImportPermissionChannel,
  type RowPermissionEvidence,
} from './permissions';
export {
  SuppressionError,
  coveringBlock,
  createSuppressionBlock,
  createSuppressionBlockSystem,
  findActiveSuppressions,
  releaseSuppressionBlock,
  resolveActiveSuppressions,
  revokePermissionWithSuppression,
  type CreateBlockInput,
  type SuppressionEntry,
} from './suppression';
export {
  hmacEquals,
  normalizeSuppressionValue,
  suppressionHmac,
  suppressionHmacsAllVersions,
  valueKindForChannel,
  type SuppressionValueKind,
} from './suppression-hmac';
export {
  ELIGIBILITY_RULES_VERSION,
  decideEligibility,
  eligibilityFingerprint,
  eligibilityFingerprintForOrg,
  evaluateContactEligibility,
  evaluateContactEligibilitySystem,
  getPermissionTail,
  readStableState,
  type DecideInput,
  type EligibilityDecision,
  type EligibilityReason,
  type EligibilityResult,
  type PermissionTail,
  type StableRead,
} from './eligibility';
