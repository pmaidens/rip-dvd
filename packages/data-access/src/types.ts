import type { DiscReleaseMembership, ReleaseAccess } from "./release.js";
import type { DiscCatalogAccess, DiscCatalogReadAccess, LegacyCatalogMigrationAccess } from "./disc-catalog.js";
import type { DiscIdentificationLookup, DiscIdentificationLookupAccess, DiscIdentificationMatchEvidence } from "./disc-identification-lookup.js";
import type { EncodeClaimSnapshot, EncodeJobClaimOptions } from "./encode-claim-snapshot.js";
import type {
  ARCHIVE_FAILURE_DETAIL_VERSIONS,
  ARCHIVE_JOB_STATUSES,
  ARCHIVE_READ_FAILURE_CATEGORIES,
  ARCHIVE_READ_FAILURE_STAGES,
  ARCHIVE_REQUEST_STATUSES,
  ARCHIVE_RUNNING_PROGRESS_PHASES,
  ARCHIVE_FORMATS,
  ARCHIVE_INTEGRITIES,
  ARCHIVE_RECOVERY_FAULT_CODES,
  ARCHIVE_RECOVERY_STATUSES,
  ARCHIVE_RECOVERY_PAUSE_REASONS,
  ARCHIVE_RECOVERY_PASS_DIRECTIONS,
  ARCHIVE_RECOVERY_PASS_OUTCOMES,
  ARCHIVE_RECOVERY_SPEED_MODES,
  ARCHIVE_RECOVERY_SPEED_REQUEST_OUTCOMES,
  ARCHIVE_RECOVERY_WORK_STATUSES,
  CATALOG_REVIEW_OUTCOMES,
  DETECTED_DISC_STATUSES,
  DISC_KINDS,
  DISC_INSPECTION_ATTEMPT_OUTCOMES,
  DISC_INSPECTION_PHASES,
  DISC_INSPECTION_REASON_CODES,
  DISC_INSPECTION_STATUSES,
  DISC_SELECTION_KINDS,
  DVD_ARCHIVE_EVIDENCE_FORMATS,
  DVD_UNRECOVERED_SOURCE_CLASSIFICATIONS,
  ENCODE_JOB_STATUSES,
  ENCODE_PROGRESS_PHASES,
  ENCODE_WORKER_INCIDENT_RECOVERY_AREAS,
  FILESYSTEM_VERIFICATION_STATUSES,
  MEDIA_DOMAINS,
  MEDIA_ITEM_KINDS,
  RETAINED_ENCODE_OUTPUT_STATES,
  TMDB_MEDIA_TYPES,
  WORKER_INCIDENT_PHASES,
  WORKER_INCIDENT_REASON_CODES,
  WORKER_INCIDENT_RECOVERY_AREAS,
  WORKER_INCIDENT_RETRYABILITIES,
  WORKER_INCIDENT_SCHEMA_VERSIONS,
  WORKER_KINDS,
} from "./domain-values.js";
import type {
  ENCODE_JOB_FAILURE_PHASES,
  ENCODE_JOB_FAILURE_REASON_CODES,
  ENCODE_JOB_FAILURE_REPORT_SCHEMA_VERSIONS,
  ENCODE_JOB_FAILURE_RETRYABILITIES,
  ENCODE_JOB_FAILURE_SIGNALS,
  ENCODE_JOB_FAILURE_VALIDATION_CHECKS,
} from "./encode-job-failure-report.js";
import type {
  DiscSelectionSourceIdentity,
  DiscSelectionSourceIdentityInput,
} from "./disc-selection-source-identity.js";
import type { ArchiveBoundaryEvidence } from "./archive-boundary.js";
import type { EncodeWorkConflictCurrent } from "./archive-recovery-work.js";
import type {
  ArchiveAuditCounts,
  ArchiveAuditFinding,
} from "./archive-audit-types.js";
import type {
  DvdRecoveryStoragePreflight,
  DvdRecoveryStoragePreflightInput,
} from "./dvd-recovery-storage-preflight.js";
import type {
  DvdDiscVerificationOutcome,
  DvdDiscVerificationReasonCode,
  DvdDiscVerificationSampleFinding,
  DvdSourceSampleManifest,
} from "./dvd-disc-verification.js";
import type {
  DvdStructuralAssessmentAccess,
  DvdStructuralAssessmentRecord,
  DvdStructuralCheckAttempt,
  DvdStructuralFindingInput,
} from "./dvd-structural-assessment.js";
import type {
  DvdTitleDamageAssessmentAccess,
  DvdTitleDamageAssessmentInspection,
  DvdTitleDamageAssessmentItem,
  DvdTitleDamageAssessmentRecord,
  RecordDvdTitleDamageMappingInput,
} from "./dvd-title-damage-assessment.js";

export type ArchiveFormat = (typeof ARCHIVE_FORMATS)[number];
export type ArchiveIntegrity = (typeof ARCHIVE_INTEGRITIES)[number];
export type DvdArchiveEvidenceFormat =
  (typeof DVD_ARCHIVE_EVIDENCE_FORMATS)[number];
export type DvdUnrecoveredSourceClassification =
  (typeof DVD_UNRECOVERED_SOURCE_CLASSIFICATIONS)[number];
export type ArchiveRecoveryStatus =
  (typeof ARCHIVE_RECOVERY_STATUSES)[number];
export type ArchiveRecoveryPauseReason =
  (typeof ARCHIVE_RECOVERY_PAUSE_REASONS)[number];
export type ArchiveRecoverySpeedMode =
  (typeof ARCHIVE_RECOVERY_SPEED_MODES)[number];
export type ArchiveRecoverySpeedRequestOutcome =
  (typeof ARCHIVE_RECOVERY_SPEED_REQUEST_OUTCOMES)[number];
export type ArchiveRecoveryPassDirection =
  (typeof ARCHIVE_RECOVERY_PASS_DIRECTIONS)[number];
export type ArchiveRecoveryPassOutcome =
  (typeof ARCHIVE_RECOVERY_PASS_OUTCOMES)[number];
export type ArchiveRecoveryFaultCode =
  (typeof ARCHIVE_RECOVERY_FAULT_CODES)[number];
export type ArchiveRecoveryWorkStatus =
  (typeof ARCHIVE_RECOVERY_WORK_STATUSES)[number];
export type CatalogReviewOutcome = (typeof CATALOG_REVIEW_OUTCOMES)[number];
export type CompletedCatalogReviewOutcome = Exclude<
  CatalogReviewOutcome,
  "needs_review"
>;
export type DiscKind = (typeof DISC_KINDS)[number];
export type DetectedDiscStatus = (typeof DETECTED_DISC_STATUSES)[number];
export type MediaItemKind = (typeof MEDIA_ITEM_KINDS)[number];
export type TmdbMediaType = (typeof TMDB_MEDIA_TYPES)[number];
export interface TmdbIdentity {
  mediaType: TmdbMediaType;
  tmdbId: number;
}
export type DiscSelectionKind = (typeof DISC_SELECTION_KINDS)[number];
export type MediaDomain = (typeof MEDIA_DOMAINS)[number];
export type ArchiveJobStatus = (typeof ARCHIVE_JOB_STATUSES)[number];
export type ArchiveReadFailureStage =
  (typeof ARCHIVE_READ_FAILURE_STAGES)[number];
export type ArchiveReadFailureCategory =
  (typeof ARCHIVE_READ_FAILURE_CATEGORIES)[number];
export type ArchiveRequestStatus = (typeof ARCHIVE_REQUEST_STATUSES)[number];
export type DiscInspectionStatus = (typeof DISC_INSPECTION_STATUSES)[number];
export type DiscInspectionPhase = (typeof DISC_INSPECTION_PHASES)[number];
export type DiscInspectionAttemptOutcome =
  (typeof DISC_INSPECTION_ATTEMPT_OUTCOMES)[number];
export type DiscInspectionReasonCode =
  (typeof DISC_INSPECTION_REASON_CODES)[number];
export type EncodeJobStatus = (typeof ENCODE_JOB_STATUSES)[number];
export type ArchiveRunningProgressPhase =
  (typeof ARCHIVE_RUNNING_PROGRESS_PHASES)[number];
export type ArchiveProgressPhase = ArchiveRunningProgressPhase;
export type EncodeProgressPhase = (typeof ENCODE_PROGRESS_PHASES)[number];
export type FilesystemVerificationStatus =
  (typeof FILESYSTEM_VERIFICATION_STATUSES)[number];
export type FilesystemVerificationTarget = "original_disc_archive" | "encode_job_output";
export type FilesystemVerificationRunStatus = "queued" | "running" | "completed" | "failed";
export type FilesystemVerificationTargetReference =
  | { target: "original_disc_archive"; targetId: OriginalDiscArchiveId }
  | { target: "encode_job_output"; targetId: EncodeJobId };
interface FilesystemVerificationRunBase {
  id: FilesystemVerificationRunId;
  status: FilesystemVerificationRunStatus;
  progressPhase: "queued" | "checking" | "completed";
  resultStatus: FilesystemVerificationStatus | null;
  resultMessage: string | null;
  verifiedAt: Date | null;
  failureCode: string | null;
  claimToken: FilesystemVerificationClaimToken | null;
  claimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export type FilesystemVerificationRun = FilesystemVerificationRunBase &
  FilesystemVerificationTargetReference;
export type ArchiveAuditRunStatus = "queued" | "running" | "completed" | "failed";
export type ArchiveAuditProgressPhase = "queued" | "reading_records" | "auditing" | "completed";
export type ArchiveAuditResultStatus = "complete" | "incomplete";
export type ArchiveAuditIncompleteReason = "runtime_timeout";
export interface ArchiveAuditBounds {
  recordLimit: number;
  concurrency: number;
  fileTimeoutMs: number;
  runtimeTimeoutMs: number;
}
export interface ArchiveAuditRunSummary {
  id: ArchiveAuditRunId;
  status: ArchiveAuditRunStatus;
  progressPhase: ArchiveAuditProgressPhase;
  bounds: ArchiveAuditBounds;
  recordCount: number | null;
  recordsProcessed: number;
  truncated: boolean | null;
  resultStatus: ArchiveAuditResultStatus | null;
  incompleteReason: ArchiveAuditIncompleteReason | null;
  failureCode: string | null;
  claimToken: ArchiveAuditClaimToken | null;
  claimedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export interface ArchiveAuditRun extends ArchiveAuditRunSummary {
  counts: ArchiveAuditCounts;
  findings: readonly ArchiveAuditFinding[];
}
export type RetainedEncodeOutputState =
  (typeof RETAINED_ENCODE_OUTPUT_STATES)[number];
export type WorkerKind = (typeof WORKER_KINDS)[number];
export type WorkerIncidentSchemaVersion =
  (typeof WORKER_INCIDENT_SCHEMA_VERSIONS)[number];
export type WorkerIncidentReasonCode =
  (typeof WORKER_INCIDENT_REASON_CODES)[number];
export type WorkerIncidentPhase = (typeof WORKER_INCIDENT_PHASES)[number];
export type WorkerIncidentRetryability =
  (typeof WORKER_INCIDENT_RETRYABILITIES)[number];
export type WorkerIncidentRecoveryArea =
  (typeof WORKER_INCIDENT_RECOVERY_AREAS)[number];
export type EncodeWorkerIncidentRecoveryArea =
  (typeof ENCODE_WORKER_INCIDENT_RECOVERY_AREAS)[number];

declare const domainIdBrand: unique symbol;
type DomainId<Name extends string> = string & {
  readonly [domainIdBrand]: Name;
};

export type OpticalDriveId = DomainId<"OpticalDrive">;
export type DiscInspectionId = DomainId<"DiscInspection">;
export type DiscInspectionAttemptId = DomainId<"DiscInspectionAttempt">;
export type DetectedDiscId = DomainId<"DetectedDisc">;
export type DiscRecordId = DomainId<"DiscRecord">;
export type ReleaseId = DomainId<"Release">;
export type ArchiveRequestId = DomainId<"ArchiveRequest">;
export type OriginalDiscArchiveId = DomainId<"OriginalDiscArchive">;
export type CatalogReviewChoiceId = DomainId<"CatalogReviewChoice">;
export type DvdTitleDamageDecisionId = DomainId<"DvdTitleDamageDecision">;
export type ArchiveRecoveryId = DomainId<"ArchiveRecovery">;
export type ArchiveRecoveryAttemptId = DomainId<"ArchiveRecoveryAttempt">;
export type ArchiveRecoveryStopOperationId =
  DomainId<"ArchiveRecoveryStopOperation">;
export type ArchiveRecoveryResumeOperationId =
  DomainId<"ArchiveRecoveryResumeOperation">;
export type ArchiveRecoveryClaimToken = DomainId<"ArchiveRecoveryClaim">;
export type DvdRecoveryReconciliationId =
  DomainId<"DvdRecoveryReconciliation">;
export type DvdRecoveryReconciliationClaimToken =
  DomainId<"DvdRecoveryReconciliationClaim">;
export type DvdDiscVerificationId = DomainId<"DvdDiscVerification">;
export type DvdDiscVerificationClaimToken =
  DomainId<"DvdDiscVerificationClaim">;
export type DvdDiscConfirmationId = DomainId<"DvdDiscConfirmation">;
export type MediaItemId = DomainId<"MediaItem">;
export type DiscSelectionId = DomainId<"DiscSelection">;
export type DvdTitleIdentityId = DomainId<"DvdTitleIdentity">;
export type DvdTitleIdentityObservationId =
  DomainId<"DvdTitleIdentityObservation">;
export type EncodingProfileId = DomainId<"EncodingProfile">;
export type ArchiveJobId = DomainId<"ArchiveJob">;
export type EncodeJobId = DomainId<"EncodeJob">;
export type EncodeOutputInspectionReceiptId = DomainId<"EncodeOutputInspectionReceipt">;
export type EncodeJobFailureReportId = DomainId<"EncodeJobFailureReport">;
export type ValidationFailedEncodeOutputId = DomainId<"ValidationFailedEncodeOutput">;
export type RetainedEncodeOutputId = DomainId<"RetainedEncodeOutput">;
export type ArchiveJobClaimToken = DomainId<"ArchiveJobClaim">;
export type DiscInspectionClaimToken = DomainId<"DiscInspectionClaim">;
export type EncodeJobClaimToken = DomainId<"EncodeJobClaim">;
export type EncodeJobCleanupClaimToken = DomainId<"EncodeJobCleanupClaim">;
export type WorkerIncidentId = DomainId<"WorkerIncident">;
export type FilesystemVerificationRunId = DomainId<"FilesystemVerificationRun">;
export type FilesystemVerificationClaimToken = DomainId<"FilesystemVerificationClaim">;
export type ArchiveAuditRunId = DomainId<"ArchiveAuditRun">;
export type ArchiveAuditClaimToken = DomainId<"ArchiveAuditClaim">;

declare const encodeOutputFilesystemIdentityBrand: unique symbol;
export type EncodeOutputFilesystemIdentity = string & {
  readonly [encodeOutputFilesystemIdentityBrand]: true;
};

export const ARCHIVE_JOB_LEASE_DURATION_MS = 60_000;
export const DISC_INSPECTION_LEASE_DURATION_MS = 60_000;
export const DISC_INSPECTION_SETTLING_OBSERVATION_TARGET = 3;
export const DISC_INSPECTION_SETTLING_QUIET_WINDOW_MS = 5_000;
export const DISC_INSPECTION_SETTLING_TIMEOUT_MS = 30_000;
export const DVD_LOGICAL_SECTOR_BYTES = 2_048;
export const DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT = 1_000;
export const ENCODE_JOB_LEASE_DURATION_MS = 60_000;

export interface ServiceHealth {
  status: "ok";
  sqliteVersion: string;
  journalMode: string;
  busyTimeoutMs: number;
}

export type WorkerIncidentEvidence =
  | Record<string, never>
  | { recoveryArea: WorkerIncidentRecoveryArea };

export interface WorkerIncident {
  id: WorkerIncidentId;
  schemaVersion: WorkerIncidentSchemaVersion;
  workerKind: WorkerKind;
  reasonCode: WorkerIncidentReasonCode;
  phase: WorkerIncidentPhase;
  retryability: WorkerIncidentRetryability;
  evidence: WorkerIncidentEvidence;
  firstObservedAt: Date;
  lastObservedAt: Date;
  occurrenceCount: number;
  resolvedAt: Date | null;
}

export interface WorkerIncidentIdentity {
  workerKind: WorkerKind;
  reasonCode: WorkerIncidentReasonCode;
  phase: WorkerIncidentPhase;
  evidence?: WorkerIncidentEvidence;
}

export interface RecordWorkerIncidentInput extends WorkerIncidentIdentity {
  schemaVersion: WorkerIncidentSchemaVersion;
  retryability: WorkerIncidentRetryability;
}

export interface OpticalDrive {
  id: OpticalDriveId;
  devicePath: string;
  displayName: string | null;
  vendor: string | null;
  product: string | null;
  serialNumber: string | null;
  isEnabled: boolean;
  isPresent: boolean;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface DetectedDisc {
  id: DetectedDiscId;
  discRecordId: DiscRecordId | null;
  opticalDriveId: OpticalDriveId;
  discKind: DiscKind;
  fingerprint: string;
  volumeLabel: string | null;
  status: DetectedDiscStatus;
  scanData: unknown;
  detectedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type DiscInspectionReadPathNotice =
  | "scsi_capacity_exceeds_cached_size"
  | "cached_size_exceeds_scsi_capacity";

export interface DiscInspection {
  id: DiscInspectionId;
  opticalDriveId: OpticalDriveId;
  detectedDiscId: DetectedDiscId | null;
  discRecordId: DiscRecordId | null;
  discRecordUnresolvedReason: "incomparable_fingerprint" | "unsupported_disc_kind" | null;
  mediaGeneration: string;
  mediaCapacityBytes: number | null;
  readPathNotice?: DiscInspectionReadPathNotice | null;
  settlingBaselineCapacityBytes: number | null;
  stableObservationCount: number | null;
  settlingQuietWindowStartedAt: Date | null;
  settlingStartedAt: Date | null;
  settlingResetCount: number | null;
  isCurrent: boolean;
  status: DiscInspectionStatus;
  phase: DiscInspectionPhase;
  attemptCount: number;
  consecutiveFailureCount: number;
  volumeLabel: string | null;
  titleCount: number | null;
  chapterCount: number | null;
  audioStreamCount: number | null;
  subtitleStreamCount: number | null;
  totalBytes: number | null;
  bytesHashed: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
  retryAt: Date | null;
  manualRetryRequestedAt: Date | null;
  reasonCode: DiscInspectionReasonCode | null;
  diagnostic: string | null;
  claimToken: DiscInspectionClaimToken | null;
  claimUpdatedAt: Date | null;
  phaseStartedAt: Date;
  attemptStartedAt: Date;
  startedAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DiscInspectionAttempt {
  id: DiscInspectionAttemptId;
  discInspectionId: DiscInspectionId;
  attemptNumber: number;
  outcome: DiscInspectionAttemptOutcome;
  phase: DiscInspectionPhase;
  reasonCode: DiscInspectionReasonCode | null;
  diagnostic: string | null;
  bytesHashed: number | null;
  totalBytes: number | null;
  startedAt: Date;
  endedAt: Date;
}

export interface ArchiveRequest {
  id: ArchiveRequestId;
  detectedDiscId: DetectedDiscId;
  rearchiveSourceArchiveId: OriginalDiscArchiveId | null;
  evidenceFormat: DvdArchiveEvidenceFormat | null;
  origin: "manual" | "automatic" | null;
  status: ArchiveRequestStatus;
  priority: number;
  cancellationRequestedAt: Date | null;
  fulfilledAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OriginalDiscArchive {
  id: OriginalDiscArchiveId;
  detectedDiscId: DetectedDiscId;
  rearchiveSourceArchiveId: OriginalDiscArchiveId | null;
  discKind: DiscKind;
  archiveFormat: ArchiveFormat;
  archivePath: string;
  fingerprint: string;
  sizeBytes: number | null;
  boundaryPolicyVersion: string | null;
  boundaryReportedSizeBytes: number | null;
  boundaryPublishedSizeBytes: number | null;
  boundaryExcludedSectorCount: number | null;
  boundaryFirstExcludedLba: number | null;
  boundaryMaximumReferencedLba: number | null;
  boundaryReadFailureClassifierVersion: string | null;
  boundaryReadFailureScsiStatus: number | null;
  boundaryReadFailureHostStatus: number | null;
  boundaryReadFailureDriverStatus: number | null;
  boundaryReadFailureSenseResponseCode: number | null;
  boundaryReadFailureSenseKey: number | null;
  boundaryReadFailureAsc: number | null;
  boundaryReadFailureAscq: number | null;
  integrity: ArchiveIntegrity;
  integrityEvidenceRevision: number | null;
  integrityPolicyVersion: string | null;
  badSectorCount: number | null;
  badAreaCount: number | null;
  badSectorRanges: readonly UnreadableSectorRange[] | null;
  badSectorCountsByTitle: readonly DvdTitleBadSectorCount[] | null;
  archivedAt: Date;
  catalogReviewedAt: Date | null;
  catalogReviewOutcome: CatalogReviewOutcome;
  verificationStatus: FilesystemVerificationStatus | null;
  verificationMessage: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DvdArchiveEvidenceHeader {
  originalDiscArchiveId: OriginalDiscArchiveId;
  sourceArchiveJobId: ArchiveJobId;
  evidenceFormat: DvdArchiveEvidenceFormat;
  boundaryEvidenceDigest: string;
  sectorSizeBytes: number;
  acceptedEndLbaExclusive: number;
  currentManifestId: string;
  currentManifestRevision: number;
  currentManifestDigest: string;
  unrecoveredSourceRanges: readonly DvdUnrecoveredSourceRange[];
  createdAt: Date;
  updatedAt: Date;
}

export interface DvdTitleIdentitySelectedPathEntry {
  programNumber: number;
  cellNumber: number;
  vobId: number;
  cellId: number;
}

export interface DvdTitleIdentityObservationInput {
  displayTitleNumber: number;
  navigation: {
    videoTitleSetNumber: number;
    titleSetTitleNumber: number;
    programChainNumber: number;
  };
  selectedPath: readonly DvdTitleIdentitySelectedPathEntry[];
  angleNumber: number;
  angleCount: number;
  chapterStart: number;
  chapterEnd: number;
  chapterCount: number;
  sourceExtents: readonly UnreadableSectorRange[];
}

export type DvdTitleIdentityContinuityResult =
  | "initial"
  | "proved"
  | "uncertain"
  | "new";

export interface DvdTitleIdentityObservation
  extends DvdTitleIdentityObservationInput {
  id: DvdTitleIdentityObservationId;
  titleIdentityId: DvdTitleIdentityId;
  checkpoint: {
    manifestId: string;
    manifestRevision: number;
    manifestDigest: string;
  };
  contentDigest: string;
  continuity: {
    result: DvdTitleIdentityContinuityResult;
    policyVersion: string;
    previousObservationId: DvdTitleIdentityObservationId | null;
  };
  createdAt: Date;
}

export type DvdTitleIdentityMappingState =
  | "mapped"
  | "needs_mapping_review"
  | "unmapped";

export interface DvdTitleIdentitySelectionMapping {
  discSelectionId: DiscSelectionId;
  discSelectionIdentity: string;
  mappingState: Exclude<DvdTitleIdentityMappingState, "unmapped">;
}

export interface DvdTitleIdentityReviewSetItem {
  titleIdentityId: DvdTitleIdentityId;
  presentAtCurrentCheckpoint: boolean;
  observation: DvdTitleIdentityObservation;
  /** Continuity as evaluated for the current review set. Missing identities
   * are uncertain here even though their last persisted observation records
   * the relationship that was known at its own checkpoint. */
  reviewContinuity: DvdTitleIdentityObservation["continuity"];
  /** Only `mapped` may be consumed by a later decision. The decision and its
   * mapping-review mutation belong to the later Catalog Review decision slice. */
  mappingState: DvdTitleIdentityMappingState;
  discSelectionMappings: readonly DvdTitleIdentitySelectionMapping[];
}

export interface DvdTitleIdentityReviewSet {
  originalDiscArchiveId: OriginalDiscArchiveId;
  evidenceFormat: "dvd-recovery-evidence-v1";
  checkpoint: {
    manifestId: string;
    manifestRevision: number;
    manifestDigest: string;
  };
  policyVersion: string;
  reviewSetIdentity: string;
  items: readonly DvdTitleIdentityReviewSetItem[];
  createdAt: Date;
}

export interface DvdCatalogReviewWorkflowEvidence {
  catalogReview?: {
    catalogRevision: string;
    outcome: CatalogReviewOutcome;
  };
  archiveJobs: readonly ArchiveJob[];
  evidenceHeader: DvdArchiveEvidenceHeader | null;
  recovery: ArchiveRecovery | null;
  titleIdentity: {
    catalogMappingProjectionId: string;
    currentMappingStates: readonly DvdTitleIdentityMappingState[];
    currentDefaultAngleTitleCount: number;
  } | null;
  titleDamage: {
    state: DvdTitleDamageAssessmentInspection["state"];
    currentAssessmentIdentity: string | null;
    acceptanceRequired: boolean;
  };
  choiceHistory?: readonly CatalogReviewEvidenceChoiceRecord[];
}

export type CatalogReviewEvidenceChoice = "archive_only" | "reopen";

export interface CatalogReviewEvidenceChoiceRecord {
  id: CatalogReviewChoiceId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  choice: CatalogReviewEvidenceChoice;
  catalogRevision: Date;
  checkpointRevision: number;
  checkpointDigest: string;
  archiveRecoveryId: ArchiveRecoveryId;
  archiveRecoveryAttemptId: ArchiveRecoveryAttemptId;
  archiveRecoveryStatus: ArchiveRecoveryStatus;
  recordedAt: Date;
}

export interface CatalogReviewEvidenceChoiceInput {
  originalDiscArchiveId: OriginalDiscArchiveId;
  choice: CatalogReviewEvidenceChoice;
  mutationKey: string;
  catalogRevision: Date;
  checkpointRevision: number;
  checkpointDigest: string;
  archiveReviewSource?: { sourceRevision: string; manifestId: string | null };
}

export interface CatalogReviewEvidenceChoiceResult {
  choiceId: CatalogReviewChoiceId;
  choice: CatalogReviewEvidenceChoice;
  originalDiscArchiveId: OriginalDiscArchiveId;
  catalogRevision: Date;
  checkpoint: {
    revision: number;
    manifestDigest: string;
  };
  recovery: {
    id: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    state: ArchiveRecoveryStatus;
  };
  resultingArchive: OriginalDiscArchive;
  recordedAt: Date;
}

export interface LegacyArchiveReviewChoiceReceipt {
  schemaVersion: 1;
  originalDiscArchiveId: OriginalDiscArchiveId;
  decision: { id: CatalogReviewChoiceId; action: CatalogReviewEvidenceChoice; checkpoint: null; recovery: null; recordedAt: string };
  review: { outcome: CatalogReviewOutcome; revision: string };
  affectedIds: { originalDiscArchiveId: OriginalDiscArchiveId };
}

export interface RecordDvdTitleIdentityObservationsInput {
  originalDiscArchiveId: OriginalDiscArchiveId;
  checkpoint: {
    manifestId: string;
    manifestRevision: number;
    manifestDigest: string;
  };
  observations: readonly DvdTitleIdentityObservationInput[];
}

export interface DvdUnrecoveredSourceRange extends UnreadableSectorRange {
  classification: DvdUnrecoveredSourceClassification;
}

export interface ArchiveRecovery {
  id: ArchiveRecoveryId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  attemptId: ArchiveRecoveryAttemptId;
  attemptOrdinal: number;
  status: ArchiveRecoveryStatus;
  pauseReason: ArchiveRecoveryPauseReason | null;
  passHistory: readonly ArchiveRecoveryPassSummary[];
  resumeOperationId: ArchiveRecoveryResumeOperationId | null;
  resumeRequestedAt: Date | null;
  resumeCheckpointRevision: number | null;
  resumeCheckpointDigest: string | null;
  speedMode: ArchiveRecoverySpeedMode | null;
  speedRequestResult: ArchiveRecoverySpeedRequestResult | null;
  stopOperationId: ArchiveRecoveryStopOperationId | null;
  stopRequestedAt: Date | null;
  stoppedAt: Date | null;
  faultCode: ArchiveRecoveryFaultCode | null;
  work: ArchiveRecoveryWork | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ArchiveRecoverySpeedRequestResult {
  archiveRecoveryId: ArchiveRecoveryId;
  attemptId: ArchiveRecoveryAttemptId;
  discInspectionId: DiscInspectionId;
  mode: ArchiveRecoverySpeedMode;
  attemptedSpeeds: readonly number[];
  selectedSpeed: number | null;
  observedSpeed: number | null;
  outcome: ArchiveRecoverySpeedRequestOutcome;
}

export interface ArchiveRecoveryPassSummary {
  passNumber: number;
  direction: ArchiveRecoveryPassDirection;
  initialUnrecoveredSectorCount: number;
  recoveredSectorCount: number;
  remainingSectorCount: number;
  lastCursorLba: number | null;
  startedAtMs: number;
  completedAtMs: number;
  elapsedMs: number;
  outcome: ArchiveRecoveryPassOutcome;
}

export interface DvdArchiveRecoveryRangeObservation {
  checkpointRevision: number;
  startLba: number;
  outcome: "recovered" | "failed";
  fromClassification: DvdUnrecoveredSourceClassification;
  observedAt: Date;
}

export interface DvdArchiveRecoverySourceRange extends UnreadableSectorRange {
  classification:
    | DvdUnrecoveredSourceClassification
    | "recovered";
}

export interface DvdArchiveRecoveryRangeEvidence {
  recovery: ArchiveRecovery;
  checkpoint: DvdArchiveEvidenceHeader;
  recoveredSectorCount: number;
  currentPassObservations: {
    count: number;
    positiveIntervalCount: number;
    minimumIntervalMs: number | null;
    maximumIntervalMs: number | null;
    lastObservedAt: Date | null;
  } | null;
  transitions: {
    items: readonly DvdArchiveRecoveryRangeObservation[];
    totalCount: number | null;
    truncated: boolean;
  };
  ranges: readonly DvdArchiveRecoverySourceRange[];
  rangeOffset: number;
  rangeCount: number;
}

export interface ArchiveRecoveryStopReceipt extends ArchiveRecovery {
  status: "stopping";
  stopOperationId: ArchiveRecoveryStopOperationId;
  stopRequestedAt: Date;
}

export interface ArchiveRecoveryResumeReceipt extends ArchiveRecovery {
  status: "eligible" | "waiting_for_disc";
  resumeOperationId: ArchiveRecoveryResumeOperationId;
  resumeRequestedAt: Date;
  resumeCheckpointRevision: number;
  resumeCheckpointDigest: string;
  speedMode: ArchiveRecoverySpeedMode;
}

export type DvdDiscVerificationStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export interface DvdDiscVerification {
  id: DvdDiscVerificationId;
  archiveRecoveryId: ArchiveRecoveryId;
  archiveRecoveryAttemptId: ArchiveRecoveryAttemptId | null;
  attemptOrdinal: number;
  originalDiscArchiveId: OriginalDiscArchiveId;
  discInspectionId: DiscInspectionId;
  detectedDiscId: DetectedDiscId;
  mediaGeneration: string;
  sourceMetadataFingerprint: string;
  observedMetadataFingerprint: string;
  checkpointRevision: number;
  checkpointDigest: string;
  status: DvdDiscVerificationStatus;
  outcome: DvdDiscVerificationOutcome | null;
  reasons: readonly DvdDiscVerificationReasonCode[];
  findings: readonly DvdDiscVerificationSampleFinding[];
  budgetExhausted: boolean;
  workerExecutionId: string | null;
  claimToken: DvdDiscVerificationClaimToken | null;
  claimedAt: Date | null;
  admittedDevicePath: string | null;
  admittedDeviceId: string | null;
  admittedDeviceInode: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  failureCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type DvdDiscConfirmationExpiryReason =
  | "RECOVERY_ATTEMPT_CHANGED"
  | "DISC_INSERTION_CHANGED"
  | "WORKER_EXECUTION_CHANGED"
  | "DISC_CHECKPOINT_CHANGED"
  | "DISC_VERIFICATION_CHANGED"
  | "DISC_VERIFICATION_RESULT_CHANGED"
  | "DISC_SOURCE_CHANGED";

export interface DvdDiscConfirmation {
  id: DvdDiscConfirmationId;
  archiveRecoveryId: ArchiveRecoveryId;
  archiveRecoveryAttemptId: ArchiveRecoveryAttemptId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  verificationId: DvdDiscVerificationId;
  discInspectionId: DiscInspectionId;
  detectedDiscId: DetectedDiscId;
  mediaGeneration: string;
  verificationWorkerExecutionId: string;
  verificationOutcome: Exclude<DvdDiscVerificationOutcome, "match">;
  verificationResultDigest: string;
  checkpointRevision: number;
  checkpointDigest: string;
  acknowledgedMixedSource: true;
  expiredAt: Date | null;
  expiryReason: DvdDiscConfirmationExpiryReason | null;
  createdAt: Date;
}

/**
 * Durable identities a recovery writer must revalidate before it mutates an
 * archive. The values are a snapshot, not proof by themselves; the writer
 * must compare them with the persisted verification and current insertion.
 */
export interface DvdRecoveryWriteAuthority {
  verificationId: DvdDiscVerificationId;
  archiveRecoveryId: ArchiveRecoveryId;
  archiveRecoveryAttemptId: ArchiveRecoveryAttemptId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  discInspectionId: DiscInspectionId;
  detectedDiscId: DetectedDiscId;
  mediaGeneration: string;
  verificationWorkerExecutionId: string;
  checkpointRevision: number;
  checkpointDigest: string;
  discConfirmationId?: DvdDiscConfirmationId | null;
}

export interface OpticalDeviceIdentity {
  devicePath: string;
  deviceId: string;
  inode: string;
}

export const DVD_RECOVERY_PASS_CLAIM_LEASE_MS = 65_000;
export const DVD_DISC_CONFIRMATION_PROVENANCE_LIMIT = 100;
export const DVD_DISC_CONFIRMATION_RECOVERED_RANGE_LIMIT = 100;

export interface ArchiveRecoveryWork {
  archiveRecoveryId: ArchiveRecoveryId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  attemptId: ArchiveRecoveryAttemptId;
  status: ArchiveRecoveryWorkStatus;
  verificationId: DvdDiscVerificationId | null;
  discConfirmationId?: DvdDiscConfirmationId | null;
  requestedAt: Date | null;
  claimedBy: string | null;
  claimToken: ArchiveRecoveryClaimToken | null;
  claimedAt: Date | null;
  passNumber: number;
  passDirection: ArchiveRecoveryPassDirection;
  passStartedAt: Date | null;
  passStartedManifestRevision: number | null;
  passInitialUnrecoveredSectorCount: number | null;
  passRecoveredSectorCount: number;
  passObservationCount: number | null;
  passPositiveIntervalCount: number | null;
  passMinimumIntervalMs: number | null;
  passMaximumIntervalMs: number | null;
  passLastObservedAt: Date | null;
  passCursorLba: number | null;
  admittedDevicePath: string | null;
  admittedDeviceId: string | null;
  admittedDeviceInode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ClaimedArchiveRecoveryWork = ArchiveRecoveryWork & {
  status: "claimed";
  claimedBy: string;
  claimToken: ArchiveRecoveryClaimToken;
  claimedAt: Date;
};

export interface ArchiveRecoveryWorkAccess {
  findNextStopping(): ArchiveRecovery | null;
  findNextInterrupted(workerId: string): ArchiveRecovery | null;
  findEncodeWorkConflict(id: ArchiveRecoveryId): EncodeWorkConflictCurrent | null;
  claimNextVerifiedCandidate(workerId: string): {
    recovery: ArchiveRecovery;
    verification: DvdDiscVerification;
    confirmation: DvdDiscConfirmation | null;
    claim: ClaimedArchiveRecoveryWork;
  } | null;
  request(id: ArchiveRecoveryId): ArchiveRecoveryWork;
  claim(
    id: ArchiveRecoveryId,
    workerId: string,
  ): ClaimedArchiveRecoveryWork;
  assertClaim(claim: ClaimedArchiveRecoveryWork): ArchiveRecovery;
  beginInterruptedTakeover(
    claim: ClaimedArchiveRecoveryWork,
    workerId: string,
  ): ClaimedArchiveRecoveryWork | null;
  deferInterruptedTakeover(claim: ClaimedArchiveRecoveryWork): boolean;
  renewClaim(claim: ClaimedArchiveRecoveryWork): boolean;
  admitSourceRead(
    claim: ClaimedArchiveRecoveryWork,
    expectedDevicePath: string,
    identity: OpticalDeviceIdentity,
  ): ArchiveRecovery | null;
  bindVerification(
    claim: ClaimedArchiveRecoveryWork,
    authority: DvdRecoveryWriteAuthority,
  ): ClaimedArchiveRecoveryWork;
  requestStop(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
  }): ArchiveRecoveryStopReceipt;
  requestResume(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    checkpointRevision: number;
    checkpointDigest: string;
    speedMode: ArchiveRecoverySpeedMode;
  }): ArchiveRecoveryResumeReceipt;
  replayResume(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    checkpointRevision: number;
    checkpointDigest: string;
    speedMode: ArchiveRecoverySpeedMode;
  }): ArchiveRecoveryResumeReceipt | null;
  activateWaitingResume(): ArchiveRecovery | null;
  recordSpeedRequestResult(input: ArchiveRecoverySpeedRequestResult):
    ArchiveRecovery;
  prepareStop(input: {
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    stopOperationId: ArchiveRecoveryStopOperationId;
    quiescedClaim?: ClaimedArchiveRecoveryWork;
  }): boolean;
  completeStop(input: {
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    stopOperationId: ArchiveRecoveryStopOperationId;
  }): ArchiveRecovery;
  deferStop(input: {
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    stopOperationId: ArchiveRecoveryStopOperationId;
  }): ArchiveRecovery;
  markStopFault(input: {
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
    stopOperationId: ArchiveRecoveryStopOperationId;
    faultCode: ArchiveRecoveryFaultCode;
  }): ArchiveRecovery;
  settlePass(claim: ClaimedArchiveRecoveryWork): ArchiveRecovery;
  markFault(input: {
    claim: ClaimedArchiveRecoveryWork;
    faultCode: ArchiveRecoveryFaultCode;
    retainWork: boolean;
    storageFault: boolean;
  }): ArchiveRecovery;
  releaseAfterReconciliation(input: {
    archiveRecoveryId: ArchiveRecoveryId;
    attemptId: ArchiveRecoveryAttemptId;
  }): ArchiveRecovery;
  requeue(claim: ClaimedArchiveRecoveryWork): ArchiveRecovery;
  release(claim: ClaimedArchiveRecoveryWork): ArchiveRecovery;
}

export type DvdRecoveryReconciliationStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export type DvdRecoveryReconciliationPhase =
  | "queued"
  | "examining"
  | "rolling_back"
  | "projecting"
  | "cleaning_up"
  | "completed";

export type DvdRecoveryReconciliationOutcome =
  | "already_consistent"
  | "rolled_back"
  | "rolled_forward"
  | "cleaned_up";

export interface DvdRecoveryReconciliationEvidence {
  authoritativeCheckpoint: {
    revision: number;
    manifestId: string;
    manifestDigest: string;
  };
  databaseProjectionBefore: {
    revision: number;
    manifestId: string;
    manifestDigest: string;
  };
  databaseProjectionAfter: {
    revision: number;
    manifestId: string;
    manifestDigest: string;
  };
  journal: "absent" | "removed";
  uncommittedManifest: "absent" | "removed";
}

export interface DvdRecoveryReconciliation {
  id: DvdRecoveryReconciliationId;
  archiveRecoveryId: ArchiveRecoveryId;
  attemptOrdinal: number;
  originalDiscArchiveId: OriginalDiscArchiveId;
  status: DvdRecoveryReconciliationStatus;
  phase: DvdRecoveryReconciliationPhase;
  outcome: DvdRecoveryReconciliationOutcome | null;
  evidence: DvdRecoveryReconciliationEvidence | null;
  failureCode:
    | "CONSISTENCY_FAULT"
    | "WRITER_NOT_QUIESCENT"
    | "STORAGE_UNSUPPORTED"
    | null;
  workerExecutionId: string | null;
  claimToken: DvdRecoveryReconciliationClaimToken | null;
  claimedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ClaimedDvdRecoveryReconciliation =
  DvdRecoveryReconciliation & {
    status: "running";
    workerExecutionId: string;
    claimToken: DvdRecoveryReconciliationClaimToken;
    claimedAt: Date;
    startedAt: Date;
  };

export interface DvdRecoveryReconciliationAccess {
  submit(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
  }): DvdRecoveryReconciliation;
  find(id: DvdRecoveryReconciliationId): DvdRecoveryReconciliation | null;
  findLatestForRecovery(
    id: ArchiveRecoveryId,
  ): DvdRecoveryReconciliation | null;
  list(options: { limit: number }): DvdRecoveryReconciliation[];
  listActive(): DvdRecoveryReconciliation[];
  recoverExpiredClaims(): number;
  claimNext(workerExecutionId: string):
    ClaimedDvdRecoveryReconciliation | null;
  renewClaim(claim: ClaimedDvdRecoveryReconciliation): boolean;
  requeue(
    claim: ClaimedDvdRecoveryReconciliation,
  ): DvdRecoveryReconciliation | null;
  setPhase(
    claim: ClaimedDvdRecoveryReconciliation,
    phase: Exclude<DvdRecoveryReconciliationPhase, "queued" | "completed">,
  ): ClaimedDvdRecoveryReconciliation;
  complete(
    claim: ClaimedDvdRecoveryReconciliation,
    result: {
      outcome: DvdRecoveryReconciliationOutcome;
      evidence: DvdRecoveryReconciliationEvidence;
    },
  ): DvdRecoveryReconciliation;
  fail(
    claim: ClaimedDvdRecoveryReconciliation,
    failureCode: NonNullable<DvdRecoveryReconciliation["failureCode"]>,
  ): DvdRecoveryReconciliation | null;
}

export interface UnreadableSectorRange {
  startLba: number;
  sectorCount: number;
}

export interface DvdTitleBadSectorCount {
  titleNumber: number;
  badSectorCount: number;
}

export interface CleanReadArchiveIntegrityEvidence {
  integrity: "clean_read";
  policyVersion: string;
  badSectorCount: 0;
  badAreaCount: 0;
  badSectorRanges: readonly [];
}

export interface IncompleteReadArchiveIntegrityEvidence {
  integrity: "incomplete_read";
  policyVersion: "dvd-recovery-evidence-v1";
  badSectorCount: number;
  badAreaCount: number;
  badSectorRanges: readonly UnreadableSectorRange[];
}

export interface UnknownArchiveIntegrityEvidence {
  integrity: "unknown";
  policyVersion: null;
  badSectorCount: null;
  badAreaCount: null;
  badSectorRanges: null;
}

export interface WatchableSalvageArchiveIntegrityEvidence {
  integrity: "watchable_salvage";
  policyVersion: string;
  badSectorCount: number;
  badAreaCount: number;
  badSectorRanges: readonly UnreadableSectorRange[];
  badSectorCountsByTitle: readonly DvdTitleBadSectorCount[];
}

export type ArchiveIntegrityEvidence =
  | CleanReadArchiveIntegrityEvidence
  | IncompleteReadArchiveIntegrityEvidence
  | UnknownArchiveIntegrityEvidence
  | WatchableSalvageArchiveIntegrityEvidence;

export type CatalogReviewArchiveView = "needs_review" | "reviewed";

export interface CatalogReviewArchive extends OriginalDiscArchive {
  discLabel: string;
  mappedMediaItemCount: number;
  mappedMediaItemTitles: readonly string[];
}

export interface MediaItem {
  id: MediaItemId;
  parentId: MediaItemId | null;
  kind: MediaItemKind;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MediaItemMaintenance {
  mediaItemId: MediaItemId;
  childCount: number;
  discSelectionReferenceCount: number;
  referencedArchiveCount: number;
  otherArchiveCount: number;
  deletionAvailability:
    | { state: "available"; reason: null }
    | { state: "unavailable"; reason: string };
}

interface DiscSelectionBase {
  id: DiscSelectionId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  mediaItemId: MediaItemId;
  sourceIdentity: DiscSelectionSourceIdentity;
  label: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type DiscSelection = DiscSelectionBase;

export type RearchiveMappingProposalState =
  | "ready"
  | "incomplete"
  | "incompatible"
  | "stale";

export interface RearchiveMappingProposalSelection {
  mediaItemId: MediaItemId;
  sourceIdentity: DiscSelectionSourceIdentityInput;
  label: string | null;
}

export interface RearchiveMappingProposalMapping {
  state: "valid" | "incomplete" | "incompatible" | "stale";
  reason: string | null;
  sourceDiscSelectionId: DiscSelectionId;
  priorMapping: RearchiveMappingProposalSelection | null;
  proposedMapping: RearchiveMappingProposalSelection;
}

export interface RearchiveMappingProposalReview {
  state: RearchiveMappingProposalState;
  persisted: boolean;
  catalogRevision: string;
  sourceCatalogRevision: string;
  sourceArchive: OriginalDiscArchive;
  targetArchive: OriginalDiscArchive;
  mappings: RearchiveMappingProposalMapping[];
}

export interface RearchiveMappingProposalMappingInput
  extends RearchiveMappingProposalSelection {
  sourceDiscSelectionId: DiscSelectionId;
}

export interface RearchiveMappingProposalRevisions<TRevision> {
  catalogRevision: TRevision;
  sourceCatalogRevision: TRevision;
}

export interface RearchiveMappingProposalInput
  extends RearchiveMappingProposalRevisions<Date> {
  originalDiscArchiveId: OriginalDiscArchiveId;
  mappings: readonly RearchiveMappingProposalMappingInput[];
}

export interface RearchiveAcceptanceRevisionInput
  extends RearchiveMappingProposalRevisions<Date> {
  targetArchiveId: OriginalDiscArchiveId;
}

export interface RearchiveAcceptanceInput
  extends RearchiveAcceptanceRevisionInput {
  replacements: readonly CorrectedEncodeReplacementInput[];
}

export interface RearchiveEncodeReplacementPlan {
  predecessorEncodeJobId: EncodeJobId;
  sourceDiscSelectionId: DiscSelectionId;
  proposedEncodingProfileId: EncodingProfileId;
  proposedOutputPath: string;
  predecessorStatus: EncodeJobStatus;
  predecessorReady: boolean;
  releasesFailedOutputReservation: boolean;
}

export interface PlannedRearchiveEncodeReplacement
  extends CorrectedEncodeReplacementInput {
  sourceDiscSelectionId: DiscSelectionId;
  predecessorStatus: EncodeJobStatus;
  predecessorReady: boolean;
  replacesExistingOutput: boolean;
}

export interface RearchiveAcceptancePlan
  extends RearchiveMappingProposalRevisions<string> {
  targetArchiveId: OriginalDiscArchiveId;
  sourceArchiveId: OriginalDiscArchiveId;
  mappings: RearchiveMappingProposalMappingInput[];
  affectedEncodeJobs: EncodeJob[];
  replacementEncodes: PlannedRearchiveEncodeReplacement[];
  availableReplacementEncodes: RearchiveEncodeReplacementPlan[];
}

export interface RearchiveAcceptancePreviewDecisionInput
  extends RearchiveAcceptanceInput {
  previewToken: string;
  expectedPreviewEvidence: string;
}

export interface CompletedRearchiveAcceptance {
  sourceArchive: OriginalDiscArchive;
  targetArchive: OriginalDiscArchive;
  createdDiscSelections: Array<{
    priorDiscSelectionId: DiscSelectionId;
    discSelection: DiscSelection;
  }>;
  affectedEncodeJobs: EncodeJob[];
  replacementEncodeJobs: EncodeJob[];
}

export interface DiscSelectionSupersession {
  supersededDiscSelectionId: DiscSelectionId;
  replacementDiscSelectionId: DiscSelectionId;
  reason: string | null;
  createdAt: Date;
}

export type CorrectDiscSelectionInput = CreateDiscSelectionInput & {
  catalogRevision: Date;
  reason?: string;
};

export interface DiscSelectionCorrection {
  discSelection: DiscSelection;
  supersession: DiscSelectionSupersession;
}

export type CatalogReviewCoverageStatus =
  | "mapped"
  | "partially_mapped"
  | "unmapped";

export interface CatalogReviewTitleCoverage {
  titleNumber: number;
  status: CatalogReviewCoverageStatus;
  hasOverlap: boolean;
}

export interface CatalogReviewCoverage {
  discSelectionCount: number;
  mediaItemsWithSelections: number;
  mappedTitles: number;
  partiallyMappedTitles: number;
  unmappedTitles: number;
  mainFeatureSelections: number;
  titles: CatalogReviewTitleCoverage[];
}

export type CatalogReviewCompletionAvailability =
  | { state: "available"; reason: null }
  | { state: "blocked"; reason: string };

export interface CatalogReviewActionAvailability {
  completeWithSelections: CatalogReviewCompletionAvailability;
  completeArchiveOnly: CatalogReviewCompletionAvailability;
}

export interface DiscSelectionCorrectionEncodeJobLink {
  replacementDiscSelectionId: DiscSelectionId;
  predecessorEncodeJob: {
    id: EncodeJobId;
    status: EncodeJobStatus;
  };
  replacementEncodeJob: {
    id: EncodeJobId;
    status: EncodeJobStatus;
  } | null;
}

export type DiscSelectionAction =
  | "update"
  | "correct"
  | "remove"
  | "repair";

export type DiscSelectionActionAvailability =
  | {
    discSelectionId: DiscSelectionId;
    state: "editable";
    availableActions: readonly ["update", "remove"];
    reason: null;
    relatedEncodeJob: null;
  }
  | {
    discSelectionId: DiscSelectionId;
    state: "locked_provenance";
    availableActions: readonly ["correct"];
    reason: string;
    relatedEncodeJob: {
      id: EncodeJobId;
      status: EncodeJobStatus;
    };
  }
  | {
    discSelectionId: DiscSelectionId;
    state: "correction_lineage";
    availableActions: readonly ["correct", "remove"];
    reason: string;
    relatedEncodeJob: null;
  }
  | {
    discSelectionId: DiscSelectionId;
    state: "needs_repair";
    availableActions: readonly ["repair", "remove"] | readonly [];
    reason: string;
    relatedEncodeJob: {
      id: EncodeJobId;
      status: "queued" | "running" | "cancellation_requested";
    } | null;
  }
  | {
    discSelectionId: DiscSelectionId;
    state: "changes_unavailable";
    availableActions: readonly [];
    reason: string;
    relatedEncodeJob: null;
  };

export type DeleteDiscSelectionResult = DiscSelection & {
  deletedEncodeJobs: number;
  deletionComplete: boolean;
};

export type CreateDiscSelectionInput = {
  originalDiscArchiveId: OriginalDiscArchiveId;
  mediaItemId: MediaItemId;
  sourceIdentity: DiscSelectionSourceIdentityInput;
  label?: string;
};

type UpdateDiscSelectionChanges = {
  mediaItemId?: MediaItemId;
  sourceIdentity?: DiscSelectionSourceIdentityInput;
  label?: string | null;
};

export type UpdateDiscSelectionInput = {
  originalDiscArchiveId: OriginalDiscArchiveId;
} & UpdateDiscSelectionChanges & (
  | { mediaItemId: MediaItemId }
  | { sourceIdentity: DiscSelectionSourceIdentityInput }
  | { label: string | null }
);

export type DiscSelectionMutation =
  | { action: "create"; selection: CreateDiscSelectionInput }
  | { action: "update"; discSelectionId: DiscSelectionId; changes: UpdateDiscSelectionInput }
  | { action: "repair"; discSelectionId: DiscSelectionId; selection: CreateDiscSelectionInput }
  | { action: "correct"; discSelectionId: DiscSelectionId; selection: CorrectDiscSelectionInput }
  | { action: "delete"; discSelectionId: DiscSelectionId };

export interface DiscSelectionMutationInput {
  mutationKey?: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  expectedCatalogRevision?: Date;
  previewToken?: string;
  mutation: DiscSelectionMutation;
}

export interface DiscSelectionPreviewDecisionInput {
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  expectedCatalogRevision: Date;
  expectedPreviewEvidenceHash: string;
  mutation: DiscSelectionMutation;
}

export interface DiscSelectionMutationResult {
  discSelection: DiscSelection;
  supersession?: DiscSelectionSupersession;
  deletedEncodeJobs?: number;
  deletionComplete?: boolean;
}

export interface DiscSelectionMutationPreview {
  catalogRevision: string;
  discSelection: DiscSelection;
  actionAvailability: DiscSelectionActionAvailability;
  affectedEncodeJobs: readonly { id: EncodeJobId; status: EncodeJobStatus }[];
  outputReservationReleaseJobs: readonly {
    id: EncodeJobId;
    status: "failed";
  }[];
  historicalEncodeJobCount: number;
  evidenceHash: string;
}

export interface CreateMediaItemInput {
  parentId?: MediaItemId;
  kind: MediaItemKind;
  title: string;
  year?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  tmdbIdentity?: TmdbIdentity;
}

export interface MediaItemMutationOptions {
  mutationKey?: string;
  expectedUpdatedAt?: Date;
  expectedReferencedArchiveCount?: number;
  expectedChildCount?: number;
  expectedImpactRevision?: string;
  requirePreviewIfAffected?: boolean;
}

interface CreateMappingProposalBaseInput {
  originalDiscArchiveId: OriginalDiscArchiveId;
  catalogRevision: Date;
  mutationKey?: string;
  discSelection: {
    sourceIdentity: DiscSelectionSourceIdentityInput;
    label?: string;
  };
}

export type CreateMappingProposalInput = CreateMappingProposalBaseInput & (
  | {
    mediaItem: CreateMediaItemInput;
    existingMediaItemId?: never;
  }
  | {
    mediaItem?: never;
    existingMediaItemId: MediaItemId;
    existingMediaItemTmdbIdentity?: TmdbIdentity;
  }
) & {
  completeReview?: boolean;
};

export interface CreatedMappingProposal {
  mediaItem: MediaItem;
  discSelection: DiscSelection;
}

export type EpisodicMappingTvShowTarget =
  | {
    choice: "create_new";
    title: string;
    year?: number;
    tmdbIdentity?: TmdbIdentity;
  }
  | {
    choice: "use_existing";
    mediaItemId: MediaItemId;
    tmdbIdentity?: TmdbIdentity;
  };

export type EpisodicMappingSeasonTarget =
  | {
    choice: "create_new";
    title: string;
    seasonNumber: number;
  }
  | {
    choice: "use_existing";
    mediaItemId: MediaItemId;
  };

export interface EpisodicMappingEpisodeInput {
  titleNumber: number;
  title: string;
  episodeNumber: number;
  existingMediaItemId?: MediaItemId;
  label?: string;
}

export interface CreateEpisodicMappingProposalInput {
  originalDiscArchiveId: OriginalDiscArchiveId;
  catalogRevision: Date;
  mutationKey?: string;
  tvShow: EpisodicMappingTvShowTarget;
  season: EpisodicMappingSeasonTarget;
  episodes: readonly EpisodicMappingEpisodeInput[];
  completeReview?: boolean;
}

export interface CreatedEpisodicMappingProposal {
  tvShow: MediaItem;
  season: MediaItem;
  episodes: Array<{
    mediaItem: MediaItem;
    discSelection: DiscSelection;
  }>;
}

export interface EncodingProfile {
  id: EncodingProfileId;
  key: string;
  displayName: string;
  mediaDomain: MediaDomain;
  version: number;
  isActive: boolean;
  settings: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ArchiveJob {
  id: ArchiveJobId;
  archiveRequestId: ArchiveRequestId;
  discInspectionId: DiscInspectionId | null;
  detectedDiscId: DetectedDiscId;
  originalDiscArchiveId: OriginalDiscArchiveId | null;
  evidenceFormat: DvdArchiveEvidenceFormat | null;
  attemptOrdinal: number;
  status: ArchiveJobStatus;
  priority: number;
  progressPhase: ArchiveProgressPhase;
  progressPercent: number;
  progressBytes: number;
  copyExtent?: ArchiveCopyExtent | null;
  progressEtaSeconds: number | null;
  lastProgressAt: Date;
  claimedBy: string | null;
  claimToken: ArchiveJobClaimToken | null;
  claimedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  errorMessage: string | null;
  failureDetailVersion: (typeof ARCHIVE_FAILURE_DETAIL_VERSIONS)[number] | null;
  readFailureStage: ArchiveReadFailureStage | null;
  readFailureCategory: ArchiveReadFailureCategory | null;
  readFailureClassifierVersion: string | null;
  readFailureLba: number | null;
  readFailureRequestedBlockCount: number | null;
  readFailureRetryCount: number | null;
  readFailureScsiStatus: number | null;
  readFailureHostStatus: number | null;
  readFailureDriverStatus: number | null;
  readFailureSenseKey: number | null;
  readFailureAsc: number | null;
  readFailureAscq: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ArchiveReadFailureEvidence {
  stage: ArchiveReadFailureStage;
  category: ArchiveReadFailureCategory;
  classifierVersion: string;
  failingLba: number;
  requestedBlockCount: number;
  retryCount: number;
  scsiStatus: number | null;
  hostStatus: number | null;
  driverStatus: number | null;
  senseKey: number | null;
  asc: number | null;
  ascq: number | null;
}

export interface EncodeJob {
  catalogBinding?: import("./archive-playback.js").EncodeCatalogBinding | null;
  requeueGeneration?: number;
  expectedSourceDecision?: EncodeSourceDecision | null;
  id: EncodeJobId;
  predecessorEncodeJobId: EncodeJobId | null;
  discSelectionId: DiscSelectionId;
  encodingProfileId: EncodingProfileId;
  outputPath: string;
  status: EncodeJobStatus;
  priority: number;
  replaceExistingOutput: boolean;
  replacementOutputIdentity: EncodeOutputFilesystemIdentity | null;
  partialCleanupOutputPath: string | null;
  partialCleanupClaimToken: EncodeJobClaimToken | null;
  partialCleanupLeaseToken: EncodeJobCleanupClaimToken | null;
  publicationPending: boolean;
  publicationCompletionPending: boolean;
  progressPhase: EncodeProgressPhase | null;
  progressPercent: number;
  progressEtaSeconds: number | null;
  claimedBy: string | null;
  claimToken: EncodeJobClaimToken | null;
  claimedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  outputValidationResult: "passed" | null;
  outputValidationFilesystemIdentity: EncodeOutputFilesystemIdentity | null;
  outputValidatedAt: Date | null;
  outputCompleteness: "complete" | null;
  errorMessage: string | null;
  verificationStatus: FilesystemVerificationStatus | null;
  verificationMessage: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type EncodeQueueHistoryGroup = "not_encoded" | "re_encode";

export interface EncodeQueuePriorCompletedJob {
  id: EncodeJobId;
  encodingProfileId: EncodingProfileId;
  status: "completed";
}

export interface EncodeQueueLogicalJob {
  id: EncodeJobId;
  encodingProfileId: EncodingProfileId;
  outputPath: string;
  status: EncodeJobStatus;
  queueAvailable: boolean;
}

export interface EncodeQueueLogicalJobResolution {
  discSelectionId: DiscSelectionId;
  logicalJob: EncodeQueueLogicalJob | null;
}

export interface EncodeQueueDiscSelection {
  bindingId?: string;
  selection: DiscSelection;
  hasCompletedEncode: boolean;
  priorCompletedJob: EncodeQueuePriorCompletedJob | null;
  priorCompletedProfile: EncodingProfile | null;
  logicalJob: EncodeQueueLogicalJob | null;
}

export interface EncodeQueueDiscSelectionPage {
  selections: EncodeQueueDiscSelection[];
  counts: {
    notEncoded: number;
    reEncode: number;
  };
  total: number;
}

export type EncodeJobCorrectionLink = EncodeJob;

export interface RetainedEncodeOutput {
  id: RetainedEncodeOutputId;
  predecessorEncodeJobId: EncodeJobId;
  replacementEncodeJobId: EncodeJobId;
  sourceEncodeJobId: EncodeJobId;
  retainedOutputPath: string;
  filesystemIdentity: EncodeOutputFilesystemIdentity;
  validationResult: "passed" | null;
  validationFilesystemIdentity: EncodeOutputFilesystemIdentity | null;
  validatedAt: Date | null;
  completeness: "complete" | null;
  state: RetainedEncodeOutputState;
  cleanupEligible: boolean;
  retainedAt: Date;
}

export type RetainedEncodeOutputSummary = Omit<
  RetainedEncodeOutput,
  | "retainedOutputPath"
  | "filesystemIdentity"
  | "validationFilesystemIdentity"
>;

export interface RetainedEncodeOutputSummaryPage {
  outputs: RetainedEncodeOutputSummary[];
  truncatedSourceEncodeJobIds: EncodeJobId[];
}

export interface RetainedEncodeOutputHistoryPage {
  outputs: RetainedEncodeOutputSummary[];
  nextOffset: number | null;
}

export interface DiscSelectionCorrectionRetainedOutputSummary {
  replacementDiscSelectionId: DiscSelectionId;
  retainedOutput: RetainedEncodeOutputSummary;
}

export interface CorrectedEncodeReplacementPlan {
  predecessorEncodeJobId: EncodeJobId;
  replacementDiscSelectionId: DiscSelectionId;
  proposedEncodingProfileId: EncodingProfileId;
  proposedOutputPath: string;
  predecessorStatus: EncodeJobStatus;
  predecessorReady: boolean;
  releasesFailedOutputReservation: boolean;
}

export interface CorrectedEncodeReplacementInput {
  predecessorEncodeJobId: EncodeJobId;
  encodingProfileId: EncodingProfileId;
  outputPath: string;
  priority?: number;
}

export interface CompletedCatalogReviewWithReplacements {
  archive: OriginalDiscArchive;
  replacementEncodeJobs: EncodeJob[];
}

export interface CatalogReviewCompletionPreviewDecisionInput {
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  catalogRevision: Date;
  outcome: CompletedCatalogReviewOutcome;
  replacements: readonly CorrectedEncodeReplacementInput[];
  expectedPreviewEvidence: string;
}

export interface DvdTitleDamageAcceptancePreviewDecisionInput {
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  excludedTitleIdentityIds: readonly DvdTitleIdentityId[];
  mainFeatureResolutions: readonly {
    discSelectionId: DiscSelectionId;
    titleIdentityId: DvdTitleIdentityId;
  }[];
  expectedPreviewEvidence: string;
  decisionSnapshot: DvdTitleDamageDecisionSnapshot;
  archiveReviewExpected?: import("./archive-playback.js").ArchivePlaybackExpected;
  operator?: string;
  archiveReviewMainFeatureResolutions?: import("./archive-playback.js").ArchiveDamageReviewScope["mainFeatureResolutions"];
}

export interface DvdTitleDamageAcceptanceWithdrawalPreviewDecisionInput {
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  acceptedDecisionId: DvdTitleDamageDecisionId;
  affectedWork: readonly DvdTitleDamageDecisionAffectedWork[];
  archiveReviewExpected?: import("./archive-playback.js").ArchivePlaybackExpected;
  operator?: string;
}

export interface DvdTitleDamageDecisionSnapshot {
  schemaVersion: 1;
  current: {
    catalogRevision: string;
    checkpoint: { revision: number; manifestDigest: string };
    recovery: {
      id: ArchiveRecoveryId;
      attemptId: ArchiveRecoveryAttemptId;
      state: "stopped" | "completed";
    };
  };
  reviewSetIdentity: string;
  catalogMappingProjectionId: string;
  assessmentIdentity: string;
  reviewedContentIdentity: string;
  excludedTitleIdentityIds: readonly DvdTitleIdentityId[];
  mainFeatureResolutions: readonly {
    discSelectionId: DiscSelectionId;
    titleIdentityId: DvdTitleIdentityId;
  }[];
  reviewedContent: readonly DvdTitleDamageDecisionContent[];
  exclusions: readonly DvdTitleDamageDecisionExclusion[];
  assessmentSnapshot: DvdTitleDamageDecisionAssessmentSnapshot;
  acknowledgementRequired: boolean;
  damageAcknowledgement?: boolean;
  archiveReview?: import("./archive-playback.js").ArchiveDamageReviewScope;
  affectedWork: readonly DvdTitleDamageDecisionAffectedWork[];
}

export type DvdTitleDamageDecisionAssessmentSnapshot = Omit<
  DvdTitleDamageAssessmentRecord,
  "createdAt"
> & { createdAt: string };

export interface DvdTitleDamageDecisionMediaItem {
  id: MediaItemId;
  kind: MediaItemKind;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodicContext: {
    tvShow: {
      id: MediaItemId;
      title: string;
      year: number | null;
    } | null;
    season: {
      id: MediaItemId;
      title: string;
      year: number | null;
      seasonNumber: number | null;
    } | null;
  } | null;
}

export interface DvdTitleDamageDecisionResolvedSourceIdentity
  extends DvdTitleIdentityObservationInput {
  resolution: "title_identity_binding";
  displayTitleNumber: number;
}

export interface DvdTitleDamageDecisionCatalogMapping {
  discSelectionId: DiscSelectionId;
  discSelectionIdentity: string;
  mappingState: Exclude<DvdTitleIdentityMappingState, "unmapped">;
  sourceIdentity: DiscSelectionSourceIdentity;
  resolvedSourceIdentity: DvdTitleDamageDecisionResolvedSourceIdentity;
  label: string | null;
  mediaItem: DvdTitleDamageDecisionMediaItem;
}

export interface DvdTitleDamageDecisionContent {
  titleIdentityId: DvdTitleIdentityId;
  titleIdentityObservationId: DvdTitleIdentityObservationId;
  included: true;
  mappingState: DvdTitleIdentityMappingState;
  preflightMappingState: DvdTitleIdentityMappingState;
  reviewContinuity: DvdTitleIdentityObservation["continuity"];
  sourceIdentity: DvdTitleIdentityObservationInput & {
    displayTitleNumber: number;
  };
  catalogMappings: readonly DvdTitleDamageDecisionCatalogMapping[];
  assessmentSnapshot: DvdTitleDamageAssessmentItem;
  acknowledgementRequired: boolean;
}

export interface DvdTitleDamageDecisionExclusion {
  titleIdentityId: DvdTitleIdentityId;
  titleIdentityObservationId: DvdTitleIdentityObservationId;
  displayTitleNumber: number;
  angleNumber: number;
}

export interface DvdTitleDamageDecisionAffectedWork {
  id: EncodeJobId;
  discSelectionId: DiscSelectionId;
  status: EncodeJobStatus;
}

export interface DvdTitleDamageDecisionExpectedIdentities {
  checkpoint: { revision: number; digest: string };
  assessmentIdentity: string;
  reviewSetIdentity: string;
  catalogMappingProjectionId: string;
  reviewedContentIdentity: string;
  excludedTitleIdentityIds: readonly DvdTitleIdentityId[];
  mainFeatureResolutions: readonly {
    discSelectionId: DiscSelectionId;
    titleIdentityId: DvdTitleIdentityId;
  }[];
}

interface DvdTitleDamageDecisionBase {
  id: DvdTitleDamageDecisionId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  operator: string;
  catalogRevision: Date;
  checkpointRevision: number;
  checkpointDigest: string;
  assessmentIdentity: string;
  assessmentAttemptSequence: number;
  reviewSetIdentity: string;
  catalogMappingProjectionId: string;
  reviewedContentIdentity: string;
  excludedTitleIdentityIds: readonly DvdTitleIdentityId[];
  mainFeatureResolutions: readonly {
    discSelectionId: DiscSelectionId;
    titleIdentityId: DvdTitleIdentityId;
  }[];
  snapshot: DvdTitleDamageDecisionSnapshot;
  recordedAt: Date;
}

export type DvdTitleDamageDecision = DvdTitleDamageDecisionBase & (
  | {
      decision: "accepted" | "not_required";
      acceptedDecisionId: null;
    }
  | {
      decision: "withdrawn";
      acceptedDecisionId: DvdTitleDamageDecisionId;
    }
);

export interface DvdTitleDamageDecisionInspection {
  schemaVersion: 1;
  state:
    | "not_recorded"
    | "accepted"
    | "not_required"
    | "withdrawn"
    | "expired";
  current: DvdTitleDamageDecision | null;
  latest: DvdTitleDamageDecision | null;
  currentIdentities: {
    catalogRevision: string | null;
    checkpoint: { revision: number; digest: string } | null;
    recovery: {
      id: ArchiveRecoveryId;
      attemptId: ArchiveRecoveryAttemptId;
      state: ArchiveRecoveryStatus;
    } | null;
    assessmentIdentity: string | null;
    reviewSetIdentity: string | null;
    catalogMappingProjectionId: string | null;
  };
}

export interface RecordDvdTitleDamageDecisionInput
  extends DvdTitleDamageDecisionExpectedIdentities {
  mutationKey: string;
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  operator: string;
  damageAcknowledgement: boolean;
  archiveReviewExpected?: import("./archive-playback.js").ArchivePlaybackExpected;
  archiveReviewMainFeatureResolutions?: import("./archive-playback.js").ArchiveDamageReviewScope["mainFeatureResolutions"];
}

export interface RecordDvdTitleDamageAcceptanceWithdrawalInput {
  mutationKey: string;
  previewToken: string;
  originalDiscArchiveId: OriginalDiscArchiveId;
  acceptedDecisionId: DvdTitleDamageDecisionId;
  operator: string;
  archiveReviewExpected?: import("./archive-playback.js").ArchivePlaybackExpected;
}

export type RunningArchiveJob = ArchiveJob & {
  status: "running";
  claimToken: ArchiveJobClaimToken;
};

export interface DiscInspectionClaim {
  id: DiscInspectionId;
  opticalDriveId: OpticalDriveId;
  mediaGeneration: string;
  claimToken: DiscInspectionClaimToken;
}

export interface DiscInspectionStart {
  inspection: DiscInspection;
  claim: DiscInspectionClaim | null;
}

export interface ClaimedDiscInspectionStart {
  inspection: DiscInspection;
  claim: DiscInspectionClaim;
}

export type DiscInspectionEvent =
  | { type: "read_path_notice"; notice: DiscInspectionReadPathNotice }
  | {
      type: "metadata";
      volumeLabel: string | null;
      titleCount: number;
      chapterCount: number;
      audioStreamCount: number;
      subtitleStreamCount: number;
      totalBytes: number;
    }
  | {
      type: "hash_progress";
      bytesHashed: number;
      bytesPerSecond: number | null;
      etaSeconds: number | null;
    }
  | { type: "confirming_media" }
  | {
      type: "retry";
      reasonCode: DiscInspectionReasonCode;
      diagnostic?: string;
      retryAt: Date;
    }
  | {
      type: "complete";
      detectedDiscId: DetectedDiscId;
      publishScanned?: true;
    }
  | {
      type: "fail";
      reasonCode: DiscInspectionReasonCode;
      diagnostic?: string;
    }
  | {
      type: "abort";
      reasonCode: DiscInspectionReasonCode;
      diagnostic?: string;
    };

export interface ArchiveJobProgress {
  phase: ArchiveRunningProgressPhase;
  progressPercent: number;
  progressBytes?: number;
  copyExtent?: ArchiveCopyExtent;
  etaSeconds?: number | null;
}

export interface ArchiveCopyExtent {
  processedBytes: number;
  requestedBytes: number;
}

export type RunningEncodeJob = EncodeJob & {
  status: "running";
  claimToken: EncodeJobClaimToken;
};

export type ClaimedEncodeJob = EncodeJob & {
  status: "running" | "cancellation_requested";
  claimToken: EncodeJobClaimToken;
};

export interface EncodeJobProgress {
  phase: EncodeProgressPhase;
  progressPercent: number;
  etaSeconds: number | null;
}

export interface EncodeJobPartialCleanup {
  jobId: EncodeJobId;
  outputPath: string;
  claimToken: EncodeJobClaimToken;
  leaseToken: EncodeJobCleanupClaimToken | null;
  publicationPending: boolean;
}

export interface EncodeJobPartialCleanupOptions {
  publicationPending?: boolean;
}

export interface EncodeJobPublicationProvenance {
  retainedOutputPath?: string;
  retainedOutputIdentity?: EncodeOutputFilesystemIdentity;
  publishedOutputValidation?: {
    result: "passed";
    filesystemIdentity: EncodeOutputFilesystemIdentity;
    completeness: "complete";
  };
}

export interface EncodeJobFailureOptions {
  preserveReplacementAuthority?: boolean;
}

export type EncodeJobFailureSignal =
  (typeof ENCODE_JOB_FAILURE_SIGNALS)[number];
export type EncodeJobFailureValidationCheck =
  (typeof ENCODE_JOB_FAILURE_VALIDATION_CHECKS)[number];
export type EncodeJobFailureEvidence =
  | { kind: "exit_status"; exitStatus: number }
  | { kind: "signal"; signal: EncodeJobFailureSignal }
  | { kind: "timeout"; timeoutSeconds: number }
  | {
      kind: "duration";
      expectedSeconds: number;
      observedSeconds: number;
    }
  | { kind: "validation_check"; check: EncodeJobFailureValidationCheck }
  | { kind: "none" }
  | {
      kind: "cleanup";
      operation:
        | "partial_output"
        | "replacement_artifact"
        | "published_output"
        | "publication_completion";
    }
  | {
      kind: "publication";
      operation: "publication_mutation" | "publication_completion";
    }
  | { kind: "lease"; scope: "job_claim" | "publication_cleanup" }
  | {
      kind: "interruption";
      source: "worker_shutdown" | "publication_completion";
    }
  | {
      kind: "recovery";
      operation: "publication_recovery" | "cleanup_recovery";
    };

export interface EncodeJobFailureReportInput {
  schemaVersion: (typeof ENCODE_JOB_FAILURE_REPORT_SCHEMA_VERSIONS)[number];
  reasonCode: (typeof ENCODE_JOB_FAILURE_REASON_CODES)[number];
  phase: (typeof ENCODE_JOB_FAILURE_PHASES)[number];
  retryability: (typeof ENCODE_JOB_FAILURE_RETRYABILITIES)[number];
  diagnostic?: string | null;
  evidence: EncodeJobFailureEvidence;
}

export interface EncodeJobFailureReport extends EncodeJobFailureReportInput {
  id: EncodeJobFailureReportId;
  encodeJobId: EncodeJobId;
  workerKind: "encode_worker";
  diagnostic: string | null;
  occurredAt: Date;
  createdAt: Date;
}

/** Exact source evidence reviewed before requesting Encode work. */
export interface EncodeSourceDecision {
  checkpoint: { manifestId: string; revision: number; manifestDigest: string } | null;
  selectionIdentity: string;
  titleIdentityId: string | null;
  titleIdentityObservationId: string | null;
  reviewSetIdentity: string | null;
  catalogMappingProjectionId: string | null;
  assessmentIdentity: string | null;
  acceptanceIdentity: string | null;
  reviewedContentIdentity: string | null;
}

export interface EncodeJobEnqueueInput {
  discSelectionId: DiscSelectionId;
  catalogBinding?: import("./archive-playback.js").EncodeCatalogBinding;
  encodingProfileId: EncodingProfileId;
  outputPath: string;
  priority?: number;
  mutationKey?: string;
  expectedSourceDecision?: EncodeSourceDecision;
}

export type EncodeJobEnqueueReplayInput = Omit<EncodeJobEnqueueInput, "discSelectionId"> & (
  Pick<EncodeJobEnqueueInput, "discSelectionId"> |
  { discSelectionId?: never; catalogBinding: import("./archive-playback.js").EncodeCatalogBinding }
);

export interface EncodeJobRequeueOptions {
  catalogBinding?: import("./archive-playback.js").EncodeCatalogBinding;
  expectedSourceDecision?: EncodeSourceDecision;
  assertSourceDecision?: () => void;
  assertOutputPath?: (path: string) => void;
  outputPath?: string;
  priority?: number;
  mutationKey?: string;
  expectedRevision?: string;
  acknowledgeReplacement?: boolean;
}

export interface DiscoveredOpticalDrive {
  devicePath: string;
  displayName?: string;
  vendor?: string;
  product?: string;
  serialNumber?: string;
}

export type BoundedListPolicy = {
  mode: "active-and-history";
  activeLimit: number;
  historyLimit: number;
};

export interface ChronologicalListOptions {
  policy?: BoundedListPolicy;
}

export interface DetectedDiscListOptions extends ChronologicalListOptions {
  ids?: readonly DetectedDiscId[];
}

export interface ArchiveJobListOptions extends ChronologicalListOptions {
  archiveRequestIds?: readonly ArchiveRequestId[];
  detectedDiscIds?: readonly DetectedDiscId[];
}

export interface OriginalDiscArchiveListCursor {
  direction: "newer" | "older";
  archivedAt: Date;
  id: OriginalDiscArchiveId;
}

export interface CatalogReviewArchiveListCursor
  extends OriginalDiscArchiveListCursor {
  inclusive?: boolean;
}

export interface OpticalDriveReconciliationInput
  extends DiscoveredOpticalDrive {
  isConfiguredDevice: boolean;
}

export type ArchiveReviewHistoryCollection = "checkpoints" | "structural-assessments" | "title-damage-assessments" | "decisions";

export interface ArchiveReviewHistoryEntry {
  id: string;
  revision: number;
  manifestDigest: string;
  recordedAt: Date;
}

export interface ArchiveReviewHistoryFilter {
  revision?: number;
  historyId?: string;
  discSelectionId?: string;
}

export interface CatalogAccess {
  reconcileOpticalDrives(
    discovered: readonly OpticalDriveReconciliationInput[],
  ): OpticalDrive[];
  upsertOpticalDrive(input: {
    devicePath: string;
    displayName?: string;
    vendor?: string;
    product?: string;
    serialNumber?: string;
    isEnabled?: boolean;
    isPresent: boolean;
  }): OpticalDrive;
  listOpticalDrives(options?: {
    ids?: readonly OpticalDriveId[];
    limit?: number;
    historicalLimit?: number;
  }): OpticalDrive[];
  listOpticalDriveEmptyObservations(): ReadonlyMap<OpticalDriveId, Date>;
  listDetectedDiscVolumeLabels(ids: readonly DetectedDiscId[]): ReadonlyMap<DetectedDiscId, string | null>;
  findLastDiscIntakeOutcomes(id: OpticalDriveId): {
    inspection: {
      id: DiscInspectionId;
      attemptId: DiscInspectionAttemptId | null;
      discRecordId: DiscRecordId | null;
      status: DiscInspectionAttemptOutcome;
      completedAt: Date;
      volumeLabel: string | null;
    } | undefined;
    job: {
      id: ArchiveJobId;
      archiveRequestId: ArchiveRequestId;
      originalDiscArchiveId: OriginalDiscArchiveId | null;
      discRecordId: DiscRecordId | null;
      status: ArchiveJobStatus;
      completedAt: Date | null;
      volumeLabel: string | null;
    } | undefined;
  };
  findOriginalDiscArchiveIdForDetectedDisc(id: DetectedDiscId): OriginalDiscArchiveId | null;
  registerDetectedDisc(input: {
    opticalDriveId: OpticalDriveId;
    discKind: DiscKind;
    fingerprint: string;
    isNewMediumObservation?: boolean;
    volumeLabel?: string;
    scanData?: unknown;
    sizeBytes?: number;
  }): DetectedDisc;
  listDetectedDiscs(
    statuses?: DetectedDiscStatus[],
    options?: DetectedDiscListOptions,
  ): DetectedDisc[];
  updateDetectedDiscStatus(
    id: DetectedDiscId,
    status: DetectedDiscStatus,
  ): DetectedDisc;
  listOriginalDiscArchives(options?: {
    cursor?: OriginalDiscArchiveListCursor;
    ids?: readonly OriginalDiscArchiveId[];
    detectedDiscId?: DetectedDiscId;
    rearchiveSourceArchiveId?: OriginalDiscArchiveId;
    limit?: number;
    offset?: number;
    uncatalogedOnly?: boolean;
    needsCatalogReviewOnly?: boolean;
  }): OriginalDiscArchive[];
  findDvdArchiveEvidenceHeader(
    id: OriginalDiscArchiveId,
  ): DvdArchiveEvidenceHeader | null;
  findDvdArchiveEvidenceHeaders(
    ids: readonly OriginalDiscArchiveId[],
  ): ReadonlyMap<OriginalDiscArchiveId, DvdArchiveEvidenceHeader>;
  /**
   * Worker persistence boundary for observations gathered while the archive
   * image and supplied checkpoint were held under one shared consistent-read
   * interval. Production image readers must call the archive worker's
   * consistent-read recorder rather than invoke this persistence method
   * directly.
   */
  recordDvdTitleIdentityObservations(
    input: RecordDvdTitleIdentityObservationsInput,
  ): DvdTitleIdentityReviewSet;
  readDvdTitleIdentityReviewSet(
    id: OriginalDiscArchiveId,
  ): DvdTitleIdentityReviewSet | null;
  readDvdCatalogReviewWorkflowEvidence(
    archives: readonly {
      originalDiscArchiveId: OriginalDiscArchiveId;
      evidenceHeader: DvdArchiveEvidenceHeader | null;
    }[],
  ): ReadonlyMap<OriginalDiscArchiveId, DvdCatalogReviewWorkflowEvidence>;
  auditDvdArchiveEvidenceChains(
    ids: readonly OriginalDiscArchiveId[],
  ): void;
  findArchiveRecovery(id: OriginalDiscArchiveId): ArchiveRecovery | null;
  findArchiveRecoveryById(id: ArchiveRecoveryId): ArchiveRecovery | null;
  listDiscIntakeRecoveryCandidates(): OriginalDiscArchiveId[];
  hasDvdSourceContinuityRisk(recovery: Pick<ArchiveRecovery, "id" | "originalDiscArchiveId">, checkpointRevision: number): boolean;
  readDvdArchiveRecoveryRangeEvidence(
    id: ArchiveRecoveryId,
    options: { rangeOffset: number; rangeLimit: number },
  ): DvdArchiveRecoveryRangeEvidence | null;
  listArchiveRecoveries(options: { limit: number }): ArchiveRecovery[];
  findDvdSourceSampleManifest(
    id: OriginalDiscArchiveId,
  ): DvdSourceSampleManifest | null;
  readArchiveReviewHistory(id: OriginalDiscArchiveId, collection: ArchiveReviewHistoryCollection, options: ArchiveReviewHistoryFilter & {
    offset: number;
    limit: number;
  }): ArchiveReviewHistoryEntry[];
  countArchiveReviewHistory(id: OriginalDiscArchiveId, collection: ArchiveReviewHistoryCollection, filter: ArchiveReviewHistoryFilter): number;
  findArchiveReviewStructuralAssessment(id: OriginalDiscArchiveId, assessmentId: string): DvdStructuralAssessmentRecord | null;
  findArchiveReviewTitleDamageAssessment(id: OriginalDiscArchiveId, assessmentId: string): DvdTitleDamageAssessmentInspection["assessment"];
  findArchiveReviewDecision(id: OriginalDiscArchiveId, decisionId: string): CatalogReviewEvidenceChoiceRecord | DvdTitleDamageDecision | null;
  readArchiveReviewQueueRevision(options: { view: CatalogReviewArchiveView; query?: string; outcome?: CompletedCatalogReviewOutcome }): {
    count: number;
    revision: string;
  };
  readArchiveReviewRecordedRanges(id: OriginalDiscArchiveId, manifestId: string): {
    id: string;
    revision: number;
    manifestDigest: string;
    ranges: readonly DvdUnrecoveredSourceRange[];
  } | null;
  findArchiveDiscRecordIds(id: OriginalDiscArchiveId): DiscRecordId[];
  listCatalogReviewArchives(options: {
    view: CatalogReviewArchiveView;
    cursor?: CatalogReviewArchiveListCursor;
    limit: number;
    lookAhead?: boolean;
    query?: string;
    outcome?: CompletedCatalogReviewOutcome;
  }): CatalogReviewArchive[];
  completeCatalogReview(
    id: OriginalDiscArchiveId,
    catalogRevision: Date,
    outcome: CompletedCatalogReviewOutcome,
  ): OriginalDiscArchive;
  completeCatalogReviewWithReplacements(
    id: OriginalDiscArchiveId,
    catalogRevision: Date,
    outcome: CompletedCatalogReviewOutcome,
    replacements: readonly CorrectedEncodeReplacementInput[],
    options?: { mutationKey?: string; previewToken?: string },
  ): CompletedCatalogReviewWithReplacements;
  recordCatalogReviewEvidenceChoice(
    input: CatalogReviewEvidenceChoiceInput,
  ): CatalogReviewEvidenceChoiceResult;
  legacyArchiveReviewChoiceBlocker(id: OriginalDiscArchiveId, choice: CatalogReviewEvidenceChoice): string | null;
  recordLegacyArchiveReviewChoice(input: {
    originalDiscArchiveId: OriginalDiscArchiveId;
    choice: CatalogReviewEvidenceChoice;
    mutationKey: string;
    catalogRevision: Date;
    sourceRevision: string;
  }): LegacyArchiveReviewChoiceReceipt;
  listCatalogReviewEvidenceChoices(
    id: OriginalDiscArchiveId,
    options: { limit: number },
  ): CatalogReviewEvidenceChoiceRecord[];
  recordCatalogReviewCompletionPreviewDecision(
    input: CatalogReviewCompletionPreviewDecisionInput,
  ): void;
  recordDvdTitleDamageAcceptancePreviewDecision(
    input: DvdTitleDamageAcceptancePreviewDecisionInput,
  ): void;
  recordDvdTitleDamageAcceptanceWithdrawalPreviewDecision(
    input: DvdTitleDamageAcceptanceWithdrawalPreviewDecisionInput,
  ): void;
  recordDvdTitleDamageDecision(
    input: RecordDvdTitleDamageDecisionInput,
  ): DvdTitleDamageDecision;
  replayDvdTitleDamageDecision(input: RecordDvdTitleDamageDecisionInput): DvdTitleDamageDecision | undefined;
  replayDvdTitleDamageWithdrawal(input: RecordDvdTitleDamageAcceptanceWithdrawalInput): DvdTitleDamageDecision | undefined;
  withdrawDvdTitleDamageAcceptance(
    input: RecordDvdTitleDamageAcceptanceWithdrawalInput,
  ): DvdTitleDamageDecision;
  inspectDvdTitleDamageDecision(
    id: OriginalDiscArchiveId,
  ): DvdTitleDamageDecisionInspection;
  createMediaItem(input: CreateMediaItemInput, options?: MediaItemMutationOptions): MediaItem;
  createMappingProposal(
    input: CreateMappingProposalInput,
  ): CreatedMappingProposal;
  createEpisodicMappingProposal(
    input: CreateEpisodicMappingProposalInput,
  ): CreatedEpisodicMappingProposal;
  updateMediaItem(
    id: MediaItemId,
    input: {
      parentId?: MediaItemId | null;
      kind?: MediaItemKind;
      title?: string;
      year?: number | null;
      seasonNumber?: number | null;
      episodeNumber?: number | null;
    },
    options?: MediaItemMutationOptions,
  ): MediaItem;
  previewMediaItemUpdate(
    id: MediaItemId,
    input: Parameters<CatalogAccess["updateMediaItem"]>[1],
  ): MediaItem;
  inspectMediaItemImpact(id: MediaItemId): {
    affectedArchiveCount: number;
    affectedCatalogCount: number;
    affectedArchiveIds: readonly OriginalDiscArchiveId[];
    affectedDiscRecordIds: readonly DiscRecordId[];
    revision: string;
  };
  deleteMediaItem(id: MediaItemId, options?: MediaItemMutationOptions): MediaItem;
  listMediaItemMaintenance(options: {
    ids: readonly MediaItemId[];
    currentArchiveId?: OriginalDiscArchiveId;
  }): MediaItemMaintenance[];
  listMediaItems(options?: {
    ids?: readonly MediaItemId[];
    parentId?: MediaItemId;
    limit?: number;
    offset?: number;
  }): MediaItem[];
  findMediaItemByTmdbIdentity(input: TmdbIdentity): MediaItem | null;
  findTmdbIdentityByMediaItemId(id: MediaItemId): TmdbIdentity | null;
  searchMediaItems(options: {
    query: string;
    limit: number;
    offset?: number;
    kinds?: readonly MediaItemKind[];
  }): MediaItem[];
  createDiscSelection(input: CreateDiscSelectionInput): DiscSelection;
  updateDiscSelection(
    id: DiscSelectionId,
    input: UpdateDiscSelectionInput,
  ): DiscSelection;
  correctDiscSelection(
    id: DiscSelectionId,
    input: CorrectDiscSelectionInput,
  ): DiscSelectionCorrection;
  repairDiscSelection(
    id: DiscSelectionId,
    input: CreateDiscSelectionInput,
  ): DiscSelection;
  deleteDiscSelection(id: DiscSelectionId): DeleteDiscSelectionResult;
  mutateDiscSelection(input: DiscSelectionMutationInput): DiscSelectionMutationResult;
  previewDiscSelectionChange(input: DiscSelectionMutationInput): DiscSelectionMutationResult;
  recordDiscSelectionPreviewDecision(input: DiscSelectionPreviewDecisionInput): void;
  previewDiscSelectionMutation(
    originalDiscArchiveId: OriginalDiscArchiveId,
    discSelectionId: DiscSelectionId,
  ): DiscSelectionMutationPreview;
  listDiscSelections(options?: {
    ids?: readonly DiscSelectionId[];
    originalDiscArchiveId?: OriginalDiscArchiveId;
    originalDiscArchiveIds?: readonly OriginalDiscArchiveId[];
    encodeEligibleOnly?: boolean;
    includeHistorical?: boolean;
    limit?: number;
    offset?: number;
  }): DiscSelection[];
  readRearchiveMappingProposal(
    originalDiscArchiveId: OriginalDiscArchiveId,
  ): RearchiveMappingProposalReview | null;
  previewRearchiveMappingProposal(
    input: RearchiveMappingProposalInput,
  ): RearchiveMappingProposalReview;
  saveRearchiveMappingProposal(
    input: RearchiveMappingProposalInput & { mutationKey: string },
  ): RearchiveMappingProposalReview;
  planRearchiveAcceptance(
    input: RearchiveAcceptanceInput,
  ): RearchiveAcceptancePlan;
  listRearchiveEncodeReplacementPlans(options: {
    targetArchiveId: OriginalDiscArchiveId;
    limit: number;
    offset?: number;
  }): RearchiveEncodeReplacementPlan[];
  recordRearchiveAcceptancePreviewDecision(
    input: RearchiveAcceptancePreviewDecisionInput,
  ): void;
  acceptRearchive(input: RearchiveAcceptanceInput & {
    mutationKey: string;
    previewToken: string;
  }): CompletedRearchiveAcceptance;
  getCatalogReviewCoverage(
    originalDiscArchiveId: OriginalDiscArchiveId,
  ): CatalogReviewCoverage;
  getCatalogReviewActionAvailability(
    originalDiscArchiveId: OriginalDiscArchiveId,
  ): CatalogReviewActionAvailability;
  listDiscSelectionSupersessions(options:
    | {
      discSelectionIds: readonly DiscSelectionId[];
      originalDiscArchiveId?: never;
      limit?: never;
      offset?: never;
    }
    | {
      originalDiscArchiveId: OriginalDiscArchiveId;
      limit: number;
      offset?: number;
      discSelectionIds?: never;
    }): DiscSelectionSupersession[];
  listCorrectedEncodeReplacementPlans(options: {
    originalDiscArchiveId: OriginalDiscArchiveId;
    predecessorEncodeJobId?: EncodeJobId;
    limit: number;
    offset?: number;
  }): CorrectedEncodeReplacementPlan[];
  listDiscSelectionActionAvailability(options: {
    ids: readonly DiscSelectionId[];
  }): DiscSelectionActionAvailability[];
}

export type EncodingProfileMutation = {
  mutationKey: string;
  mediaDomain: MediaDomain;
} & (
  | {
      operation: "create";
      key: string;
      displayName: string;
      settings: Record<string, unknown>;
    }
  | {
      operation: "createVersion";
      sourceProfileId: EncodingProfileId;
      settings: Record<string, unknown>;
    }
  | {
      operation: "setActive";
      id: EncodingProfileId;
      isActive: boolean;
      expectedRevision: string;
    }
);

export interface EncodingProfileAccess {
  previewStateChange(input: {
    id: EncodingProfileId;
    mediaDomain: MediaDomain;
    isActive: boolean;
  }): {
    target: EncodingProfile;
    activeVersion: EncodingProfile | null;
    revision: string;
  };
  submit(input: EncodingProfileMutation): EncodingProfile;
  create(input: {
    key: string;
    displayName: string;
    mediaDomain: MediaDomain;
    settings: Record<string, unknown>;
  }): EncodingProfile;
  createVersion(input: {
    sourceProfileId: EncodingProfileId;
    mediaDomain: MediaDomain;
    settings: Record<string, unknown>;
  }): EncodingProfile;
  find(input: {
    key: string;
    mediaDomain: MediaDomain;
    version: number;
  }): EncodingProfile | null;
  setActive(input: {
    id: EncodingProfileId;
    mediaDomain: MediaDomain;
    isActive: boolean;
  }): EncodingProfile;
  list(input?: {
    ids?: readonly EncodingProfileId[];
    mediaDomain?: MediaDomain;
    activeOnly?: boolean;
    limit?: number;
    offset?: number;
  }): EncodingProfile[];
}

/** Revision 1 projection accepted only after durable filesystem reconciliation. */
export interface DvdRecoveryHandoff {
  originalDiscArchiveId: OriginalDiscArchiveId;
  scratchPath: string;
  finishKey: string | null;
  finishAttemptId: string | null;
  finishCheckpointDigest: string | null;
  bindingDigest: string | null;
  cleanupComplete: boolean;
  failureCode: string | null;
}

export interface DvdRecoveryHandoffAccess {
  find(id: OriginalDiscArchiveId): DvdRecoveryHandoff | null;
  listRetained(): DvdRecoveryHandoff[];
  requestFinish(input: {
    mutationKey: string;
    recoveryId: ArchiveRecoveryId;
    attemptId: string;
    checkpointDigest: string;
  }): DvdRecoveryHandoff;
  commit(input: {
    id: OriginalDiscArchiveId;
    checkpointDigest: string;
    archivePath: string;
    bindingDigest: string;
  }): void;
  recordFailure(id: OriginalDiscArchiveId, code: string): void;
  completeCleanup(id: OriginalDiscArchiveId, bindingDigest: string): void;
}

export interface DvdInitialArchiveSave {
  recoveryScratchPath?: string;
  archivePath: string;
  boundaryEvidence: ArchiveBoundaryEvidence;
  manifest: import("./dvd-archive-evidence-digests.js").DvdArchiveEvidenceManifestDigestInput &
    import("./dvd-archive-evidence-digests.js").DvdArchiveEvidenceManifestDigests & {
      id: string;
      sourceArchiveJobId: string;
      sourceSampleManifest?: DvdSourceSampleManifest;
    };
}

export interface DvdRecoveryCheckpointProjection {
  claim: ClaimedArchiveRecoveryWork;
  recoveryRead: import("./dvd-archive-evidence-digests.js").DvdArchiveRecoveryReadEvidenceDigestInput & {
    id: string;
    evidenceDigest: string;
  };
  manifest: import("./dvd-archive-evidence-digests.js").DvdArchiveEvidenceManifestDigestInput &
    import("./dvd-archive-evidence-digests.js").DvdArchiveEvidenceManifestDigests & {
      id: string;
    };
}

export interface DvdRecoveryAccess {
  /** Project a filesystem-committed next checkpoint. The caller must install
   * and synchronize the authoritative pointer before invoking this method. */
  projectCheckpoint(
    input: DvdRecoveryCheckpointProjection,
  ): DvdArchiveEvidenceHeader;
  /** Project a filesystem-authoritative checkpoint while an exclusive
   * reconciliation interval proves no recovery writer remains active. */
  reconcileCheckpoint(
    input: Omit<DvdRecoveryCheckpointProjection, "claim">,
  ): DvdArchiveEvidenceHeader;
}

export interface ArchiveJobAccess {
  /** Marked-only lease operations. Neither admits a new job. Reclaim requires
   * archive exclusion and proven native-writer inactivity at the workflow. */
  renewDvdInitialClaim(claim: RunningArchiveJob, copyExtent?: ArchiveCopyExtent): RunningArchiveJob;
  reclaimDvdInitialSave(claim: RunningArchiveJob, workerId: string): RunningArchiveJob;
  /** Dormant marked-job save. Does not admit or start new-format jobs. */
  publishDvdInitial(claim: RunningArchiveJob, input: DvdInitialArchiveSave): ArchiveJob;
  find(id: ArchiveJobId): ArchiveJob | null;
  listForInspection(id: DiscInspectionId): ArchiveJob[];
  listForArchive(id: OriginalDiscArchiveId): ArchiveJob[];
  findFirstCompletedForArchive(id: OriginalDiscArchiveId): ArchiveJob | null;
  pageForRequest(id: ArchiveRequestId, options: {
    after: number;
    through: number;
    order: "oldest" | "newest";
    limit: number;
  }): ArchiveJob[];
  startForInspection(
    inspectionId: DiscInspectionId,
    workerId: string,
    scratchReservation?: { jobId: ArchiveJobId; archiveRequestId: ArchiveRequestId },
  ): RunningArchiveJob | null;
  renewClaim(claim: RunningArchiveJob): RunningArchiveJob;
  recoverExpiredClaims(): ArchiveJob[];
  listExpiredCancellations(): RunningArchiveJob[];
  finalizeExpiredCancellation(claim: RunningArchiveJob): ArchiveJob;
  list(
    statuses?: ArchiveJobStatus[],
    options?: ArchiveJobListOptions,
  ): ArchiveJob[];
  listLatestForRequests(
    archiveRequestIds: readonly ArchiveRequestId[],
  ): ArchiveJob[];
  isCancellationRequested(claim: RunningArchiveJob): boolean;
  updateProgress(
    claim: RunningArchiveJob,
    progress: number | ArchiveJobProgress,
  ): ArchiveJob;
  publish(
    claim: RunningArchiveJob,
    input: {
      archivePath: string;
      boundaryEvidence: ArchiveBoundaryEvidence;
      sizeBytes: number;
      integrityEvidence: ArchiveIntegrityEvidence;
    },
  ): ArchiveJob;
  fail(claim: RunningArchiveJob, errorMessage: string): ArchiveJob;
  failWithReadFailure(
    claim: RunningArchiveJob,
    evidence: ArchiveReadFailureEvidence,
  ): ArchiveJob;
  abort(claim: RunningArchiveJob, errorMessage: string): ArchiveJob;
}

export interface ArchiveSourceReview {
  inspectionId: string;
  previousRequestId: string | null;
}

export interface ArchiveRequestReview {
  status: "pending" | "running" | "needs_attention";
  attemptId: string | null;
}

export interface ArchiveIntakeSource {
  inspectionId: DiscInspectionId | null;
  requestId: ArchiveRequestId | null;
  requestStatus: ArchiveRequestStatus | null;
  blockingReason: { code: string; message: string } | null;
}

export interface DiscInspectionAccess {
  beginOrResume(input: {
    opticalDriveId: OpticalDriveId;
    mediaGeneration: string;
    mediaCapacityBytes: number | null;
  }): DiscInspectionStart;
  recordSettlingObservation(
    claim: DiscInspectionClaim,
    input: {
      mediaGeneration: string;
      mediaCapacityBytes: number | null;
    },
  ): ClaimedDiscInspectionStart;
  renew(claim: DiscInspectionClaim): DiscInspection;
  record(claim: DiscInspectionClaim, event: DiscInspectionEvent): DiscInspection;
  requestRetry(id: DiscInspectionId): DiscInspection;
  requestRetryWithReplay(input: {
    mutationKey: string;
    id: DiscInspectionId;
    review?: { attemptId: string };
  }): Pick<DiscInspection, "id" | "status" | "phase">;
  clearCurrent(input: {
    opticalDriveId: OpticalDriveId;
    mediaGeneration?: string;
    reasonCode?: DiscInspectionReasonCode;
    discardUnprovenInspectionId?: DiscInspectionId;
  }): DiscInspection | null;
  list(options?: {
    currentOnly?: boolean;
    ids?: readonly DiscInspectionId[];
    opticalDriveId?: OpticalDriveId;
    detectedDiscId?: DetectedDiscId;
    limit?: number;
  }): DiscInspection[];
  listAttempts(id: DiscInspectionId): DiscInspectionAttempt[];
  findAttempt(id: DiscInspectionId, attempt: DiscInspectionAttemptId | number): DiscInspectionAttempt | undefined;
  pageAttempts(id: DiscInspectionId, options: {
    after: number;
    through: number;
    order: "newest" | "oldest";
    limit: number;
  }): DiscInspectionAttempt[];
  readScan(id: DiscInspectionId): unknown;
  readScanFormat(id: DiscInspectionId): "title-map" | "legacy-counts" | null;
}

export interface ArchiveRequestAccess {
  reviewIntakeSource(id: DetectedDiscId): ArchiveIntakeSource;
  findSavedArchiveId(request: ArchiveRequest, attempt: ArchiveJob | null): OriginalDiscArchiveId | null;
  find(id: ArchiveRequestId): ArchiveRequest | null;
  findRelevantForDetectedDisc(id: DetectedDiscId, options?: { includeArchivedDiscContinuation?: boolean }): ArchiveRequest | null;
  listForDetectedDisc(id: DetectedDiscId): ArchiveRequest[];
  listForRearchiveSources(
    ids: readonly OriginalDiscArchiveId[],
  ): ArchiveRequest[];
  create(input: {
    detectedDiscId: DetectedDiscId;
    evidenceFormat?: DvdArchiveEvidenceFormat;
    priority?: number;
  }): ArchiveRequest;
  admitAutomatically(input: {
    inspectionId: DiscInspectionId;
    mediaGeneration: string;
  }): void;
  submit(input: {
    mutationKey: string;
    detectedDiscId: DetectedDiscId;
    evidenceFormat?: DvdArchiveEvidenceFormat;
    review?: ArchiveSourceReview;
  }): ArchiveRequest;
  submitRearchive(input: {
    mutationKey: string;
    sourceArchiveId: OriginalDiscArchiveId;
  }): ArchiveRequest;
  cancel(id: ArchiveRequestId): ArchiveRequest;
  retry(id: ArchiveRequestId): ArchiveRequest;
  cancelWithReplay(input: {
    mutationKey: string;
    id: ArchiveRequestId;
    review?: ArchiveRequestReview;
  }): Pick<ArchiveRequest, "id" | "status">;
  retryWithReplay(input: {
    mutationKey: string;
    id: ArchiveRequestId;
    review?: ArchiveRequestReview;
  }): Pick<ArchiveRequest, "id" | "status">;
  list(
    statuses?: ArchiveRequestStatus[],
    options?: ChronologicalListOptions,
  ): ArchiveRequest[];
  listRelevantForDetectedDiscs(
    detectedDiscIds: readonly DetectedDiscId[],
  ): ArchiveRequest[];
  hasPendingRequestForDetectedDiscFingerprint(
    detectedDiscId: DetectedDiscId,
  ): boolean;
  waitingStatus(id: ArchiveRequestId, driveScope?: ReadonlySet<OpticalDriveId>): ArchiveRequestWaitingStatus | null;
}

export interface ArchivingSettings {
  automaticallyArchiveInsertedDvds: boolean;
}

export interface ArtworkLanguageSetting {
  schemaVersion: 1;
  language: string;
  revision: number;
}

export interface OpticalDriveOrder {
  revision: number;
  membershipToken: string;
  driveIds: string[];
}

export interface SaveOpticalDriveOrderInput {
  mutationKey: string;
  expectedRevision: number;
  membershipToken: string;
  driveIds: string[];
}

export interface RegisteredOpticalDrive extends OpticalDrive {
  registrationNumber: number;
}

export type DiscIdentificationSubject = { kind: "movie" | "tv_show" } & (
  | { source: "catalog"; id: MediaItemId }
  | { source: "tmdb"; id: number }
);

export type DiscIdentificationIdentity = (
  | { kind: "movie"; title: string; seasonNumber: null }
  | { kind: "tv_show"; title: string; seasonNumber: number | null }
) & { subject?: DiscIdentificationSubject };

export interface DiscIdentificationCandidateInput {
  discRecordId: DiscRecordId;
  expectedDecisionRevision: number;
  queryId: string;
  subject: DiscIdentificationSubject;
  title: string;
}

export type ArtworkImageContentType = "image/jpeg" | "image/png" | "image/webp";

export type ArtworkVersionInput = TmdbIdentity & {
  provider: "tmdb";
  kind: "poster" | "logo";
  seasonNumber?: number | null;
  providerAssetId: string;
  rendition: string;
  language: string | null;
  contentType: ArtworkImageContentType;
  width: number;
  height: number;
};

export type ArtworkVersion = ArtworkVersionInput & { versionId: string; digest: string };

export type ArtworkDefaultSlot = TmdbIdentity & Pick<ArtworkVersionInput, "kind" | "seasonNumber">;
export type ArtworkDefaultDiscoverySlot = ArtworkDefaultSlot & { preferredLanguage: string };
export type ArtworkDiscoveryResult = "available" | "retained" | "no_asset" | "no_matching_language" | "unsuitable" | "withdrawn";
export type ArtworkWidthRange = { minimumWidth: number; maximumWidth: number };

export interface ArtworkCacheAccess {
  findPreview(subject: TmdbIdentity): { checkedAt: number; version: ArtworkVersion | null } | null;
  findDefault(slot: ArtworkDefaultDiscoverySlot, width: number): (ArtworkWidthRange & {
    checkedAt: number; result: ArtworkDiscoveryResult; version: ArtworkVersion | null;
  }) | null;
  findDefaultFallbacks(slot: ArtworkDefaultDiscoverySlot, width: number, languageScope?: "preferred" | "other" | "all"): ArtworkVersion[];
  findVersion(versionId: string): ArtworkVersion | null;
  findPosterVersions(subject: TmdbIdentity, seasonNumber: number | null): ArtworkVersion[];
  isWithdrawn(providerAssetId: string): boolean;
  /** Checks for a regular cache file. Serving still verifies the digest and permission. */
  hasLocalFile(versionId: string): Promise<boolean>;
  hasFile(versionId: string): Promise<boolean>;
  readFile(versionId: string): Promise<{ bytes: Buffer; contentType: ArtworkImageContentType } | null>;
  recordPreviewDiscovery(subject: TmdbIdentity, checkedAt: number, versionId: string | null): void;
  recordDefaultDiscovery(
    slot: ArtworkDefaultDiscoverySlot,
    discovery: ArtworkWidthRange & { checkedAt: number; result: ArtworkDiscoveryResult; versionId: string | null },
  ): void;
  publishVersion(input: ArtworkVersionInput, bytes: Uint8Array): Promise<ArtworkVersion>;
  restoreVersion(version: ArtworkVersion, bytes: Uint8Array): Promise<"restored" | "different_bytes" | "unavailable">;
}

export type ArtworkChoice = { kind: "default" } | { kind: "generic" } | { kind: "poster"; versionId: string };

export type ArtworkPreference = {
  schemaVersion: 1;
  discRecordId: DiscRecordId;
  subjectRevision: number;
  artworkRevision: number;
  choice: ArtworkChoice;
  choiceProvenance: { kind: "operator"; decidedAt: string } | null;
};

export type DiscArtworkReview = {
  preference: ArtworkPreference;
  identified: boolean;
  subject: TmdbIdentity | null;
  seasonNumber: number | null;
};

export interface DiscArtworkAccess {
  read(id: DiscRecordId): DiscArtworkReview;
  save(input: {
    discRecordId: DiscRecordId;
    mutationKey: string;
    expectedSubjectRevision: number;
    expectedArtworkRevision: number;
    choice: ArtworkChoice;
  }, permitted: boolean): ArtworkPreference;
}

export interface DiscIdentificationDecision {
  discRecordId: DiscRecordId;
  identity: DiscIdentificationIdentity | null;
  /** A read can omit empty context, and older receipts predate Release context. */
  releaseId?: ReleaseId | null;
  subjectRevision: number;
  decisionRevision: number;
  provenance:
    | { kind: "operator"; decidedAt: string }
    | { kind: "automatic"; decidedAt: string; evidence: DiscIdentificationMatchEvidence }
    | null;
}

export interface DiscIdentificationAccess {
  find(id: DiscRecordId): DiscIdentificationDecision | null;
  listReleaseMemberships(id: DiscRecordId): DiscReleaseMembership[];
  findLookup(id: DiscRecordId): DiscIdentificationLookup | null;
  findCatalogSeason(showId: MediaItemId, seasonNumber: number): MediaItemId | null;
  findObservation(id: DiscRecordId, inspectionId?: DiscInspectionId): {
    volumeLabel: string | null;
    detectedVolumeLabel: string | null;
  } | null;
  findArchiveAttempt(id: DiscRecordId): { job: ArchiveJob; requestStatus: ArchiveRequestStatus } | null;
  signCandidate(input: DiscIdentificationCandidateInput): string;
  signPreview(discRecordId: DiscRecordId, queryId: string, subject: TmdbIdentity): string;
  save(input: {
    discRecordId: DiscRecordId;
    mutationKey: string;
    expectedDecisionRevision: number;
    identity: DiscIdentificationIdentity | null | undefined;
    releaseId?: ReleaseId | null;
    candidateReview?: { queryId: string; token: string };
  }): DiscIdentificationDecision;
}

export interface OpticalDriveOrderAccess {
  read(): OpticalDriveOrder & { registrations: RegisteredOpticalDrive[] };
  save(input: SaveOpticalDriveOrderInput): OpticalDriveOrder;
}

export interface ArchiveRequestWaitingStatus {
  code:
    | "dvd_recovery_evidence_admission_closed"
    | "matching_disc_required"
    | "matching_inspection_incomplete"
    | "source_continuity_unavailable"
    | "ready_for_archive_worker";
}

export interface EncodeJobAccess {
  find(id: EncodeJobId): EncodeJob | null;
  listForDiscSelection(id: DiscSelectionId): EncodeJob[];
  /** Bounded current-catalog lookup, including historical selections. This
   * discovers output candidates; it does not prove immutable source identity. */
  listForOriginalDiscArchive(id: OriginalDiscArchiveId, options: { limit: number }): EncodeJob[];
  listActiveForDiscSelections(options: {
    discSelectionIds: readonly DiscSelectionId[];
    limit: number;
  }): EncodeJob[];
  listDvdTitleDamageAcceptanceWithdrawalWork(options: {
    discSelectionIds: readonly DiscSelectionId[];
  }): EncodeJob[];
  listActiveWorkForArchive(id: OriginalDiscArchiveId): Pick<EncodeJob, "id" | "status" | "createdAt">[];
  listActiveForOriginalDiscArchives(options: {
    originalDiscArchiveIds: readonly OriginalDiscArchiveId[];
    limit: number;
  }): EncodeJob[];
  hasReservedOutputPathConflict(job: Pick<EncodeJob, "id" | "outputPath">): boolean;
  hasReservedOutputPath(outputPath: string): boolean;
  findReservedOutputPathOwner(outputPath: string): EncodeJob | null;
  readOutputFileConflicts(outputPath: string): { cleanupEncodeJobId: EncodeJobId | null; retainedOutputId: RetainedEncodeOutputId | null };
  resolveQueueLogicalJobs(options: {
    discSelectionIds: readonly DiscSelectionId[];
    encodingProfileId: EncodingProfileId;
  }): EncodeQueueLogicalJobResolution[];
  listQueueDiscSelections(options: {
    bindings?: readonly Pick<import("./archive-playback.js").EncodeQueueCandidate, "bindingId" | "discSelectionId" | "sourceDescription">[];
    historyGroup: EncodeQueueHistoryGroup;
    encodingProfileId?: EncodingProfileId;
    query?: string;
    limit: number;
    offset?: number;
  }): EncodeQueueDiscSelectionPage;
  /** Replay before preparing external source evidence. Mutations recheck replay atomically. */
  replayEnqueue(input: EncodeJobEnqueueReplayInput): EncodeJob | null;
  replayRequeue(id: EncodeJobId, options: EncodeJobRequeueOptions): EncodeJob | null;
  enqueue(input: EncodeJobEnqueueInput, assertSourceDecision?: () => void): EncodeJob;
  requestCancellation(id: EncodeJobId, mutationKey?: string): EncodeJob;
  listSourceClaimCandidates(options: { limit: number; offset: number }): EncodeJob[];
  claimNext(workerId: string, options?: EncodeJobClaimOptions): RunningEncodeJob | null;
  findClaimSnapshot(id: EncodeJobClaimToken): EncodeClaimSnapshot | null;
  retainValidationFailedOutput(claim: RunningEncodeJob,
    input: import("./encode-output-validation.js").ValidationFailedEncodeOutputInput,
    options?: EncodeJobFailureOptions): EncodeJob;
  hasValidationFailedOutputPath(path: string): boolean;
  findValidationFailedOutput(id: ValidationFailedEncodeOutputId): import("./encode-output-validation.js").ValidationFailedEncodeOutput | null;
  listValidationFailedOutputSummaries(id: EncodeJobId, page: { limit: number; offset?: number }): import("./encode-output-validation.js").ValidationFailedEncodeOutputSummary[];
  listValidationFailedOutputs(id: EncodeJobId, page: { limit: number; offset?: number }): import("./encode-output-validation.js").ValidationFailedEncodeOutput[];
  recordOutputValidation(claim: RunningEncodeJob, identity: EncodeOutputFilesystemIdentity,
    evidence: import("./encode-output-validation.js").EncodeOutputValidationEvidence | null): import("./encode-output-validation.js").EncodeOutputValidationRecord;
  findOutputValidation(jobId: EncodeJobId, identity: EncodeOutputFilesystemIdentity, validatedAt: Date): import("./encode-output-validation.js").EncodeOutputValidationRecord | null;
  listClaimSnapshots(id: EncodeJobId, options?: { limit: number; offset: number }): EncodeClaimSnapshot[];
  renewClaim(claim: RunningEncodeJob): ClaimedEncodeJob;
  completeCancellation(claim: RunningEncodeJob): EncodeJob;
  completeCancellationWithReports(
    claim: RunningEncodeJob,
    cleanup: EncodeJobPartialCleanup | null,
    reports: readonly EncodeJobFailureReportInput[],
  ): EncodeJob;
  beginPublicationMutation(
    claim: RunningEncodeJob,
    cleanup: EncodeJobPartialCleanup,
    retainedOutputPath?: string,
  ): EncodeJobPartialCleanup;
  listPublicationMutations(): EncodeJobPartialCleanup[];
  listExpiredPublicationMutations(): EncodeJobPartialCleanup[];
  completePublishedMutation(
    cleanup: EncodeJobPartialCleanup,
    publicationMatches: () => boolean,
    provenance?: EncodeJobPublicationProvenance,
  ): EncodeJob;
  recoverExpiredPublicationMutation(
    cleanup: EncodeJobPartialCleanup,
    recoveryFailureReport?: EncodeJobFailureReportInput,
  ): EncodeJob;
  recordExpiredPublicationRecoveryFailure(
    cleanup: EncodeJobPartialCleanup,
    report: EncodeJobFailureReportInput,
  ): void;
  listExpiredCancellationClaims(): ClaimedEncodeJob[];
  completeExpiredCancellation(
    claim: ClaimedEncodeJob,
    processInactive: () => void,
  ): EncodeJob;
  recoverExpiredClaims(): EncodeJob[];
  recordReplacementOutputIdentity(
    claim: RunningEncodeJob,
    identity: EncodeOutputFilesystemIdentity,
  ): RunningEncodeJob;
  registerPartialCleanup(
    claim: RunningEncodeJob,
    options?: EncodeJobPartialCleanupOptions,
  ): EncodeJobPartialCleanup;
  revokePublication(
    claim: RunningEncodeJob,
    cleanup: EncodeJobPartialCleanup,
  ): EncodeJobPartialCleanup;
  listPendingPartialCleanups(): EncodeJobPartialCleanup[];
  claimPartialCleanup(
    cleanup: EncodeJobPartialCleanup,
  ): EncodeJobPartialCleanup;
  renewPartialCleanup(
    cleanup: EncodeJobPartialCleanup,
  ): EncodeJobPartialCleanup;
  withPartialCleanupMutationFence(
    cleanup: EncodeJobPartialCleanup,
    mutation: () => void,
  ): EncodeJobPartialCleanup;
  renewPublishedPartial(
    cleanup: EncodeJobPartialCleanup,
    publicationMatches: () => boolean,
  ): EncodeJobPartialCleanup;
  completePublishedPartial(
    cleanup: EncodeJobPartialCleanup,
    publicationMatches: () => boolean,
    provenance?: EncodeJobPublicationProvenance,
  ): { cleanup: EncodeJobPartialCleanup; job: EncodeJob };
  completePublishedClaim(
    claim: RunningEncodeJob,
    cleanup: EncodeJobPartialCleanup,
    publicationMatches: () => boolean,
    provenance?: EncodeJobPublicationProvenance,
  ): EncodeJob;
  completePartialCleanup(cleanup: EncodeJobPartialCleanup): EncodeJob;
  list(
    statuses?: EncodeJobStatus[],
    options?: ChronologicalListOptions,
  ): EncodeJob[];
  listDiscSelectionCorrectionEncodeJobLinks(options: {
    originalDiscArchiveId: OriginalDiscArchiveId;
    limit: number;
    offset?: number;
  }): DiscSelectionCorrectionEncodeJobLink[];
  listDiscSelectionCorrectionRetainedOutputSummaries(options: {
    originalDiscArchiveId: OriginalDiscArchiveId;
    limit: number;
    offset?: number;
  }): DiscSelectionCorrectionRetainedOutputSummary[];
  listCorrectionLinks(ids: readonly EncodeJobId[]): EncodeJobCorrectionLink[];
  findRetainedOutput(id: RetainedEncodeOutputId): RetainedEncodeOutput | null;
  listRetainedOutputs(ids: readonly EncodeJobId[]): RetainedEncodeOutput[];
  listRetainedOutputSummaries(
    ids: readonly EncodeJobId[],
    options?: { limit: number },
  ): RetainedEncodeOutputSummary[];
  listRetainedOutputSummaryPageBySource(
    ids: readonly EncodeJobId[],
    options: { limit: number },
  ): RetainedEncodeOutputSummaryPage;
  listRetainedOutputHistoryPage(
    sourceEncodeJobId: EncodeJobId,
    options: { limit: number; offset?: number },
  ): RetainedEncodeOutputHistoryPage;
  updateProgress(
    claim: RunningEncodeJob,
    progress: number | EncodeJobProgress,
  ): EncodeJob;
  complete(claim: RunningEncodeJob): EncodeJob;
  fail(
    claim: RunningEncodeJob,
    errorMessage: string,
    options?: EncodeJobFailureOptions,
  ): EncodeJob;
  failWithReport(
    claim: RunningEncodeJob,
    report: EncodeJobFailureReportInput,
    options?: EncodeJobFailureOptions,
  ): EncodeJob;
  failWithReports(
    claim: RunningEncodeJob,
    errorMessage: string,
    reports: readonly EncodeJobFailureReportInput[],
    options?: EncodeJobFailureOptions,
  ): EncodeJob;
  recordFailureReport(
    claim: RunningEncodeJob,
    report: EncodeJobFailureReportInput,
  ): void;
  recordCleanupFailureReport(
    cleanup: EncodeJobPartialCleanup,
    report: EncodeJobFailureReportInput,
  ): void;
  listFailureReports(ids: readonly EncodeJobId[]): EncodeJobFailureReport[];
  requeue(id: EncodeJobId, options?: EncodeJobRequeueOptions): EncodeJob;
}

export interface FilesystemVerificationAccess {
  submit(input: { mutationKey: string } & FilesystemVerificationTargetReference):
    FilesystemVerificationRun;
  find(id: FilesystemVerificationRunId): FilesystemVerificationRun | null;
  list(options: { limit: number }): FilesystemVerificationRun[];
  listActive(): FilesystemVerificationRun[];
  claimNext(): FilesystemVerificationRun | null;
  recoverExpiredClaims(): number;
  renewClaim(claim: FilesystemVerificationRun): boolean;
  execute(
    claim: FilesystemVerificationRun,
    options?: { assertStable?(): void },
  ): Promise<FilesystemVerificationRun>;
  fail(claim: FilesystemVerificationRun): FilesystemVerificationRun | null;
  listOriginalDiscArchives(options: {
    limit: number;
    offset?: number;
  }): OriginalDiscArchive[];
  listEncodeJobOutputs(options: { limit: number; offset?: number }): EncodeJob[];
}

export interface ArchiveAuditAccess {
  submit(input: { mutationKey: string; bounds: ArchiveAuditBounds }): ArchiveAuditRunSummary;
  find(id: ArchiveAuditRunId): ArchiveAuditRun | null;
  list(options: { limit: number }): ArchiveAuditRunSummary[];
  listActive(): ArchiveAuditRunSummary[];
  claimNext(): ArchiveAuditRunSummary | null;
  recoverExpiredClaims(): number;
  renewClaim(claim: ArchiveAuditRunSummary): boolean;
  beginAudit(
    claim: ArchiveAuditRunSummary,
    input: { recordCount: number; truncated: boolean },
  ): ArchiveAuditRunSummary;
  recordFinding(
    claim: ArchiveAuditRunSummary,
    input: { index: number; finding: ArchiveAuditFinding },
  ): void;
  complete(
    claim: ArchiveAuditRunSummary,
    input: { findings: readonly ArchiveAuditFinding[]; resultStatus: "complete" },
  ): ArchiveAuditRun;
  completeIncomplete(
    claim: ArchiveAuditRunSummary,
    input: {
      findings: readonly ArchiveAuditFinding[];
      reason: ArchiveAuditIncompleteReason;
    },
  ): ArchiveAuditRun;
  fail(claim: ArchiveAuditRunSummary): ArchiveAuditRun | null;
}

export interface WorkerIncidentAccess {
  find(id: WorkerIncidentId): WorkerIncident | null;
  record(input: RecordWorkerIncidentInput): WorkerIncident;
  resolve(input: WorkerIncidentIdentity): WorkerIncident[];
  list(options: {
    workerKind: WorkerKind;
    resolvedLimit: number;
  }): WorkerIncident[];
}

export interface DvdRecoveryStorageAccess {
  readCurrent(): DvdRecoveryStoragePreflight | null;
  record(
    input: DvdRecoveryStoragePreflightInput,
  ): DvdRecoveryStoragePreflight;
}

export interface DvdDiscVerificationAccess {
  replaySubmission(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
    discInspectionId: DiscInspectionId;
    checkpointRevision: number;
    checkpointDigest: string;
  }): DvdDiscVerification | null;
  submit(input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
    discInspectionId: DiscInspectionId;
    checkpointRevision: number;
    checkpointDigest: string;
  }): DvdDiscVerification;
  find(id: DvdDiscVerificationId): DvdDiscVerification | null;
  findLatestForRecovery(id: ArchiveRecoveryId): DvdDiscVerification | null;
  listForRecoveryAttempt(
    id: ArchiveRecoveryId,
    attemptId: ArchiveRecoveryAttemptId,
  ): DvdDiscVerification[];
  claimNext(workerExecutionId: string): DvdDiscVerification | null;
  renewClaim(claim: DvdDiscVerification): boolean;
  admitSourceRead(
    claim: DvdDiscVerification,
    identity: OpticalDeviceIdentity,
  ): boolean;
  appendFinding(
    claim: DvdDiscVerification,
    finding: DvdDiscVerificationSampleFinding,
  ): DvdDiscVerification;
  recoverExpiredClaims(): number;
  complete(
    claim: DvdDiscVerification,
    result: {
      findings: readonly DvdDiscVerificationSampleFinding[];
      budgetExhausted: boolean;
      interrupted: boolean;
      insertionChanged: boolean;
      checkpointChanged: boolean;
    },
  ): DvdDiscVerification;
  fail(claim: DvdDiscVerification): DvdDiscVerification | null;
}

export interface DvdDiscConfirmationAccess {
  replaySubmission(input: RecordDvdDiscConfirmationInput):
    DvdDiscConfirmation | null;
  record(input: RecordDvdDiscConfirmationInput): DvdDiscConfirmation;
  find(id: DvdDiscConfirmationId): DvdDiscConfirmation | null;
  findLatestForRecovery(id: ArchiveRecoveryId): DvdDiscConfirmation | null;
  listForRecovery(id: ArchiveRecoveryId): DvdDiscConfirmation[];
  listProvenanceForRecovery(id: ArchiveRecoveryId):
    DvdDiscConfirmationProvenancePage;
  expire(
    id: DvdDiscConfirmationId,
    reason: DvdDiscConfirmationExpiryReason,
  ): boolean;
  expireForWorkerExecution(
    workerExecutionId: string,
    confirmationId?: DvdDiscConfirmationId,
  ): number;
}

export interface DvdDiscConfirmationProvenance {
  confirmation: DvdDiscConfirmation;
  recoveredSectorCount: number;
  failedReadCount: number;
  firstRecoveredLba: number | null;
  lastRecoveredLba: number | null;
  recoveredRanges: readonly {
    startLba: number;
    sectorCount: number;
  }[];
  recoveredRangesTruncated: boolean;
}

export interface DvdDiscConfirmationProvenancePage {
  items: DvdDiscConfirmationProvenance[];
  imageUsesConfirmedSource: boolean;
  truncated: boolean;
}

export interface RecordDvdDiscConfirmationInput {
  mutationKey: string;
  archiveRecoveryId: ArchiveRecoveryId;
  originalDiscArchiveId: OriginalDiscArchiveId;
  archiveRecoveryAttemptId: ArchiveRecoveryAttemptId;
  discInspectionId: DiscInspectionId;
  detectedDiscId: DetectedDiscId;
  mediaGeneration: string;
  verificationId: DvdDiscVerificationId;
  verificationWorkerExecutionId: string;
  verificationOutcome: Exclude<DvdDiscVerificationOutcome, "match">;
  verificationResultDigest: string;
  checkpointRevision: number;
  checkpointDigest: string;
  acknowledgeMixedSource: true;
}

export type SnapshotCatalogAccess = Pick<
  CatalogAccess,
  | "listOpticalDrives"
  | "listOpticalDriveEmptyObservations"
  | "listDetectedDiscVolumeLabels"
  | "findLastDiscIntakeOutcomes"
  | "findOriginalDiscArchiveIdForDetectedDisc"
  | "listDetectedDiscs"
  | "listOriginalDiscArchives"
  | "findDvdArchiveEvidenceHeader"
  | "findDvdArchiveEvidenceHeaders"
  | "readDvdTitleIdentityReviewSet"
  | "readDvdCatalogReviewWorkflowEvidence"
  | "listCatalogReviewEvidenceChoices"
  | "inspectDvdTitleDamageDecision"
  | "findArchiveRecovery"
  | "findArchiveRecoveryById"
  | "listDiscIntakeRecoveryCandidates"
  | "hasDvdSourceContinuityRisk"
  | "readDvdArchiveRecoveryRangeEvidence"
  | "listArchiveRecoveries"
  | "findDvdSourceSampleManifest"
  | "listCatalogReviewArchives"
  | "findArchiveDiscRecordIds"
  | "readArchiveReviewHistory"
  | "countArchiveReviewHistory"
  | "findArchiveReviewStructuralAssessment"
  | "findArchiveReviewTitleDamageAssessment"
  | "readArchiveReviewRecordedRanges"
  | "findArchiveReviewDecision"
  | "readArchiveReviewQueueRevision"
  | "listMediaItems"
  | "listMediaItemMaintenance"
  | "previewMediaItemUpdate"
  | "inspectMediaItemImpact"
  | "findMediaItemByTmdbIdentity"
  | "findTmdbIdentityByMediaItemId"
  | "searchMediaItems"
  | "listDiscSelections"
  | "readRearchiveMappingProposal"
  | "previewRearchiveMappingProposal"
  | "planRearchiveAcceptance"
  | "listRearchiveEncodeReplacementPlans"
  | "getCatalogReviewCoverage"
  | "getCatalogReviewActionAvailability"
  | "legacyArchiveReviewChoiceBlocker"
  | "listDiscSelectionSupersessions"
  | "listCorrectedEncodeReplacementPlans"
  | "listDiscSelectionActionAvailability"
>;

export interface ConsistentReadAccess {
  readonly dvdRecoveryHandoffs: Pick<DvdRecoveryHandoffAccess, "find">;
  readonly savedDvdRescue: Pick<DataAccess["savedDvdRescue"],
    "read" | "present" | "playbackLayout" | "readCurrentDecisions" | "withdrawalWork" | "withdrawnAcceptanceIds">;
  readonly archiveReviewCompletion: Pick<DataAccess["archiveReviewCompletion"], "read">;
  readonly legacyCatalogHistory: ReturnType<typeof import("./internal/legacy-catalog-history.js").createLegacyCatalogHistory>;
  readonly archivePlayback: import("./archive-playback.js").ArchivePlaybackReadAccess;
  readonly archiveReviewRearchive: Pick<import("./internal/archive-review-rearchive-store.js").ArchiveReviewRearchiveAccess, "read">;
  readonly seasonWorkspace: import("./internal/season-workspace-read.js").SeasonWorkspaceReadAccess;
  readonly opticalDriveOrder: Pick<OpticalDriveOrderAccess, "read">;
  readonly discCatalog: DiscCatalogReadAccess;
  readonly discIdentification: Pick<DiscIdentificationAccess,
    "find" | "listReleaseMemberships" | "findLookup" | "findCatalogSeason" | "findObservation" | "findArchiveAttempt">;
  readonly browserRenditions: Pick<import("./browser-rendition.js").BrowserRenditionAccess, "active">;
  readonly damagePreviews: Pick<import("./damage-preview.js").DamagePreviewAccess, "find" | "list" | "history">;
  readonly dvdTitleDamageAssessments: Pick<
    DvdTitleDamageAssessmentAccess,
    "inspect"
  >;
  readonly dvdStructuralAssessments: Pick<
    DvdStructuralAssessmentAccess,
    "inspect"
  >;
  readonly dvdRecoveryStorage: Pick<
    DvdRecoveryStorageAccess,
    "readCurrent"
  >;
  readonly dvdRecoveryReconciliations: Pick<
    DvdRecoveryReconciliationAccess,
    "find" | "findLatestForRecovery" | "list" | "listActive"
  >;
  readonly dvdDiscVerifications: Pick<DvdDiscVerificationAccess, "findLatestForRecovery">;
  readonly catalog: SnapshotCatalogAccess;
  readonly encodingProfiles: Pick<EncodingProfileAccess, "list">;
  readonly discInspections: Pick<DiscInspectionAccess, "list" | "listAttempts" | "findAttempt" | "pageAttempts" | "readScan" | "readScanFormat">;
  readonly archiveRequests: Pick<
    ArchiveRequestAccess,
    | "find"
    | "findRelevantForDetectedDisc"
    | "reviewIntakeSource"
    | "findSavedArchiveId"
    | "list"
    | "listForDetectedDisc"
    | "listForRearchiveSources"
    | "listRelevantForDetectedDiscs"
    | "waitingStatus"
  >;
  readonly archiveJobs: Pick<
    ArchiveJobAccess,
    "find" | "list" | "listForInspection" | "listForArchive" | "listLatestForRequests"
    | "findFirstCompletedForArchive" | "pageForRequest"
  >;
  readonly encodeJobs: Pick<
    EncodeJobAccess,
    | "listClaimSnapshots"
    | "listValidationFailedOutputSummaries"
    | "find"
    | "list"
    | "listForDiscSelection"
    | "listForOriginalDiscArchive"
    | "listActiveForDiscSelections"
    | "listDvdTitleDamageAcceptanceWithdrawalWork"
    | "listActiveWorkForArchive"
    | "listActiveForOriginalDiscArchives"
    | "hasReservedOutputPathConflict"
    | "hasReservedOutputPath"
    | "resolveQueueLogicalJobs"
    | "listQueueDiscSelections"
    | "listDiscSelectionCorrectionEncodeJobLinks"
    | "listDiscSelectionCorrectionRetainedOutputSummaries"
    | "listCorrectionLinks"
    | "listFailureReports"
    | "listRetainedOutputSummaries"
    | "listRetainedOutputSummaryPageBySource"
    | "listRetainedOutputHistoryPage"
  >;
  readonly workerIncidents: Pick<WorkerIncidentAccess, "find" | "list">;
  readonly filesystemVerification: Pick<FilesystemVerificationAccess, "find" | "list" | "listActive">;
  readonly archiveAudits: Pick<ArchiveAuditAccess, "find" | "list" | "listActive">;
}

export interface EncodeOutputInspectionReadAccess
  extends Omit<ConsistentReadAccess, "encodeJobs"> {
  readonly encodeJobs: ConsistentReadAccess["encodeJobs"] &
    Pick<EncodeJobAccess, "findRetainedOutput" | "findOutputValidation" | "findValidationFailedOutput" | "findReservedOutputPathOwner" | "readOutputFileConflicts">;
}

export interface DvdCheckpointReadHandle {
  descriptor: number;
  signal: AbortSignal;
  assertOwned(): void;
}

export interface DvdCheckpointReadOwnership {
  withConsistentRead<Result>(request: {
    archiveId: string;
    imagePath: string | null;
    originalsLibraryPath: string;
    signal: AbortSignal;
    passive?: boolean;
    task(handle: DvdCheckpointReadHandle): Promise<Result>;
    commit?: (prepared: Result, handle: DvdCheckpointReadHandle) => Result;
  }): Promise<Result>;
}

export interface DvdCheckpointReadOptions {
  signal?: AbortSignal;
  passive?: boolean;
}

export interface DataAccess {
  readonly savedDvdRescue: ReturnType<typeof import("./internal/saved-dvd-rescue-store.js").createSavedDvdRescueStore>;
  readonly archiveReviewCompletion: ReturnType<typeof import("./internal/archive-review-completion-store.js").createArchiveReviewCompletionStore>;
  readonly encodeOutputKeeps: import("./encode-output-keep.js").EncodeOutputKeepAccess;
  readonly browserRenditions: import("./browser-rendition.js").BrowserRenditionAccess;
  readonly encodeOutputInspectionReceipts: import("./encode-output-inspection-receipt.js").EncodeOutputInspectionReceiptAccess;
  /** Prepare under image ownership; mutate only in the synchronous commit after
   * the final ownership and checkpoint checks have succeeded. */
  withDvdCheckpoint<Result>(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    task: (checkpoint: import("./dvd-archive-checkpoint.js").CommittedDvdCheckpointEvidence, handle: DvdCheckpointReadHandle) => Promise<Result>,
    commit?: (checkpoint: import("./dvd-archive-checkpoint.js").CommittedDvdCheckpointEvidence, prepared: Result) => Result,
    options?: DvdCheckpointReadOptions,
  ): Promise<Result | null>;
  readonly damagePreviews: import("./damage-preview.js").DamagePreviewAccess;
  withDvdCurrentCheckpoint<Result>(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    task: (input: {
      checkpoint: import("./dvd-archive-checkpoint.js").CommittedDvdCurrentCheckpoint;
      assertOwned(): void;
    }) => Promise<Result>,
  ): Promise<Result | null>;
  withDvdInitialCheckpoint<Result>(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    task: (input: {
      evidence: import("./dvd-archive-checkpoint.js").CommittedDvdInitialEvidence;
      assertOwned(): void;
    }) => Promise<Result>,
  ): Promise<Result | null>;
  readDvdInitialCheckpoint(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
  ): Promise<import("./dvd-archive-checkpoint.js").CommittedDvdInitialEvidence | null>;
  readDvdCheckpoint(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    options?: DvdCheckpointReadOptions,
  ): Promise<import("./dvd-archive-checkpoint.js").CommittedDvdCheckpointEvidence | null>;
  readonly notifications: import("./notification-types.js").NotificationAccess;
  readonly dvdRecovery: DvdRecoveryAccess;
  assessDvdStructure(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    assess: (
      checkpoint: import("./dvd-archive-checkpoint.js").CommittedDvdCheckpointEvidence,
      handle: DvdCheckpointReadHandle,
      imagePath: string,
    ) => Promise<
      | {
        outcome: "completed";
        findings: readonly DvdStructuralFindingInput[];
      }
      | {
        outcome: "failed";
        reason: { code: string; message: string };
      }
    >,
  ): Promise<
    | {
      outcome: "completed";
      attempt: DvdStructuralCheckAttempt & { outcome: "completed" };
      assessment: DvdStructuralAssessmentRecord;
    }
    | {
      outcome: "failed";
      attempt: DvdStructuralCheckAttempt & { outcome: "failed" };
    }
    | null
  >;
  assessDvdTitleDamage(
    id: OriginalDiscArchiveId,
    ownership: DvdCheckpointReadOwnership,
    assess: (
      input: {
        checkpoint: DvdTitleIdentityReviewSet["checkpoint"];
        titleIdentity: DvdTitleIdentityReviewSet;
        structuralAssessmentIdentity: string;
      },
      handle: DvdCheckpointReadHandle,
    ) => Promise<readonly RecordDvdTitleDamageMappingInput[]>,
  ): Promise<DvdTitleDamageAssessmentRecord | null>;
  readonly dvdStructuralAssessments: DvdStructuralAssessmentAccess;
  readonly dvdTitleDamageAssessments: DvdTitleDamageAssessmentAccess;
  readonly dvdRecoveryStorage: DvdRecoveryStorageAccess;
  readonly dvdRecoveryHandoffs: DvdRecoveryHandoffAccess;
  readonly dvdRecoveryReconciliations: DvdRecoveryReconciliationAccess;
  readonly dvdDiscVerifications: DvdDiscVerificationAccess;
  readonly dvdDiscConfirmations: DvdDiscConfirmationAccess;
  readonly catalog: CatalogAccess;
  readonly encodingProfiles: EncodingProfileAccess;
  readonly discInspections: DiscInspectionAccess;
  readonly archiveRequests: ArchiveRequestAccess;
  readonly archivingSettings: {
    read(): ArchivingSettings;
    set(input: ArchivingSettings & { mutationKey: string }): ArchivingSettings;
  };
  readonly artworkLanguage: {
    read(): ArtworkLanguageSetting;
    save(input: { mutationKey: string; expectedRevision: number; language: string }): ArtworkLanguageSetting;
  };
  readonly opticalDriveOrder: OpticalDriveOrderAccess;
  readonly discCatalog: DiscCatalogAccess;
  readonly archivePlayback: import("./archive-playback.js").ArchivePlaybackAccess;
  readonly archiveReviewRearchive: import("./internal/archive-review-rearchive-store.js").ArchiveReviewRearchiveAccess;
  readonly legacyCatalogMigration: LegacyCatalogMigrationAccess;
  readonly discIdentification: DiscIdentificationAccess;
  readonly releases: ReleaseAccess;
  readonly artworkCache: ArtworkCacheAccess;
  readonly discArtwork: DiscArtworkAccess;
  readonly discIdentificationLookup: DiscIdentificationLookupAccess;
  readonly archiveJobs: ArchiveJobAccess;
  readonly archiveRecoveryWork: ArchiveRecoveryWorkAccess;
  readonly encodeJobs: EncodeJobAccess;
  readonly workerIncidents: WorkerIncidentAccess;
  readonly filesystemVerification: FilesystemVerificationAccess;
  readonly archiveAudits: ArchiveAuditAccess;
  readConsistentSnapshot<T>(read: (access: ConsistentReadAccess) => T): T;
  readEncodeOutputInspectionSnapshot<T>(
    read: (access: EncodeOutputInspectionReadAccess) => T,
  ): T;
  checkHealth(): ServiceHealth;
  close(): void;
}
