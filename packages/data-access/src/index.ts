export * from "./archive-review-rearchive.js";
export {
  ReleaseError, type DiscReleaseMembership, type ReleaseSummary, type ReleaseMembership, type ReleaseSearch,
  type ReleaseDetails, type ReleaseRemoval, type ReleaseSave,
} from "./release.js";
export * from "./archive-playback.js";
export * from "./archive-review-completion.js";
export { archiveReviewSourceRevision } from "./archive-review-source.js";
export type * from "./disc-identification-lookup.js";
export { matchingDiscIdentificationCandidate } from "./disc-identification-lookup.js";
export { matchesArtworkPoster } from "./artwork-identity.js";
import {
  createDataAccessInternal,
  type CreateDataAccessOptions,
} from "./internal/create-data-access.js";
import type { DataAccess } from "./types.js";

export {
  createDiscSelectionSourceIdentity,
  discSelectionSourceDescription,
} from "./disc-selection-source-identity.js";
export {
  classifyArchiveReadFailureEvidence,
  isArchiveReadFailureEvidenceConsistent,
} from "./archive-read-failure.js";
export type {
  ArchiveReadFailureEvidenceClassification,
  ArchiveReadFailureScsiEvidence,
} from "./archive-read-failure.js";
export {
  createCleanReadArchiveIntegrityEvidence,
  createIncompleteReadArchiveIntegrityEvidence,
  createUnknownArchiveIntegrityEvidence,
  createWatchableSalvageArchiveIntegrityEvidence,
  withAuthoritativeDvdArchiveIntegrity,
} from "./archive-integrity.js";
export {
  DVD_RECOVERY_EVIDENCE_ADMISSION,
  DVD_RECOVERY_EVIDENCE_ENCODING,
  DVD_RECOVERY_EVIDENCE_FORMAT,
  DvdRecoveryEvidenceAdmissionClosedError,
  DvdRecoveryEvidenceEncodingUnavailableError,
  assertDvdRecoveryEvidenceAdmissionAvailable,
  dvdRecoveryEvidenceFormatForArchive,
} from "./dvd-recovery-evidence.js";
export {
  ArchiveRecoveryPreviewPauseError,
  ACTIVE_ENCODE_WORK_STATUSES,
  ENCODE_WORK_CONFLICT,
  EncodeWorkConflictError,
  activeEncodeWorkIdentities,
  archiveRecoveryWorkIdentity,
  createEncodeWorkConflictCurrent,
  isActiveEncodeWorkStatus,
} from "./archive-recovery-work.js";
export type {
  ActiveEncodeWorkStatus,
  ArchiveRecoveryWorkIdentity,
  EncodeWorkConflictCurrent,
} from "./archive-recovery-work.js";
export * from "./dvd-recovery-storage-preflight.js";
export * from "./dvd-disc-verification.js";
export * from "./dvd-disc-confirmation.js";
export * from "./dvd-structural-assessment.js";
export * from "./dvd-title-damage-assessment.js";
export * from "./dvd-title-damage-decision.js";
export * from "./encode-output-validation.js";
export * from "./encode-output-keep.js";
export { encodeRequeueRevision } from "./encode-requeue-preview.js";
export {
  assertDvdArchiveBoundaryEvidenceDigest,
  assertDvdArchiveEvidenceManifestDigests,
  assertDvdArchiveRecoveryReadEvidenceDigest,
  assertDvdUnrecoveredSourceRangesDigest,
  createDvdArchiveBoundaryEvidenceDigest,
  createDvdArchiveEvidenceManifestDigests,
  createDvdArchiveRecoveryReadEvidenceDigest,
  createDvdUnrecoveredSourceRangesDigest,
} from "./dvd-archive-evidence-digests.js";
export {
  assertDvdEvidenceRangeTransition,
  dvdEvidenceRangesAfterRecoveryRead,
} from "./dvd-evidence-transition.js";
export type { DvdArchiveRecoveryReadOutcome } from "./dvd-evidence-transition.js";
export type {
  DvdArchiveEvidenceManifestDigestInput,
  DvdArchiveEvidenceManifestDigests,
  DvdArchiveRecoveryReadEvidenceDigestInput,
} from "./dvd-archive-evidence-digests.js";
export {
  archiveBoundaryEvidenceFromRecord,
  createCorrectedDvdArchiveBoundaryEvidence,
  createNormalDvdArchiveBoundaryEvidence,
  DVD_ARCHIVE_BOUNDARY_POLICY_VERSION,
  DVD_NORMAL_ENDPOINT_PROOF_VERSION,
} from "./archive-boundary.js";
export {
  ARCHIVE_AUDIT_COMMAND_VERSION,
  ARCHIVE_AUDIT_SCHEMA_VERSION,
  countArchiveAuditFindings,
} from "./archive-audit-types.js";
export type * from "./archive-audit-types.js";
export type {
  ArchiveBoundaryEvidence,
  CorrectedDvdArchiveBoundaryEvidence,
  DvdArchiveBoundaryOutOfRangeEvidence,
  NormalDvdArchiveBoundaryEvidence,
} from "./archive-boundary.js";
export { normalizeMediaItemSearchTitle } from "./media-item-title-search.js";
export {
  encodingProfileQueueBlockingReasons,
  encodingProfileSettingsBlockingReasons,
} from "./encoding-profile-eligibility.js";
export type {
  EncodingProfileQueueBlockingReason,
  EncodingProfileSettingsBlockingReason,
} from "./encoding-profile-eligibility.js";
export {
  ENCODE_QUEUE_SEARCH_QUERY_MAX_LENGTH,
  validateEncodeQueueSearchQuery,
} from "./encode-queue-search.js";
export { rearchiveAcceptancePreviewEvidence } from "./rearchive-acceptance.js";
export {
  ENCODE_JOB_FAILURE_DIAGNOSTIC_MAX_LENGTH,
  ENCODE_JOB_FAILURE_PHASES,
  ENCODE_JOB_FAILURE_REASON_CODES,
  ENCODE_JOB_FAILURE_REPORT_HISTORY_LIMIT,
  ENCODE_JOB_FAILURE_REPORT_SCHEMA_VERSIONS,
  ENCODE_JOB_FAILURE_RETRYABILITIES,
  ENCODE_JOB_FAILURE_SIGNALS,
  ENCODE_JOB_FAILURE_VALIDATION_CHECKS,
} from "./encode-job-failure-report.js";
export {
  decodeOutputFilesystemIdentity,
  encodeOutputFilesystemIdentity,
  matchesEncodeOutputFilesystemIdentity,
  sameEncodeOutputAuthoritySnapshot,
  sameEncodeOutputInode,
  sameEncodeOutputMutationSnapshot,
} from "./encode-output-filesystem-identity.js";
export type {
  EncodeOutputFilesystemAuthoritySnapshot,
} from "./encode-output-filesystem-identity.js";
export type { EncodeQueueSearchQueryValidation } from "./encode-queue-search.js";
export {
  isCorrectedEncodePredecessorReady,
  isEncodeJobSafelyTerminal,
} from "./corrected-encode-readiness.js";
export * from "./errors.js";
export type * from "./disc-catalog.js";
export { isDiscCatalogExtraTarget, sameEpisodeSourceCoverage } from "./disc-catalog.js";
export * from "./dvd-scan.js";
export {
  ARCHIVE_FAILURE_DETAIL_VERSIONS,
  ARCHIVE_INTEGRITIES,
  ARCHIVE_RECOVERY_FAULT_CODES,
  ARCHIVE_RECOVERY_STATUSES,
  ARCHIVE_RECOVERY_PAUSE_REASONS,
  ARCHIVE_RECOVERY_PASS_DIRECTIONS,
  ARCHIVE_RECOVERY_PASS_OUTCOMES,
  ARCHIVE_RECOVERY_WORK_STATUSES,
  ARCHIVE_READ_FAILURE_CATEGORIES,
  ARCHIVE_READ_FAILURE_STAGES,
  CATALOG_REVIEW_OUTCOMES,
  DISC_SELECTION_KINDS,
  DVD_ARCHIVE_EVIDENCE_FORMATS,
  DVD_SALVAGE_REJECTION_DESCRIPTIONS,
  ENCODE_WORKER_INCIDENT_RECOVERY_AREAS,
  MAX_MEDIA_ITEM_HIERARCHY_DEPTH,
  MEDIA_ITEM_KINDS,
  WORKER_INCIDENT_PHASES,
  WORKER_INCIDENT_REASON_CODES,
  WORKER_INCIDENT_RECOVERY_AREAS,
  WORKER_INCIDENT_RETRYABILITIES,
  WORKER_INCIDENT_SCHEMA_VERSIONS,
  WORKER_KINDS,
} from "./domain-values.js";
export type { DvdSalvageRejectionReason } from "./domain-values.js";
export type * from "./types.js";
export type * from "./encode-output-inspection-receipt.js";
export type {
  DiscSelectionSourceIdentity,
  DiscSelectionSourceIdentityInput,
} from "./disc-selection-source-identity.js";
export {
  ARCHIVE_JOB_LEASE_DURATION_MS,
  DISC_INSPECTION_LEASE_DURATION_MS,
  DISC_INSPECTION_SETTLING_OBSERVATION_TARGET,
  DISC_INSPECTION_SETTLING_QUIET_WINDOW_MS,
  DISC_INSPECTION_SETTLING_TIMEOUT_MS,
  DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT,
  DVD_LOGICAL_SECTOR_BYTES,
  DVD_RECOVERY_PASS_CLAIM_LEASE_MS,
  ENCODE_JOB_LEASE_DURATION_MS,
} from "./types.js";
export type {
  CreateDataAccessOptions,
  PublicationMutationRecoveryLock,
} from "./internal/create-data-access.js";
export type { FilesystemPathProbe } from "./internal/bounded-filesystem-path-probe.js";
export {
  dvdTitleIdentityCatalogMappingItems,
  dvdTitleIdentityCatalogMappingProjectionDigest,
  dvdTitleIdentityDiscSelectionDigest,
} from "./dvd-title-identity.js";

export function createDataAccess(input: CreateDataAccessOptions): DataAccess {
  return createDataAccessInternal(input);
}

export type * from "./notification-types.js";
export { createNotificationEventWriter, type NotificationTransaction } from "./internal/notifications.js";

export { formatNotification, recordNotificationOutcome } from "./notification-policy.js";
export type { NotificationOutcome } from "./notification-policy.js";

export {
  canonicalPublicationJson,
  createDvdInitialPublicationDigest,
  createDvdRecoveryCheckpointPublicationDigest,
  dvdRecoveryHandoffBindingDigest,
  DVD_RECOVERY_HANDOFF_BINDING_FILE,
  DVD_RECOVERY_MAX_CHECKPOINT_REVISION,
  DvdCheckpointReadFault,
  readDvdCheckpointForReconciliation,
  readCommittedDvdCheckpoint,
  readDvdRecoveryManifestForReconciliation,
  verifyDvdCheckpointImage,
} from "./dvd-archive-checkpoint.js";
export type {
  CommittedDvdCheckpointEvidence,
  CommittedDvdCurrentCheckpoint,
  CommittedDvdInitialEvidence,
  CommittedDvdRecoveryEvidence,
  DvdCheckpointPointer,
  DvdRecoveryProtectedRange,
  DvdRecoveryHandoffBinding,
} from "./dvd-archive-checkpoint.js";

export * from "./damage-preview.js";

export type { EncodeSourceDecision, EncodeJobEnqueueInput } from "./types.js";

export type * from "./encode-claim-snapshot.js";

export type * from "./browser-rendition.js";

export { discInspectionAttemptId } from "./disc-inspection-attempt.js";

export { dvdCheckpointImageIdentity, isDvdCheckpointImageIdentity, readDvdRecoveryNfsExport } from "./dvd-recovery-nfs.js";
export { suggestedMediaOutputRelativePath } from "./media-output-name.js";

export type {
  SavedDvdRescueAcceptance, SavedDvdRescueBindingSource, SavedDvdRescueDamage, SavedDvdRescueEvidence, SavedDvdRescueInspection,
  SavedDvdRescuePath, SavedDvdRescueRecord, SavedDvdRescueSelection, SavedDvdRescueSourceRanges,
} from "./saved-dvd-rescue.js";
export { currentSavedRescueFileIdentity, openSavedRescueSource, savedRescueFileIdentity, SavedRescueSourceChangedError } from "./saved-dvd-rescue-file.js";
export { createSavedRescueDamageReader, proveSavedRescueMapping } from "./saved-dvd-rescue-playback.js";
export { isSavedDvdRescueSourceDecision, savedRescueDamageImpact } from "./saved-dvd-rescue.js";
export { SavedDvdRescueConflictError } from "./internal/saved-dvd-rescue-store.js";
export { badSectorRanges, isBadSector, parseBadSectorBitmap, readBadSectorBitmap } from "./dvd-bad-sector-bitmap.js";
export * from "./dvd-read-failure-protocol.js";
