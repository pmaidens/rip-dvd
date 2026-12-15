import type { SavedDvdRescueAcceptance, SavedDvdRescueRecord, SavedDvdRescueSelection, SavedDvdRescueWithdrawal } from "../saved-dvd-rescue.js";
import type { ArchiveReviewRearchiveDecision, ArchiveReviewRearchivePlan } from "../archive-review-rearchive.js";
import type { ArchivePlaybackHistoryItem } from "../archive-playback.js";
import type { DiscCatalogProposal, DiscCatalogKind, DiscCatalogLayout, LegacyCatalogMigrationUnit, LegacyCatalogSelectionOutcome, TitleDisposition, TmdbRosterSnapshot } from "../disc-catalog.js";
import type { DiscIdentificationLookup, DiscIdentificationLookupReason, DiscIdentificationMatchEvidence } from "../disc-identification-lookup.js";
import type { EncodeClaimSource } from "../encode-claim-snapshot.js";
import type { EncodeOutputSourceSnapshot, EncodeOutputValidationEvidence } from "../encode-output-validation.js";
import type { ArchiveCopyExtent, ArtworkChoice, ArtworkDiscoveryResult, DiscIdentificationIdentity, EncodeSourceDecision } from "../types.js";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import {
  ARCHIVE_FAILURE_DETAIL_VERSIONS,
  ARCHIVE_JOB_STATUSES,
  ARCHIVE_READ_FAILURE_CATEGORIES,
  ARCHIVE_READ_FAILURE_STAGES,
  ARCHIVE_REQUEST_STATUSES,
  ARCHIVE_RUNNING_PROGRESS_PHASES,
  ARCHIVE_FORMATS,
  ARCHIVE_INTEGRITIES,
  ARCHIVE_RECOVERY_FAULT_CODES,
  ARCHIVE_RECOVERY_PASS_DIRECTIONS,
  ARCHIVE_RECOVERY_PAUSE_REASONS,
  ARCHIVE_RECOVERY_SPEED_MODES,
  ARCHIVE_RECOVERY_STATUSES,
  ARCHIVE_RECOVERY_WORK_STATUSES,
  CATALOG_REVIEW_OUTCOMES,
  DETECTED_DISC_STATUSES,
  DISC_INSPECTION_ATTEMPT_OUTCOMES,
  DISC_INSPECTION_PHASES,
  DISC_INSPECTION_REASON_CODES,
  DISC_INSPECTION_STATUSES,
  DISC_KINDS,
  DISC_SELECTION_KINDS,
  DVD_ARCHIVE_EVIDENCE_FORMATS,
  ENCODE_JOB_STATUSES,
  ENCODE_PROGRESS_PHASES,
  FILESYSTEM_VERIFICATION_STATUSES,
  MEDIA_DOMAINS,
  MEDIA_ITEM_KINDS,
  RETAINED_ENCODE_OUTPUT_STATES,
  TMDB_MEDIA_TYPES,
  WORKER_INCIDENT_PHASES,
  WORKER_INCIDENT_REASON_CODES,
  WORKER_INCIDENT_RETRYABILITIES,
  WORKER_KINDS,
} from "../domain-values.js";
import {
  ENCODE_JOB_FAILURE_CLEANUP_OPERATIONS,
  ENCODE_JOB_FAILURE_CONTEXTS,
  ENCODE_JOB_FAILURE_DIAGNOSTIC_MAX_LENGTH,
  ENCODE_JOB_FAILURE_INTERRUPTION_SOURCES,
  ENCODE_JOB_FAILURE_LEASE_SCOPES,
  ENCODE_JOB_FAILURE_PHASES,
  ENCODE_JOB_FAILURE_PUBLICATION_OPERATIONS,
  ENCODE_JOB_FAILURE_REASON_CODES,
  ENCODE_JOB_FAILURE_RECOVERY_OPERATIONS,
  ENCODE_JOB_FAILURE_REPORT_SCHEMA_VERSIONS,
  ENCODE_JOB_FAILURE_RETRYABILITIES,
  ENCODE_JOB_FAILURE_SIGNALS,
  ENCODE_JOB_FAILURE_VALIDATION_CHECKS,
} from "../encode-job-failure-report.js";
import {
  DVD_RECOVERY_STORAGE_PREFLIGHT_STATUSES,
  DVD_RECOVERY_STORAGE_REASON_CODES,
  type DvdRecoveryStoragePreflightFacts,
} from "../dvd-recovery-storage-preflight.js";
import {
  type DvdStructuralFindingInput,
  type DvdStructuralValidity,
} from "../dvd-structural-assessment.js";
import type {
  DvdTitleDamageSourceContinuityInput,
  PersistedDvdTitleDamageMappingInput,
} from "../dvd-title-damage-assessment.js";
import type {
  DvdDiscVerificationReasonCode,
  DvdDiscVerificationSampleFinding,
  DvdSourceSampleManifest,
} from "../dvd-disc-verification.js";
import type {
  ArchiveRequestId,
  ArchiveAuditRunId,
  ArchiveAuditClaimToken,
  ArchiveAuditRunStatus,
  ArchiveAuditProgressPhase,
  ArchiveAuditResultStatus,
  ArchiveAuditIncompleteReason,
  ArchiveJobId,
  ArchiveJobClaimToken,
  ArchiveRecoveryId,
  ArchiveRecoveryFaultCode,
  ArchiveRecoveryPassDirection,
  ArchiveRecoveryPassSummary,
  ArchiveRecoveryPauseReason,
  ArchiveRecoveryAttemptId,
  ArchiveRecoveryClaimToken,
  ArchiveRecoveryResumeOperationId,
  ArchiveRecoverySpeedMode,
  ArchiveRecoverySpeedRequestResult,
  ArchiveRecoveryStopOperationId,
  ArchiveRecoveryStatus,
  ArchiveRecoveryWorkStatus,
  CatalogReviewChoiceId,
  DiscRecordId,
  ReleaseId,
  DvdRecoveryReconciliationClaimToken,
  DvdRecoveryReconciliationEvidence,
  DvdRecoveryReconciliationId,
  DvdRecoveryReconciliationOutcome,
  DvdRecoveryReconciliationPhase,
  DvdRecoveryReconciliationStatus,
  ArchiveReadFailureCategory,
  ArchiveReadFailureStage,
  DetectedDiscId,
  DiscInspectionAttemptId,
  DiscInspectionClaimToken,
  DiscInspectionId,
  DiscSelectionId,
  DvdTitleIdentityId,
  DvdTitleDamageDecisionId,
  DvdTitleIdentityObservationId,
  DvdTitleIdentityContinuityResult,
  DvdTitleIdentityMappingState,
  DvdTitleIdentitySelectedPathEntry,
  DvdTitleBadSectorCount,
  DvdArchiveEvidenceFormat,
  DvdUnrecoveredSourceClassification,
  DvdUnrecoveredSourceRange,
  DvdDiscVerificationClaimToken,
  DvdDiscVerificationId,
  DvdDiscVerificationStatus,
  DvdDiscConfirmationExpiryReason,
  DvdDiscConfirmationId,
  EncodeJobCleanupClaimToken,
  EncodeJobId,
  EncodeJobFailureReportId,
  EncodeJobClaimToken,
  EncodeOutputFilesystemIdentity,
  EncodingProfileId,
  MediaItemId,
  OpticalDriveId,
  OriginalDiscArchiveId,
  RetainedEncodeOutputId,
  UnreadableSectorRange,
  WorkerIncidentEvidence,
  WorkerIncidentId,
  FilesystemVerificationTarget,
  FilesystemVerificationRunId,
  FilesystemVerificationClaimToken,
  FilesystemVerificationRunStatus,
  FilesystemVerificationStatus,
  WorkerIncidentSchemaVersion,
} from "../types.js";

function discSelectionShapeConstraint(table: {
  kind: AnySQLiteColumn;
  titleNumber: AnySQLiteColumn;
  chapterStart: AnySQLiteColumn;
  chapterEnd: AnySQLiteColumn;
}) {
  return sql`(${table.kind} = 'main_feature' and ${table.titleNumber} is null and ${table.chapterStart} is null and ${table.chapterEnd} is null) or (${table.kind} = 'dvd_title' and typeof(${table.titleNumber}) = 'integer' and ${table.titleNumber} > 0 and ${table.chapterStart} is null and ${table.chapterEnd} is null) or (${table.kind} = 'dvd_chapters' and typeof(${table.titleNumber}) = 'integer' and ${table.titleNumber} > 0 and typeof(${table.chapterStart}) = 'integer' and ${table.chapterStart} > 0 and typeof(${table.chapterEnd}) = 'integer' and ${table.chapterEnd} >= ${table.chapterStart})`;
}

const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull();
const updatedAt = () => integer("updated_at", { mode: "timestamp_ms" }).notNull();

function sqliteStringLiterals(values: readonly string[]) {
  return sql.raw(
    values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", "),
  );
}

export const opticalDrives = sqliteTable(
  "optical_drives",
  {
    id: text("id").$type<OpticalDriveId>().notNull().primaryKey(),
    devicePath: text("device_path").notNull(),
    displayName: text("display_name"),
    vendor: text("vendor"),
    product: text("product"),
    serialNumber: text("serial_number"),
    isEnabled: integer("is_enabled", { mode: "boolean" })
      .notNull()
      .default(false),
    configurationDefaultResolved: integer("configuration_default_resolved", {
      mode: "boolean",
    })
      .notNull()
      .default(true),
    isConfiguredTarget: integer("is_configured_target", { mode: "boolean" })
      .notNull()
      .default(false),
    isPresent: integer("is_present", { mode: "boolean" })
      .notNull()
      .default(true),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    emptyObservedAt: integer("empty_observed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("optical_drives_present_device_path_unique")
      .on(table.devicePath)
      .where(sql`${table.isPresent} = true`),
    check("optical_drives_id_not_null", sql`${table.id} is not null`),
  ],
);

export const opticalDriveOrder = sqliteTable(
  "optical_drive_order",
  {
    id: integer("id").primaryKey(),
    revision: integer("revision").notNull().default(0),
    driveIds: text("drive_ids", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    registrationIds: text("registration_ids", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    membershipSecret: text("membership_secret").notNull().default(sql`(lower(hex(randomblob(32))))`),
  },
  (table) => [check("optical_drive_order_singleton", sql`${table.id} = 1`)],
);

export const discRecords = sqliteTable("disc_records", {
  id: text("id").$type<DiscRecordId>().notNull().primaryKey(),
  dvdMetadataFingerprint: text("dvd_metadata_fingerprint").notNull().unique(),
  identificationIdentity: text("identification_identity", { mode: "json" }).$type<DiscIdentificationIdentity>(),
  identificationReleaseId: text("identification_release_id").$type<ReleaseId>()
    .references(() => releases.id, { onDelete: "restrict" }),
  identificationSubjectRevision: integer("identification_subject_revision").notNull().default(0),
  identificationDecisionRevision: integer("identification_decision_revision").notNull().default(0),
  identificationAutomaticEvidence: text("identification_automatic_evidence", { mode: "json" }).$type<DiscIdentificationMatchEvidence>(),
  identificationDecidedAt: integer("identification_decided_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
}, (table) => [check("disc_records_id_not_null", sql`${table.id} is not null`)]);

export const releaseLabelReviews = sqliteTable("release_label_reviews", {
  normalizedLabel: text("normalized_label").notNull().primaryKey(),
  revision: integer("revision").notNull(),
}, (table) => [check("release_label_reviews_label_not_null", sql`${table.normalizedLabel} is not null`)]);

export const releases = sqliteTable("releases", {
  id: text("id").$type<ReleaseId>().notNull().primaryKey(),
  label: text("label").notNull(),
  normalizedLabel: text("normalized_label").notNull()
    .references(() => releaseLabelReviews.normalizedLabel, { onDelete: "restrict" }),
  details: text("details"),
  normalizedDetails: text("normalized_details"),
  membershipRevision: integer("membership_revision").notNull(),
}, (table) => [
  check("releases_id_not_null", sql`${table.id} is not null`),
  index("releases_label_idx").on(table.normalizedLabel, table.id),
  index("releases_packaging_details_idx").on(table.normalizedLabel, table.normalizedDetails),
]);

export const releaseMemberships = sqliteTable("release_memberships", {
  releaseId: text("release_id").$type<ReleaseId>().notNull().references(() => releases.id, { onDelete: "restrict" }),
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  discNumber: text("disc_number"),
  role: text("role"),
  revision: integer("revision").notNull(),
}, (table) => [
  primaryKey({ columns: [table.releaseId, table.discRecordId] }),
  index("release_memberships_disc_idx").on(table.discRecordId, table.releaseId),
]);

export const discIdentificationSigningKey = sqliteTable("disc_identification_signing_key", {
  id: integer("id").primaryKey(),
  secret: text("secret").notNull().default(sql`(lower(hex(randomblob(32))))`),
}, (table) => [check("disc_identification_signing_key_singleton", sql`${table.id} = 1`)]);

export const detectedDiscs = sqliteTable(
  "detected_discs",
  {
    id: text("id").$type<DetectedDiscId>().notNull().primaryKey(),
    discRecordId: text("disc_record_id")
      .$type<DiscRecordId>()
      .references(() => discRecords.id, { onDelete: "restrict" }),
    opticalDriveId: text("optical_drive_id")
      .$type<OpticalDriveId>()
      .notNull()
      .references(() => opticalDrives.id, { onDelete: "restrict" }),
    discKind: text("disc_kind", { enum: DISC_KINDS }).notNull(),
    fingerprint: text("fingerprint").notNull(),
    volumeLabel: text("volume_label"),
    status: text("status", { enum: DETECTED_DISC_STATUSES })
      .notNull()
      .default("detected"),
    scanData: text("scan_data", { mode: "json" }).$type<unknown>(),
    detectedAt: integer("detected_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("detected_discs_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("detected_discs_drive_fingerprint_unique").on(
      table.opticalDriveId,
      table.fingerprint,
    ),
    index("detected_discs_fingerprint_idx").on(table.fingerprint),
    index("detected_discs_status_idx").on(table.status),
    check(
      "detected_discs_kind_check",
      sql`${table.discKind} in (${sqliteStringLiterals(DISC_KINDS)})`,
    ),
    check(
      "detected_discs_status_check",
      sql`${table.status} in (${sqliteStringLiterals(DETECTED_DISC_STATUSES)})`,
    ),
  ],
);

export const discInspections = sqliteTable(
  "disc_inspections",
  {
    id: text("id").$type<DiscInspectionId>().notNull().primaryKey(),
    opticalDriveId: text("optical_drive_id")
      .$type<OpticalDriveId>()
      .notNull()
      .references(() => opticalDrives.id, { onDelete: "restrict" }),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    discRecordId: text("disc_record_id")
      .$type<DiscRecordId>()
      .references(() => discRecords.id, { onDelete: "restrict" }),
    discRecordUnresolvedReason: text("disc_record_unresolved_reason", {
      enum: ["incomparable_fingerprint", "unsupported_disc_kind"],
    }),
    mediaGeneration: text("media_generation").notNull(),
    mediaCapacityBytes: integer("media_capacity_bytes"),
    readPathNotice: text("read_path_notice", { enum: [
      "scsi_capacity_exceeds_cached_size",
      "cached_size_exceeds_scsi_capacity",
    ] }),
    settlingBaselineCapacityBytes: integer(
      "settling_baseline_capacity_bytes",
    ),
    stableObservationCount: integer("stable_observation_count"),
    settlingQuietWindowStartedAt: integer("settling_quiet_window_started_at", {
      mode: "timestamp_ms",
    }),
    settlingStartedAt: integer("settling_started_at", {
      mode: "timestamp_ms",
    }),
    settlingResetCount: integer("settling_reset_count"),
    isCurrent: integer("is_current", { mode: "boolean" })
      .notNull()
      .default(true),
    status: text("status", { enum: DISC_INSPECTION_STATUSES })
      .notNull()
      .default("running"),
    phase: text("phase", { enum: DISC_INSPECTION_PHASES })
      .notNull()
      .default("settling"),
    attemptCount: integer("attempt_count").notNull().default(1),
    consecutiveFailureCount: integer("consecutive_failure_count")
      .notNull()
      .default(0),
    volumeLabel: text("volume_label"),
    titleCount: integer("title_count"),
    chapterCount: integer("chapter_count"),
    audioStreamCount: integer("audio_stream_count"),
    subtitleStreamCount: integer("subtitle_stream_count"),
    totalBytes: integer("total_bytes"),
    bytesHashed: integer("bytes_hashed"),
    bytesPerSecond: integer("bytes_per_second"),
    etaSeconds: integer("eta_seconds"),
    retryAt: integer("retry_at", { mode: "timestamp_ms" }),
    manualRetryRequestedAt: integer("manual_retry_requested_at", {
      mode: "timestamp_ms",
    }),
    reasonCode: text("reason_code", { enum: DISC_INSPECTION_REASON_CODES }),
    diagnostic: text("diagnostic"),
    claimToken: text("claim_token").$type<DiscInspectionClaimToken>(),
    claimUpdatedAt: integer("claim_updated_at", { mode: "timestamp_ms" }),
    phaseStartedAt: integer("phase_started_at", { mode: "timestamp_ms" })
      .notNull(),
    attemptStartedAt: integer("attempt_started_at", { mode: "timestamp_ms" })
      .notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("disc_inspections_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("disc_inspections_current_drive_unique")
      .on(table.opticalDriveId)
      .where(sql`${table.isCurrent} = 1`),
    index("disc_inspections_drive_updated_idx").on(
      table.opticalDriveId, table.updatedAt, table.id,
    ),
    index("disc_inspections_disc_updated_idx").on(
      table.detectedDiscId, table.updatedAt, table.id,
    ),
    index("disc_inspections_status_idx").on(table.status, table.updatedAt),
    index("disc_inspections_record_created_idx").on(table.discRecordId, table.createdAt, table.id),
    check(
      "disc_inspections_status_check",
      sql`${table.status} in (${sqliteStringLiterals(DISC_INSPECTION_STATUSES)})`,
    ),
    check(
      "disc_inspections_phase_check",
      sql`${table.phase} in (${sqliteStringLiterals(DISC_INSPECTION_PHASES)})`,
    ),
    check(
      "disc_inspections_reason_check",
      sql`${table.reasonCode} is null or ${table.reasonCode} in (${sqliteStringLiterals(DISC_INSPECTION_REASON_CODES)})`,
    ),
    check(
      "disc_inspections_generation_check",
      sql`length(${table.mediaGeneration}) between 1 and 64`,
    ),
    check(
      "disc_inspections_settling_evidence_check",
      sql`((${table.mediaCapacityBytes} is null and ${table.settlingBaselineCapacityBytes} is null and ${table.stableObservationCount} is null and ${table.settlingQuietWindowStartedAt} is null and ${table.settlingStartedAt} is null and ${table.settlingResetCount} is null) or (${table.mediaCapacityBytes} is null and (${table.settlingBaselineCapacityBytes} is null or (typeof(${table.settlingBaselineCapacityBytes}) = 'integer' and ${table.settlingBaselineCapacityBytes} > 0 and ${table.settlingBaselineCapacityBytes} <= 9000000000 and ${table.settlingBaselineCapacityBytes} % 2048 = 0)) and ${table.stableObservationCount} = 0 and ${table.settlingQuietWindowStartedAt} is null and ${table.settlingStartedAt} is not null and typeof(${table.settlingResetCount}) = 'integer' and ${table.settlingResetCount} between 0 and 10000) or (typeof(${table.mediaCapacityBytes}) = 'integer' and ${table.mediaCapacityBytes} > 0 and ${table.mediaCapacityBytes} <= 9000000000 and ${table.mediaCapacityBytes} % 2048 = 0 and ${table.settlingBaselineCapacityBytes} is null and typeof(${table.stableObservationCount}) = 'integer' and ${table.stableObservationCount} between 1 and 3 and ${table.settlingQuietWindowStartedAt} is not null and ${table.settlingStartedAt} is not null and ${table.settlingQuietWindowStartedAt} >= ${table.settlingStartedAt} and typeof(${table.settlingResetCount}) = 'integer' and ${table.settlingResetCount} between 0 and 10000)) and (${table.phase} <> 'settling' or ${table.settlingStartedAt} is not null)`,
    ),
    check(
      "disc_inspections_attempt_count_check",
      sql`typeof(${table.attemptCount}) = 'integer' and ${table.attemptCount} > 0 and typeof(${table.consecutiveFailureCount}) = 'integer' and ${table.consecutiveFailureCount} between 0 and 5 and ${table.consecutiveFailureCount} <= ${table.attemptCount}`,
    ),
    check(
      "disc_inspections_findings_check",
      sql`(${table.titleCount} is null or (typeof(${table.titleCount}) = 'integer' and ${table.titleCount} >= 0)) and (${table.chapterCount} is null or (typeof(${table.chapterCount}) = 'integer' and ${table.chapterCount} >= 0)) and (${table.audioStreamCount} is null or (typeof(${table.audioStreamCount}) = 'integer' and ${table.audioStreamCount} >= 0)) and (${table.subtitleStreamCount} is null or (typeof(${table.subtitleStreamCount}) = 'integer' and ${table.subtitleStreamCount} >= 0))`,
    ),
    check(
      "disc_inspections_progress_check",
      sql`(${table.totalBytes} is null or (typeof(${table.totalBytes}) = 'integer' and ${table.totalBytes} >= 0)) and (${table.bytesHashed} is null or (typeof(${table.bytesHashed}) = 'integer' and ${table.bytesHashed} >= 0 and (${table.totalBytes} is null or ${table.bytesHashed} <= ${table.totalBytes})))`,
    ),
    check(
      "disc_inspections_estimate_check",
      sql`(${table.bytesPerSecond} is null) = (${table.etaSeconds} is null) and (${table.bytesPerSecond} is null or (typeof(${table.bytesPerSecond}) = 'integer' and ${table.bytesPerSecond} > 0 and typeof(${table.etaSeconds}) = 'integer' and ${table.etaSeconds} >= 0))`,
    ),
    check(
      "disc_inspections_claim_check",
      sql`(${table.claimToken} is null) = (${table.claimUpdatedAt} is null) and (${table.claimToken} is null or ${table.status} = 'running')`,
    ),
    check(
      "disc_inspections_terminal_check",
      sql`(${table.status} = 'running') = (${table.completedAt} is null) and (${table.status} = 'completed') = (${table.detectedDiscId} is not null)`,
    ),
    check(
      "disc_inspections_retry_check",
      sql`(${table.retryAt} is null or (${table.status} = 'running' and ${table.phase} = 'retry_wait')) and (${table.manualRetryRequestedAt} is null or (${table.status} = 'failed' and ${table.isCurrent} = 1))`,
    ),
  ],
);

export const discInspectionScans = sqliteTable("disc_inspection_scans", {
  discInspectionId: text("disc_inspection_id")
    .$type<DiscInspectionId>()
    .notNull()
    .primaryKey()
    .references(() => discInspections.id, { onDelete: "cascade" }),
  scanData: text("scan_data", { mode: "json" }).$type<unknown>(),
}, (table) => [
  check("disc_inspection_scans_id_not_null", sql`${table.discInspectionId} is not null`),
]);

export const discIdentificationLookups = sqliteTable("disc_identification_lookups", {
  id: text("id").notNull().primaryKey(),
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  discInspectionId: text("disc_inspection_id").$type<DiscInspectionId>().notNull()
    .references(() => discInspections.id, { onDelete: "restrict" }),
  observedLabel: text("observed_label").notNull(),
  isCurrent: integer("is_current", { mode: "boolean" }).notNull(),
  state: text("state").$type<DiscIdentificationLookup["state"]>().notNull(),
  reason: text("reason").$type<DiscIdentificationLookupReason>().notNull(),
  attemptCount: integer("attempt_count").notNull().default(0),
  availableAt: integer("available_at", { mode: "timestamp_ms" }).notNull(),
  claimToken: text("claim_token"),
  providerPausedUntil: integer("provider_paused_until", { mode: "timestamp_ms" }),
}, (table) => [
  check("disc_identification_lookups_id_not_null", sql`${table.id} is not null`),
  uniqueIndex("disc_identification_lookups_input").on(table.discRecordId, table.observedLabel),
  uniqueIndex("disc_identification_lookups_current").on(table.discRecordId).where(sql`${table.isCurrent} = 1`),
  index("disc_identification_lookups_ready").on(table.availableAt)
    .where(sql`${table.isCurrent} = 1 and ${table.state} in ('pending', 'searching')`),
  index("disc_identification_lookups_paused").on(table.providerPausedUntil)
    .where(sql`${table.providerPausedUntil} is not null`),
]);

export const discInspectionAttempts = sqliteTable(
  "disc_inspection_attempts",
  {
    id: text("id").$type<DiscInspectionAttemptId>().notNull().primaryKey(),
    discInspectionId: text("disc_inspection_id")
      .$type<DiscInspectionId>()
      .notNull()
      .references(() => discInspections.id, { onDelete: "restrict" }),
    attemptNumber: integer("attempt_number").notNull(),
    outcome: text("outcome", { enum: DISC_INSPECTION_ATTEMPT_OUTCOMES })
      .notNull(),
    phase: text("phase", { enum: DISC_INSPECTION_PHASES }).notNull(),
    reasonCode: text("reason_code", { enum: DISC_INSPECTION_REASON_CODES }),
    diagnostic: text("diagnostic"),
    bytesHashed: integer("bytes_hashed"),
    totalBytes: integer("total_bytes"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check("disc_inspection_attempts_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("disc_inspection_attempts_number_unique").on(
      table.discInspectionId,
      table.attemptNumber,
    ),
    check(
      "disc_inspection_attempts_number_check",
      sql`typeof(${table.attemptNumber}) = 'integer' and ${table.attemptNumber} > 0`,
    ),
    check(
      "disc_inspection_attempts_outcome_check",
      sql`${table.outcome} in (${sqliteStringLiterals(DISC_INSPECTION_ATTEMPT_OUTCOMES)})`,
    ),
    check(
      "disc_inspection_attempts_phase_check",
      sql`${table.phase} in (${sqliteStringLiterals(DISC_INSPECTION_PHASES)})`,
    ),
    check(
      "disc_inspection_attempts_reason_check",
      sql`${table.reasonCode} is null or ${table.reasonCode} in (${sqliteStringLiterals(DISC_INSPECTION_REASON_CODES)})`,
    ),
  ],
);

export const archivingSettings = sqliteTable(
  "archiving_settings",
  {
    id: integer("id").primaryKey(),
    automaticallyArchiveInsertedDvds: integer(
      "automatically_archive_inserted_dvds",
      { mode: "boolean" },
    ).notNull(),
  },
  (table) => [
    check("archiving_settings_id_not_null", sql`${table.id} is not null`),
    check("archiving_settings_singleton", sql`${table.id} = 1`),
    check(
      "archiving_settings_automatic_dvds_boolean",
      sql`${table.automaticallyArchiveInsertedDvds} in (0, 1)`,
    ),
  ],
);

export const artworkLanguageSettings = sqliteTable("artwork_language_settings", {
  id: integer("id").primaryKey(),
  language: text("language").notNull(),
  revision: integer("revision").notNull(),
}, (table) => [
  check("artwork_language_settings_singleton", sql`${table.id} = 1`),
  check("artwork_language_settings_code", sql`${table.language} glob '[a-z][a-z]'`),
  check("artwork_language_settings_revision", sql`${table.revision} > 0`),
]);

export const archiveRequests = sqliteTable(
  "archive_requests",
  {
    id: text("id").$type<ArchiveRequestId>().notNull().primaryKey(),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .notNull()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    rearchiveSourceArchiveId: text("rearchive_source_archive_id")
      .$type<OriginalDiscArchiveId>()
      .references((): AnySQLiteColumn => originalDiscArchives.id, {
        onDelete: "restrict",
      }),
    evidenceFormat: text("evidence_format", {
      enum: DVD_ARCHIVE_EVIDENCE_FORMATS,
    }).$type<DvdArchiveEvidenceFormat>(),
    origin: text("origin", { enum: ["manual", "automatic"] }),
    status: text("status", { enum: ARCHIVE_REQUEST_STATUSES })
      .notNull()
      .default("pending"),
    priority: integer("priority").notNull().default(0),
    cancellationRequestedAt: integer("cancellation_requested_at", {
      mode: "timestamp_ms",
    }),
    fulfilledAt: integer("fulfilled_at", { mode: "timestamp_ms" }),
    cancelledAt: integer("cancelled_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("archive_requests_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("archive_requests_nonterminal_disc_unique")
      .on(table.detectedDiscId)
      .where(sql`${table.status} in ('pending', 'running', 'needs_attention', 'cancellation_requested')`),
    index("archive_requests_disc_created_idx").on(
      table.detectedDiscId, table.createdAt, table.id,
    ),
    index("archive_requests_cancelled_disc_updated_idx")
      .on(table.detectedDiscId, table.updatedAt, table.id)
      .where(sql`${table.status} = 'cancelled'`),
    index("archive_requests_rearchive_source_idx").on(
      table.rearchiveSourceArchiveId,
      table.createdAt,
      table.id,
    ),
    index("archive_requests_status_idx").on(
      table.status,
      table.priority,
      table.createdAt,
    ),
    check(
      "archive_requests_status_check",
      sql`${table.status} in (${sqliteStringLiterals(ARCHIVE_REQUEST_STATUSES)})`,
    ),
    check(
      "archive_requests_evidence_format_check",
      sql`${table.evidenceFormat} is null or ${table.evidenceFormat} in (${sqliteStringLiterals(DVD_ARCHIVE_EVIDENCE_FORMATS)})`,
    ),
    check(
      "archive_requests_terminal_fields_check",
      sql`(${table.fulfilledAt} is not null) = (${table.status} = 'fulfilled') and (${table.cancelledAt} is not null) = (${table.status} = 'cancelled') and (${table.cancellationRequestedAt} is not null) = (${table.status} in ('cancellation_requested', 'cancelled'))`,
    ),
  ],
);

export const mutationInvocations = sqliteTable(
  "mutation_invocations",
  {
    key: text("key").notNull().primaryKey(),
    operation: text("operation").notNull(),
    semanticInput: text("semantic_input").notNull(),
    outcome: text("outcome").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check("mutation_invocations_key_not_null", sql`${table.key} is not null`),
  ],
);

export const savedDvdRescueReviews = sqliteTable("saved_dvd_rescue_reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  archiveId: text("archive_id").$type<OriginalDiscArchiveId>().notNull()
    .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  record: text("record", { mode: "json" }).$type<SavedDvdRescueRecord>().notNull(),
  createdAt: createdAt(),
}, (table) => [index("saved_dvd_rescue_reviews_archive_id").on(table.archiveId, table.id)]);

export const filesystemVerificationRuns = sqliteTable(
  "filesystem_verification_runs",
  {
    id: text("id").$type<FilesystemVerificationRunId>().notNull().primaryKey(),
    target: text("target").$type<FilesystemVerificationTarget>().notNull(),
    targetId: text("target_id").$type<OriginalDiscArchiveId | EncodeJobId>().notNull(),
    status: text("status").$type<FilesystemVerificationRunStatus>().notNull(),
    progressPhase: text("progress_phase").$type<"queued" | "checking" | "completed">().notNull(),
    resultStatus: text("result_status").$type<FilesystemVerificationStatus>(),
    resultMessage: text("result_message"),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    failureCode: text("failure_code"),
    claimToken: text("claim_token").$type<FilesystemVerificationClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("filesystem_verification_runs_id_not_null", sql`${table.id} is not null`),
    index("filesystem_verification_runs_status_created_idx").on(
      table.status, table.createdAt, table.id,
    ),
    check("filesystem_verification_runs_target_check",
      sql`${table.target} in ('original_disc_archive', 'encode_job_output')`),
    check("filesystem_verification_runs_status_check",
      sql`${table.status} in ('queued', 'running', 'completed', 'failed')`),
    check("filesystem_verification_runs_phase_check",
      sql`${table.progressPhase} in ('queued', 'checking', 'completed')`),
    check("filesystem_verification_runs_claim_check",
      sql`(${table.claimToken} is null) = (${table.claimedAt} is null)`),
    check("filesystem_verification_runs_result_check",
      sql`(${table.resultStatus} is null) = (${table.resultMessage} is null) and
          (${table.resultStatus} is null) = (${table.verifiedAt} is null)`),
    check("filesystem_verification_runs_result_status_check",
      sql`${table.resultStatus} is null or ${table.resultStatus} in (${sqliteStringLiterals(FILESYSTEM_VERIFICATION_STATUSES)})`),
    check("filesystem_verification_runs_state_check",
      sql`(${table.status} = 'queued' and ${table.progressPhase} = 'queued' and
            ${table.claimToken} is null and ${table.resultStatus} is null and ${table.failureCode} is null) or
          (${table.status} = 'running' and ${table.progressPhase} = 'checking' and
            ${table.claimToken} is not null and ${table.resultStatus} is null and ${table.failureCode} is null) or
          (${table.status} = 'completed' and ${table.progressPhase} = 'completed' and
            ${table.claimToken} is null and ${table.resultStatus} is not null and ${table.failureCode} is null) or
          (${table.status} = 'failed' and ${table.progressPhase} = 'completed' and
            ${table.claimToken} is null and ${table.resultStatus} is null and ${table.failureCode} is not null)`),
  ],
);

export const archiveAuditRuns = sqliteTable(
  "archive_audit_runs",
  {
    id: text("id").$type<ArchiveAuditRunId>().notNull().primaryKey(),
    status: text("status").$type<ArchiveAuditRunStatus>().notNull(),
    progressPhase: text("progress_phase").$type<ArchiveAuditProgressPhase>().notNull(),
    recordLimit: integer("record_limit").notNull(),
    concurrency: integer("concurrency").notNull(),
    fileTimeoutMs: integer("file_timeout_ms").notNull(),
    runtimeTimeoutMs: integer("runtime_timeout_ms").notNull(),
    recordCount: integer("record_count"),
    recordsProcessed: integer("records_processed").notNull(),
    truncated: integer("truncated", { mode: "boolean" }),
    resultStatus: text("result_status").$type<ArchiveAuditResultStatus>(),
    incompleteReason: text("incomplete_reason").$type<ArchiveAuditIncompleteReason>(),
    failureCode: text("failure_code"),
    claimToken: text("claim_token").$type<ArchiveAuditClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("archive_audit_runs_id_not_null", sql`${table.id} is not null`),
    index("archive_audit_runs_status_created_idx").on(table.status, table.createdAt, table.id),
    check("archive_audit_runs_status_check",
      sql`${table.status} in ('queued', 'running', 'completed', 'failed')`),
    check("archive_audit_runs_phase_check",
      sql`${table.progressPhase} in ('queued', 'reading_records', 'auditing', 'completed')`),
    check("archive_audit_runs_bounds_check",
      sql`${table.recordLimit} between 1 and 1000 and ${table.concurrency} between 1 and 8 and ${table.fileTimeoutMs} between 1 and 30000 and ${table.runtimeTimeoutMs} between 1 and 600000`),
    check("archive_audit_runs_progress_check",
      sql`${table.recordsProcessed} >= 0 and (${table.recordCount} is null or (${table.recordCount} >= 0 and ${table.recordsProcessed} <= ${table.recordCount}))`),
    check("archive_audit_runs_claim_check",
      sql`(${table.claimToken} is null) = (${table.claimedAt} is null)`),
    check("archive_audit_runs_result_check",
      sql`${table.resultStatus} is null or ${table.resultStatus} in ('complete', 'incomplete')`),
    check("archive_audit_runs_incomplete_check",
      sql`(${table.resultStatus} = 'incomplete') = (${table.incompleteReason} is not null) and (${table.incompleteReason} is null or ${table.incompleteReason} = 'runtime_timeout')`),
    check("archive_audit_runs_state_check", sql`
      (${table.status} = 'queued' and ${table.progressPhase} = 'queued' and
        ${table.claimToken} is null and ${table.recordCount} is null and
        ${table.recordsProcessed} = 0 and ${table.truncated} is null and
        ${table.resultStatus} is null and ${table.failureCode} is null and
        ${table.startedAt} is null and ${table.completedAt} is null) or
      (${table.status} = 'running' and ${table.progressPhase} in ('reading_records', 'auditing') and
        ${table.claimToken} is not null and ${table.resultStatus} is null and
        ${table.failureCode} is null and ${table.startedAt} is not null and
        ${table.completedAt} is null and
        ((${table.progressPhase} = 'reading_records' and ${table.recordCount} is null and ${table.truncated} is null) or
         (${table.progressPhase} = 'auditing' and ${table.recordCount} is not null and ${table.truncated} is not null))) or
      (${table.status} = 'completed' and ${table.progressPhase} = 'completed' and
        ${table.claimToken} is null and ${table.resultStatus} is not null and
        ${table.failureCode} is null and ${table.startedAt} is not null and ${table.completedAt} is not null) or
      (${table.status} = 'failed' and ${table.progressPhase} = 'completed' and
        ${table.claimToken} is null and ${table.resultStatus} is null and
        ${table.failureCode} is not null and ${table.startedAt} is not null and ${table.completedAt} is not null)`),
  ],
);

export const archiveAuditFindings = sqliteTable(
  "archive_audit_findings",
  {
    archiveAuditRunId: text("archive_audit_run_id").$type<ArchiveAuditRunId>()
      .notNull().references(() => archiveAuditRuns.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    finding: text("finding").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.archiveAuditRunId, table.sequence] }),
    check("archive_audit_findings_sequence_check", sql`${table.sequence} >= 0`),
    check("archive_audit_findings_json_check",
      sql`json_valid(${table.finding}) and json_type(${table.finding}) = 'object'`),
  ],
);

export const dvdRecoveryHandoffs = sqliteTable("dvd_recovery_handoffs", {
  originalDiscArchiveId: text("original_disc_archive_id").$type<OriginalDiscArchiveId>()
    .primaryKey().notNull().references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  scratchPath: text("scratch_path").notNull(),
  finishKey: text("finish_key").unique(),
  finishAttemptId: text("finish_attempt_id"),
  finishCheckpointDigest: text("finish_checkpoint_digest"),
  bindingDigest: text("binding_digest"),
  cleanupComplete: integer("cleanup_complete", { mode: "boolean" }).notNull().default(false),
  failureCode: text("failure_code"),
}, (table) => [check("dvd_recovery_handoffs_id_not_null", sql`${table.originalDiscArchiveId} is not null`)]);

export const originalDiscArchives = sqliteTable(
  "original_disc_archives",
  {
    id: text("id").$type<OriginalDiscArchiveId>().notNull().primaryKey(),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .notNull()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    rearchiveSourceArchiveId: text("rearchive_source_archive_id")
      .$type<OriginalDiscArchiveId>()
      .references((): AnySQLiteColumn => originalDiscArchives.id, {
        onDelete: "restrict",
      }),
    discKind: text("disc_kind", { enum: DISC_KINDS }).notNull(),
    archiveFormat: text("archive_format", { enum: ARCHIVE_FORMATS }).notNull(),
    archivePath: text("archive_path").notNull(),
    fingerprint: text("fingerprint").notNull(),
    sizeBytes: integer("size_bytes"),
    boundaryPolicyVersion: text("boundary_policy_version"),
    boundaryReportedSizeBytes: integer("boundary_reported_size_bytes"),
    boundaryPublishedSizeBytes: integer("boundary_published_size_bytes"),
    boundaryExcludedSectorCount: integer("boundary_excluded_sector_count"),
    boundaryFirstExcludedLba: integer("boundary_first_excluded_lba"),
    boundaryMaximumReferencedLba: integer("boundary_maximum_referenced_lba"),
    boundaryReadFailureClassifierVersion: text(
      "boundary_read_failure_classifier_version",
    ),
    boundaryReadFailureScsiStatus: integer(
      "boundary_read_failure_scsi_status",
    ),
    boundaryReadFailureHostStatus: integer(
      "boundary_read_failure_host_status",
    ),
    boundaryReadFailureDriverStatus: integer(
      "boundary_read_failure_driver_status",
    ),
    boundaryReadFailureSenseResponseCode: integer(
      "boundary_read_failure_sense_response_code",
    ),
    boundaryReadFailureSenseKey: integer(
      "boundary_read_failure_sense_key",
    ),
    boundaryReadFailureAsc: integer("boundary_read_failure_asc"),
    boundaryReadFailureAscq: integer("boundary_read_failure_ascq"),
    integrity: text("integrity", { enum: ARCHIVE_INTEGRITIES })
      .notNull()
      .default("unknown"),
    integrityEvidenceRevision: integer("integrity_evidence_revision"),
    integrityPolicyVersion: text("integrity_policy_version"),
    badSectorCount: integer("bad_sector_count"),
    badAreaCount: integer("bad_area_count"),
    badSectorRanges: text("bad_sector_ranges", { mode: "json" })
      .$type<readonly UnreadableSectorRange[]>(),
    badSectorCountsByTitle: text("bad_sector_counts_by_title", { mode: "json" })
      .$type<readonly DvdTitleBadSectorCount[]>(),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }).notNull(),
    catalogReviewedAt: integer("catalog_reviewed_at", {
      mode: "timestamp_ms",
    }),
    catalogReviewOutcome: text("catalog_review_outcome", {
      enum: CATALOG_REVIEW_OUTCOMES,
    })
      .notNull()
      .default("needs_review"),
    legacyCutoverPending: integer("legacy_cutover_pending", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    verificationStatus: text("verification_status", {
      enum: FILESYSTEM_VERIFICATION_STATUSES,
    }),
    verificationMessage: text("verification_message"),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("original_disc_archives_id_not_null", sql`${table.id} is not null`),
    check(
      "original_disc_archives_rearchive_source_check",
      sql`${table.rearchiveSourceArchiveId} is null or ${table.rearchiveSourceArchiveId} <> ${table.id}`,
    ),
    index("original_disc_archives_detected_disc_idx").on(
      table.detectedDiscId,
    ),
    uniqueIndex("original_disc_archives_detected_disc_unique")
      .on(table.detectedDiscId)
      .where(sql`${table.rearchiveSourceArchiveId} is null`),
    uniqueIndex("original_disc_archives_path_unique").on(table.archivePath),
    index("original_disc_archives_fingerprint_idx").on(table.fingerprint),
    uniqueIndex("original_disc_archives_fingerprint_unique")
      .on(table.fingerprint)
      .where(sql`${table.rearchiveSourceArchiveId} is null`),
    index("original_disc_archives_rearchive_source_idx").on(
      table.rearchiveSourceArchiveId,
      table.archivedAt,
      table.id,
    ),
    check(
      "original_disc_archives_kind_check",
      sql`${table.discKind} in (${sqliteStringLiterals(DISC_KINDS)})`,
    ),
    check(
      "original_disc_archives_format_check",
      sql`${table.archiveFormat} in (${sqliteStringLiterals(ARCHIVE_FORMATS)})`,
    ),
    check(
      "original_disc_archives_size_check",
      sql`${table.sizeBytes} is null or ${table.sizeBytes} >= 0`,
    ),
    check(
      "original_disc_archives_boundary_evidence_check",
      sql`(${table.boundaryPolicyVersion} is null and ${table.boundaryReportedSizeBytes} is null and ${table.boundaryPublishedSizeBytes} is null and ${table.boundaryExcludedSectorCount} is null and ${table.boundaryFirstExcludedLba} is null and ${table.boundaryMaximumReferencedLba} is null and ${table.boundaryReadFailureClassifierVersion} is null and ${table.boundaryReadFailureScsiStatus} is null and ${table.boundaryReadFailureHostStatus} is null and ${table.boundaryReadFailureDriverStatus} is null and ${table.boundaryReadFailureSenseResponseCode} is null and ${table.boundaryReadFailureSenseKey} is null and ${table.boundaryReadFailureAsc} is null and ${table.boundaryReadFailureAscq} is null) or (${table.discKind} = 'dvd' and typeof(${table.boundaryReportedSizeBytes}) = 'integer' and ${table.boundaryReportedSizeBytes} between 1 and 9000000000 and typeof(${table.sizeBytes}) = 'integer' and typeof(${table.boundaryPublishedSizeBytes}) = 'integer' and ${table.boundaryPublishedSizeBytes} = ${table.sizeBytes} and typeof(${table.boundaryExcludedSectorCount}) = 'integer' and ((${table.boundaryPolicyVersion} = 'dvd-archive-boundary-v1' and ${table.boundaryPublishedSizeBytes} = ${table.boundaryReportedSizeBytes} and ${table.boundaryExcludedSectorCount} = 0 and ${table.boundaryFirstExcludedLba} is null and ${table.boundaryMaximumReferencedLba} is null and ${table.boundaryReadFailureClassifierVersion} is null and ${table.boundaryReadFailureScsiStatus} is null and ${table.boundaryReadFailureHostStatus} is null and ${table.boundaryReadFailureDriverStatus} is null and ${table.boundaryReadFailureSenseResponseCode} is null and ${table.boundaryReadFailureSenseKey} is null and ${table.boundaryReadFailureAsc} is null and ${table.boundaryReadFailureAscq} is null) or (${table.boundaryPolicyVersion} = 'dvd-archive-boundary-v2' and ${table.boundaryReportedSizeBytes} % 2048 = 0 and ${table.boundaryPublishedSizeBytes} = ${table.boundaryReportedSizeBytes} and ${table.boundaryExcludedSectorCount} = 0 and typeof(${table.boundaryFirstExcludedLba}) = 'integer' and ${table.boundaryFirstExcludedLba} = ${table.boundaryPublishedSizeBytes} / 2048 and ${table.boundaryMaximumReferencedLba} is null and typeof(${table.boundaryReadFailureClassifierVersion}) = 'text' and length(${table.boundaryReadFailureClassifierVersion}) between 1 and 128 and typeof(${table.boundaryReadFailureScsiStatus}) = 'integer' and ${table.boundaryReadFailureScsiStatus} between 0 and 255 and (${table.boundaryReadFailureScsiStatus} & 254) = 2 and typeof(${table.boundaryReadFailureHostStatus}) = 'integer' and ${table.boundaryReadFailureHostStatus} = 0 and typeof(${table.boundaryReadFailureDriverStatus}) = 'integer' and ${table.boundaryReadFailureDriverStatus} between 0 and 65535 and (${table.boundaryReadFailureDriverStatus} & 15) in (0, 8) and typeof(${table.boundaryReadFailureSenseResponseCode}) = 'integer' and ${table.boundaryReadFailureSenseResponseCode} in (112, 114) and typeof(${table.boundaryReadFailureSenseKey}) = 'integer' and ${table.boundaryReadFailureSenseKey} = 5 and typeof(${table.boundaryReadFailureAsc}) = 'integer' and ${table.boundaryReadFailureAsc} = 33 and typeof(${table.boundaryReadFailureAscq}) = 'integer' and ${table.boundaryReadFailureAscq} = 0) or (${table.boundaryPolicyVersion} = 'dvd-archive-boundary-v1' and ${table.boundaryReportedSizeBytes} % 2048 = 0 and ${table.boundaryPublishedSizeBytes} % 2048 = 0 and ${table.boundaryPublishedSizeBytes} between 2048 and ${table.boundaryReportedSizeBytes} - 2048 and ${table.boundaryExcludedSectorCount} = (${table.boundaryReportedSizeBytes} - ${table.boundaryPublishedSizeBytes}) / 2048 and typeof(${table.boundaryFirstExcludedLba}) = 'integer' and ${table.boundaryFirstExcludedLba} = ${table.boundaryPublishedSizeBytes} / 2048 and typeof(${table.boundaryMaximumReferencedLba}) = 'integer' and ${table.boundaryMaximumReferencedLba} between 0 and ${table.boundaryFirstExcludedLba} - 1 and typeof(${table.boundaryReadFailureClassifierVersion}) = 'text' and length(${table.boundaryReadFailureClassifierVersion}) between 1 and 128 and typeof(${table.boundaryReadFailureScsiStatus}) = 'integer' and ${table.boundaryReadFailureScsiStatus} between 0 and 255 and (${table.boundaryReadFailureScsiStatus} & 254) = 2 and typeof(${table.boundaryReadFailureHostStatus}) = 'integer' and ${table.boundaryReadFailureHostStatus} = 0 and typeof(${table.boundaryReadFailureDriverStatus}) = 'integer' and ${table.boundaryReadFailureDriverStatus} between 0 and 65535 and (${table.boundaryReadFailureDriverStatus} & 15) in (0, 8) and typeof(${table.boundaryReadFailureSenseResponseCode}) = 'integer' and ${table.boundaryReadFailureSenseResponseCode} in (112, 114) and typeof(${table.boundaryReadFailureSenseKey}) = 'integer' and ${table.boundaryReadFailureSenseKey} = 5 and typeof(${table.boundaryReadFailureAsc}) = 'integer' and ${table.boundaryReadFailureAsc} = 33 and typeof(${table.boundaryReadFailureAscq}) = 'integer' and ${table.boundaryReadFailureAscq} = 0)))`,
    ),
    check(
      "original_disc_archives_boundary_policy_version_check",
      sql`(${table.boundaryPolicyVersion} is null and ${table.boundaryReportedSizeBytes} is null) or (typeof(${table.boundaryPolicyVersion}) = 'text' and ${table.boundaryPolicyVersion} in ('dvd-archive-boundary-v1', 'dvd-archive-boundary-v2') and ${table.boundaryReportedSizeBytes} is not null)`,
    ),
    check(
      "original_disc_archives_integrity_check",
      sql`${table.integrity} in (${sqliteStringLiterals(ARCHIVE_INTEGRITIES)})`,
    ),
    check(
      "original_disc_archives_integrity_evidence_revision_check",
      sql`${table.integrityEvidenceRevision} is null or (typeof(${table.integrityEvidenceRevision}) = 'integer' and ${table.integrityEvidenceRevision} > 0 and ${table.integrity} in ('clean_read', 'incomplete_read') and ${table.integrityPolicyVersion} = 'dvd-recovery-evidence-v1')`,
    ),
    check(
      "original_disc_archives_integrity_evidence_check",
      sql`(${table.integrity} = 'unknown' and ${table.integrityPolicyVersion} is null and ${table.badSectorCount} is null and ${table.badAreaCount} is null and ${table.badSectorRanges} is null and ${table.badSectorCountsByTitle} is null) or (${table.integrity} = 'clean_read' and ${table.integrityPolicyVersion} is not null and ${table.badSectorCount} is not null and ${table.badAreaCount} is not null and ${table.badSectorRanges} is not null and ${table.badSectorCountsByTitle} is null and length(${table.integrityPolicyVersion}) between 1 and 128 and ${table.badSectorCount} = 0 and ${table.badAreaCount} = 0 and json(${table.badSectorRanges}) = json('[]')) or (${table.integrity} = 'incomplete_read' and ${table.integrityPolicyVersion} = 'dvd-recovery-evidence-v1' and typeof(${table.badSectorCount}) = 'integer' and ${table.badSectorCount} > 0 and typeof(${table.badAreaCount}) = 'integer' and ${table.badAreaCount} > 0 and ${table.badSectorRanges} is not null and json_valid(${table.badSectorRanges}) and json_type(${table.badSectorRanges}) = 'array' and ${table.badSectorCountsByTitle} is null) or (${table.integrity} = 'watchable_salvage' and ${table.integrityPolicyVersion} is not null and ${table.badSectorCount} is not null and ${table.badAreaCount} is not null and ${table.badSectorRanges} is not null and length(${table.integrityPolicyVersion}) between 1 and 128 and ${table.badSectorCount} > 0 and ${table.badAreaCount} > 0 and json_valid(${table.badSectorRanges}) and json_type(${table.badSectorRanges}) = 'array' and (${table.integrityPolicyVersion} = 'dvd-watchable-salvage-v1' or (${table.badSectorCountsByTitle} is not null and json_valid(${table.badSectorCountsByTitle}) and json_type(${table.badSectorCountsByTitle}) = 'array')))`,
    ),
    check(
      "original_disc_archives_catalog_review_outcome_check",
      sql`${table.catalogReviewOutcome} in (${sqliteStringLiterals(CATALOG_REVIEW_OUTCOMES)}) and (${table.catalogReviewOutcome} = 'needs_review') = (${table.catalogReviewedAt} is null)`,
    ),
    check(
      "original_disc_archives_verification_check",
      sql`(${table.verificationStatus} is null) = (${table.verificationMessage} is null) and (${table.verificationStatus} is null) = (${table.verifiedAt} is null) and (${table.verificationStatus} is null or ${table.verificationStatus} in (${sqliteStringLiterals(FILESYSTEM_VERIFICATION_STATUSES)}))`,
    ),
  ],
);

export const legacyCutoverStagedSidecars = sqliteTable(
  "legacy_cutover_staged_sidecars",
  {
    originalsLibraryPath: text("originals_library_path").notNull(),
    sidecarPath: text("sidecar_path").notNull(),
    archivePath: text("archive_path").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.originalsLibraryPath, table.sidecarPath],
    }),
    index("legacy_cutover_staged_sidecars_library_idx").on(
      table.originalsLibraryPath,
    ),
  ],
);

export const originalDiscArchiveContentIds = sqliteTable(
  "original_disc_archive_content_ids",
  {
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .primaryKey()
      .references(() => originalDiscArchives.id, { onDelete: "cascade" }),
    contentId: text("content_id").notNull(),
  },
  (table) => [
    check(
      "original_disc_archive_content_ids_id_not_null",
      sql`${table.originalDiscArchiveId} is not null`,
    ),
    uniqueIndex("original_disc_archive_content_ids_content_id_unique").on(
      table.contentId,
    ),
  ],
);

export const mediaItems = sqliteTable(
  "media_items",
  {
    id: text("id").$type<MediaItemId>().notNull().primaryKey(),
    parentId: text("parent_id")
      .$type<MediaItemId>()
      .references((): AnySQLiteColumn => mediaItems.id, {
        onDelete: "restrict",
      }),
    kind: text("kind", { enum: MEDIA_ITEM_KINDS }).notNull(),
    title: text("title").notNull(),
    year: integer("year"),
    seasonNumber: integer("season_number"),
    episodeNumber: integer("episode_number"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("media_items_id_not_null", sql`${table.id} is not null`),
    index("media_items_parent_idx").on(table.parentId),
    check(
      "media_items_kind_check",
      sql`${table.kind} in (${sqliteStringLiterals(MEDIA_ITEM_KINDS)})`,
    ),
    check(
      "media_items_year_check",
      sql`${table.year} is null or ${table.year} between 1800 and 9999`,
    ),
    check(
      "media_items_season_number_check",
      sql`${table.seasonNumber} is null or ${table.seasonNumber} >= 0`,
    ),
    check(
      "media_items_episode_number_check",
      sql`${table.episodeNumber} is null or ${table.episodeNumber} > 0`,
    ),
  ],
);

export const mediaItemTmdbIdentities = sqliteTable(
  "media_item_tmdb_identities",
  {
    mediaItemId: text("media_item_id")
      .$type<MediaItemId>()
      .notNull()
      .primaryKey()
      .references(() => mediaItems.id, { onDelete: "cascade" }),
    mediaType: text("media_type", { enum: TMDB_MEDIA_TYPES }).notNull(),
    tmdbId: integer("tmdb_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "media_item_tmdb_identities_id_not_null",
      sql`${table.mediaItemId} is not null`,
    ),
    uniqueIndex("media_item_tmdb_identities_identity_unique").on(
      table.mediaType,
      table.tmdbId,
    ),
    check(
      "media_item_tmdb_identities_type_check",
      sql`${table.mediaType} in (${sqliteStringLiterals(TMDB_MEDIA_TYPES)})`,
    ),
    check(
      "media_item_tmdb_identities_id_check",
      sql`typeof(${table.tmdbId}) = 'integer' and ${table.tmdbId} > 0`,
    ),
  ],
);

export const discArtworkPreferences = sqliteTable("disc_artwork_preferences", {
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull().primaryKey()
    .references(() => discRecords.id, { onDelete: "cascade" }),
  subjectRevision: integer("subject_revision").notNull(),
  artworkRevision: integer("artwork_revision").notNull(),
  // Preserve a pinned ID even if the corresponding provider metadata must be removed.
  choice: text("choice", { mode: "json" }).$type<ArtworkChoice>().notNull(),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }).notNull(),
});

type SavedDvdRescueDecisionRecord = SavedDvdRescueAcceptance | {
  id: "";
  selection: SavedDvdRescueSelection;
  withdrawal: Omit<SavedDvdRescueWithdrawal, "selection">;
};

export const savedDvdRescueAcceptances = sqliteTable("saved_dvd_rescue_acceptances", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  reviewId: integer("review_id").notNull().references(() => savedDvdRescueReviews.id, { onDelete: "restrict" }),
  decision: text("decision", { mode: "json" }).$type<SavedDvdRescueDecisionRecord>().notNull(),
}, (table) => [index("saved_dvd_rescue_acceptances_review").on(table.reviewId, table.sequence)]);

export const artworkVersions = sqliteTable("artwork_versions", {
  versionId: text("version_id").primaryKey(),
  provider: text("provider", { enum: ["tmdb"] }).notNull(),
  mediaType: text("media_type", { enum: TMDB_MEDIA_TYPES }).notNull(),
  tmdbId: integer("tmdb_id").notNull(),
  kind: text("kind", { enum: ["poster", "logo"] }).notNull(),
  seasonNumber: integer("season_number"),
  providerAssetId: text("provider_asset_id").notNull(),
  rendition: text("rendition").notNull(),
  digest: text("digest").notNull(),
  language: text("language"),
  contentType: text("content_type", { enum: ["image/jpeg", "image/png", "image/webp"] }).notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  acquiredAt: integer("acquired_at").notNull(),
}, (table) => [index("artwork_versions_subject_kind").on(table.mediaType, table.tmdbId, table.kind, table.seasonNumber)]);

export const artworkPreviewDiscoveries = sqliteTable("artwork_preview_discoveries", {
  mediaType: text("media_type", { enum: TMDB_MEDIA_TYPES }).notNull(),
  tmdbId: integer("tmdb_id").notNull(),
  versionId: text("version_id").references(() => artworkVersions.versionId, { onDelete: "set null" }),
  checkedAt: integer("checked_at").notNull(),
}, (table) => [primaryKey({ columns: [table.mediaType, table.tmdbId] })]);

export const artworkDefaultDiscoveries = sqliteTable("artwork_default_discoveries", {
  mediaType: text("media_type", { enum: TMDB_MEDIA_TYPES }).notNull(),
  tmdbId: integer("tmdb_id").notNull(),
  // -1 identifies the Movie or Show itself. Season 0 can contain TV Specials.
  seasonNumber: integer("season_number").notNull(),
  kind: text("kind", { enum: ["poster", "logo"] }).notNull(),
  preferredLanguage: text("preferred_language").notNull().default("en"),
  minimumWidth: integer("minimum_width").notNull(),
  maximumWidth: integer("maximum_width").notNull(),
  versionId: text("version_id").references(() => artworkVersions.versionId, { onDelete: "set null" }),
  checkedAt: integer("checked_at").notNull(),
  result: text("result").$type<ArtworkDiscoveryResult>().notNull(),
}, (table) => [primaryKey({
  columns: [table.mediaType, table.tmdbId, table.seasonNumber, table.kind, table.preferredLanguage,
    table.minimumWidth, table.maximumWidth],
})]);

export const artworkWithdrawals = sqliteTable("artwork_withdrawals", {
  // A TMDB file path identifies the provider asset across cached renditions.
  providerAssetId: text("provider_asset_id").primaryKey(),
});

export const discCatalogRevisions = sqliteTable("disc_catalog_revisions", {
  id: text("id").notNull().primaryKey(),
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  previousRevisionId: text("previous_revision_id")
    .references((): AnySQLiteColumn => discCatalogRevisions.id, { onDelete: "restrict" }),
  kind: text("kind", { enum: ["movie", "tv_show"] }).$type<DiscCatalogKind>().notNull(),
  // Retained revisions keep IDs even if legacy callers delete items during staging.
  subjectId: text("subject_id").$type<MediaItemId>().notNull(),
  identificationRevision: text("identification_revision").notNull(),
  identifiedSeasonNumber: integer("identified_season_number"),
  layoutRevision: text("layout_revision").notNull(),
  reviewRequiredDispositions: text("review_required_dispositions", { mode: "json" })
    .$type<readonly TitleDisposition[]>().notNull(),
  revivedTitleIds: text("revived_title_ids", { mode: "json" }).$type<readonly string[]>().notNull().default(sql`'[]'`),
  completed: integer("completed", { mode: "boolean" }).notNull(),
  reason: text("reason"),
  createdAt: createdAt(),
}, (table) => [
  check("disc_catalog_revisions_id_not_null", sql`${table.id} is not null`),
  index("disc_catalog_revisions_disc_idx").on(table.discRecordId, table.createdAt),
]);

export const discCatalogs = sqliteTable("disc_catalogs", {
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull().primaryKey()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  draftRevision: text("draft_revision")
    .references(() => discCatalogRevisions.id, { onDelete: "restrict" }),
  completedRevisionId: text("completed_revision_id")
    .references(() => discCatalogRevisions.id, { onDelete: "restrict" }),
}, (table) => [check("disc_catalogs_disc_record_id_not_null", sql`${table.discRecordId} is not null`)]);

export const discCatalogDispositions = sqliteTable("disc_catalog_dispositions", {
  revisionId: text("revision_id").notNull()
    .references(() => discCatalogRevisions.id, { onDelete: "restrict" }),
  ordinal: integer("ordinal").notNull(),
  episodeId: text("episode_id").$type<MediaItemId>(),
  targetId: text("target_id").$type<MediaItemId>(),
  seasonId: text("season_id").$type<MediaItemId>(),
  value: text("value", { mode: "json" }).$type<TitleDisposition>().notNull(),
}, (table) => [
  primaryKey({ columns: [table.revisionId, table.ordinal] }),
  index("disc_catalog_dispositions_episode_idx").on(table.episodeId, table.revisionId),
  index("disc_catalog_dispositions_target_idx").on(table.targetId),
  index("disc_catalog_dispositions_season_idx").on(table.seasonId),
]);

export const discCatalogIdentificationSubjects = sqliteTable("disc_catalog_identification_subjects", {
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull().primaryKey()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  subjectRevision: integer("subject_revision").notNull(),
  mediaItemId: text("media_item_id").$type<MediaItemId>().notNull()
    .references(() => mediaItems.id, { onDelete: "restrict" }),
}, (table) => [
  check("disc_catalog_identification_subjects_disc_record_id_not_null", sql`${table.discRecordId} is not null`),
]);

export const discCatalogProposals = sqliteTable("disc_catalog_proposals", {
  id: text("id").notNull().primaryKey(),
  input: text("input", { mode: "json" }).$type<DiscCatalogProposal>().notNull(),
}, (table) => [check("disc_catalog_proposals_id_not_null", sql`${table.id} is not null`)]);

export const tmdbRosterSnapshots = sqliteTable("tmdb_roster_snapshots", {
  id: text("id").notNull().primaryKey(),
  value: text("value", { mode: "json" }).$type<TmdbRosterSnapshot>().notNull(),
}, (table) => [check("tmdb_roster_snapshots_id_not_null", sql`${table.id} is not null`)]);

export const episodeRosterMetadata = sqliteTable("episode_roster_metadata", {
  episodeId: text("episode_id").$type<MediaItemId>().notNull().primaryKey()
    .references(() => mediaItems.id, { onDelete: "cascade" }),
  missingName: integer("missing_name", { mode: "boolean" }).notNull().default(false),
  tmdbEpisodeId: integer("tmdb_episode_id").unique(),
  snapshotRef: text("snapshot_ref").references(() => tmdbRosterSnapshots.id, { onDelete: "restrict" }),
}, (table) => [check("episode_roster_metadata_episode_id_not_null", sql`${table.episodeId} is not null`)]);

export const discSelections = sqliteTable(
  "disc_selections",
  {
    id: text("id").$type<DiscSelectionId>().notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    mediaItemId: text("media_item_id")
      .$type<MediaItemId>()
      .notNull()
      .references(() => mediaItems.id, { onDelete: "restrict" }),
    sourceKey: text("source_key").notNull(),
    kind: text("kind", { enum: DISC_SELECTION_KINDS }).notNull(),
    titleNumber: integer("title_number"),
    chapterStart: integer("chapter_start"),
    chapterEnd: integer("chapter_end"),
    label: text("label"),
    isCatalogActive: integer("is_catalog_active", { mode: "boolean" })
      .notNull()
      .default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("disc_selections_id_not_null", sql`${table.id} is not null`),
    index("disc_selections_archive_active_source_idx")
      .on(table.originalDiscArchiveId, table.sourceKey)
      .where(sql`${table.isCatalogActive} = 1`),
    index("disc_selections_media_item_idx").on(table.mediaItemId),
    check(
      "disc_selections_kind_check",
      sql`${table.kind} in (${sqliteStringLiterals(DISC_SELECTION_KINDS)})`,
    ),
    check(
      "disc_selections_shape_check",
      discSelectionShapeConstraint(table),
    ),
  ],
);

export const archivePlaybackHistory = sqliteTable("archive_playback_history", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  id: text("id").notNull().unique(),
  archiveId: text("archive_id").$type<OriginalDiscArchiveId>().notNull()
    .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  mappingId: text("mapping_id").notNull(),
  sourceRevision: text("source_revision").notNull(),
  checkpointRevision: integer("checkpoint_revision"),
  // Only explicit writes are selectable when restoring a reviewed path.
  reviewed: integer("reviewed", { mode: "boolean" }).notNull(),
  value: text("value", { mode: "json" }).$type<ArchivePlaybackHistoryItem>().notNull(),
}, (table) => [
  index("archive_playback_history_archive_idx").on(table.archiveId, table.sequence),
  index("archive_playback_history_reviewed_idx").on(table.archiveId, table.sourceRevision, table.mappingId, table.reviewed, table.sequence),
  index("archive_playback_history_binding_idx").on(sql`json_extract(${table.value}, '$.binding.id')`, table.sequence),
]);

export const archiveReviewRearchivePlans = sqliteTable("archive_review_rearchive_plans", {
  freshArchiveId: text("fresh_archive_id").$type<OriginalDiscArchiveId>().notNull().primaryKey()
    .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  sourceArchiveId: text("source_archive_id").$type<OriginalDiscArchiveId>().notNull()
    .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  plan: text("plan", { mode: "json" }).$type<ArchiveReviewRearchivePlan>().notNull(),
  decision: text("decision", { mode: "json" }).$type<ArchiveReviewRearchiveDecision>(),
}, (table) => [
  check("archive_review_rearchive_plans_fresh_archive_id_not_null", sql`${table.freshArchiveId} is not null`),
  uniqueIndex("archive_review_rearchive_accepted_source_idx").on(table.sourceArchiveId)
    .where(sql`${table.decision} is not null`),
]);

export const legacyCatalogLayouts = sqliteTable("legacy_catalog_layouts", {
  discRecordId: text("disc_record_id").$type<DiscRecordId>().notNull().primaryKey()
    .references(() => discRecords.id, { onDelete: "restrict" }),
  value: text("value", { mode: "json" }).$type<DiscCatalogLayout>().notNull(),
}, (table) => [check("legacy_catalog_layouts_disc_record_id_not_null", sql`${table.discRecordId} is not null`)]);

export const legacyCatalogAssociation = sqliteTable("legacy_catalog_associations", {
  archiveId: text("archive_id").$type<OriginalDiscArchiveId>().notNull().primaryKey()
    .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  discRecordId: text("disc_record_id").$type<DiscRecordId>()
    .references(() => discRecords.id, { onDelete: "restrict" }),
}, (table) => [
  check("legacy_catalog_associations_archive_id_not_null", sql`${table.archiveId} is not null`),
  index("legacy_catalog_associations_disc_idx").on(table.discRecordId),
]);

export const legacyCatalogSelectionLinks = sqliteTable("legacy_catalog_selection_links", {
  selectionId: text("selection_id").$type<DiscSelectionId>().notNull().primaryKey(),
  archiveId: text("archive_id").$type<OriginalDiscArchiveId>().notNull()
    .references(() => legacyCatalogAssociation.archiveId, { onDelete: "restrict" }),
  catalogRevisionId: text("catalog_revision_id")
    .references(() => discCatalogRevisions.id, { onDelete: "restrict" }),
  outcome: text("outcome", { mode: "json" }).$type<LegacyCatalogSelectionOutcome>().notNull(),
}, (table) => [
  check("legacy_catalog_selection_links_selection_id_not_null", sql`${table.selectionId} is not null`),
  index("legacy_catalog_selection_links_archive_idx").on(table.archiveId),
  index("legacy_catalog_selection_links_revision_idx").on(table.catalogRevisionId),
]);

export const legacyCatalogAssociationEpoch = sqliteTable("legacy_catalog_association_epoch", {
  id: integer("id").primaryKey(),
  revision: integer("revision").notNull().default(0),
}, (table) => [check("legacy_catalog_association_epoch_singleton", sql`${table.id} = 1`)]);

export const legacyCatalogMigrationReceipts = sqliteTable("legacy_catalog_migration_receipts", {
  key: text("unit_key").notNull(),
  revision: text("revision").notNull(),
  stagedDraftRevision: text("staged_draft_revision")
    .references(() => discCatalogRevisions.id, { onDelete: "restrict" }),
  outcome: text("outcome", { mode: "json" }).$type<LegacyCatalogMigrationUnit>().notNull(),
}, (table) => [primaryKey({ columns: [table.key, table.revision] })]);

export const rearchiveMappingProposals = sqliteTable(
  "rearchive_mapping_proposals",
  {
    targetArchiveId: text("target_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .primaryKey()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    sourceArchiveId: text("source_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    sourceCatalogRevision: integer("source_catalog_revision", {
      mode: "timestamp_ms",
    }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "rearchive_mapping_proposals_distinct_archives_check",
      sql`${table.targetArchiveId} <> ${table.sourceArchiveId}`,
    ),
    index("rearchive_mapping_proposals_source_idx").on(
      table.sourceArchiveId,
      table.updatedAt,
      table.targetArchiveId,
    ),
  ],
);

export const rearchiveMappingProposalItems = sqliteTable(
  "rearchive_mapping_proposal_items",
  {
    targetArchiveId: text("target_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => rearchiveMappingProposals.targetArchiveId, {
        onDelete: "cascade",
      }),
    sourceDiscSelectionId: text("source_disc_selection_id")
      .$type<DiscSelectionId>()
      .notNull(),
    mediaItemId: text("media_item_id")
      .$type<MediaItemId>()
      .notNull(),
    ordinal: integer("ordinal").notNull(),
    kind: text("kind", { enum: DISC_SELECTION_KINDS }).notNull(),
    titleNumber: integer("title_number"),
    chapterStart: integer("chapter_start"),
    chapterEnd: integer("chapter_end"),
    label: text("label"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      columns: [table.targetArchiveId, table.sourceDiscSelectionId],
    }),
    uniqueIndex("rearchive_mapping_proposal_items_ordinal_unique").on(
      table.targetArchiveId,
      table.ordinal,
    ),
    index("rearchive_mapping_proposal_items_media_item_idx").on(
      table.mediaItemId,
    ),
    check(
      "rearchive_mapping_proposal_items_ordinal_check",
      sql`typeof(${table.ordinal}) = 'integer' and ${table.ordinal} >= 0`,
    ),
    check(
      "rearchive_mapping_proposal_items_kind_check",
      sql`${table.kind} in (${sqliteStringLiterals(DISC_SELECTION_KINDS)})`,
    ),
    check(
      "rearchive_mapping_proposal_items_shape_check",
      discSelectionShapeConstraint(table),
    ),
  ],
);

export const discSelectionSupersessions = sqliteTable(
  "disc_selection_supersessions",
  {
    supersededDiscSelectionId: text("superseded_disc_selection_id")
      .$type<DiscSelectionId>()
      .notNull()
      .primaryKey()
      .references(() => discSelections.id, { onDelete: "restrict" }),
    replacementDiscSelectionId: text("replacement_disc_selection_id")
      .$type<DiscSelectionId>()
      .notNull()
      .references(() => discSelections.id, { onDelete: "restrict" }),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "disc_selection_supersessions_id_not_null",
      sql`${table.supersededDiscSelectionId} is not null`,
    ),
    uniqueIndex("disc_selection_supersessions_replacement_unique").on(
      table.replacementDiscSelectionId,
    ),
    check(
      "disc_selection_supersessions_distinct_selections_check",
      sql`${table.supersededDiscSelectionId} <> ${table.replacementDiscSelectionId}`,
    ),
  ],
);

export const encodingProfiles = sqliteTable(
  "encoding_profiles",
  {
    id: text("id").$type<EncodingProfileId>().notNull().primaryKey(),
    key: text("key").notNull(),
    displayName: text("display_name").notNull(),
    mediaDomain: text("media_domain", { enum: MEDIA_DOMAINS }).notNull(),
    version: integer("version").notNull(),
    isActive: integer("is_active", { mode: "boolean" })
      .notNull()
      .default(false),
    settings: text("settings", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("encoding_profiles_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("encoding_profiles_domain_key_version_unique").on(
      table.mediaDomain,
      table.key,
      table.version,
    ),
    uniqueIndex("encoding_profiles_one_active_version_unique")
      .on(table.mediaDomain, table.key)
      .where(sql`${table.isActive} = 1`),
    check(
      "encoding_profiles_domain_check",
      sql`${table.mediaDomain} in (${sqliteStringLiterals(MEDIA_DOMAINS)})`,
    ),
    check(
      "encoding_profiles_version_check",
      sql`typeof(${table.version}) = 'integer' and ${table.version} > 0`,
    ),
  ],
);

export const archiveJobs = sqliteTable(
  "archive_jobs",
  {
    id: text("id").$type<ArchiveJobId>().notNull().primaryKey(),
    archiveRequestId: text("archive_request_id")
      .$type<ArchiveRequestId>()
      .notNull()
      .references(() => archiveRequests.id, { onDelete: "restrict" }),
    discInspectionId: text("disc_inspection_id")
      .$type<DiscInspectionId>()
      .references(() => discInspections.id, { onDelete: "restrict" }),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .notNull()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    evidenceFormat: text("evidence_format", {
      enum: DVD_ARCHIVE_EVIDENCE_FORMATS,
    }).$type<DvdArchiveEvidenceFormat>(),
    attemptOrdinal: integer("attempt_ordinal").notNull(),
    status: text("status", { enum: ARCHIVE_JOB_STATUSES })
      .notNull()
      .default("running"),
    priority: integer("priority").notNull().default(0),
    progressPhase: text("progress_phase", {
      enum: ARCHIVE_RUNNING_PROGRESS_PHASES,
    })
      .notNull()
      .default("preparing"),
    progressPercent: integer("progress_percent").notNull().default(0),
    progressBytes: integer("progress_bytes").notNull().default(0),
    copyExtent: text("copy_extent", { mode: "json" }).$type<ArchiveCopyExtent>(),
    progressEtaSeconds: integer("progress_eta_seconds"),
    lastProgressAt: integer("last_progress_at", { mode: "timestamp_ms" })
      .notNull(),
    claimedBy: text("claimed_by"),
    claimToken: text("claim_token").$type<ArchiveJobClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    errorMessage: text("error_message"),
    failureDetailVersion: text("failure_detail_version", {
      enum: ARCHIVE_FAILURE_DETAIL_VERSIONS,
    }),
    readFailureStage: text("read_failure_stage", {
      enum: ARCHIVE_READ_FAILURE_STAGES,
    }).$type<ArchiveReadFailureStage>(),
    readFailureCategory: text("read_failure_category", {
      enum: ARCHIVE_READ_FAILURE_CATEGORIES,
    }).$type<ArchiveReadFailureCategory>(),
    readFailureClassifierVersion: text("read_failure_classifier_version"),
    readFailureLba: integer("read_failure_lba"),
    readFailureRequestedBlockCount: integer(
      "read_failure_requested_block_count",
    ),
    readFailureRetryCount: integer("read_failure_retry_count"),
    readFailureScsiStatus: integer("read_failure_scsi_status"),
    readFailureHostStatus: integer("read_failure_host_status"),
    readFailureDriverStatus: integer("read_failure_driver_status"),
    readFailureSenseKey: integer("read_failure_sense_key"),
    readFailureAsc: integer("read_failure_asc"),
    readFailureAscq: integer("read_failure_ascq"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("archive_jobs_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("archive_jobs_request_attempt_unique").on(
      table.archiveRequestId,
      table.attemptOrdinal,
    ),
    uniqueIndex("archive_jobs_running_request_unique")
      .on(table.archiveRequestId)
      .where(sql`${table.status} = 'running'`),
    index("archive_jobs_request_idx").on(
      table.archiveRequestId,
      table.attemptOrdinal,
    ),
    index("archive_jobs_inspection_created_idx").on(
      table.discInspectionId, table.createdAt, table.id,
    ),
    index("archive_jobs_archive_created_idx").on(
      table.originalDiscArchiveId, table.createdAt, table.id,
    ),
    index("archive_jobs_disc_created_idx").on(
      table.detectedDiscId, table.createdAt, table.id,
    ),
    check(
      "archive_jobs_status_check",
      sql`${table.status} in (${sqliteStringLiterals(ARCHIVE_JOB_STATUSES)})`,
    ),
    check(
      "archive_jobs_evidence_format_check",
      sql`${table.evidenceFormat} is null or ${table.evidenceFormat} in (${sqliteStringLiterals(DVD_ARCHIVE_EVIDENCE_FORMATS)})`,
    ),
    check(
      "archive_jobs_progress_check",
      sql`${table.progressPercent} between 0 and 100`,
    ),
    check(
      "archive_jobs_progress_bytes_check",
      sql`typeof(${table.progressBytes}) = 'integer' and ${table.progressBytes} >= 0`,
    ),
    check(
      "archive_jobs_progress_eta_check",
      sql`${table.progressEtaSeconds} is null or (typeof(${table.progressEtaSeconds}) = 'integer' and ${table.progressEtaSeconds} >= 0)`,
    ),
    check(
      "archive_jobs_progress_phase_check",
      sql`${table.progressPhase} in (${sqliteStringLiterals(ARCHIVE_RUNNING_PROGRESS_PHASES)})`,
    ),
    check(
      "archive_jobs_attempt_ordinal_check",
      sql`typeof(${table.attemptOrdinal}) = 'integer' and ${table.attemptOrdinal} > 0`,
    ),
    check(
      "archive_jobs_attempt_shape_check",
      sql`(${table.status} = 'running' and ${table.claimedBy} is not null and ${table.claimToken} is not null and ${table.claimedAt} is not null and ${table.startedAt} is not null and ${table.completedAt} is null) or (${table.status} <> 'running' and ${table.startedAt} is not null and ${table.completedAt} is not null)`,
    ),
    check(
      "archive_jobs_failure_detail_version_check",
      sql`${table.failureDetailVersion} is null or (${table.status} = 'failed' and ${table.failureDetailVersion} in (${sqliteStringLiterals(ARCHIVE_FAILURE_DETAIL_VERSIONS)}))`,
    ),
    check(
      "archive_jobs_read_failure_shape_check",
      sql`(${table.readFailureCategory} is null and ${table.readFailureStage} is null and ${table.readFailureClassifierVersion} is null and ${table.readFailureLba} is null and ${table.readFailureRequestedBlockCount} is null and ${table.readFailureRetryCount} is null and ${table.readFailureScsiStatus} is null and ${table.readFailureHostStatus} is null and ${table.readFailureDriverStatus} is null and ${table.readFailureSenseKey} is null and ${table.readFailureAsc} is null and ${table.readFailureAscq} is null) or (${table.status} = 'failed' and ${table.readFailureStage} in (${sqliteStringLiterals(ARCHIVE_READ_FAILURE_STAGES)}) and ${table.readFailureCategory} in (${sqliteStringLiterals(ARCHIVE_READ_FAILURE_CATEGORIES)}) and typeof(${table.readFailureClassifierVersion}) = 'text' and length(${table.readFailureClassifierVersion}) between 1 and 128 and typeof(${table.readFailureLba}) = 'integer' and ${table.readFailureLba} >= 0 and typeof(${table.readFailureRequestedBlockCount}) = 'integer' and ${table.readFailureRequestedBlockCount} between 1 and 4294967295 and typeof(${table.readFailureRetryCount}) = 'integer' and ${table.readFailureRetryCount} between 0 and 4294967295 and (${table.readFailureScsiStatus} is null or (typeof(${table.readFailureScsiStatus}) = 'integer' and ${table.readFailureScsiStatus} between 0 and 255)) and (${table.readFailureHostStatus} is null or (typeof(${table.readFailureHostStatus}) = 'integer' and ${table.readFailureHostStatus} between 0 and 65535)) and (${table.readFailureDriverStatus} is null or (typeof(${table.readFailureDriverStatus}) = 'integer' and ${table.readFailureDriverStatus} between 0 and 65535)) and (${table.readFailureSenseKey} is null or (typeof(${table.readFailureSenseKey}) = 'integer' and ${table.readFailureSenseKey} between 0 and 15)) and (${table.readFailureAsc} is null or (typeof(${table.readFailureAsc}) = 'integer' and ${table.readFailureAsc} between 0 and 255)) and (${table.readFailureAscq} is null or (typeof(${table.readFailureAscq}) = 'integer' and ${table.readFailureAscq} between 0 and 255)) and ((${table.readFailureScsiStatus} is null and ${table.readFailureHostStatus} is null and ${table.readFailureDriverStatus} is null) or (${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null)) and ((${table.readFailureAsc} is null and ${table.readFailureAscq} is null) or (${table.readFailureAsc} is not null and ${table.readFailureAscq} is not null)))`,
    ),
    check(
      "archive_jobs_read_failure_category_evidence_check",
      sql`${table.readFailureCategory} is null or ${table.readFailureCategory} = 'unknown' or (${table.readFailureCategory} = 'not_ready' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and ${table.readFailureSenseKey} is not null and (${table.readFailureScsiStatus} & 254) = 2 and ${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (0, 8) and ${table.readFailureSenseKey} = 2 and ${table.readFailureAsc} is not null and ${table.readFailureAscq} is not null) or (${table.readFailureCategory} = 'unit_attention' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and ${table.readFailureSenseKey} is not null and (${table.readFailureScsiStatus} & 254) = 2 and ${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (0, 8) and ${table.readFailureSenseKey} = 6 and ${table.readFailureAsc} is not null and ${table.readFailureAscq} is not null) or (${table.readFailureCategory} = 'hardware_error' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and ${table.readFailureSenseKey} is not null and (${table.readFailureScsiStatus} & 254) = 2 and ${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (0, 8) and ${table.readFailureSenseKey} = 4 and ${table.readFailureAsc} is not null and ${table.readFailureAscq} is not null) or (${table.readFailureCategory} = 'transport_error' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and (${table.readFailureHostStatus} <> 0 or (${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (1, 2, 4, 6)))) or (${table.readFailureCategory} = 'protection_error' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and ${table.readFailureSenseKey} is not null and (${table.readFailureScsiStatus} & 254) = 2 and ${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (0, 8) and ${table.readFailureAsc} is not null and ${table.readFailureAscq} is not null and (${table.readFailureSenseKey} = 7 or (${table.readFailureSenseKey} = 5 and ${table.readFailureAsc} = 111))) or (${table.readFailureCategory} = 'out_of_range' and ${table.readFailureScsiStatus} is not null and ${table.readFailureHostStatus} is not null and ${table.readFailureDriverStatus} is not null and ${table.readFailureSenseKey} is not null and (${table.readFailureScsiStatus} & 254) = 2 and ${table.readFailureHostStatus} = 0 and (${table.readFailureDriverStatus} & 15) in (0, 8) and ${table.readFailureSenseKey} = 5 and ${table.readFailureAsc} = 33 and ${table.readFailureAscq} = 0)`,
    ),
  ],
);

export const dvdArchiveEvidenceManifests = sqliteTable(
  "dvd_archive_evidence_manifests",
  {
    id: text("id").notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    previousManifestId: text("previous_manifest_id")
      .references((): AnySQLiteColumn => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    recoveryReadId: text("recovery_read_id")
      .references((): AnySQLiteColumn => dvdArchiveRecoveryReads.id, {
        onDelete: "restrict",
      }),
    evidenceFormat: text("evidence_format", {
      enum: DVD_ARCHIVE_EVIDENCE_FORMATS,
    }).$type<DvdArchiveEvidenceFormat>().notNull(),
    imageFingerprint: text("image_fingerprint").notNull(),
    sectorSizeBytes: integer("sector_size_bytes").notNull(),
    acceptedEndLbaExclusive: integer("accepted_end_lba_exclusive").notNull(),
    boundaryPolicyVersion: text("boundary_policy_version").notNull(),
    boundaryReportedSizeBytes: integer("boundary_reported_size_bytes")
      .notNull(),
    boundaryPublishedSizeBytes: integer("boundary_published_size_bytes")
      .notNull(),
    boundaryEvidenceDigest: text("boundary_evidence_digest").notNull(),
    unrecoveredSourceRanges: text("unrecovered_source_ranges", {
      mode: "json",
    }).$type<readonly DvdUnrecoveredSourceRange[]>().notNull(),
    unrecoveredSourceRangesDigest: text(
      "unrecovered_source_ranges_digest",
    ).notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check("dvd_archive_evidence_manifests_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("dvd_archive_evidence_manifests_archive_revision_unique")
      .on(table.originalDiscArchiveId, table.revision),
    uniqueIndex("dvd_archive_evidence_manifests_archive_digest_unique")
      .on(table.originalDiscArchiveId, table.manifestDigest),
    uniqueIndex("dvd_archive_evidence_manifests_recovery_read_unique")
      .on(table.recoveryReadId),
    check(
      "dvd_archive_evidence_manifests_revision_check",
      sql`typeof(${table.revision}) = 'integer' and ${table.revision} > 0 and ((${table.revision} = 1 and ${table.previousManifestId} is null and ${table.recoveryReadId} is null) or (${table.revision} > 1 and ${table.previousManifestId} is not null and ${table.recoveryReadId} is not null))`,
    ),
    check(
      "dvd_archive_evidence_manifests_extent_check",
      sql`${table.sectorSizeBytes} = 2048 and typeof(${table.acceptedEndLbaExclusive}) = 'integer' and ${table.acceptedEndLbaExclusive} > 0 and typeof(${table.boundaryReportedSizeBytes}) = 'integer' and ${table.boundaryReportedSizeBytes} > 0 and typeof(${table.boundaryPublishedSizeBytes}) = 'integer' and ${table.boundaryPublishedSizeBytes} = ${table.acceptedEndLbaExclusive} * ${table.sectorSizeBytes} and ${table.boundaryPublishedSizeBytes} <= ${table.boundaryReportedSizeBytes}`,
    ),
    check(
      "dvd_archive_evidence_manifests_source_ranges_check",
      sql`json_valid(${table.unrecoveredSourceRanges}) and json_type(${table.unrecoveredSourceRanges}) = 'array'`,
    ),
    check(
      "dvd_archive_evidence_manifests_identity_check",
      sql`length(${table.imageFingerprint}) between 1 and 512 and length(${table.boundaryPolicyVersion}) between 1 and 128 and length(${table.boundaryEvidenceDigest}) = 64 and ${table.boundaryEvidenceDigest} not glob '*[^0-9a-f]*' and length(${table.unrecoveredSourceRangesDigest}) = 64 and ${table.unrecoveredSourceRangesDigest} not glob '*[^0-9a-f]*' and length(${table.manifestDigest}) = 64 and ${table.manifestDigest} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const dvdTitleIdentities = sqliteTable(
  "dvd_title_identities",
  {
    id: text("id").$type<DvdTitleIdentityId>().notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
  },
  (table) => [
    check("dvd_title_identities_id_not_null", sql`${table.id} is not null`),
    index("dvd_title_identities_archive_idx").on(
      table.originalDiscArchiveId,
      table.createdAt,
      table.id,
    ),
  ],
);

export const dvdTitleIdentitySets = sqliteTable(
  "dvd_title_identity_sets",
  {
    manifestId: text("manifest_id")
      .notNull()
      .primaryKey()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    manifestRevision: integer("manifest_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    observationSetDigest: text("observation_set_digest").notNull(),
    policyVersion: text("policy_version").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "dvd_title_identity_sets_manifest_id_not_null",
      sql`${table.manifestId} is not null`,
    ),
    uniqueIndex("dvd_title_identity_sets_archive_revision_unique").on(
      table.originalDiscArchiveId,
      table.manifestRevision,
    ),
    check(
      "dvd_title_identity_sets_checkpoint_check",
      sql`typeof(${table.manifestRevision}) = 'integer' and ${table.manifestRevision} > 0 and length(${table.manifestDigest}) = 64 and ${table.manifestDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_title_identity_sets_evidence_check",
      sql`length(${table.observationSetDigest}) = 64 and ${table.observationSetDigest} not glob '*[^0-9a-f]*' and length(${table.policyVersion}) between 1 and 128`,
    ),
  ],
);

export const dvdTitleIdentityObservations = sqliteTable(
  "dvd_title_identity_observations",
  {
    id: text("id")
      .$type<DvdTitleIdentityObservationId>()
      .notNull()
      .primaryKey(),
    manifestId: text("manifest_id")
      .notNull()
      .references(() => dvdTitleIdentitySets.manifestId, {
        onDelete: "restrict",
      }),
    titleIdentityId: text("title_identity_id")
      .$type<DvdTitleIdentityId>()
      .notNull()
      .references(() => dvdTitleIdentities.id, { onDelete: "restrict" }),
    previousObservationId: text("previous_observation_id")
      .$type<DvdTitleIdentityObservationId>()
      .references((): AnySQLiteColumn => dvdTitleIdentityObservations.id, {
        onDelete: "restrict",
      }),
    displayTitleNumber: integer("display_title_number").notNull(),
    navigation: text("navigation", { mode: "json" }).$type<{
      videoTitleSetNumber: number;
      titleSetTitleNumber: number;
      programChainNumber: number;
    }>().notNull(),
    selectedPath: text("selected_path", { mode: "json" })
      .$type<readonly DvdTitleIdentitySelectedPathEntry[]>()
      .notNull(),
    angleNumber: integer("angle_number").notNull(),
    angleCount: integer("angle_count").notNull(),
    chapterStart: integer("chapter_start").notNull(),
    chapterEnd: integer("chapter_end").notNull(),
    chapterCount: integer("chapter_count").notNull(),
    sourceExtents: text("source_extents", { mode: "json" })
      .$type<readonly UnreadableSectorRange[]>()
      .notNull(),
    contentDigest: text("content_digest").notNull(),
    continuityResult: text("continuity_result", {
      enum: ["initial", "proved", "uncertain", "new"],
    }).$type<DvdTitleIdentityContinuityResult>().notNull(),
    continuityPolicyVersion: text("continuity_policy_version").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "dvd_title_identity_observations_id_not_null",
      sql`${table.id} is not null`,
    ),
    uniqueIndex("dvd_title_identity_observations_set_identity_unique").on(
      table.manifestId,
      table.titleIdentityId,
    ),
    index("dvd_title_identity_observations_content_idx").on(
      table.manifestId,
      table.contentDigest,
    ),
    check(
      "dvd_title_identity_observations_number_check",
      sql`typeof(${table.displayTitleNumber}) = 'integer' and ${table.displayTitleNumber} > 0 and typeof(${table.angleNumber}) = 'integer' and ${table.angleNumber} > 0 and typeof(${table.angleCount}) = 'integer' and ${table.angleCount} >= ${table.angleNumber} and typeof(${table.chapterStart}) = 'integer' and ${table.chapterStart} > 0 and typeof(${table.chapterEnd}) = 'integer' and ${table.chapterEnd} >= ${table.chapterStart} and typeof(${table.chapterCount}) = 'integer' and ${table.chapterCount} >= ${table.chapterEnd}`,
    ),
    check(
      "dvd_title_identity_observations_json_check",
      sql`json_valid(${table.navigation}) and json_type(${table.navigation}) = 'object' and json_valid(${table.selectedPath}) and json_type(${table.selectedPath}) = 'array' and json_array_length(${table.selectedPath}) > 0 and json_valid(${table.sourceExtents}) and json_type(${table.sourceExtents}) = 'array' and json_array_length(${table.sourceExtents}) > 0`,
    ),
    check(
      "dvd_title_identity_observations_continuity_check",
      sql`${table.continuityResult} in ('initial', 'proved', 'uncertain', 'new') and ((${table.continuityResult} in ('proved', 'uncertain') and ${table.previousObservationId} is not null) or (${table.continuityResult} in ('initial', 'new') and ${table.previousObservationId} is null)) and length(${table.continuityPolicyVersion}) between 1 and 128 and length(${table.contentDigest}) = 64 and ${table.contentDigest} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const dvdTitleIdentitySelectionBindings = sqliteTable(
  "dvd_title_identity_selection_bindings",
  {
    titleIdentityId: text("title_identity_id")
      .$type<DvdTitleIdentityId>()
      .notNull()
      .references(() => dvdTitleIdentities.id, { onDelete: "restrict" }),
    discSelectionId: text("disc_selection_id")
      .$type<DiscSelectionId>()
      .notNull()
      .references(() => discSelections.id, { onDelete: "restrict" }),
    lastObservationId: text("last_observation_id")
      .$type<DvdTitleIdentityObservationId>()
      .notNull()
      .references(() => dvdTitleIdentityObservations.id, {
        onDelete: "restrict",
      }),
    state: text("state", {
      enum: ["mapped", "needs_mapping_review"],
    }).$type<Exclude<DvdTitleIdentityMappingState, "unmapped">>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: "dvd_title_identity_selection_bindings_pk",
      columns: [table.titleIdentityId, table.discSelectionId],
    }),
    uniqueIndex("dvd_title_identity_selection_bindings_selection_unique").on(
      table.discSelectionId,
    ),
    check(
      "dvd_title_identity_selection_bindings_state_check",
      sql`${table.state} in ('mapped', 'needs_mapping_review')`,
    ),
  ],
);

export const dvdArchiveEvidenceHeaders = sqliteTable(
  "dvd_archive_evidence_headers",
  {
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .primaryKey()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    sourceArchiveJobId: text("source_archive_job_id")
      .$type<ArchiveJobId>()
      .notNull()
      .references(() => archiveJobs.id, { onDelete: "restrict" }),
    evidenceFormat: text("evidence_format", {
      enum: DVD_ARCHIVE_EVIDENCE_FORMATS,
    }).$type<DvdArchiveEvidenceFormat>().notNull(),
    boundaryPolicyVersion: text("boundary_policy_version").notNull(),
    boundaryReportedSizeBytes: integer("boundary_reported_size_bytes")
      .notNull(),
    boundaryPublishedSizeBytes: integer("boundary_published_size_bytes")
      .notNull(),
    boundaryEvidenceDigest: text("boundary_evidence_digest").notNull(),
    sectorSizeBytes: integer("sector_size_bytes").notNull(),
    acceptedEndLbaExclusive: integer("accepted_end_lba_exclusive").notNull(),
    currentManifestId: text("current_manifest_id")
      .notNull()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    currentManifestRevision: integer("current_manifest_revision").notNull(),
    currentManifestDigest: text("current_manifest_digest").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "dvd_archive_evidence_headers_archive_id_not_null",
      sql`${table.originalDiscArchiveId} is not null`,
    ),
    uniqueIndex("dvd_archive_evidence_headers_job_unique")
      .on(table.sourceArchiveJobId),
    check(
      "dvd_archive_evidence_headers_format_check",
      sql`${table.evidenceFormat} in (${sqliteStringLiterals(DVD_ARCHIVE_EVIDENCE_FORMATS)})`,
    ),
    check(
      "dvd_archive_evidence_headers_extent_check",
      sql`typeof(${table.acceptedEndLbaExclusive}) = 'integer' and ${table.acceptedEndLbaExclusive} > 0`,
    ),
    check(
      "dvd_archive_evidence_headers_boundary_check",
      sql`length(${table.boundaryPolicyVersion}) between 1 and 128 and length(${table.boundaryEvidenceDigest}) = 64 and ${table.boundaryEvidenceDigest} not glob '*[^0-9a-f]*' and ${table.sectorSizeBytes} = 2048 and typeof(${table.boundaryReportedSizeBytes}) = 'integer' and ${table.boundaryReportedSizeBytes} > 0 and typeof(${table.boundaryPublishedSizeBytes}) = 'integer' and ${table.boundaryPublishedSizeBytes} = ${table.acceptedEndLbaExclusive} * ${table.sectorSizeBytes} and ${table.boundaryPublishedSizeBytes} <= ${table.boundaryReportedSizeBytes}`,
    ),
    check(
      "dvd_archive_evidence_headers_current_revision_check",
      sql`typeof(${table.currentManifestRevision}) = 'integer' and ${table.currentManifestRevision} > 0 and length(${table.currentManifestDigest}) = 64 and ${table.currentManifestDigest} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const dvdStructuralAssessments = sqliteTable(
  "dvd_structural_assessments",
  {
    id: text("id").notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    manifestId: text("manifest_id")
      .notNull()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    manifestRevision: integer("manifest_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    acceptedEndLbaExclusive: integer("accepted_end_lba_exclusive")
      .notNull(),
    policyVersion: text("policy_version").notNull(),
    validity: text("validity")
      .$type<DvdStructuralValidity>()
      .notNull(),
    findings: text("findings", { mode: "json" })
      .$type<readonly DvdStructuralFindingInput[]>()
      .notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("dvd_structural_assessments_checkpoint_idx").on(
      table.originalDiscArchiveId,
      table.manifestRevision,
      table.createdAt,
      table.id,
    ),
    check(
      "dvd_structural_assessments_identity_check",
      sql`length(${table.id}) = 90 and substr(${table.id}, 1, 26) = 'dvd-structural-assessment:' and substr(${table.id}, 27) not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_structural_assessments_checkpoint_check",
      sql`typeof(${table.manifestRevision}) = 'integer' and ${table.manifestRevision} > 0 and length(${table.manifestDigest}) = 64 and ${table.manifestDigest} not glob '*[^0-9a-f]*' and typeof(${table.acceptedEndLbaExclusive}) = 'integer' and ${table.acceptedEndLbaExclusive} > 0`,
    ),
    check(
      "dvd_structural_assessments_policy_check",
      sql`${table.policyVersion} = 'dvd-structural-assessment-v1'`,
    ),
    check(
      "dvd_structural_assessments_validity_check",
      sql`${table.validity} in ('valid', 'invalid', 'unknown')`,
    ),
    check(
      "dvd_structural_assessments_findings_check",
      sql`json_valid(${table.findings}) and json_type(${table.findings}) = 'array' and json_array_length(${table.findings}) = 3`,
    ),
  ],
);

export const dvdStructuralCheckAttempts = sqliteTable(
  "dvd_structural_check_attempts",
  {
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    manifestId: text("manifest_id")
      .notNull()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    manifestRevision: integer("manifest_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    acceptedEndLbaExclusive: integer("accepted_end_lba_exclusive")
      .notNull(),
    outcome: text("outcome", { enum: ["completed", "failed"] })
      .notNull(),
    assessmentId: text("assessment_id")
      .references(() => dvdStructuralAssessments.id, {
        onDelete: "restrict",
      }),
    findings: text("findings", { mode: "json" })
      .$type<readonly DvdStructuralFindingInput[]>(),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: createdAt(),
  },
  (table) => [
    index("dvd_structural_check_attempts_checkpoint_idx").on(
      table.originalDiscArchiveId,
      table.manifestRevision,
      table.sequence,
    ),
    index("dvd_structural_check_attempts_current_completed_idx").on(
      table.originalDiscArchiveId,
      table.manifestId,
      table.outcome,
      table.sequence,
    ),
    check(
      "dvd_structural_check_attempts_checkpoint_check",
      sql`typeof(${table.manifestRevision}) = 'integer' and ${table.manifestRevision} > 0 and length(${table.manifestDigest}) = 64 and ${table.manifestDigest} not glob '*[^0-9a-f]*' and typeof(${table.acceptedEndLbaExclusive}) = 'integer' and ${table.acceptedEndLbaExclusive} > 0`,
    ),
    check(
      "dvd_structural_check_attempts_outcome_check",
      sql`${table.outcome} in ('completed', 'failed')`,
    ),
    check(
      "dvd_structural_check_attempts_shape_check",
      sql`(${table.outcome} = 'completed' and ${table.assessmentId} is not null and ${table.findings} is not null and json_valid(${table.findings}) and json_type(${table.findings}) = 'array' and json_array_length(${table.findings}) = 3 and ${table.failureCode} is null and ${table.failureMessage} is null) or (${table.outcome} = 'failed' and ${table.assessmentId} is null and ${table.findings} is null and typeof(${table.failureCode}) = 'text' and length(${table.failureCode}) between 1 and 128 and typeof(${table.failureMessage}) = 'text' and length(${table.failureMessage}) between 1 and 512)`,
    ),
  ],
);

export const dvdTitleDamageAssessments = sqliteTable(
  "dvd_title_damage_assessments",
  {
    id: text("id").notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    manifestId: text("manifest_id")
      .notNull()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    manifestRevision: integer("manifest_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    acceptedEndLbaExclusive: integer("accepted_end_lba_exclusive")
      .notNull(),
    titleIdentityReviewSetIdentity: text(
      "title_identity_review_set_identity",
    ).notNull(),
    catalogMappingProjectionId: text("catalog_mapping_projection_id"),
    structuralAssessmentIdentity: text("structural_assessment_identity")
      .notNull()
      .references(() => dvdStructuralAssessments.id, {
        onDelete: "restrict",
      }),
    policyVersion: text("policy_version").notNull(),
    titleMappings: text("title_mappings", { mode: "json" })
      .$type<readonly PersistedDvdTitleDamageMappingInput[]>()
      .notNull(),
    sourceContinuity: text("source_continuity", { mode: "json" })
      .$type<DvdTitleDamageSourceContinuityInput>(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "dvd_title_damage_assessments_id_not_null",
      sql`${table.id} is not null`,
    ),
    check(
      "dvd_title_damage_assessments_identity_check",
      sql`length(${table.id}) = 92 and substr(${table.id}, 1, 28) = 'dvd-title-damage-assessment:' and substr(${table.id}, 29) not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_title_damage_assessments_checkpoint_check",
      sql`typeof(${table.manifestRevision}) = 'integer' and ${table.manifestRevision} > 0 and length(${table.manifestDigest}) = 64 and ${table.manifestDigest} not glob '*[^0-9a-f]*' and typeof(${table.acceptedEndLbaExclusive}) = 'integer' and ${table.acceptedEndLbaExclusive} > 0`,
    ),
    check(
      "dvd_title_damage_assessments_dependency_check",
      sql`length(${table.titleIdentityReviewSetIdentity}) = 64 and ${table.titleIdentityReviewSetIdentity} not glob '*[^0-9a-f]*' and length(${table.structuralAssessmentIdentity}) = 90 and substr(${table.structuralAssessmentIdentity}, 1, 26) = 'dvd-structural-assessment:' and substr(${table.structuralAssessmentIdentity}, 27) not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_title_damage_assessments_catalog_mapping_projection_check",
      sql`${table.catalogMappingProjectionId} is null or (length(${table.catalogMappingProjectionId}) = 64 and ${table.catalogMappingProjectionId} not glob '*[^0-9a-f]*')`,
    ),
    check(
      "dvd_title_damage_assessments_policy_check",
      sql`${table.policyVersion} = 'dvd-title-damage-assessment-v1'`,
    ),
    check(
      "dvd_title_damage_assessments_mappings_check",
      sql`json_valid(${table.titleMappings}) and json_type(${table.titleMappings}) = 'array'`,
    ),
    check(
      "dvd_title_damage_assessments_source_continuity_check",
      sql`${table.sourceContinuity} is null or (json_valid(${table.sourceContinuity}) and json_type(${table.sourceContinuity}) = 'object')`,
    ),
  ],
);

export const dvdTitleDamageAssessmentAttempts = sqliteTable(
  "dvd_title_damage_assessment_attempts",
  {
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    assessmentId: text("assessment_id")
      .notNull()
      .references(() => dvdTitleDamageAssessments.id, {
        onDelete: "restrict",
      }),
    createdAt: createdAt(),
  },
  (table) => [
    index("dvd_title_damage_assessment_attempts_archive_sequence_idx").on(
      table.originalDiscArchiveId,
      table.sequence,
    ),
    check(
      "dvd_title_damage_assessment_attempts_identity_check",
      sql`length(${table.assessmentId}) = 92 and substr(${table.assessmentId}, 1, 28) = 'dvd-title-damage-assessment:' and substr(${table.assessmentId}, 29) not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const dvdArchiveRecoveryReads = sqliteTable(
  "dvd_archive_recovery_reads",
  {
    id: text("id").notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    fromManifestId: text("from_manifest_id")
      .notNull()
      .references(() => dvdArchiveEvidenceManifests.id, {
        onDelete: "restrict",
      }),
    fromManifestRevision: integer("from_manifest_revision").notNull(),
    startLba: integer("start_lba").notNull(),
    sectorCount: integer("sector_count").notNull(),
    outcome: text("outcome", { enum: ["recovered", "failed"] }).notNull(),
    fromClassification: text("from_classification", {
      enum: ["skipped_untested", "individually_failed"],
    }).$type<DvdUnrecoveredSourceClassification>()
      .notNull()
      .default("individually_failed"),
    meaningfulTransition: integer("meaningful_transition", {
      mode: "boolean",
    }).notNull().default(true),
    verificationId: text("verification_id")
      .$type<DvdDiscVerificationId>()
      .references(() => dvdDiscVerifications.id, { onDelete: "restrict" }),
    discConfirmationId: text("disc_confirmation_id")
      .$type<DvdDiscConfirmationId>()
      .references(() => dvdDiscConfirmations.id, { onDelete: "restrict" }),
    evidenceDigest: text("evidence_digest").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("dvd_archive_recovery_reads_archive_revision_idx").on(
      table.originalDiscArchiveId,
      table.fromManifestRevision,
    ),
    index("dvd_archive_recovery_reads_archive_transition_revision_idx").on(
      table.originalDiscArchiveId,
      table.meaningfulTransition,
      table.fromManifestRevision,
    ),
    index("dvd_archive_recovery_reads_confirmation_outcome_lba_idx").on(
      table.discConfirmationId,
      table.outcome,
      table.startLba,
    ),
    check("dvd_archive_recovery_reads_id_not_null", sql`${table.id} is not null`),
    check(
      "dvd_archive_recovery_reads_revision_check",
      sql`typeof(${table.fromManifestRevision}) = 'integer' and ${table.fromManifestRevision} > 0`,
    ),
    check(
      "dvd_archive_recovery_reads_sector_check",
      sql`typeof(${table.startLba}) = 'integer' and ${table.startLba} >= 0 and ${table.sectorCount} = 1`,
    ),
    check(
      "dvd_archive_recovery_reads_outcome_check",
      sql`${table.outcome} in ('recovered', 'failed') and length(${table.evidenceDigest}) = 64 and ${table.evidenceDigest} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const archiveRecoveries = sqliteTable(
  "archive_recoveries",
  {
    id: text("id").$type<ArchiveRecoveryId>().notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    attemptId: text("attempt_id")
      .$type<ArchiveRecoveryAttemptId>()
      .notNull(),
    attemptOrdinal: integer("attempt_ordinal").notNull(),
    status: text("status", { enum: ARCHIVE_RECOVERY_STATUSES })
      .$type<ArchiveRecoveryStatus>()
      .notNull(),
    pauseReason: text("pause_reason", {
      enum: ARCHIVE_RECOVERY_PAUSE_REASONS,
    }).$type<ArchiveRecoveryPauseReason>(),
    passHistory: text("pass_history", { mode: "json" })
      .$type<readonly ArchiveRecoveryPassSummary[]>()
      .notNull()
      .default(sql`'[]'`),
    resumeOperationId: text("resume_operation_id")
      .$type<ArchiveRecoveryResumeOperationId>(),
    resumeRequestedAt: integer("resume_requested_at", {
      mode: "timestamp_ms",
    }),
    resumeCheckpointRevision: integer("resume_checkpoint_revision"),
    resumeCheckpointDigest: text("resume_checkpoint_digest"),
    speedMode: text("speed_mode", {
      enum: ARCHIVE_RECOVERY_SPEED_MODES,
    }).$type<ArchiveRecoverySpeedMode>(),
    speedRequestResult: text("speed_request_result", { mode: "json" })
      .$type<ArchiveRecoverySpeedRequestResult>(),
    stopOperationId: text("stop_operation_id")
      .$type<ArchiveRecoveryStopOperationId>(),
    stopRequestedAt: integer("stop_requested_at", { mode: "timestamp_ms" }),
    stoppedAt: integer("stopped_at", { mode: "timestamp_ms" }),
    faultCode: text("fault_code").$type<ArchiveRecoveryFaultCode>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("archive_recoveries_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("archive_recoveries_archive_unique")
      .on(table.originalDiscArchiveId),
    uniqueIndex("archive_recoveries_identity_unique")
      .on(table.id, table.originalDiscArchiveId),
    uniqueIndex("archive_recoveries_attempt_unique")
      .on(table.id, table.originalDiscArchiveId, table.attemptId),
    check(
      "archive_recoveries_attempt_ordinal_check",
      sql`typeof(${table.attemptOrdinal}) = 'integer' and ${table.attemptOrdinal} > 0`,
    ),
    check(
      "archive_recoveries_status_check",
      sql`${table.status} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_STATUSES)})`,
    ),
    check(
      "archive_recoveries_pause_check",
      sql`(${table.status} = 'paused' and ${table.pauseReason} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_PAUSE_REASONS)})) or (${table.status} <> 'paused' and ${table.pauseReason} is null)`,
    ),
    check(
      "archive_recoveries_pass_history_check",
      sql`json_valid(${table.passHistory}) and json_type(${table.passHistory}) = 'array' and json_array_length(${table.passHistory}) <= 16`,
    ),
    check(
      "archive_recoveries_resume_check",
      sql`(${table.resumeOperationId} is null and ${table.resumeRequestedAt} is null and ${table.resumeCheckpointRevision} is null and ${table.resumeCheckpointDigest} is null and ${table.speedMode} is null and ${table.speedRequestResult} is null) or (${table.resumeOperationId} is not null and ${table.resumeRequestedAt} is not null and typeof(${table.resumeCheckpointRevision}) = 'integer' and ${table.resumeCheckpointRevision} > 0 and length(${table.resumeCheckpointDigest}) = 64 and ${table.resumeCheckpointDigest} not glob '*[^0-9a-f]*' and ${table.speedMode} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_SPEED_MODES)}) and (${table.speedRequestResult} is null or (json_valid(${table.speedRequestResult}) and json_type(${table.speedRequestResult}) = 'object')))`,
    ),
    check(
      "archive_recoveries_stop_check",
      sql`(${table.status} = 'stopping' and ${table.stopOperationId} is not null and ${table.stopRequestedAt} is not null and ${table.stoppedAt} is null) or (${table.status} = 'stopped' and ${table.stopOperationId} is not null and ${table.stopRequestedAt} is not null and ${table.stoppedAt} is not null) or (${table.status} = 'faulted' and ${table.stoppedAt} is null and ((${table.stopOperationId} is null and ${table.stopRequestedAt} is null) or (${table.stopOperationId} is not null and ${table.stopRequestedAt} is not null))) or (${table.status} not in ('stopping', 'stopped', 'faulted') and ${table.stopOperationId} is null and ${table.stopRequestedAt} is null and ${table.stoppedAt} is null)`,
    ),
    check(
      "archive_recoveries_fault_check",
      sql`(${table.status} = 'faulted' and ${table.faultCode} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_FAULT_CODES)})) or (${table.status} <> 'faulted' and ${table.faultCode} is null)`,
    ),
  ],
);

export const catalogReviewEvidenceChoices = sqliteTable(
  "catalog_review_evidence_choices",
  {
    id: text("id").$type<CatalogReviewChoiceId>().notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    choice: text("choice", { enum: ["archive_only", "reopen"] })
      .notNull(),
    catalogRevision: integer("catalog_revision", { mode: "timestamp_ms" })
      .notNull(),
    checkpointRevision: integer("checkpoint_revision").notNull(),
    checkpointDigest: text("checkpoint_digest").notNull(),
    archiveRecoveryId: text("archive_recovery_id")
      .$type<ArchiveRecoveryId>()
      .notNull(),
    archiveRecoveryAttemptId: text("archive_recovery_attempt_id")
      .$type<ArchiveRecoveryAttemptId>()
      .notNull(),
    archiveRecoveryStatus: text("archive_recovery_status", {
      enum: ARCHIVE_RECOVERY_STATUSES,
    }).$type<ArchiveRecoveryStatus>().notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [
        table.archiveRecoveryId,
        table.originalDiscArchiveId,
      ],
      foreignColumns: [
        archiveRecoveries.id,
        archiveRecoveries.originalDiscArchiveId,
      ],
      name: "catalog_review_evidence_choices_recovery_fk",
    }).onDelete("restrict"),
    check(
      "catalog_review_evidence_choices_id_not_null",
      sql`${table.id} is not null`,
    ),
    index("catalog_review_evidence_choices_archive_revision_idx").on(
      table.originalDiscArchiveId,
      table.catalogRevision,
      table.id,
    ),
    check(
      "catalog_review_evidence_choices_choice_check",
      sql`${table.choice} in ('archive_only', 'reopen')`,
    ),
    check(
      "catalog_review_evidence_choices_checkpoint_revision_check",
      sql`typeof(${table.checkpointRevision}) = 'integer' and ${table.checkpointRevision} > 0`,
    ),
    check(
      "catalog_review_evidence_choices_checkpoint_digest_check",
      sql`length(${table.checkpointDigest}) = 64 and ${table.checkpointDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "catalog_review_evidence_choices_recovery_identity_check",
      sql`length(trim(${table.archiveRecoveryId})) > 0 and length(trim(${table.archiveRecoveryAttemptId})) > 0`,
    ),
    check(
      "catalog_review_evidence_choices_recovery_status_check",
      sql`${table.archiveRecoveryStatus} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_STATUSES)})`,
    ),
    check(
      "catalog_review_evidence_choices_timestamp_check",
      sql`typeof(${table.catalogRevision}) = 'integer' and typeof(${table.recordedAt}) = 'integer'`,
    ),
  ],
);

export const dvdTitleDamageDecisions = sqliteTable(
  "dvd_title_damage_decisions",
  {
    id: text("id").$type<DvdTitleDamageDecisionId>().notNull().primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => originalDiscArchives.id, { onDelete: "restrict" }),
    decision: text("decision", {
      enum: ["accepted", "not_required", "withdrawn"],
    }).notNull(),
    acceptedDecisionId: text("accepted_decision_id")
      .$type<DvdTitleDamageDecisionId>(),
    operator: text("operator").notNull(),
    catalogRevision: integer("catalog_revision", { mode: "timestamp_ms" })
      .notNull(),
    checkpointRevision: integer("checkpoint_revision").notNull(),
    checkpointDigest: text("checkpoint_digest").notNull(),
    assessmentIdentity: text("assessment_identity").notNull(),
    assessmentAttemptSequence: integer("assessment_attempt_sequence")
      .notNull(),
    reviewSetIdentity: text("review_set_identity").notNull(),
    catalogMappingProjectionId: text("catalog_mapping_projection_id")
      .notNull(),
    reviewedContentIdentity: text("reviewed_content_identity").notNull(),
    excludedTitleIdentityIds: text("excluded_title_identity_ids", {
      mode: "json",
    }).$type<readonly DvdTitleIdentityId[]>().notNull(),
    mainFeatureResolutions: text("main_feature_resolutions", {
      mode: "json",
    }).$type<readonly {
      discSelectionId: DiscSelectionId;
      titleIdentityId: DvdTitleIdentityId;
    }[]>().notNull(),
    snapshot: text("snapshot", { mode: "json" })
      .$type<import("../types.js").DvdTitleDamageDecisionSnapshot>()
      .notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check("dvd_title_damage_decisions_id_not_null", sql`${table.id} is not null`),
    index("dvd_title_damage_decisions_archive_recorded_idx").on(
      table.originalDiscArchiveId,
      table.recordedAt,
      table.id,
    ),
    check(
      "dvd_title_damage_decisions_decision_check",
      sql`${table.decision} in ('accepted', 'not_required', 'withdrawn') and ((${table.decision} = 'withdrawn' and ${table.acceptedDecisionId} is not null) or (${table.decision} <> 'withdrawn' and ${table.acceptedDecisionId} is null))`,
    ),
    foreignKey({
      name: "dvd_title_damage_decisions_accepted_decision_fk",
      columns: [table.acceptedDecisionId],
      foreignColumns: [table.id],
    }).onDelete("restrict"),
    check(
      "dvd_title_damage_decisions_operator_check",
      sql`length(trim(${table.operator})) between 1 and 128`,
    ),
    check(
      "dvd_title_damage_decisions_checkpoint_check",
      sql`typeof(${table.checkpointRevision}) = 'integer' and ${table.checkpointRevision} > 0 and length(${table.checkpointDigest}) = 64 and ${table.checkpointDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_title_damage_decisions_identities_check",
      sql`length(${table.assessmentIdentity}) between 1 and 128 and typeof(${table.assessmentAttemptSequence}) = 'integer' and ${table.assessmentAttemptSequence} > 0 and length(${table.reviewSetIdentity}) = 64 and ${table.reviewSetIdentity} not glob '*[^0-9a-f]*' and length(${table.catalogMappingProjectionId}) = 64 and ${table.catalogMappingProjectionId} not glob '*[^0-9a-f]*' and length(${table.reviewedContentIdentity}) = 64 and ${table.reviewedContentIdentity} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_title_damage_decisions_json_check",
      sql`json_valid(${table.excludedTitleIdentityIds}) and json_type(${table.excludedTitleIdentityIds}) = 'array' and json_valid(${table.mainFeatureResolutions}) and json_type(${table.mainFeatureResolutions}) = 'array' and json_valid(${table.snapshot}) and json_type(${table.snapshot}) = 'object'`,
    ),
  ],
);

export const archiveRecoveryWork = sqliteTable(
  "archive_recovery_work",
  {
    archiveRecoveryId: text("archive_recovery_id")
      .$type<ArchiveRecoveryId>()
      .notNull()
      .primaryKey(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .unique()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    attemptId: text("attempt_id")
      .$type<ArchiveRecoveryAttemptId>()
      .notNull(),
    status: text("status", { enum: ARCHIVE_RECOVERY_WORK_STATUSES })
      .$type<ArchiveRecoveryWorkStatus>()
      .notNull(),
    verificationId: text("verification_id")
      .$type<DvdDiscVerificationId>(),
    discConfirmationId: text("disc_confirmation_id")
      .$type<DvdDiscConfirmationId>()
      .references(() => dvdDiscConfirmations.id, { onDelete: "restrict" }),
    requestedAt: integer("requested_at", { mode: "timestamp_ms" }),
    claimedBy: text("claimed_by"),
    claimToken: text("claim_token").$type<ArchiveRecoveryClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    passNumber: integer("pass_number").notNull().default(1),
    passDirection: text("pass_direction", {
      enum: ARCHIVE_RECOVERY_PASS_DIRECTIONS,
    }).$type<ArchiveRecoveryPassDirection>().notNull().default("forward"),
    passStartedAt: integer("pass_started_at", { mode: "timestamp_ms" }),
    passStartedManifestRevision: integer("pass_started_manifest_revision"),
    passInitialUnrecoveredSectorCount: integer(
      "pass_initial_unrecovered_sector_count",
    ),
    passRecoveredSectorCount: integer("pass_recovered_sector_count")
      .notNull()
      .default(0),
    passObservationCount: integer("pass_observation_count"),
    passPositiveIntervalCount: integer("pass_positive_interval_count"),
    passMinimumIntervalMs: integer("pass_minimum_interval_ms"),
    passMaximumIntervalMs: integer("pass_maximum_interval_ms"),
    passLastObservedAt: integer("pass_last_observed_at", {
      mode: "timestamp_ms",
    }),
    passCursorLba: integer("pass_cursor_lba"),
    admittedDevicePath: text("admitted_device_path"),
    admittedDeviceId: text("admitted_device_id"),
    admittedDeviceInode: text("admitted_device_inode"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      columns: [
        table.archiveRecoveryId,
        table.originalDiscArchiveId,
        table.attemptId,
      ],
      foreignColumns: [
        archiveRecoveries.id,
        archiveRecoveries.originalDiscArchiveId,
        archiveRecoveries.attemptId,
      ],
      name: "archive_recovery_work_attempt_fk",
    }).onDelete("restrict"),
    index("archive_recovery_work_queue_idx")
      .on(table.status, table.requestedAt, table.createdAt),
    check(
      "archive_recovery_work_id_not_null",
      sql`${table.archiveRecoveryId} is not null`,
    ),
    check(
      "archive_recovery_work_status_check",
      sql`${table.status} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_WORK_STATUSES)})`,
    ),
    check(
      "archive_recovery_work_claim_check",
      sql`(${table.status} = 'requested' and ${table.requestedAt} is not null and ${table.claimedBy} is null and ${table.claimToken} is null and ${table.claimedAt} is null) or (${table.status} = 'claimed' and ${table.claimedBy} is not null and ${table.claimToken} is not null and ${table.claimedAt} is not null)`,
    ),
    check(
      "archive_recovery_work_cursor_check",
      sql`${table.passCursorLba} is null or (typeof(${table.passCursorLba}) = 'integer' and ${table.passCursorLba} >= 0)`,
    ),
    check(
      "archive_recovery_work_pass_check",
      sql`typeof(${table.passNumber}) = 'integer' and ${table.passNumber} > 0 and ${table.passDirection} in (${sqliteStringLiterals(ARCHIVE_RECOVERY_PASS_DIRECTIONS)}) and ((${table.passStartedAt} is null and ${table.passInitialUnrecoveredSectorCount} is null and ${table.passRecoveredSectorCount} = 0 and ${table.passCursorLba} is null) or (${table.passStartedAt} is not null and typeof(${table.passInitialUnrecoveredSectorCount}) = 'integer' and ${table.passInitialUnrecoveredSectorCount} > 0 and typeof(${table.passRecoveredSectorCount}) = 'integer' and ${table.passRecoveredSectorCount} between 0 and ${table.passInitialUnrecoveredSectorCount}))`,
    ),
    check(
      "archive_recovery_work_device_identity_check",
      sql`(${table.admittedDevicePath} is null and ${table.admittedDeviceId} is null and ${table.admittedDeviceInode} is null) or (${table.status} = 'claimed' and ${table.admittedDevicePath} is not null and length(${table.admittedDevicePath}) > 0 and ${table.admittedDeviceId} is not null and length(${table.admittedDeviceId}) > 0 and ${table.admittedDeviceInode} is not null and length(${table.admittedDeviceInode}) > 0)`,
    ),
  ],
);

export const dvdRecoveryReconciliations = sqliteTable(
  "dvd_recovery_reconciliations",
  {
    id: text("id").$type<DvdRecoveryReconciliationId>().notNull().primaryKey(),
    archiveRecoveryId: text("archive_recovery_id")
      .$type<ArchiveRecoveryId>()
      .notNull(),
    attemptOrdinal: integer("attempt_ordinal").notNull(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull(),
    status: text("status").$type<DvdRecoveryReconciliationStatus>().notNull(),
    phase: text("phase").$type<DvdRecoveryReconciliationPhase>().notNull(),
    outcome: text("outcome").$type<DvdRecoveryReconciliationOutcome>(),
    evidence: text("evidence", { mode: "json" })
      .$type<DvdRecoveryReconciliationEvidence>(),
    failureCode: text("failure_code").$type<
      "CONSISTENCY_FAULT" |
      "WRITER_NOT_QUIESCENT" |
      "STORAGE_UNSUPPORTED"
    >(),
    workerExecutionId: text("worker_execution_id"),
    claimToken: text("claim_token")
      .$type<DvdRecoveryReconciliationClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      columns: [table.archiveRecoveryId, table.originalDiscArchiveId],
      foreignColumns: [
        archiveRecoveries.id,
        archiveRecoveries.originalDiscArchiveId,
      ],
      name: "dvd_recovery_reconciliations_recovery_archive_fk",
    }).onDelete("restrict"),
    uniqueIndex("dvd_recovery_reconciliations_active_unique")
      .on(table.archiveRecoveryId)
      .where(sql`${table.status} in ('queued', 'running')`),
    uniqueIndex("dvd_recovery_reconciliations_attempt_unique")
      .on(table.archiveRecoveryId, table.attemptOrdinal),
    index("dvd_recovery_reconciliations_status_created_idx")
      .on(table.status, table.createdAt, table.id),
    index("dvd_recovery_reconciliations_recovery_created_idx")
      .on(table.archiveRecoveryId, table.createdAt, table.id),
    check(
      "dvd_recovery_reconciliations_id_not_null",
      sql`${table.id} is not null`,
    ),
    check(
      "dvd_recovery_reconciliations_attempt_ordinal_check",
      sql`typeof(${table.attemptOrdinal}) = 'integer' and ${table.attemptOrdinal} > 0`,
    ),
    check(
      "dvd_recovery_reconciliations_status_check",
      sql`${table.status} in ('queued', 'running', 'completed', 'failed')`,
    ),
    check(
      "dvd_recovery_reconciliations_phase_check",
      sql`${table.phase} in ('queued', 'examining', 'rolling_back', 'projecting', 'cleaning_up', 'completed')`,
    ),
    check(
      "dvd_recovery_reconciliations_result_check",
      sql`(${table.status} in ('queued', 'running') and ${table.outcome} is null and ${table.evidence} is null and ${table.failureCode} is null and ${table.completedAt} is null) or (${table.status} = 'completed' and ${table.phase} = 'completed' and ${table.outcome} in ('already_consistent', 'rolled_back', 'rolled_forward', 'cleaned_up') and ${table.evidence} is not null and json_valid(${table.evidence}) and json_type(${table.evidence}) = 'object' and ${table.failureCode} is null and ${table.completedAt} is not null) or (${table.status} = 'failed' and ${table.phase} = 'completed' and ${table.outcome} is null and ${table.evidence} is null and ${table.failureCode} in ('CONSISTENCY_FAULT', 'WRITER_NOT_QUIESCENT', 'STORAGE_UNSUPPORTED') and ${table.completedAt} is not null)`,
    ),
    check(
      "dvd_recovery_reconciliations_claim_check",
      sql`(${table.status} = 'running' and ${table.workerExecutionId} is not null and ${table.claimToken} is not null and ${table.claimedAt} is not null and ${table.startedAt} is not null and ${table.phase} <> 'queued' and ${table.phase} <> 'completed') or (${table.status} <> 'running' and ${table.claimToken} is null and ${table.claimedAt} is null)`,
    ),
  ],
);

export const dvdSourceSampleManifests = sqliteTable(
  "dvd_source_sample_manifests",
  {
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .primaryKey()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    manifest: text("manifest", { mode: "json" })
      .$type<DvdSourceSampleManifest>()
      .notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "dvd_source_sample_manifests_id_not_null",
      sql`${table.originalDiscArchiveId} is not null`,
    ),
    check(
      "dvd_source_sample_manifests_json_check",
      sql`json_valid(${table.manifest}) and json_type(${table.manifest}) = 'object'`,
    ),
  ],
);

export const dvdDiscVerifications = sqliteTable(
  "dvd_disc_verifications",
  {
    id: text("id").$type<DvdDiscVerificationId>().notNull().primaryKey(),
    archiveRecoveryId: text("archive_recovery_id")
      .$type<ArchiveRecoveryId>()
      .notNull()
      .references(() => archiveRecoveries.id, { onDelete: "restrict" }),
    archiveRecoveryAttemptId: text("archive_recovery_attempt_id")
      .$type<ArchiveRecoveryAttemptId>(),
    attemptOrdinal: integer("attempt_ordinal").notNull(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    discInspectionId: text("disc_inspection_id")
      .$type<DiscInspectionId>()
      .notNull()
      .references(() => discInspections.id, { onDelete: "restrict" }),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .notNull()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    mediaGeneration: text("media_generation").notNull(),
    sourceMetadataFingerprint: text("source_metadata_fingerprint").notNull(),
    observedMetadataFingerprint: text("observed_metadata_fingerprint").notNull(),
    checkpointRevision: integer("checkpoint_revision").notNull(),
    checkpointDigest: text("checkpoint_digest").notNull(),
    status: text("status")
      .$type<DvdDiscVerificationStatus>()
      .notNull(),
    outcome: text("outcome")
      .$type<"match" | "mismatch" | "inconclusive">(),
    reasons: text("reasons", { mode: "json" })
      .$type<readonly DvdDiscVerificationReasonCode[]>()
      .notNull(),
    findings: text("findings", { mode: "json" })
      .$type<readonly DvdDiscVerificationSampleFinding[]>()
      .notNull(),
    budgetExhausted: integer("budget_exhausted", { mode: "boolean" })
      .notNull()
      .default(false),
    workerExecutionId: text("worker_execution_id"),
    claimToken: text("claim_token").$type<DvdDiscVerificationClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    admittedDevicePath: text("admitted_device_path"),
    admittedDeviceId: text("admitted_device_id"),
    admittedDeviceInode: text("admitted_device_inode"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    failureCode: text("failure_code"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("dvd_disc_verifications_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("dvd_disc_verifications_recovery_attempt_unique").on(
      table.archiveRecoveryId,
      table.attemptOrdinal,
    ),
    index("dvd_disc_verifications_status_created_idx").on(
      table.status,
      table.createdAt,
      table.id,
    ),
    check(
      "dvd_disc_verifications_status_check",
      sql`${table.status} in ('queued', 'running', 'completed', 'failed')`,
    ),
    check(
      "dvd_disc_verifications_checkpoint_check",
      sql`typeof(${table.checkpointRevision}) = 'integer' and ${table.checkpointRevision} > 0 and length(${table.checkpointDigest}) = 64 and ${table.checkpointDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_disc_verifications_attempt_check",
      sql`typeof(${table.attemptOrdinal}) = 'integer' and ${table.attemptOrdinal} > 0 and (${table.archiveRecoveryAttemptId} is null or length(${table.archiveRecoveryAttemptId}) > 0)`,
    ),
    check(
      "dvd_disc_verifications_json_check",
      sql`json_valid(${table.reasons}) and json_type(${table.reasons}) = 'array' and json_valid(${table.findings}) and json_type(${table.findings}) = 'array'`,
    ),
    check(
      "dvd_disc_verifications_result_check",
      sql`(${table.status} in ('queued', 'running') and ${table.outcome} is null and ${table.completedAt} is null and ${table.failureCode} is null) or (${table.status} = 'completed' and ${table.outcome} in ('match', 'mismatch', 'inconclusive') and ${table.completedAt} is not null and ${table.failureCode} is null) or (${table.status} = 'failed' and ${table.outcome} is null and ${table.completedAt} is not null and ${table.failureCode} = 'DISC_VERIFICATION_UNAVAILABLE')`,
    ),
    check(
      "dvd_disc_verifications_claim_check",
      sql`(${table.status} = 'running' and ${table.claimToken} is not null and ${table.claimedAt} is not null and ${table.workerExecutionId} is not null and ${table.startedAt} is not null) or (${table.status} <> 'running' and ${table.claimToken} is null and ${table.claimedAt} is null)`,
    ),
    check(
      "dvd_disc_verifications_device_identity_check",
      sql`(${table.admittedDevicePath} is null and ${table.admittedDeviceId} is null and ${table.admittedDeviceInode} is null) or (${table.admittedDevicePath} is not null and length(${table.admittedDevicePath}) > 0 and ${table.admittedDeviceId} is not null and length(${table.admittedDeviceId}) > 0 and ${table.admittedDeviceInode} is not null and length(${table.admittedDeviceInode}) > 0)`,
    ),
  ],
);

export const dvdDiscConfirmations = sqliteTable(
  "dvd_disc_confirmations",
  {
    id: text("id").$type<DvdDiscConfirmationId>().notNull().primaryKey(),
    archiveRecoveryId: text("archive_recovery_id")
      .$type<ArchiveRecoveryId>()
      .notNull()
      .references(() => archiveRecoveries.id, { onDelete: "restrict" }),
    archiveRecoveryAttemptId: text("archive_recovery_attempt_id")
      .$type<ArchiveRecoveryAttemptId>()
      .notNull(),
    originalDiscArchiveId: text("original_disc_archive_id")
      .$type<OriginalDiscArchiveId>()
      .notNull()
      .references(() => dvdArchiveEvidenceHeaders.originalDiscArchiveId, {
        onDelete: "restrict",
      }),
    verificationId: text("verification_id")
      .$type<DvdDiscVerificationId>()
      .notNull()
      .references(() => dvdDiscVerifications.id, { onDelete: "restrict" }),
    discInspectionId: text("disc_inspection_id")
      .$type<DiscInspectionId>()
      .notNull()
      .references(() => discInspections.id, { onDelete: "restrict" }),
    detectedDiscId: text("detected_disc_id")
      .$type<DetectedDiscId>()
      .notNull()
      .references(() => detectedDiscs.id, { onDelete: "restrict" }),
    mediaGeneration: text("media_generation").notNull(),
    verificationWorkerExecutionId: text("verification_worker_execution_id")
      .notNull(),
    verificationOutcome: text("verification_outcome", {
      enum: ["mismatch", "inconclusive"],
    }).notNull(),
    verificationResultDigest: text("verification_result_digest").notNull(),
    checkpointRevision: integer("checkpoint_revision").notNull(),
    checkpointDigest: text("checkpoint_digest").notNull(),
    acknowledgedMixedSource: integer("acknowledged_mixed_source", {
      mode: "boolean",
    }).$type<true>().notNull(),
    expiredAt: integer("expired_at", { mode: "timestamp_ms" }),
    expiryReason: text("expiry_reason").$type<
      DvdDiscConfirmationExpiryReason
    >(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "dvd_disc_confirmations_id_not_null",
      sql`${table.id} is not null`,
    ),
    uniqueIndex("dvd_disc_confirmations_verification_unique")
      .on(table.verificationId),
    index("dvd_disc_confirmations_recovery_created_idx")
      .on(table.archiveRecoveryId, table.createdAt, table.id),
    check(
      "dvd_disc_confirmations_identity_check",
      sql`${table.archiveRecoveryAttemptId} is not null and length(${table.archiveRecoveryAttemptId}) > 0 and length(${table.mediaGeneration}) > 0 and length(${table.verificationWorkerExecutionId}) > 0`,
    ),
    check(
      "dvd_disc_confirmations_result_check",
      sql`${table.verificationOutcome} in ('mismatch', 'inconclusive') and length(${table.verificationResultDigest}) = 64 and ${table.verificationResultDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_disc_confirmations_checkpoint_check",
      sql`typeof(${table.checkpointRevision}) = 'integer' and ${table.checkpointRevision} > 0 and length(${table.checkpointDigest}) = 64 and ${table.checkpointDigest} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "dvd_disc_confirmations_acknowledgement_check",
      sql`${table.acknowledgedMixedSource} = true`,
    ),
    check(
      "dvd_disc_confirmations_expiry_check",
      sql`(${table.expiredAt} is null and ${table.expiryReason} is null) or (${table.expiredAt} is not null and ${table.expiryReason} in ('RECOVERY_ATTEMPT_CHANGED', 'DISC_INSERTION_CHANGED', 'WORKER_EXECUTION_CHANGED', 'DISC_CHECKPOINT_CHANGED', 'DISC_VERIFICATION_CHANGED', 'DISC_VERIFICATION_RESULT_CHANGED', 'DISC_SOURCE_CHANGED'))`,
    ),
  ],
);

export const dvdRecoveryStoragePreflights = sqliteTable(
  "dvd_recovery_storage_preflights",
  {
    scope: text("scope").notNull().primaryKey(),
    contractVersion: text("contract_version").notNull(),
    status: text("status", {
      enum: DVD_RECOVERY_STORAGE_PREFLIGHT_STATUSES,
    }).notNull(),
    reasonCode: text("reason_code", {
      enum: DVD_RECOVERY_STORAGE_REASON_CODES,
    }),
    facts: text("facts", { mode: "json" })
      .$type<DvdRecoveryStoragePreflightFacts>()
      .notNull(),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check(
      "dvd_recovery_storage_preflights_scope_check",
      sql`${table.scope} is not null and ${table.scope} = 'originals_library'`,
    ),
    check(
      "dvd_recovery_storage_preflights_version_check",
      sql`${table.contractVersion} = 'dvd-recovery-storage-preflight-v1'`,
    ),
    check(
      "dvd_recovery_storage_preflights_status_check",
      sql`${table.status} in (${sqliteStringLiterals(DVD_RECOVERY_STORAGE_PREFLIGHT_STATUSES)})`,
    ),
    check(
      "dvd_recovery_storage_preflights_reason_check",
      sql`(${table.status} = 'supported' and ${table.reasonCode} is null) or (${table.status} = 'unsupported' and ${table.reasonCode} is not null and ${table.reasonCode} = 'STORAGE_UNSUPPORTED') or (${table.status} = 'failed_prerequisite' and ${table.reasonCode} is not null and ${table.reasonCode} in (${sqliteStringLiterals(DVD_RECOVERY_STORAGE_REASON_CODES.filter((code) => code !== "STORAGE_UNSUPPORTED"))}))`,
    ),
    check(
      "dvd_recovery_storage_preflights_facts_check",
      sql`json_valid(${table.facts}) and json_type(${table.facts}) = 'object'`,
    ),
  ],
);

export const encodeJobs = sqliteTable(
  "encode_jobs",
  {
    id: text("id").$type<EncodeJobId>().notNull().primaryKey(),
    predecessorEncodeJobId: text("predecessor_encode_job_id")
      .$type<EncodeJobId>()
      .references((): AnySQLiteColumn => encodeJobs.id, {
        onDelete: "restrict",
      }),
    discSelectionId: text("disc_selection_id")
      .$type<DiscSelectionId>()
      .notNull()
      .references(() => discSelections.id, { onDelete: "restrict" }),
    encodingProfileId: text("encoding_profile_id")
      .$type<EncodingProfileId>()
      .notNull()
      .references(() => encodingProfiles.id, { onDelete: "restrict" }),
    expectedSourceDecision: text("expected_source_decision", { mode: "json" }).$type<EncodeSourceDecision>(),
    catalogBinding: text("catalog_binding", { mode: "json" }).$type<import("../archive-playback.js").EncodeCatalogBinding>(),
    requeueGeneration: integer("requeue_generation").notNull().default(0),
    outputPath: text("output_path").notNull(),
    reservesOutputPath: integer("reserves_output_path", { mode: "boolean" })
      .notNull()
      .default(true),
    status: text("status", { enum: ENCODE_JOB_STATUSES })
      .notNull()
      .default("queued"),
    priority: integer("priority").notNull().default(0),
    replaceExistingOutput: integer("replace_existing_output", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    replacementOutputIdentity: text("replacement_output_identity")
      .$type<EncodeOutputFilesystemIdentity>(),
    partialCleanupOutputPath: text("partial_cleanup_output_path"),
    partialCleanupClaimToken: text("partial_cleanup_claim_token")
      .$type<EncodeJobClaimToken>(),
    partialCleanupLeaseToken: text("partial_cleanup_lease_token")
      .$type<EncodeJobCleanupClaimToken>(),
    publicationPending: integer("publication_pending", { mode: "boolean" })
      .notNull()
      .default(false),
    publicationCompletionPending: integer(
      "publication_completion_pending",
      { mode: "boolean" },
    )
      .notNull()
      .default(false),
    progressPhase: text("progress_phase", {
      enum: ENCODE_PROGRESS_PHASES,
    }),
    progressPercent: integer("progress_percent").notNull().default(0),
    progressEtaSeconds: integer("progress_eta_seconds"),
    claimedBy: text("claimed_by"),
    claimToken: text("claim_token").$type<EncodeJobClaimToken>(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    outputValidationResult: text("output_validation_result", {
      enum: ["passed"],
    }),
    outputValidationFilesystemIdentity: text(
      "output_validation_filesystem_identity",
    ).$type<EncodeOutputFilesystemIdentity>(),
    outputValidatedAt: integer("output_validated_at", {
      mode: "timestamp_ms",
    }),
    outputCompleteness: text("output_completeness", {
      enum: ["complete"],
    }),
    errorMessage: text("error_message"),
    verificationStatus: text("verification_status", {
      enum: FILESYSTEM_VERIFICATION_STATUSES,
    }),
    verificationMessage: text("verification_message"),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("encode_jobs_id_not_null", sql`${table.id} is not null`),
    uniqueIndex("encode_jobs_predecessor_unique")
      .on(table.predecessorEncodeJobId)
      .where(sql`${table.predecessorEncodeJobId} is not null`),
    uniqueIndex("encode_jobs_initial_selection_profile_unique")
      .on(table.discSelectionId, table.encodingProfileId)
      .where(sql`${table.predecessorEncodeJobId} is null`),
    index("encode_jobs_selection_created_idx").on(
      table.discSelectionId, table.createdAt, table.id,
    ),
    uniqueIndex("encode_jobs_output_path_unique")
      .on(table.outputPath)
      .where(sql`${table.reservesOutputPath} = 1`),
    index("encode_jobs_queue_idx").on(table.status, table.priority, table.createdAt),
    check(
      "encode_jobs_status_check",
      sql`${table.status} in (${sqliteStringLiterals(ENCODE_JOB_STATUSES)})`,
    ),
    check(
      "encode_jobs_progress_check",
      sql`${table.progressPercent} between 0 and 100`,
    ),
    check(
      "encode_jobs_progress_phase_check",
      sql`${table.progressPhase} is null or ${table.progressPhase} in (${sqliteStringLiterals(ENCODE_PROGRESS_PHASES)})`,
    ),
    check(
      "encode_jobs_progress_eta_check",
      sql`${table.progressEtaSeconds} is null or (typeof(${table.progressEtaSeconds}) = 'integer' and ${table.progressEtaSeconds} >= 0)`,
    ),
    check(
      "encode_jobs_output_reservation_check",
      sql`${table.reservesOutputPath} = 1 or ${table.status} in ('cancellation_requested', 'completed', 'failed', 'cancelled')`,
    ),
    check(
      "encode_jobs_predecessor_distinct_check",
      sql`${table.predecessorEncodeJobId} is null or ${table.predecessorEncodeJobId} <> ${table.id}`,
    ),
    check(
      "encode_jobs_replacement_identity_check",
      sql`${table.replacementOutputIdentity} is null or ${table.replaceExistingOutput} = 1`,
    ),
    check(
      "encode_jobs_partial_cleanup_pair_check",
      sql`(${table.partialCleanupOutputPath} is null) = (${table.partialCleanupClaimToken} is null)`,
    ),
    check(
      "encode_jobs_publication_pending_cleanup_check",
      sql`${table.publicationPending} = 0 or ${table.partialCleanupClaimToken} is not null`,
    ),
    check(
      "encode_jobs_publication_completion_pending_check",
      sql`${table.publicationCompletionPending} = 0 or ${table.publicationPending} = 1`,
    ),
    check(
      "encode_jobs_partial_cleanup_lease_check",
      sql`${table.partialCleanupLeaseToken} is null or ${table.partialCleanupClaimToken} is not null`,
    ),
    check(
      "encode_jobs_verification_check",
      sql`(${table.verificationStatus} is null) = (${table.verificationMessage} is null) and (${table.verificationStatus} is null) = (${table.verifiedAt} is null) and (${table.verificationStatus} is null or ${table.verificationStatus} in (${sqliteStringLiterals(FILESYSTEM_VERIFICATION_STATUSES)}))`,
    ),
    check(
      "encode_jobs_output_validation_shape_check",
      sql`(${table.outputValidationResult} is null and ${table.outputValidationFilesystemIdentity} is null and ${table.outputValidatedAt} is null and ${table.outputCompleteness} is null) or (${table.outputValidationResult} = 'passed' and typeof(${table.outputValidationFilesystemIdentity}) = 'text' and length(${table.outputValidationFilesystemIdentity}) > 0 and ${table.outputValidatedAt} is not null and ${table.outputCompleteness} = 'complete')`,
    ),
  ],
);

export const encodeJobFailureReports = sqliteTable(
  "encode_job_failure_reports",
  {
    id: text("id").$type<EncodeJobFailureReportId>().notNull().primaryKey(),
    encodeJobId: text("encode_job_id")
      .$type<EncodeJobId>()
      .notNull()
      .references(() => encodeJobs.id, { onDelete: "restrict" }),
    schemaVersion: integer("schema_version").notNull(),
    workerKind: text("worker_kind", { enum: ["encode_worker"] })
      .notNull()
      .default("encode_worker"),
    reasonCode: text("reason_code", {
      enum: ENCODE_JOB_FAILURE_REASON_CODES,
    }).notNull(),
    phase: text("phase", { enum: ENCODE_JOB_FAILURE_PHASES }).notNull(),
    retryability: text("retryability", {
      enum: ENCODE_JOB_FAILURE_RETRYABILITIES,
    }).notNull(),
    diagnostic: text("diagnostic"),
    exitStatus: integer("exit_status"),
    signal: text("signal", { enum: ENCODE_JOB_FAILURE_SIGNALS }),
    timeoutSeconds: integer("timeout_seconds"),
    validationCheck: text("validation_check", {
      enum: ENCODE_JOB_FAILURE_VALIDATION_CHECKS,
    }),
    expectedSeconds: real("expected_seconds"),
    observedSeconds: real("observed_seconds"),
    context: text("context", { enum: ENCODE_JOB_FAILURE_CONTEXTS }),
    sequence: integer("sequence").notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check("encode_job_failure_reports_id_not_null", sql`${table.id} is not null`),
    check(
      "encode_job_failure_reports_schema_version_check",
      sql`${table.schemaVersion} in (${sql.raw(ENCODE_JOB_FAILURE_REPORT_SCHEMA_VERSIONS.join(", "))})`,
    ),
    check(
      "encode_job_failure_reports_worker_kind_check",
      sql`${table.workerKind} = 'encode_worker'`,
    ),
    check(
      "encode_job_failure_reports_reason_code_check",
      sql`${table.reasonCode} in (${sqliteStringLiterals(ENCODE_JOB_FAILURE_REASON_CODES)})`,
    ),
    check(
      "encode_job_failure_reports_phase_check",
      sql`${table.phase} in (${sqliteStringLiterals(ENCODE_JOB_FAILURE_PHASES)})`,
    ),
    check(
      "encode_job_failure_reports_retryability_check",
      sql`${table.retryability} in (${sqliteStringLiterals(ENCODE_JOB_FAILURE_RETRYABILITIES)})`,
    ),
    check(
      "encode_job_failure_reports_diagnostic_check",
      sql`${table.diagnostic} is null or (typeof(${table.diagnostic}) = 'text' and length(${table.diagnostic}) between 1 and ${sql.raw(String(ENCODE_JOB_FAILURE_DIAGNOSTIC_MAX_LENGTH))})`,
    ),
    check(
      "encode_job_failure_reports_sequence_check",
      sql`typeof(${table.sequence}) = 'integer' and ${table.sequence} >= 1`,
    ),
    check(
      "encode_job_failure_reports_evidence_check",
      sql`(${table.reasonCode} = 'command_failed' and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} is null and ((typeof(${table.exitStatus}) = 'integer' and ${table.exitStatus} between 1 and 255 and ${table.signal} is null) or (${table.exitStatus} is null and ${table.signal} in (${sqliteStringLiterals(ENCODE_JOB_FAILURE_SIGNALS)})))) or (${table.reasonCode} = 'command_timeout' and ${table.exitStatus} is null and ${table.signal} is null and typeof(${table.timeoutSeconds}) = 'integer' and ${table.timeoutSeconds} between 1 and 604800 and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} is null) or (${table.reasonCode} = 'output_validation_failed' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.context} is null and ((${table.validationCheck} in (${sqliteStringLiterals(ENCODE_JOB_FAILURE_VALIDATION_CHECKS)}) and ${table.expectedSeconds} is null and ${table.observedSeconds} is null) or (${table.validationCheck} is null and typeof(${table.expectedSeconds}) in ('integer', 'real') and ${table.expectedSeconds} > 0 and ${table.expectedSeconds} <= 604800 and typeof(${table.observedSeconds}) in ('integer', 'real') and ${table.observedSeconds} >= 0 and ${table.observedSeconds} <= 604800))) or (${table.reasonCode} in ('input_unavailable', 'invalid_configuration', 'output_conflict', 'unsafe_output_state', 'unknown_failure') and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} is null) or (${table.reasonCode} = 'cleanup_failed' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} in ('partial_output', 'replacement_artifact', 'published_output', 'publication_completion')) or (${table.reasonCode} = 'publication_failed' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} in ('publication_mutation', 'publication_completion')) or (${table.reasonCode} = 'lease_expired' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} in ('job_claim', 'publication_cleanup')) or (${table.reasonCode} = 'worker_interrupted' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} in ('worker_shutdown', 'publication_completion')) or (${table.reasonCode} = 'publication_recovery_failed' and ${table.exitStatus} is null and ${table.signal} is null and ${table.timeoutSeconds} is null and ${table.validationCheck} is null and ${table.expectedSeconds} is null and ${table.observedSeconds} is null and ${table.context} in ('publication_recovery', 'cleanup_recovery'))`,
    ),
    check(
      "encode_job_failure_reports_reason_phase_check",
      sql`${table.reasonCode} in ('input_unavailable', 'invalid_configuration', 'output_conflict', 'unsafe_output_state', 'command_failed', 'command_timeout', 'output_validation_failed', 'unknown_failure') or (${table.reasonCode} = 'cleanup_failed' and ${table.phase} = 'cleanup' and ${table.retryability} = 'after_action') or (${table.reasonCode} = 'publication_failed' and ${table.phase} = 'publication' and ${table.retryability} = 'after_action') or (${table.reasonCode} = 'lease_expired' and ${table.retryability} = 'after_action' and ((${table.context} = 'publication_cleanup' and ${table.phase} in ('publication', 'cleanup')) or (${table.context} = 'job_claim' and ${table.phase} in ('preparation', 'scanning', 'previewing', 'encoding', 'validation', 'publication')))) or (${table.reasonCode} = 'worker_interrupted' and ${table.retryability} = 'after_action' and ((${table.context} = 'publication_completion' and ${table.phase} = 'publication') or (${table.context} = 'worker_shutdown' and ${table.phase} in ('preparation', 'scanning', 'previewing', 'encoding', 'validation', 'publication')))) or (${table.reasonCode} = 'publication_recovery_failed' and ${table.phase} = 'recovery' and ${table.retryability} = 'after_action')`,
    ),
    index("encode_job_failure_reports_job_sequence_idx").on(
      table.encodeJobId,
      table.sequence,
    ),
  ],
);

export const retainedEncodeOutputs = sqliteTable(
  "retained_encode_outputs",
  {
    id: text("id").$type<RetainedEncodeOutputId>().notNull().primaryKey(),
    predecessorEncodeJobId: text("predecessor_encode_job_id")
      .$type<EncodeJobId>()
      .notNull()
      .references(() => encodeJobs.id, { onDelete: "restrict" }),
    replacementEncodeJobId: text("replacement_encode_job_id")
      .$type<EncodeJobId>()
      .notNull()
      .references(() => encodeJobs.id, { onDelete: "restrict" }),
    sourceEncodeJobId: text("source_encode_job_id")
      .$type<EncodeJobId>()
      .notNull()
      .references(() => encodeJobs.id, { onDelete: "restrict" }),
    retainedOutputPath: text("retained_output_path").notNull(),
    filesystemIdentity: text("filesystem_identity")
      .$type<EncodeOutputFilesystemIdentity>()
      .notNull(),
    state: text("state", { enum: RETAINED_ENCODE_OUTPUT_STATES })
      .notNull()
      .default("retained"),
    cleanupEligible: integer("cleanup_eligible", { mode: "boolean" })
      .notNull()
      .default(true),
    retainedAt: integer("retained_at", { mode: "timestamp_ms" }).notNull(),
    validationResult: text("validation_result", { enum: ["passed"] }),
    validationFilesystemIdentity: text("validation_filesystem_identity")
      .$type<EncodeOutputFilesystemIdentity>(),
    validatedAt: integer("validated_at", { mode: "timestamp_ms" }),
    completeness: text("completeness", { enum: ["complete"] }),
  },
  (table) => [
    check("retained_encode_outputs_id_not_null", sql`${table.id} is not null`),
    index("retained_encode_outputs_replacement_idx")
      .on(table.replacementEncodeJobId),
    uniqueIndex("retained_encode_outputs_path_unique")
      .on(table.retainedOutputPath),
    index("retained_encode_outputs_predecessor_idx")
      .on(table.predecessorEncodeJobId),
    index("retained_encode_outputs_source_retained_at_idx")
      .on(table.sourceEncodeJobId, table.retainedAt),
    check(
      "retained_encode_outputs_distinct_jobs_check",
      sql`${table.predecessorEncodeJobId} <> ${table.replacementEncodeJobId}`,
    ),
    check(
      "retained_encode_outputs_source_job_check",
      sql`${table.sourceEncodeJobId} in (${table.predecessorEncodeJobId}, ${table.replacementEncodeJobId})`,
    ),
    check(
      "retained_encode_outputs_state_check",
      sql`${table.state} in (${sqliteStringLiterals(RETAINED_ENCODE_OUTPUT_STATES)})`,
    ),
    check(
      "retained_encode_outputs_cleanup_eligible_check",
      sql`${table.cleanupEligible} = 1`,
    ),
    check(
      "retained_encode_outputs_validation_shape_check",
      sql`(${table.validationResult} is null and ${table.validationFilesystemIdentity} is null and ${table.validatedAt} is null and ${table.completeness} is null) or (${table.validationResult} = 'passed' and typeof(${table.validationFilesystemIdentity}) = 'text' and length(${table.validationFilesystemIdentity}) > 0 and ${table.validatedAt} is not null and ${table.completeness} = 'complete')`,
    ),
  ],
);

export const correctedEncodePublicationAuthorities = sqliteTable(
  "corrected_encode_publication_authorities",
  {
    replacementEncodeJobId: text("replacement_encode_job_id")
      .$type<EncodeJobId>()
      .notNull()
      .primaryKey()
      .references(() => encodeJobs.id, { onDelete: "restrict" }),
    claimToken: text("claim_token").$type<EncodeJobClaimToken>().notNull(),
    retainedOutputPath: text("retained_output_path").notNull(),
    filesystemIdentity: text("filesystem_identity")
      .$type<EncodeOutputFilesystemIdentity>()
      .notNull(),
  },
  (table) => [
    check(
      "corrected_encode_publication_authorities_id_not_null",
      sql`${table.replacementEncodeJobId} is not null`,
    ),
    uniqueIndex("corrected_encode_publication_authorities_path_unique")
      .on(table.retainedOutputPath),
  ],
);

export const workerIncidents = sqliteTable(
  "worker_incidents",
  {
    id: text("id").$type<WorkerIncidentId>().notNull().primaryKey(),
    schemaVersion: integer("schema_version")
      .$type<WorkerIncidentSchemaVersion>()
      .notNull(),
    workerKind: text("worker_kind", { enum: WORKER_KINDS }).notNull(),
    reasonCode: text("reason_code", {
      enum: WORKER_INCIDENT_REASON_CODES,
    }).notNull(),
    phase: text("phase", { enum: WORKER_INCIDENT_PHASES }).notNull(),
    retryability: text("retryability", {
      enum: WORKER_INCIDENT_RETRYABILITIES,
    }).notNull(),
    evidence: text("evidence", { mode: "json" })
      .$type<WorkerIncidentEvidence>()
      .notNull(),
    firstObservedAt: integer("first_observed_at", {
      mode: "timestamp_ms",
    }).notNull(),
    lastObservedAt: integer("last_observed_at", {
      mode: "timestamp_ms",
    }).notNull(),
    occurrenceCount: integer("occurrence_count").notNull().default(1),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    check("worker_incidents_id_not_null", sql`${table.id} is not null`),
    check(
      "worker_incidents_schema_version_check",
      sql`${table.schemaVersion} = 1`,
    ),
    check(
      "worker_incidents_worker_kind_check",
      sql`${table.workerKind} in (${sqliteStringLiterals(WORKER_KINDS)})`,
    ),
    check(
      "worker_incidents_reason_code_check",
      sql`${table.reasonCode} in (${sqliteStringLiterals(WORKER_INCIDENT_REASON_CODES)})`,
    ),
    check(
      "worker_incidents_phase_check",
      sql`${table.phase} in (${sqliteStringLiterals(WORKER_INCIDENT_PHASES)})`,
    ),
    check(
      "worker_incidents_retryability_check",
      sql`${table.retryability} in (${sqliteStringLiterals(WORKER_INCIDENT_RETRYABILITIES)})`,
    ),
    check(
      "worker_incidents_occurrence_count_check",
      sql`typeof(${table.occurrenceCount}) = 'integer' and ${table.occurrenceCount} > 0`,
    ),
    check(
      "worker_incidents_observation_order_check",
      sql`${table.lastObservedAt} >= ${table.firstObservedAt}`,
    ),
    check(
      "worker_incidents_resolution_order_check",
      sql`${table.resolvedAt} is null or ${table.resolvedAt} >= ${table.lastObservedAt}`,
    ),
    uniqueIndex("worker_incidents_active_identity_unique")
      .on(table.workerKind, table.reasonCode, table.phase, table.evidence)
      .where(sql`${table.resolvedAt} is null`),
    index("worker_incidents_worker_activity_idx").on(
      table.workerKind,
      table.resolvedAt,
      table.lastObservedAt,
    ),
  ],
);

export const notificationSubscriptions = sqliteTable("notification_subscriptions", {
  id: text("id").primaryKey(),
  endpoint: text("endpoint").notNull().unique(),
  subscription: text("subscription", { mode: "json" }).$type<import("../notification-types.js").NotificationSubscriptionInput>().notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  generation: integer("generation").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  check("notification_subscriptions_id_not_null", sql`${table.id} is not null`),
  check("notification_subscriptions_active_check", sql`${table.active} in (0, 1)`),
  check("notification_subscriptions_generation_check", sql`${table.generation} > 0`),
]);

export const notificationEvents = sqliteTable("notification_events", {
  id: text("id").primaryKey(),
  sourceEventId: text("source_event_id").notNull().unique(),
  payload: text("payload", { mode: "json" }).$type<import("../notification-types.js").NotificationPayload>().notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [check("notification_events_id_not_null", sql`${table.id} is not null`)]);

// Minimal receipts preserve source identity after payloads and delivery history expire.
export const notificationEventReceipts = sqliteTable("notification_event_receipts", {
  sourceEventId: text("source_event_id").primaryKey().notNull(),
  eventId: text("event_id").notNull(),
  payloadDigest: text("payload_digest").notNull(),
  recipientCount: integer("recipient_count").notNull(),
}, (table) => [check("notification_event_receipts_id_not_null", sql`${table.sourceEventId} is not null`)]);

export const notificationDeliveries = sqliteTable("notification_deliveries", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => notificationEvents.id),
  subscriptionId: text("subscription_id").notNull().references(() => notificationSubscriptions.id),
  generation: integer("generation").notNull(),
  status: text("status", { enum: ["queued", "retrying", "accepted", "expired", "failed"] }).notNull(),
  failureCode: text("failure_code").$type<import("../notification-types.js").NotificationFailureCode>(),
  attemptCount: integer("attempt_count").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
  claimToken: text("claim_token"),
  leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
  check("notification_deliveries_id_not_null", sql`${table.id} is not null`),
  check("notification_deliveries_status_check", sql`${table.status} in ('queued', 'retrying', 'accepted', 'expired', 'failed')`),
  check("notification_deliveries_attempt_count_check", sql`${table.attemptCount} >= 0 and ${table.attemptCount} <= 8`),
  check("notification_deliveries_generation_check", sql`${table.generation} > 0`),
  uniqueIndex("notification_delivery_identity").on(table.eventId, table.subscriptionId),
  index("notification_delivery_queue").on(table.status, table.nextAttemptAt, table.leaseUntil, table.createdAt),
]);

export const notificationDispatcher = sqliteTable("notification_dispatcher", {
  id: integer("id").primaryKey(),
  heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [check("notification_dispatcher_id_not_null", sql`${table.id} is not null and ${table.id} = 1`)]);

export const damagePreviews = sqliteTable("damage_previews", {
  id: text("id").notNull().primaryKey(),
  originalDiscArchiveId: text("original_disc_archive_id").notNull().references(() => originalDiscArchives.id, { onDelete: "restrict" }),
  status: text("status").$type<import("../damage-preview.js").DamagePreviewStatus>().notNull(),
  record: text("record").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("damage_previews_id_not_null", sql`${table.id} is not null`),
  check("damage_previews_status_check", sql`${table.status} in ('queued', 'waiting_for_checkpoint_or_ownership', 'generating', 'complete', 'failed', 'cancelled', 'interrupted', 'partial')`),
  check("damage_previews_record_check", sql`json_valid(${table.record}) and json_extract(${table.record}, '$.id') = ${table.id} and json_extract(${table.record}, '$.status') = ${table.status}`),
  index("damage_previews_queue_idx").on(table.status, table.createdAt, table.id),
]);

export const encodeOutputInspectionReceipts = sqliteTable("encode_output_inspection_receipts", {
  id: text("id").$type<import("../types.js").EncodeOutputInspectionReceiptId>().notNull().primaryKey(),
  encodeJobId: text("encode_job_id").$type<EncodeJobId>().notNull(),
  generationIdentity: text("generation_identity").notNull(),
  record: text("record").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("encode_output_inspection_receipts_id_not_null", sql`${table.id} is not null`),
  check("encode_output_inspection_receipts_record_check", sql`json_valid(${table.record}) and json_extract(${table.record}, '$.id') = ${table.id} and json_extract(${table.record}, '$.encodeJobId') = ${table.encodeJobId} and json_extract(${table.record}, '$.generationIdentity') = ${table.generationIdentity}`),
  index("encode_output_inspection_receipts_job_idx").on(table.encodeJobId, table.createdAt),
]);

// A retry appends another claim. It never updates the source of an earlier attempt.
export const encodeClaimSnapshots = sqliteTable("encode_claim_snapshots", {
  id: text("id").$type<EncodeJobClaimToken>().notNull().primaryKey(),
  encodeJobId: text("encode_job_id").$type<EncodeJobId>().notNull()
    .references(() => encodeJobs.id, { onDelete: "restrict" }),
  source: text("source", { mode: "json" }).$type<EncodeClaimSource>().notNull(),
  createdAt: createdAt(),
}, (table) => [
  check("encode_claim_snapshots_id_not_null", sql`${table.id} is not null`),
  check("encode_claim_snapshots_source_check", sql`json_valid(${table.source}) and json_type(${table.source}, '$.schemaVersion') is 'integer' and json_extract(${table.source}, '$.schemaVersion') is 1`),
  index("encode_claim_snapshots_job_index").on(table.encodeJobId, table.createdAt, table.id),
]);

export const encodeOutputValidations = sqliteTable("encode_output_validations", {
  id: text("id").notNull().primaryKey(),
  encodeJobId: text("encode_job_id").$type<EncodeJobId>().notNull()
    .references(() => encodeJobs.id, { onDelete: "restrict" }),
  claimToken: text("claim_token").$type<EncodeJobClaimToken>().notNull(),
  filesystemIdentity: text("filesystem_identity").$type<EncodeOutputFilesystemIdentity>().notNull(),
  validatedAt: integer("validated_at", { mode: "timestamp_ms" }).notNull(),
  sourceSnapshot: text("source_snapshot", { mode: "json" })
    .$type<EncodeOutputSourceSnapshot>(),
  evidence: text("evidence", { mode: "json" }).$type<EncodeOutputValidationEvidence>(),
}, (table) => [
  check("encode_output_validations_id_not_null", sql`${table.id} is not null`),
  check("encode_output_validations_source_check", sql`${table.sourceSnapshot} is null or (json_valid(${table.sourceSnapshot}) and json_extract(${table.sourceSnapshot}, '$.id') = ${table.claimToken} and json_extract(${table.sourceSnapshot}, '$.encodeJobId') = ${table.encodeJobId} and json_extract(${table.sourceSnapshot}, '$.source.schemaVersion') = 1)`),
  check("encode_output_validations_evidence_check", sql`${table.evidence} is null or (json_valid(${table.evidence}) and json_extract(${table.evidence}, '$.policyVersion') = 'encode-output-validation-v1')`),
  uniqueIndex("encode_output_validations_claim_unique").on(table.encodeJobId, table.claimToken),
  uniqueIndex("encode_output_validations_generation_unique").on(table.encodeJobId, table.filesystemIdentity, table.validatedAt),
]);

export const validationFailedEncodeOutputs = sqliteTable("validation_failed_encode_outputs", {
  id: text("id").$type<import("../types.js").ValidationFailedEncodeOutputId>().notNull().primaryKey(),
  encodeJobId: text("encode_job_id").$type<EncodeJobId>().notNull()
    .references(() => encodeJobs.id, { onDelete: "restrict" }),
  claimToken: text("claim_token").$type<EncodeJobClaimToken>().notNull(),
  outputPath: text("output_path").notNull(),
  changeTimeMs: real("change_time_ms").notNull(),
  filesystemIdentity: text("filesystem_identity").$type<EncodeOutputFilesystemIdentity>().notNull(),
  validatedAt: integer("validated_at", { mode: "timestamp_ms" }).notNull(),
  sourceSnapshot: text("source_snapshot", { mode: "json" }).$type<EncodeOutputSourceSnapshot>(),
  failure: text("failure", { mode: "json" }).$type<import("../types.js").EncodeJobFailureReportInput>().notNull(),
}, (table) => [
  check("validation_failed_encode_outputs_id_not_null", sql`${table.id} is not null`),
  check("validation_failed_outputs_failure_check", sql`json_valid(${table.failure}) and json_extract(${table.failure}, '$.reasonCode') is 'output_validation_failed' and json_extract(${table.failure}, '$.phase') is 'validation'`),
  check("validation_failed_outputs_source_check", sql`${table.sourceSnapshot} is null or (json_valid(${table.sourceSnapshot}) and json_extract(${table.sourceSnapshot}, '$.id') is ${table.claimToken} and json_extract(${table.sourceSnapshot}, '$.encodeJobId') is ${table.encodeJobId} and json_extract(${table.sourceSnapshot}, '$.source.schemaVersion') is 1)`),
  uniqueIndex("validation_failed_outputs_claim_unique").on(table.encodeJobId, table.claimToken),
  uniqueIndex("validation_failed_outputs_path_unique").on(table.outputPath),
  index("validation_failed_outputs_job_index").on(table.encodeJobId, table.validatedAt, table.id),
]);

export const keptFailedEncodeOutputs = sqliteTable("kept_failed_encode_outputs", {
  id: text("id").notNull().primaryKey(),
  artifactIdentity: text("artifact_identity").notNull(),
  failedOutputId: text("failed_output_id").notNull().references(() => validationFailedEncodeOutputs.id, { onDelete: "restrict" }),
  record: text("record").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("kept_failed_encode_outputs_id_not_null", sql`${table.id} is not null`),
  check("kept_failed_outputs_record_check", sql`json_valid(${table.record}) and json_extract(${table.record}, '$.id') is ${table.id} and json_extract(${table.record}, '$.artifactIdentity') is ${table.artifactIdentity} and json_extract(${table.record}, '$.validationIdentity') is ${table.failedOutputId}`),
  index("kept_failed_outputs_artifact_index").on(table.artifactIdentity, table.createdAt),
]);

export const browserRenditions = sqliteTable("browser_renditions", {
  id: text("id").notNull().primaryKey(),
  sourceIdentity: text("source_identity").notNull(),
  status: text("status").notNull(),
  record: text("record").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("browser_renditions_id_not_null", sql`${table.id} is not null`),
  check("browser_renditions_status_check", sql`${table.status} in ('queued', 'generating', 'complete', 'failed', 'interrupted')`),
  check("browser_renditions_record_check", sql`json_valid(${table.record}) and json_extract(${table.record}, '$.id') is ${table.id} and json_extract(${table.record}, '$.status') is ${table.status} and json_extract(${table.record}, '$.sourceIdentity') is ${table.sourceIdentity}`),
  index("browser_renditions_queue_idx").on(table.status, table.createdAt, table.id),
]);
