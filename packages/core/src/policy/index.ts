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
  ensureErasureSuppressions,
  revokePermissionWithSuppression,
  type CreateBlockInput,
  type ErasureIdentities,
  type SuppressionEntry,
} from './suppression';
export {
  hmacEquals,
  normalizeSuppressionValue,
  suppressionHmac,
  suppressionHmacExternalRef,
  suppressionHmacsAllVersions,
  suppressionHmacsExternalRefAllVersions,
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
export {
  ERASURE_LIMITS,
  ERASURE_REASON_CODES,
  ErasureError,
  ErasureSigningError,
  ErasureTimeoutError,
  eraseContact,
  type ErasureCounts,
  type ErasureOutcome,
  type ErasureReasonCode,
} from './erasure';
export {
  buildErasureCanonical,
  loadErasureSigner,
  privateKeyFromSeed,
  publicKeyFromSeed,
  type ErasureIdentityTuple,
  type ErasureSigner,
} from './erasure-signing';
