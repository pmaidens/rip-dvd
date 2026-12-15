import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  beginSettledDiscInspectionForTest as beginSettledDiscInspection,
  completeCatalogReview,
} from "./catalog.test-support.js";
import { createRawDvdContentIdHasher } from "./dvd-content-id.js";
import { createDvdMetadataFingerprint } from "./dvd-metadata-fingerprint.js";
import { decodeDvdTitleMap } from "./dvd-scan.js";
import {
  dvdTitleIdentityContentDigest,
  dvdTitleIdentityObservationSetDigest,
  normalizeDvdTitleIdentityObservation,
} from "./dvd-title-identity.js";
import {
  ARCHIVE_JOB_LEASE_DURATION_MS,
  archiveBoundaryEvidenceFromRecord,
  canonicalPublicationJson,
  DISC_INSPECTION_LEASE_DURATION_MS,
  createCorrectedDvdArchiveBoundaryEvidence,
  createDataAccess,
  createDvdArchiveBoundaryEvidenceDigest,
  createDvdArchiveEvidenceManifestDigests,
  createDvdArchiveRecoveryReadEvidenceDigest,
  createDvdStructuralAssessment,
  createDvdTitleDamageAssessment,
  dvdEvidenceRangesAfterRecoveryRead,
  dvdTitleIdentityCatalogMappingProjectionDigest,
  createCleanReadArchiveIntegrityEvidence,
  createDiscSelectionSourceIdentity,
  createUnknownArchiveIntegrityEvidence,
  createWatchableSalvageArchiveIntegrityEvidence,
  CatalogMappingEvidenceUnavailableError,
  DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT,
  DVD_RECOVERY_EVIDENCE_FORMAT,
  DVD_TITLE_MAP_SCHEMA_VERSION,
  DomainInvariantError,
  DvdRecoveryEvidenceAdmissionClosedError,
  DvdRecoveryEvidenceEncodingUnavailableError,
  EncodeWorkConflictError,
  ENCODE_JOB_LEASE_DURATION_MS,
  InvalidStatusTransitionError,
  MAX_DVD_TITLES,
  MAX_MEDIA_ITEM_HIERARCHY_DEPTH,
  MutationKeyConflictError,
  RecordNotFoundError,
  StaleJobAttemptError,
} from "./index.js";
import {
  createNormalDvdArchiveBoundaryEvidenceForTest,
} from "./disc-settling-fixture.js";
import type {
  ArchiveJobId,
  ArchiveRecoveryAttemptId,
  ArchiveRecoveryId,
  ArchiveRequestId,
  DetectedDiscId,
  DiscKind,
  DiscInspectionId,
  DiscSelectionId,
  DvdUnrecoveredSourceRange,
  EncodeJobId,
  EncodeOutputFilesystemIdentity,
  MediaItemId,
  OriginalDiscArchiveId,
  RunningArchiveJob,
  RunningEncodeJob,
} from "./index.js";
import type { EncodingProfileId } from "./index.js";
import { createLegacySidecarDataAccess } from "./legacy-sidecars.js";
import { createDataAccessInternal } from "./internal/create-data-access.js";
import { createLegacySidecarImportAccess } from "./internal/legacy-sidecar-migration.js";

const temporaryDirectories: string[] = [];

interface ClassificationVector {
  name: string;
  category:
    | "recognized_medium_error"
    | "not_ready"
    | "unit_attention"
    | "hardware_error"
    | "transport_error"
    | "protection_error"
    | "out_of_range";
  scsiStatus: number;
  hostStatus: number;
  driverStatus: number;
  senseKey: number;
  asc: number;
  ascq: number;
}

type PersistedClassificationVector = ClassificationVector & {
  category: Exclude<ClassificationVector["category"], "recognized_medium_error">;
};

const persistedClassificationVectors = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../docker/scsi-read-classification-v2-vectors.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as ClassificationVector[]
).filter(
  (vector): vector is PersistedClassificationVector =>
    vector.category !== "recognized_medium_error",
);

type ConcurrentWorkerResult =
  | "ok"
  | {
      outcome:
        | "activated"
        | "archived"
        | "cancelled"
        | "cancellation_requested"
        | "claimed"
        | "completed"
        | "corrected"
        | "created"
        | "enqueued"
        | "queued"
        | "rejected"
        | "requested"
        | "reviewed"
        | "skipped"
        | "started"
        | "stopping"
        | "waiting_for_disc"
        | "versioned";
      id?: string;
      code?: string;
      version?: number;
    }
  | null;

type ConcurrentOperation = (
  | {
      operation: "start-archive";
      discInspectionId: DiscInspectionId;
    }
  | { operation: "reject"; detectedDiscId: DetectedDiscId }
  | {
      operation: "archive";
      detectedDiscId: DetectedDiscId;
      discKind: DiscKind;
      archivePath: string;
      fingerprint: string;
    }
  | {
      operation: "create-profile-version";
      sourceProfileId: EncodingProfileId;
      preset: string;
    }
  | {
      operation: "activate-profile-version";
      id: EncodingProfileId;
    }
  | {
      operation: "enqueue-encode";
      discSelectionId: DiscSelectionId;
      encodingProfileId: EncodingProfileId;
      outputPath: string;
    }
  | {
      operation: "requeue-encode";
      encodeJobId: EncodeJobId;
      mutationKey: string;
    }
  | { operation: "cancel-encode"; encodeJobId: EncodeJobId }
  | { operation: "complete-encode"; claim: RunningEncodeJob }
  | { operation: "claim-encode" }
  | {
      operation: "queue-stale-and-claim-encode";
      encodeJobId: EncodeJobId;
    }
  | {
      operation: "request-archive-recovery";
      archiveRecoveryId: ArchiveRecoveryId;
    }
  | {
      operation: "stop-archive-recovery";
      archiveRecoveryId: ArchiveRecoveryId;
      attemptId: ArchiveRecoveryAttemptId;
      mutationKey: string;
    }
  | {
      operation: "resume-archive-recovery";
      archiveRecoveryId: ArchiveRecoveryId;
      attemptId: ArchiveRecoveryAttemptId;
      checkpointRevision: number;
      checkpointDigest: string;
      mutationKey: string;
    }
  | {
      operation: "submit-recovery-reconciliation";
      archiveRecoveryId: ArchiveRecoveryId;
      mutationKey: string;
    }
  | {
      operation: "complete-catalog-review";
      originalDiscArchiveId: OriginalDiscArchiveId;
      catalogRevision: Date;
      catalogReviewOutcome?: "reviewed_with_selections" | "archive_only";
    }
  | {
      operation: "complete-catalog-review-with-replacements";
      originalDiscArchiveId: OriginalDiscArchiveId;
      catalogRevision: Date;
      replacements: Array<{
        predecessorEncodeJobId: EncodeJobId;
        encodingProfileId: EncodingProfileId;
        outputPath: string;
      }>;
    }
  | {
      operation: "create-disc-selection";
      originalDiscArchiveId: OriginalDiscArchiveId;
      mediaItemId: MediaItemId;
    }
  | {
      operation: "correct-disc-selection";
      discSelectionId: DiscSelectionId;
      originalDiscArchiveId: OriginalDiscArchiveId;
      catalogRevision: Date;
      mediaItemId: MediaItemId;
      reason: string;
    }
  | {
      operation: "create-media-item";
      parentId: MediaItemId;
      title: string;
    }
) & { delayMs?: number };

type BarrierWorkerOptions = {
  databasePath: string;
  allowDvdRecoveryEvidenceEncodingForExclusionTest?: boolean;
} & (
  | { mode: "open"; count: number }
  | { mode: "operation"; operations: readonly ConcurrentOperation[] }
);

async function runBarrierWorkers(
  options: BarrierWorkerOptions,
  hooks: {
    beforeRelease?(): void;
    afterRelease?(): Promise<void> | void;
    afterOperationsStart?(): Promise<void> | void;
  } = {},
): Promise<ConcurrentWorkerResult[]> {
  const { databasePath, mode } = options;
  const count = mode === "operation" ? options.operations.length : options.count;
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const workers = Array.from(
    { length: count },
    (_, index) => {
      const operation =
        mode === "operation" ? options.operations[index] : undefined;
      return new Worker(
        new URL("../test/concurrency-worker.mjs", import.meta.url),
        {
          execArgv: ["--no-warnings"],
          workerData: {
            barrier,
            databasePath,
            mode,
            workerId: `${mode}-worker-${index}`,
            allowDvdRecoveryEvidenceEncodingForExclusionTest:
              options.allowDvdRecoveryEvidenceEncodingForExclusionTest,
            ...operation,
          },
        },
      );
    },
  );

  const ready = workers.map(
    (worker) =>
      new Promise<void>((resolve, reject) => {
        const onMessage = (message: { type: string; value?: string }) => {
          if (message.type === "ready") {
            worker.off("message", onMessage);
            resolve();
          } else if (message.type === "failure") {
            worker.off("message", onMessage);
            reject(new Error(message.value));
          }
        };
        worker.on("message", onMessage);
        worker.once("error", reject);
      }),
  );
  const results = workers.map(
    (worker) =>
      new Promise<ConcurrentWorkerResult>((resolve, reject) => {
        worker.on(
          "message",
          (message: { type: string; value?: ConcurrentWorkerResult }) => {
            if (message.type === "result") {
              resolve(message.value ?? null);
            } else if (message.type === "failure") {
              reject(new Error(String(message.value)));
            }
          },
        );
        worker.once("error", reject);
        worker.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`Concurrency worker exited with code ${code}`));
          }
        });
      }),
  );
  const operationStarts = workers.map(
    (worker) =>
      new Promise<void>((resolve, reject) => {
        const onMessage = (message: { type: string }) => {
          if (message.type === "operation-started") {
            worker.off("message", onMessage);
            resolve();
          }
        };
        worker.on("message", onMessage);
        worker.once("error", reject);
      }),
  );

  await Promise.all(ready);
  hooks.beforeRelease?.();
  Atomics.store(new Int32Array(barrier), 0, 1);
  Atomics.notify(new Int32Array(barrier), 0, count);
  const workerResults = Promise.all(results);
  await hooks.afterRelease?.();
  if (hooks.afterOperationsStart) {
    await Promise.all(operationStarts);
    await hooks.afterOperationsStart();
  }
  return workerResults;
}

function createTestDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "rip-dvd-data-access-"));
  temporaryDirectories.push(directory);
  return join(directory, "rip-dvd.sqlite");
}

function createTestMigrationsFolder(): string {
  const directory = mkdtempSync(join(tmpdir(), "rip-dvd-migrations-"));
  temporaryDirectories.push(directory);
  return directory;
}

function openTestDatabase(databasePath = createTestDatabasePath()) {
  return createLegacySidecarDataAccess({ databasePath });
}

function openEncodeExclusionTestDatabase(databasePath: string) {
  // Production admission remains closed. This internal-only seam exercises
  // the exclusion that must still hold when later encoding gates open.
  return createDataAccessInternal(
    { databasePath },
    { createAccess: createLegacySidecarImportAccess },
    { allowDvdRecoveryEvidenceEncodingForExclusionTest: true },
  );
}

function markArchiveWithDvdRecoveryEvidence(
  databasePath: string,
  originalDiscArchiveId: string,
  fixtureId: string,
  digestOverrides: {
    boundaryEvidenceDigest?: string;
    manifestDigest?: string;
    unrecoveredSourceRangesDigest?: string;
    archiveRecoveryId?: string;
    unrecoveredSourceRanges?: readonly DvdUnrecoveredSourceRange[];
  } = {},
): void {
  const sqlite = new DatabaseSync(databasePath);
  try {
    sqlite.prepare(`
      UPDATE original_disc_archives
      SET size_bytes = COALESCE(size_bytes, 2048),
          boundary_policy_version = COALESCE(
            boundary_policy_version,
            'dvd-archive-boundary-v1'
          ),
          boundary_reported_size_bytes = COALESCE(
            boundary_reported_size_bytes,
            size_bytes,
            2048
          ),
          boundary_published_size_bytes = COALESCE(
            boundary_published_size_bytes,
            size_bytes,
            2048
          ),
          boundary_excluded_sector_count = COALESCE(
            boundary_excluded_sector_count,
            0
          ),
          integrity = 'unknown',
          integrity_evidence_revision = NULL,
          integrity_policy_version = NULL,
          bad_sector_count = NULL,
          bad_area_count = NULL,
          bad_sector_ranges = NULL,
          bad_sector_counts_by_title = NULL
      WHERE id = ?
    `).run(originalDiscArchiveId);
    sqlite.prepare(`
      UPDATE original_disc_archives
      SET boundary_policy_version = 'dvd-archive-boundary-v2',
          boundary_first_excluded_lba = size_bytes / 2048,
          boundary_maximum_referenced_lba = NULL,
          boundary_read_failure_classifier_version = 'scsi-read-classifier-v2',
          boundary_read_failure_scsi_status = 2,
          boundary_read_failure_host_status = 0,
          boundary_read_failure_driver_status = 8,
          boundary_read_failure_sense_response_code = 114,
          boundary_read_failure_sense_key = 5,
          boundary_read_failure_asc = 33,
          boundary_read_failure_ascq = 0
      WHERE id = ?
        AND boundary_policy_version = 'dvd-archive-boundary-v1'
        AND boundary_excluded_sector_count = 0
    `).run(originalDiscArchiveId);
    const archive = sqlite.prepare(`
      SELECT detected_disc_id, fingerprint, size_bytes,
             boundary_policy_version, boundary_reported_size_bytes,
             boundary_published_size_bytes, boundary_excluded_sector_count,
             boundary_first_excluded_lba, boundary_maximum_referenced_lba,
             boundary_read_failure_classifier_version,
             boundary_read_failure_scsi_status,
             boundary_read_failure_host_status,
             boundary_read_failure_driver_status,
             boundary_read_failure_sense_response_code,
             boundary_read_failure_sense_key, boundary_read_failure_asc,
             boundary_read_failure_ascq
      FROM original_disc_archives
      WHERE id = ?
    `).get(originalDiscArchiveId) as {
      detected_disc_id: string;
      fingerprint: string;
      size_bytes: number;
      boundary_policy_version: string;
      boundary_reported_size_bytes: number;
      boundary_published_size_bytes: number;
      boundary_excluded_sector_count: number;
      boundary_first_excluded_lba: number | null;
      boundary_maximum_referenced_lba: number | null;
      boundary_read_failure_classifier_version: string | null;
      boundary_read_failure_scsi_status: number | null;
      boundary_read_failure_host_status: number | null;
      boundary_read_failure_driver_status: number | null;
      boundary_read_failure_sense_response_code: number | null;
      boundary_read_failure_sense_key: number | null;
      boundary_read_failure_asc: number | null;
      boundary_read_failure_ascq: number | null;
    } | undefined;
    if (archive === undefined) throw new Error("Expected evidence archive");
    const requestId = `${fixtureId}-evidence-request`;
    const jobId = `${fixtureId}-evidence-job`;
    const manifestId = `${fixtureId}-evidence-manifest`;
    const inspectionId = `${fixtureId}-evidence-inspection`;
    const boundaryEvidence = archiveBoundaryEvidenceFromRecord({
      boundaryPolicyVersion: archive.boundary_policy_version,
      boundaryReportedSizeBytes: archive.boundary_reported_size_bytes,
      boundaryPublishedSizeBytes: archive.boundary_published_size_bytes,
      boundaryExcludedSectorCount: archive.boundary_excluded_sector_count,
      boundaryFirstExcludedLba: archive.boundary_first_excluded_lba,
      boundaryMaximumReferencedLba: archive.boundary_maximum_referenced_lba,
      boundaryReadFailureClassifierVersion:
        archive.boundary_read_failure_classifier_version,
      boundaryReadFailureScsiStatus:
        archive.boundary_read_failure_scsi_status,
      boundaryReadFailureHostStatus:
        archive.boundary_read_failure_host_status,
      boundaryReadFailureDriverStatus:
        archive.boundary_read_failure_driver_status,
      boundaryReadFailureSenseResponseCode:
        archive.boundary_read_failure_sense_response_code,
      boundaryReadFailureSenseKey: archive.boundary_read_failure_sense_key,
      boundaryReadFailureAsc: archive.boundary_read_failure_asc,
      boundaryReadFailureAscq: archive.boundary_read_failure_ascq,
    });
    if (boundaryEvidence === null) {
      throw new Error("Expected Archive Boundary Evidence");
    }
    const calculatedBoundaryDigest =
      createDvdArchiveBoundaryEvidenceDigest(boundaryEvidence);
    const boundaryDigest =
      digestOverrides.boundaryEvidenceDigest ?? calculatedBoundaryDigest;
    const unrecoveredSourceRanges = digestOverrides.unrecoveredSourceRanges ??
      (digestOverrides.archiveRecoveryId === undefined
        ? []
        : [{
          startLba: 0,
          sectorCount: 1,
          classification: "skipped_untested" as const,
        }]);
    const {
      unrecoveredSourceRangesDigest: sourceRangesDigest,
      manifestDigest,
    } = createDvdArchiveEvidenceManifestDigests({
      originalDiscArchiveId,
      revision: 1,
      previousManifestId: null,
      previousManifestDigest: null,
      recoveryReadId: null,
      recoveryReadEvidenceDigest: null,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      imageFingerprint: archive.fingerprint,
      sectorSizeBytes: 2_048,
      acceptedEndLbaExclusive: archive.size_bytes / 2_048,
      boundaryPolicyVersion: archive.boundary_policy_version,
      boundaryReportedSizeBytes: archive.boundary_reported_size_bytes,
      boundaryPublishedSizeBytes: archive.boundary_published_size_bytes,
      boundaryEvidenceDigest: boundaryDigest,
      unrecoveredSourceRanges,
    });
    sqlite.prepare(`
      INSERT INTO disc_inspections (
        id, optical_drive_id, detected_disc_id, media_generation, is_current,
        status, phase, total_bytes, phase_started_at, attempt_started_at,
        started_at, completed_at, created_at, updated_at
      )
      SELECT ?, optical_drive_id, id, ?, 0, 'completed', 'confirming_media', ?,
        1, 1, 1, 1, 1, 1
      FROM detected_discs
      WHERE id = ?
    `).run(
      inspectionId,
      `${fixtureId}-evidence-generation`,
      archive.boundary_reported_size_bytes,
      archive.detected_disc_id,
    );
    sqlite.prepare(`
      INSERT INTO archive_requests (
        id, detected_disc_id, evidence_format, status, priority,
        fulfilled_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'fulfilled', 0, 1, 1, 1)
    `).run(
      requestId,
      archive.detected_disc_id,
      DVD_RECOVERY_EVIDENCE_FORMAT,
    );
    sqlite.prepare(`
      INSERT INTO archive_jobs (
        id, archive_request_id, disc_inspection_id, detected_disc_id,
        original_disc_archive_id, evidence_format, attempt_ordinal, status,
        priority, progress_phase, progress_percent, progress_bytes,
        last_progress_at, started_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 'completed', 0, 'finalizing', 100, ?,
        1, 1, 1, 1, 1)
    `).run(
      jobId,
      requestId,
      inspectionId,
      archive.detected_disc_id,
      originalDiscArchiveId,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      archive.boundary_published_size_bytes,
    );
    sqlite.prepare(`
      INSERT INTO dvd_archive_evidence_manifests (
        id, original_disc_archive_id, revision, evidence_format,
        image_fingerprint, sector_size_bytes, accepted_end_lba_exclusive,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        unrecovered_source_ranges, unrecovered_source_ranges_digest,
        manifest_digest, created_at
      ) VALUES (?, ?, 1, ?, ?, 2048, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      manifestId,
      originalDiscArchiveId,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      archive.fingerprint,
      archive.size_bytes / 2048,
      archive.boundary_policy_version,
      archive.boundary_reported_size_bytes,
      archive.boundary_published_size_bytes,
      boundaryDigest,
      JSON.stringify(unrecoveredSourceRanges),
      digestOverrides.unrecoveredSourceRangesDigest ?? sourceRangesDigest,
      digestOverrides.manifestDigest ?? manifestDigest,
    );
    sqlite.prepare(`
      INSERT INTO dvd_archive_evidence_headers (
        original_disc_archive_id, source_archive_job_id, evidence_format,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        sector_size_bytes, accepted_end_lba_exclusive, current_manifest_id,
        current_manifest_revision, current_manifest_digest, created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 2048, ?, ?, 1, ?, 1, 1)
    `).run(
      originalDiscArchiveId,
      jobId,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      archive.boundary_policy_version,
      archive.boundary_reported_size_bytes,
      archive.boundary_published_size_bytes,
      boundaryDigest,
      archive.size_bytes / 2048,
      manifestId,
      digestOverrides.manifestDigest ?? manifestDigest,
    );
    if (digestOverrides.archiveRecoveryId !== undefined) {
      const badSectorRanges = unrecoveredSourceRanges.map(
        ({ startLba, sectorCount }) => ({ startLba, sectorCount }),
      );
      sqlite.prepare(`
        UPDATE original_disc_archives
        SET integrity = 'incomplete_read',
            integrity_evidence_revision = 1,
            integrity_policy_version = ?,
            bad_sector_count = ?,
            bad_area_count = ?,
            bad_sector_ranges = ?,
            bad_sector_counts_by_title = NULL
        WHERE id = ?
      `).run(
        DVD_RECOVERY_EVIDENCE_FORMAT,
        badSectorRanges.reduce(
          (total, range) => total + range.sectorCount,
          0,
        ),
        badSectorRanges.length,
        JSON.stringify(badSectorRanges),
        originalDiscArchiveId,
      );
      sqlite.prepare(`
        INSERT INTO archive_recoveries (
          id, original_disc_archive_id, attempt_id, attempt_ordinal, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 'eligible', 1, 1)
      `).run(
        digestOverrides.archiveRecoveryId,
        originalDiscArchiveId,
        `${digestOverrides.archiveRecoveryId}:attempt:1`,
      );
    }
  } finally {
    sqlite.close();
  }
}

function removeDvdArchiveEvidenceHeaderForTest(
  databasePath: string,
  originalDiscArchiveId: string,
): void {
  const sqlite = new DatabaseSync(databasePath);
  const guards = sqlite.prepare(`
    SELECT name, sql
    FROM sqlite_master
    WHERE type = 'trigger' AND tbl_name = 'dvd_archive_evidence_headers'
  `).all() as Array<{ name: string; sql: string }>;
  try {
    sqlite.exec("PRAGMA foreign_keys = OFF");
    for (const guard of guards) sqlite.exec(`DROP TRIGGER "${guard.name}"`);
    sqlite.prepare(`
      DELETE FROM dvd_archive_evidence_headers
      WHERE original_disc_archive_id = ?
    `).run(originalDiscArchiveId);
  } finally {
    for (const guard of guards) sqlite.exec(guard.sql);
    sqlite.close();
  }
}

function advanceDvdTitleIdentityCheckpointForTest(
  databasePath: string,
  originalDiscArchiveId: string,
  revision: number,
) {
  const sqlite = new DatabaseSync(databasePath);
  const guards = sqlite.prepare(`
    SELECT name, sql
    FROM sqlite_master
    WHERE type = 'trigger'
      AND tbl_name IN (
        'dvd_archive_evidence_headers',
        'dvd_archive_evidence_manifests',
        'dvd_archive_recovery_reads'
      )
  `).all() as Array<{ name: string; sql: string }>;
  const current = sqlite.prepare(`
    SELECT h.current_manifest_id AS manifestId,
           h.current_manifest_revision AS manifestRevision,
           m.manifest_digest AS manifestDigest,
           m.evidence_format AS evidenceFormat,
           m.image_fingerprint AS imageFingerprint,
           m.sector_size_bytes AS sectorSizeBytes,
           m.accepted_end_lba_exclusive AS acceptedEndLbaExclusive,
           m.boundary_policy_version AS boundaryPolicyVersion,
           m.boundary_reported_size_bytes AS boundaryReportedSizeBytes,
           m.boundary_published_size_bytes AS boundaryPublishedSizeBytes,
           m.boundary_evidence_digest AS boundaryEvidenceDigest,
           m.unrecovered_source_ranges AS unrecoveredSourceRanges
    FROM dvd_archive_evidence_headers h
    INNER JOIN dvd_archive_evidence_manifests m
      ON m.id = h.current_manifest_id
    WHERE h.original_disc_archive_id = ?
  `).get(originalDiscArchiveId) as {
    manifestId: string;
    manifestRevision: number;
    manifestDigest: string;
    evidenceFormat: typeof DVD_RECOVERY_EVIDENCE_FORMAT;
    imageFingerprint: string;
    sectorSizeBytes: number;
    acceptedEndLbaExclusive: number;
    boundaryPolicyVersion: string;
    boundaryReportedSizeBytes: number;
    boundaryPublishedSizeBytes: number;
    boundaryEvidenceDigest: string;
    unrecoveredSourceRanges: string;
  } | undefined;
  if (current === undefined || revision !== current.manifestRevision + 1) {
    sqlite.close();
    throw new Error("Expected the next synthetic DVD evidence revision");
  }
  const recoveryReadId = `synthetic-title-recovery-${revision}`;
  const manifestId = `synthetic-title-manifest-${revision}`;
  const recoveryReadEvidenceDigest = createDvdArchiveRecoveryReadEvidenceDigest({
    originalDiscArchiveId,
    fromManifestId: current.manifestId,
    fromManifestRevision: current.manifestRevision,
    startLba: 0,
    sectorCount: 1,
    outcome: "failed",
  });
  const previousUnrecoveredSourceRanges = JSON.parse(
    current.unrecoveredSourceRanges,
  ) as DvdUnrecoveredSourceRange[];
  const unrecoveredSourceRanges = dvdEvidenceRangesAfterRecoveryRead(
    previousUnrecoveredSourceRanges,
    0,
    "failed",
  );
  const manifestDigests = createDvdArchiveEvidenceManifestDigests({
    originalDiscArchiveId,
    revision,
    previousManifestId: current.manifestId,
    previousManifestDigest: current.manifestDigest,
    recoveryReadId,
    recoveryReadEvidenceDigest,
    evidenceFormat: current.evidenceFormat,
    imageFingerprint: current.imageFingerprint,
    sectorSizeBytes: current.sectorSizeBytes,
    acceptedEndLbaExclusive: current.acceptedEndLbaExclusive,
    boundaryPolicyVersion: current.boundaryPolicyVersion,
    boundaryReportedSizeBytes: current.boundaryReportedSizeBytes,
    boundaryPublishedSizeBytes: current.boundaryPublishedSizeBytes,
    boundaryEvidenceDigest: current.boundaryEvidenceDigest,
    unrecoveredSourceRanges,
  });
  try {
    for (const guard of guards) sqlite.exec(`DROP TRIGGER "${guard.name}"`);
    sqlite.prepare(`
      INSERT INTO dvd_archive_recovery_reads (
        id, original_disc_archive_id, from_manifest_id,
        from_manifest_revision, start_lba, sector_count, outcome,
        from_classification, meaningful_transition,
        evidence_digest, created_at
      ) VALUES (?, ?, ?, ?, 0, 1, 'failed', ?, ?, ?, ?)
    `).run(
      recoveryReadId,
      originalDiscArchiveId,
      current.manifestId,
      current.manifestRevision,
      previousUnrecoveredSourceRanges.find((range) =>
        range.startLba === 0
      )!.classification,
      previousUnrecoveredSourceRanges.find((range) =>
          range.startLba === 0
        )!.classification === "skipped_untested"
        ? 1
        : 0,
      recoveryReadEvidenceDigest,
      revision,
    );
    sqlite.prepare(`
      INSERT INTO dvd_archive_evidence_manifests (
        id, original_disc_archive_id, revision, previous_manifest_id,
        recovery_read_id, evidence_format, image_fingerprint,
        sector_size_bytes, accepted_end_lba_exclusive,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        unrecovered_source_ranges, unrecovered_source_ranges_digest,
        manifest_digest, created_at
      )
      SELECT ?, original_disc_archive_id, ?, id, ?, evidence_format,
        image_fingerprint, sector_size_bytes, accepted_end_lba_exclusive,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        ?, ?, ?, ?
      FROM dvd_archive_evidence_manifests
      WHERE id = ?
    `).run(
      manifestId,
      revision,
      recoveryReadId,
      JSON.stringify(unrecoveredSourceRanges),
      manifestDigests.unrecoveredSourceRangesDigest,
      manifestDigests.manifestDigest,
      revision,
      current.manifestId,
    );
    sqlite.prepare(`
      UPDATE dvd_archive_evidence_headers
      SET current_manifest_id = ?, current_manifest_revision = ?,
          current_manifest_digest = ?, updated_at = ?
      WHERE original_disc_archive_id = ?
    `).run(
      manifestId,
      revision,
      manifestDigests.manifestDigest,
      revision,
      originalDiscArchiveId,
    );
  } finally {
    for (const guard of guards) sqlite.exec(guard.sql);
    sqlite.close();
  }
  return {
    manifestId,
    manifestRevision: revision,
    manifestDigest: manifestDigests.manifestDigest,
  };
}

function createDvdTitleIdentityArchiveFixture(
  fixtureId: string,
  options: {
    access?: ReturnType<typeof openTestDatabase>;
    databasePath?: string;
    fingerprintCharacter?: string;
    markEvidence?: boolean;
    originalsLibraryPath?: string;
  } = {},
) {
  const databasePath = options.databasePath ?? createTestDatabasePath();
  const access = options.access ?? openTestDatabase(databasePath);
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/${fixtureId}`,
    isPresent: true,
  });
  const contentId = `sha256:${(options.fingerprintCharacter ?? "9").repeat(64)}`;
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: contentId,
    scanData: {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId,
      titles: [{
        number: 1,
        durationSeconds: 4_000,
        chapters: 8,
        audioStreams: [],
        subtitles: [],
      }],
    },
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const archive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: `${options.originalsLibraryPath ?? "/media/originals"}/${fixtureId}.iso`,
    fingerprint: contentId,
    sizeBytes: 2_048_000,
  });
  if (options.markEvidence !== false) {
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      fixtureId,
      { archiveRecoveryId: `${fixtureId}-recovery` },
    );
  }
  return { access, archive, databasePath };
}

function titleIdentityObservation(
  displayTitleNumber: number,
  options: {
    angleNumber?: number;
    angleCount?: number;
    cellId?: number;
    chapterStart?: number;
    chapterEnd?: number;
  } = {},
) {
  return {
    displayTitleNumber,
    navigation: {
      videoTitleSetNumber: 1,
      titleSetTitleNumber: 1,
      programChainNumber: 1,
    },
    selectedPath: [{
      programNumber: 1,
      cellNumber: 1,
      vobId: 1,
      cellId: options.cellId ?? 1,
    }],
    angleNumber: options.angleNumber ?? 1,
    angleCount: options.angleCount ?? 1,
    chapterStart: options.chapterStart ?? 1,
    chapterEnd: options.chapterEnd ?? 8,
    chapterCount: 8,
    sourceExtents: [{ startLba: 10, sectorCount: 100 }],
  };
}

function unavailableTitleDamageTimingEvidence() {
  return {
    policyVersion: "dvd-title-damage-timing-v1",
    occurrences: [{
      playbackOccurrence: 1,
      spans: [],
      unknownReasons: [{
        code: "TIMING_UNAVAILABLE",
        message: "Synthetic playback timing is unavailable.",
      }],
    }],
  } as const;
}

function completeDiscInspection(
  access: ReturnType<typeof openTestDatabase>,
  input: {
    opticalDriveId: Parameters<
      ReturnType<typeof openTestDatabase>["discInspections"]["beginOrResume"]
    >[0]["opticalDriveId"];
    mediaGeneration: string;
    fingerprint: string;
    scanData?: unknown;
    sizeBytes?: number;
    volumeLabel?: string;
  },
) {
  const started = beginSettledDiscInspection(access, {
    opticalDriveId: input.opticalDriveId,
    mediaGeneration: input.mediaGeneration,
    mediaCapacityBytes: 2_048,
  });
  if (!started.claim) {
    throw new Error("Expected a new Disc Inspection claim");
  }
  if (input.sizeBytes !== undefined) {
    const titleMap = decodeDvdTitleMap(input.scanData);
    access.discInspections.record(started.claim, {
      type: "metadata",
      volumeLabel: input.volumeLabel ?? null,
      titleCount: titleMap?.titles.length ?? 0,
      chapterCount:
        titleMap?.titles.reduce((total, title) => total + title.chapters, 0) ?? 0,
      audioStreamCount:
        titleMap?.titles.reduce(
          (total, title) => total + title.audioStreams.length,
          0,
        ) ?? 0,
      subtitleStreamCount:
        titleMap?.titles.reduce(
          (total, title) => total + title.subtitles.length,
          0,
        ) ?? 0,
      totalBytes: input.sizeBytes,
    });
  }
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: input.opticalDriveId,
    discKind: "dvd",
    fingerprint: input.fingerprint,
    scanData: input.scanData,
    sizeBytes: input.sizeBytes,
    volumeLabel: input.volumeLabel,
  });
  const scanned = disc.status === "detected"
    ? access.catalog.updateDetectedDiscStatus(disc.id, "scanned")
    : disc;
  const inspection = access.discInspections.record(started.claim, {
    type: "complete",
    detectedDiscId: scanned.id,
  });
  started.restoreSystemTime();
  return { claim: started.claim, disc: scanned, inspection };
}

function createDiscSelectionCorrectionFixture(input: {
  key: string;
  databasePath?: string;
  correctedItemCount?: number;
  contentIdFill?: string;
  selectionLabel?: string;
}) {
  const access = openTestDatabase(input.databasePath);
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/${input.key}`,
    isPresent: true,
  });
  const contentId = `sha256:${(input.contentIdFill ?? "4").repeat(64)}`;
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: contentId,
    scanData: {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId,
      titles: [{
        number: 1,
        durationSeconds: 5_400,
        chapters: 12,
        audioStreams: [],
        subtitles: [],
      }],
    },
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const archive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: `/media/originals/${input.key}.iso`,
    fingerprint: contentId,
  });
  const mistakenItem = access.catalog.createMediaItem({
    kind: "movie",
    title: `Mistaken ${input.key}`,
  });
  const correctedItems = Array.from(
    { length: input.correctedItemCount ?? 1 },
    (_, index) => access.catalog.createMediaItem({
      kind: "movie",
      title: `Corrected ${input.key} ${index + 1}`,
    }),
  );
  const mistakenSelection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id,
    mediaItemId: mistakenItem.id,
    sourceIdentity: { kind: "main_feature" },
    ...(input.selectionLabel === undefined
      ? {}
      : { label: input.selectionLabel }),
  });
  completeCatalogReview(access, archive.id);
  return {
    access,
    archive,
    mistakenItem,
    correctedItems,
    mistakenSelection,
  };
}

const invalidMediaItemFields = [
  ["blank title", "title", "   "],
  ["non-string title", "title", 42],
  ["year below the supported range", "year", 1799],
  ["year above the supported range", "year", 10_000],
  ["fractional year", "year", 2000.5],
  ["non-number year", "year", "2000"],
  ["negative season number", "seasonNumber", -1],
  ["fractional season number", "seasonNumber", 0.5],
  ["unsafe season number", "seasonNumber", Number.MAX_SAFE_INTEGER + 1],
  ["non-number season number", "seasonNumber", "1"],
  ["zero episode number", "episodeNumber", 0],
  ["fractional episode number", "episodeNumber", 1.5],
  ["unsafe episode number", "episodeNumber", Number.MAX_SAFE_INTEGER + 1],
  ["non-number episode number", "episodeNumber", "1"],
] as const;

const invalidMediaItemKinds = ["unsupported", null, 42] as const;

afterEach(() => {
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("data-access facade", () => {
  it("bounds set-based DVD evidence-header reads", () => {
    const access = openTestDatabase();
    const ids = Array.from(
      { length: DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT + 1 },
      (_, index) => `synthetic-archive-${index}` as OriginalDiscArchiveId,
    );
    const batchRead = vi.spyOn(
      access.catalog,
      "findDvdArchiveEvidenceHeaders",
    );

    expect(access.catalog.findDvdArchiveEvidenceHeaders([])).toEqual(new Map());
    expect(access.catalog.findDvdArchiveEvidenceHeaders(ids.slice(0, 100)))
      .toEqual(new Map());
    expect(access.catalog.findDvdArchiveEvidenceHeader(ids[0]!)).toBeNull();
    expect(batchRead).toHaveBeenLastCalledWith([ids[0]]);
    expect(() => access.catalog.findDvdArchiveEvidenceHeaders(ids)).toThrow(
      `limited to ${DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT} archives`,
    );
    access.close();
  });

  it("keeps every attached drive lane while bounding all missing-drive history", () => {
    const access = openTestDatabase();
    for (let index = 0; index < 32; index += 1) {
      access.catalog.upsertOpticalDrive({
        devicePath: `/dev/sr${index}`,
        isEnabled: index % 2 === 0,
        isPresent: true,
      });
    }
    for (let index = 32; index < 92; index += 1) {
      access.catalog.upsertOpticalDrive({
        devicePath: `/dev/sr${index}`,
        isEnabled: false,
        isPresent: false,
      });
    }

    const activity = access.catalog.listOpticalDrives({ historicalLimit: 20 });

    expect(activity.filter((drive) => drive.isPresent)).toHaveLength(32);
    expect(activity.filter((drive) => !drive.isPresent)).toHaveLength(20);
    expect(activity).toHaveLength(52);
    access.close();
  });

  it("caps Encode queue Disc Selection pages at 100", () => {
    const access = openTestDatabase();

    expect(() =>
      access.readConsistentSnapshot((snapshot) =>
        snapshot.encodeJobs.listQueueDiscSelections({
          historyGroup: "not_encoded",
          limit: 101,
        })
      )
    ).toThrow(
      "Encode queue Disc Selection limit must be a safe integer between 1 and 100",
    );
    access.close();
  });

  it("keeps every configured missing drive plus bounded disabled history", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const access = openTestDatabase();
    const configuredDrives = Array.from({ length: 25 }, (_, index) =>
      access.catalog.upsertOpticalDrive({
        devicePath: `/dev/configured-${index}`,
        isEnabled: true,
        isPresent: false,
      }),
    );
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    for (let index = 0; index < 25; index += 1) {
      access.catalog.upsertOpticalDrive({
        devicePath: `/dev/missing-${index}`,
        isEnabled: false,
        isPresent: false,
      });
    }

    const activity = access.catalog.listOpticalDrives({ historicalLimit: 20 });

    expect(
      activity.filter((drive) => drive.isEnabled && !drive.isPresent),
    ).toEqual(
      expect.arrayContaining(
        configuredDrives.map((drive) =>
          expect.objectContaining({ id: drive.id }),
        ),
      ),
    );
    expect(
      activity.filter((drive) => !drive.isEnabled && !drive.isPresent),
    ).toHaveLength(20);
    expect(activity).toHaveLength(45);
    access.close();
  });

  it("keeps live Detected Disc review work ahead of bounded terminal history", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const reviewDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "older-live-review",
      volumeLabel: "OLDER_LIVE_REVIEW",
    });
    access.catalog.updateDetectedDiscStatus(reviewDisc.id, "scanned");
    for (let index = 0; index < 30; index += 1) {
      const terminal = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `terminal-${index}`,
        volumeLabel: `TERMINAL_${index}`,
      });
      access.catalog.updateDetectedDiscStatus(terminal.id, "rejected");
    }

    const activity = access.catalog.listDetectedDiscs(undefined, {
      policy: {
        mode: "active-and-history",
        activeLimit: 100,
        historyLimit: 20,
      },
    });

    expect(activity).toHaveLength(21);
    expect(activity).toContainEqual(
      expect.objectContaining({ id: reviewDisc.id, status: "scanned" }),
    );
    expect(activity.filter((disc) => disc.status === "rejected")).toHaveLength(
      20,
    );
    access.close();
  });

  it("applies explicit independent bounds to live and terminal Detected Discs", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    for (let index = 0; index < 105; index += 1) {
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `live-${index}`,
      });
    }
    for (let index = 0; index < 30; index += 1) {
      const terminal = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `history-${index}`,
      });
      access.catalog.updateDetectedDiscStatus(terminal.id, "rejected");
    }

    const activity = access.catalog.listDetectedDiscs(undefined, {
      policy: {
        mode: "active-and-history",
        activeLimit: 100,
        historyLimit: 20,
      },
    });

    expect(
      activity.filter((disc) =>
        ["detected", "scanned", "approved"].includes(disc.status),
      ),
    ).toHaveLength(100);
    expect(
      activity.filter((disc) => ["archived", "rejected"].includes(disc.status)),
    ).toHaveLength(20);
    access.close();
  });

  it("rejects activity policy combined with explicit status filters", () => {
    const access = openTestDatabase();

    expect(() =>
      access.catalog.listDetectedDiscs(["detected"], {
        policy: {
          mode: "active-and-history",
          activeLimit: 100,
          historyLimit: 20,
        },
      }),
    ).toThrowError(
      new DomainInvariantError(
        "active-and-history list policy cannot be combined with explicit statuses",
      ),
    );

    access.close();
  });

  it("does not expose migration-only legacy sidecar state", () => {
    const access = createDataAccess({ databasePath: createTestDatabasePath() });

    expect(Object.keys(access)).not.toContain("legacySidecars");
    expect("legacySidecars" in access).toBe(false);

    access.close();
  });

  it("migrates a persistent database and reports its SQLite configuration", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);

    expect(access.checkHealth()).toMatchObject({
      status: "ok",
      journalMode: "wal",
      busyTimeoutMs: 5_000,
    });

    access.close();

    const sqlite = new DatabaseSync(databasePath);
    const identifierTables = sqlite
      .prepare(`
        select name, sql
        from sqlite_schema
        where type = 'table'
          and name not like '__drizzle_%'
          and name not like 'sqlite_%'
        order by name
      `)
      .all() as Array<{ name: string; sql: string }>;
    expect(identifierTables.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "archive_audit_findings",
        "archive_audit_runs",
        "archive_playback_history",
        "archive_recoveries",
        "archive_review_rearchive_plans",
        "archive_recovery_work",
        "archive_requests",
        "archiving_settings",
        "artwork_default_discoveries",
        "artwork_language_settings",
        "artwork_preview_discoveries",
        "artwork_versions",
        "artwork_withdrawals",
        "disc_artwork_preferences",
        "browser_renditions",
        "catalog_review_evidence_choices",
        "disc_catalog_dispositions",
        "disc_catalog_identification_subjects",
        "disc_catalog_proposals",
        "disc_catalog_revisions",
        "disc_catalogs",
        "disc_identification_lookups",
        "disc_identification_signing_key",
        "disc_inspection_attempts",
        "disc_inspection_scans",
        "disc_inspections",
        "disc_records",
        "damage_previews",
        "disc_selection_supersessions",
        "dvd_archive_evidence_headers",
        "dvd_archive_evidence_manifests",
        "dvd_archive_recovery_reads",
        "dvd_disc_confirmations",
        "dvd_disc_verifications",
        "dvd_recovery_handoffs",
        "dvd_recovery_reconciliations",
        "dvd_structural_assessments",
        "dvd_structural_check_attempts",
        "dvd_title_damage_assessment_attempts",
        "dvd_title_damage_assessments",
        "dvd_title_damage_decisions",
        "dvd_recovery_storage_preflights",
        "dvd_source_sample_manifests",
        "dvd_title_identities",
        "dvd_title_identity_observations",
        "dvd_title_identity_selection_bindings",
        "dvd_title_identity_sets",
        "encode_claim_snapshots",
        "encode_job_failure_reports",
        "encode_output_inspection_receipts",
        "encode_output_validations",
        "kept_failed_encode_outputs",
        "validation_failed_encode_outputs",
        "filesystem_verification_runs",
        "episode_roster_metadata",
        "legacy_catalog_associations",
        "legacy_catalog_association_epoch",
        "legacy_catalog_layouts",
        "legacy_catalog_migration_receipts",
        "legacy_catalog_selection_links",
        "mutation_invocations",
        "optical_drive_order",
        "rearchive_mapping_proposal_items",
        "rearchive_mapping_proposals",
        "release_label_reviews",
        "release_memberships",
        "releases",
        "saved_dvd_rescue_acceptances",
        "saved_dvd_rescue_reviews",
        "tmdb_roster_snapshots",
        "worker_incidents",
      ]),
    );
    expect(identifierTables).toHaveLength(89);
    const identityClauses = new Map([
      ["archive_audit_findings", "PRIMARY KEY(`archive_audit_run_id`, `sequence`)"],
      ["archive_playback_history", "`id` text NOT NULL UNIQUE"],
      ["archive_review_rearchive_plans", "archive_review_rearchive_plans_fresh_archive_id_not_null"],
      ["artwork_default_discoveries", "PRIMARY KEY(`media_type`, `tmdb_id`, `season_number`, `kind`, `preferred_language`, `minimum_width`, `maximum_width`)"],
      ["artwork_preview_discoveries", "PRIMARY KEY(`media_type`, `tmdb_id`)"],
      ["artwork_versions", "`version_id` text PRIMARY KEY"],
      ["artwork_withdrawals", "`provider_asset_id` text PRIMARY KEY"],
      ["disc_artwork_preferences", "`disc_record_id` text PRIMARY KEY"],
      ["disc_catalog_dispositions", "PRIMARY KEY(`revision_id`, `ordinal`)"],
      ["disc_catalog_identification_subjects", "disc_catalog_identification_subjects_disc_record_id_not_null"],
      ["disc_catalogs", "disc_catalogs_disc_record_id_not_null"],
      ["dvd_archive_evidence_headers", "dvd_archive_evidence_headers_archive_id_not_null"],
      ["dvd_recovery_storage_preflights", "`scope` text PRIMARY KEY"],
      ["dvd_structural_assessments", "dvd_structural_assessments_identity_check"],
      ["dvd_structural_check_attempts", "dvd_structural_check_attempts_shape_check"],
      ["dvd_title_damage_assessment_attempts", "dvd_title_damage_assessment_attempts_identity_check"],
      ["dvd_title_identity_selection_bindings", "PRIMARY KEY(`title_identity_id`, `disc_selection_id`)"],
      ["dvd_title_identity_sets", "dvd_title_identity_sets_manifest_id_not_null"],
      ["episode_roster_metadata", "episode_roster_metadata_episode_id_not_null"],
      ["legacy_catalog_associations", "legacy_catalog_associations_archive_id_not_null"],
      ["legacy_catalog_layouts", "legacy_catalog_layouts_disc_record_id_not_null"],
      ["legacy_catalog_migration_receipts", "PRIMARY KEY(`unit_key`, `revision`)"],
      ["legacy_catalog_selection_links", "legacy_catalog_selection_links_selection_id_not_null"],
      ["legacy_cutover_staged_sidecars", "PRIMARY KEY(`originals_library_path`, `sidecar_path`)"],
      ["mutation_invocations", "mutation_invocations_key_not_null"],
      ["rearchive_mapping_proposal_items", "PRIMARY KEY(`target_archive_id`, `source_disc_selection_id`)"],
      ["rearchive_mapping_proposals", "`target_archive_id` text PRIMARY KEY"],
      ["release_label_reviews", "release_label_reviews_label_not_null"],
      ["release_memberships", "PRIMARY KEY(`release_id`, `disc_record_id`)"],
      ["saved_dvd_rescue_acceptances", "`sequence` integer PRIMARY KEY AUTOINCREMENT"],
      ["saved_dvd_rescue_reviews", "`id` integer PRIMARY KEY AUTOINCREMENT"],
    ]);
    const singletonTables = new Set([
      "artwork_language_settings",
      "disc_identification_signing_key",
      "legacy_catalog_association_epoch",
      "optical_drive_order",
    ]);
    for (const { name, sql } of identifierTables) {
      if (singletonTables.has(name)) {
        expect(sql, name).toContain("`id` integer PRIMARY KEY");
        expect(sql, name).toContain(`${name}_singleton`);
      } else {
        expect(sql, name).toContain(identityClauses.get(name) ?? `${name}_id_not_null`);
      }
    }
    expect(() => sqlite.exec("INSERT INTO archive_review_rearchive_plans (fresh_archive_id, source_archive_id, plan) VALUES (NULL, 'synthetic-source', '{}')"))
      .toThrow(/archive_review_rearchive_plans_fresh_archive_id_not_null/);
    expect(() => sqlite.exec("INSERT INTO disc_catalog_proposals (id, input) VALUES (NULL, '{}')"))
      .toThrow(/disc_catalog_proposals_id_not_null/);
    const insertRendition = sqlite.prepare("INSERT INTO browser_renditions (id, source_identity, status, record, created_at) VALUES (?, ?, ?, ?, ?)");
    expect(() => insertRendition.run(null, "synthetic-source", "queued", JSON.stringify({ id: null, sourceIdentity: "synthetic-source", status: "queued" }), 0))
      .toThrow(/browser_renditions_id_not_null/);
    for (const missing of ["id", "sourceIdentity", "status"]) {
      const record: Record<string, string> = { id: "synthetic-rendition", sourceIdentity: "synthetic-source", status: "queued" };
      delete record[missing];
      expect(() => insertRendition.run("synthetic-rendition", "synthetic-source", "queued", JSON.stringify(record), 0))
        .toThrow(/browser_renditions_record_check/);
    }
    expect(sqlite.prepare("PRAGMA foreign_key_list(kept_failed_encode_outputs)").all()).toMatchObject([
      { table: "validation_failed_encode_outputs", from: "failed_output_id", to: "id", on_delete: "RESTRICT" },
    ]);
    expect(sqlite.prepare("PRAGMA index_list(kept_failed_encode_outputs)").all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "kept_failed_outputs_artifact_index" }),
    ]));
    expect(identifierTables.find(({ name }) => name === "kept_failed_encode_outputs")?.sql).toContain("kept_failed_outputs_record_check");
    expect(() =>
      sqlite.exec(`
        insert into optical_drives (
          id, device_path, is_present, last_seen_at, created_at, updated_at
        ) values (null, '/dev/null', 1, 0, 0, 0)
      `),
    ).toThrow();
    sqlite.close();

    const reopened = openTestDatabase(databasePath);
    expect(reopened.checkHealth().status).toBe("ok");
    reopened.close();
  });

  it("preserves active Recovery pass progress through migration", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const recoveryPassMigration =
      "20261023052549_simple_harry_osborn";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < recoveryPassMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) sqlite.exec(statement);
      }
    }
    sqlite.exec(`
      CREATE TABLE __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      INSERT INTO __drizzle_migrations (hash, created_at, name)
      VALUES (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-recovery-pass-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      INSERT INTO optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) VALUES ('migration-drive', '/dev/synthetic-dvd', 1, 1, 1, 1, 1);
    `);
    const boundaryEvidence =
      createNormalDvdArchiveBoundaryEvidenceForTest(4_096);
    const boundaryDigest =
      createDvdArchiveBoundaryEvidenceDigest(boundaryEvidence);
    for (const state of ["requested", "claimed"] as const) {
      const prefix = `migration-${state}`;
      const initialUnrecoveredSourceRanges = [{
        startLba: 0,
        sectorCount: 2,
        classification: "skipped_untested" as const,
      }];
      const unrecoveredSourceRanges = [{
        startLba: 1,
        sectorCount: 1,
        classification: "skipped_untested" as const,
      }];
      const initialManifestId = `${prefix}-manifest-1`;
      const currentManifestId = `${prefix}-manifest-2`;
      const recoveryReadId = `${prefix}-read`;
      const initialManifest = createDvdArchiveEvidenceManifestDigests({
        originalDiscArchiveId:
          `${prefix}-archive` as OriginalDiscArchiveId,
        revision: 1,
        previousManifestId: null,
        previousManifestDigest: null,
        recoveryReadId: null,
        recoveryReadEvidenceDigest: null,
        evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
        imageFingerprint: `${prefix}-fingerprint`,
        sectorSizeBytes: 2_048,
        acceptedEndLbaExclusive: 2,
        boundaryPolicyVersion: boundaryEvidence.policyVersion,
        boundaryReportedSizeBytes: 4_096,
        boundaryPublishedSizeBytes: 4_096,
        boundaryEvidenceDigest: boundaryDigest,
        unrecoveredSourceRanges: initialUnrecoveredSourceRanges,
      });
      const readDigest = createDvdArchiveRecoveryReadEvidenceDigest({
        originalDiscArchiveId: `${prefix}-archive`,
        fromManifestId: initialManifestId,
        fromManifestRevision: 1,
        startLba: 0,
        sectorCount: 1,
        outcome: "recovered",
      });
      const currentManifest = createDvdArchiveEvidenceManifestDigests({
        originalDiscArchiveId:
          `${prefix}-archive` as OriginalDiscArchiveId,
        revision: 2,
        previousManifestId: initialManifestId,
        previousManifestDigest: initialManifest.manifestDigest,
        recoveryReadId,
        recoveryReadEvidenceDigest: readDigest,
        evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
        imageFingerprint: `${prefix}-fingerprint`,
        sectorSizeBytes: 2_048,
        acceptedEndLbaExclusive: 2,
        boundaryPolicyVersion: boundaryEvidence.policyVersion,
        boundaryReportedSizeBytes: 4_096,
        boundaryPublishedSizeBytes: 4_096,
        boundaryEvidenceDigest: boundaryDigest,
        unrecoveredSourceRanges,
      });
      sqlite.prepare(`
        INSERT INTO detected_discs (
          id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
          created_at, updated_at
        ) VALUES (?, 'migration-drive', 'dvd', ?, 'archived', 1, 1, 1)
      `).run(`${prefix}-disc`, `${prefix}-fingerprint`);
      sqlite.prepare(`
        INSERT INTO original_disc_archives (
          id, detected_disc_id, disc_kind, archive_format, archive_path,
          fingerprint, size_bytes, boundary_policy_version,
          boundary_reported_size_bytes, boundary_published_size_bytes,
          boundary_excluded_sector_count, boundary_first_excluded_lba,
          boundary_maximum_referenced_lba,
          boundary_read_failure_classifier_version,
          boundary_read_failure_scsi_status,
          boundary_read_failure_host_status,
          boundary_read_failure_driver_status,
          boundary_read_failure_sense_response_code,
          boundary_read_failure_sense_key, boundary_read_failure_asc,
          boundary_read_failure_ascq, archived_at, created_at, updated_at
        ) VALUES (
          ?, ?, 'dvd', 'iso', ?, ?, 4096, 'dvd-archive-boundary-v2',
          4096, 4096, 0, 2, NULL, 'scsi-read-classifier-v2',
          2, 0, 8, 114, 5, 33, 0, 1, 1, 1
        )
      `).run(
        `${prefix}-archive`,
        `${prefix}-disc`,
        `/synthetic/${state}.iso`,
        `${prefix}-fingerprint`,
      );
      sqlite.prepare(`
        INSERT INTO archive_requests (
          id, detected_disc_id, evidence_format, status, fulfilled_at,
          created_at, updated_at
        ) VALUES (?, ?, 'dvd-recovery-evidence-v1', 'fulfilled', 1, 1, 1)
      `).run(`${prefix}-request`, `${prefix}-disc`);
      sqlite.prepare(`
        INSERT INTO disc_inspections (
          id, optical_drive_id, detected_disc_id, media_generation,
          is_current, status, phase, total_bytes, phase_started_at,
          attempt_started_at, started_at, completed_at, created_at, updated_at
        ) VALUES (
          ?, 'migration-drive', ?, ?, 0, 'completed', 'confirming_media', 4096,
          1, 1, 1, 1, 1, 1
        )
      `).run(
        `${prefix}-inspection`,
        `${prefix}-disc`,
        `${prefix}-generation`,
      );
      sqlite.prepare(`
        INSERT INTO archive_jobs (
          id, archive_request_id, disc_inspection_id, detected_disc_id,
          original_disc_archive_id, evidence_format, attempt_ordinal, status,
          progress_phase, progress_percent, progress_bytes, last_progress_at,
          started_at, completed_at, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, 'dvd-recovery-evidence-v1', 1, 'completed',
          'finalizing', 100, 4096, 1, 1, 1, 1, 1
        )
      `).run(
        `${prefix}-job`,
        `${prefix}-request`,
        `${prefix}-inspection`,
        `${prefix}-disc`,
        `${prefix}-archive`,
      );
      sqlite.prepare(`
        INSERT INTO dvd_archive_evidence_manifests (
          id, original_disc_archive_id, revision, evidence_format,
          image_fingerprint, sector_size_bytes, accepted_end_lba_exclusive,
          boundary_policy_version, boundary_reported_size_bytes,
          boundary_published_size_bytes, boundary_evidence_digest,
          unrecovered_source_ranges, unrecovered_source_ranges_digest,
          manifest_digest, created_at
        ) VALUES (
          ?, ?, 1, 'dvd-recovery-evidence-v1', ?, 2048, 2,
          'dvd-archive-boundary-v2', 4096, 4096, ?,
          ?, ?, ?, 1
        )
      `).run(
        initialManifestId,
        `${prefix}-archive`,
        `${prefix}-fingerprint`,
        boundaryDigest,
        JSON.stringify(initialUnrecoveredSourceRanges),
        initialManifest.unrecoveredSourceRangesDigest,
        initialManifest.manifestDigest,
      );
      sqlite.prepare(`
        INSERT INTO dvd_archive_evidence_headers (
          original_disc_archive_id, source_archive_job_id, evidence_format,
          boundary_policy_version, boundary_reported_size_bytes,
          boundary_published_size_bytes, boundary_evidence_digest,
          sector_size_bytes, accepted_end_lba_exclusive,
          current_manifest_id, current_manifest_revision,
          current_manifest_digest, created_at, updated_at
        ) VALUES (
          ?, ?, 'dvd-recovery-evidence-v1', 'dvd-archive-boundary-v2',
          4096, 4096, ?, 2048, 2, ?, 1, ?, 1, 1
        )
      `).run(
        `${prefix}-archive`,
        `${prefix}-job`,
        boundaryDigest,
        initialManifestId,
        initialManifest.manifestDigest,
      );
      sqlite.prepare(`
        INSERT INTO dvd_archive_recovery_reads (
          id, original_disc_archive_id, from_manifest_id,
          from_manifest_revision, start_lba, sector_count, outcome,
          evidence_digest, created_at
        ) VALUES (?, ?, ?, 1, 0, 1, 'recovered', ?, 6)
      `).run(
        recoveryReadId,
        `${prefix}-archive`,
        initialManifestId,
        readDigest,
      );
      sqlite.prepare(`
        INSERT INTO dvd_archive_evidence_manifests (
          id, original_disc_archive_id, revision, previous_manifest_id,
          recovery_read_id, evidence_format, image_fingerprint,
          sector_size_bytes, accepted_end_lba_exclusive,
          boundary_policy_version, boundary_reported_size_bytes,
          boundary_published_size_bytes, boundary_evidence_digest,
          unrecovered_source_ranges, unrecovered_source_ranges_digest,
          manifest_digest, created_at
        ) VALUES (
          ?, ?, 2, ?, ?, 'dvd-recovery-evidence-v1', ?, 2048, 2,
          'dvd-archive-boundary-v2', 4096, 4096, ?, ?, ?, ?, 7
        )
      `).run(
        currentManifestId,
        `${prefix}-archive`,
        initialManifestId,
        recoveryReadId,
        `${prefix}-fingerprint`,
        boundaryDigest,
        JSON.stringify(unrecoveredSourceRanges),
        currentManifest.unrecoveredSourceRangesDigest,
        currentManifest.manifestDigest,
      );
      sqlite.prepare(`
        UPDATE dvd_archive_evidence_headers
        SET current_manifest_id = ?, current_manifest_revision = 2,
            current_manifest_digest = ?, updated_at = 7
        WHERE original_disc_archive_id = ?
      `).run(
        currentManifestId,
        currentManifest.manifestDigest,
        `${prefix}-archive`,
      );
      sqlite.prepare(`
        UPDATE original_disc_archives
        SET integrity = 'incomplete_read', integrity_evidence_revision = 2,
            integrity_policy_version = 'dvd-recovery-evidence-v1',
            bad_sector_count = 1, bad_area_count = 1,
            bad_sector_ranges = '[{"startLba":1,"sectorCount":1}]'
        WHERE id = ?
      `).run(`${prefix}-archive`);
      sqlite.prepare(`
        INSERT INTO archive_recoveries (
          id, original_disc_archive_id, attempt_id, attempt_ordinal, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 'eligible', 1, 1)
      `).run(
        `${prefix}-recovery`,
        `${prefix}-archive`,
        `${prefix}-attempt`,
      );
      sqlite.prepare(`
        INSERT INTO archive_recovery_work (
          archive_recovery_id, original_disc_archive_id, attempt_id, status,
          requested_at, claimed_by, claim_token, claimed_at, pass_cursor_lba,
          admitted_device_path, admitted_device_id, admitted_device_inode,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 10, ?, ?, ?, 0, ?, ?, ?, 5, 10)
      `).run(
        `${prefix}-recovery`,
        `${prefix}-archive`,
        `${prefix}-attempt`,
        state,
        state === "claimed" ? "migration-worker" : null,
        state === "claimed" ? "migration-token" : null,
        state === "claimed" ? 11 : null,
        state === "claimed" ? "/dev/synthetic-dvd" : null,
        state === "claimed" ? "1" : null,
        state === "claimed" ? "2" : null,
      );
      if (state === "claimed") {
        sqlite.prepare(`
          UPDATE archive_recoveries SET status = 'running', updated_at = 2
          WHERE id = ?
        `).run(`${prefix}-recovery`);
      }
      sqlite.prepare(`
        INSERT INTO mutation_invocations (
          key, operation, semantic_input, outcome, created_at
        ) VALUES (?, 'archive_recovery.stop', ?, ?, 12)
      `).run(
        `${prefix}-stop-key`,
        canonicalPublicationJson({
          archiveRecoveryId: `${prefix}-recovery`,
          attemptId: `${prefix}-attempt`,
        }),
        JSON.stringify({
          id: `${prefix}-recovery`,
          originalDiscArchiveId: `${prefix}-archive`,
          attemptId: `${prefix}-attempt`,
          attemptOrdinal: 1,
          status: "stopping",
          stopOperationId: `${prefix}-stop-operation`,
          stopRequestedAt: new Date(12).toISOString(),
          stoppedAt: null,
          faultCode: null,
          work: {
            archiveRecoveryId: `${prefix}-recovery`,
            originalDiscArchiveId: `${prefix}-archive`,
            attemptId: `${prefix}-attempt`,
            status: state,
            verificationId: null,
            requestedAt: new Date(10).toISOString(),
            claimedBy: state === "claimed" ? "migration-worker" : null,
            claimToken: state === "claimed" ? "migration-token" : null,
            claimedAt: state === "claimed"
              ? new Date(11).toISOString()
              : null,
            passCursorLba: 0,
            admittedDevicePath: state === "claimed"
              ? "/dev/synthetic-dvd"
              : null,
            admittedDeviceId: state === "claimed" ? "1" : null,
            admittedDeviceInode: state === "claimed" ? "2" : null,
            createdAt: new Date(5).toISOString(),
            updatedAt: new Date(10).toISOString(),
          },
          createdAt: new Date(1).toISOString(),
          updatedAt: new Date(12).toISOString(),
        }),
      );
    }
    const settledReadDigest = createDvdArchiveRecoveryReadEvidenceDigest({
      originalDiscArchiveId: "migration-requested-archive",
      fromManifestId: "migration-requested-manifest-2",
      fromManifestRevision: 2,
      startLba: 1,
      sectorCount: 1,
      outcome: "recovered",
    });
    sqlite.prepare(`
      INSERT INTO mutation_invocations (
        key, operation, semantic_input, outcome, created_at
      ) VALUES (?, 'archive_recovery.stop', ?, ?, 12)
    `).run(
      "migration-settled-stop-key",
      canonicalPublicationJson({
        archiveRecoveryId: "migration-settled-recovery",
        attemptId: "migration-settled-attempt",
      }),
      JSON.stringify({
        id: "migration-settled-recovery",
        originalDiscArchiveId: "migration-requested-archive",
        attemptId: "migration-settled-attempt",
        attemptOrdinal: 1,
        status: "stopping",
        stopOperationId: "migration-settled-stop-operation",
        stopRequestedAt: new Date(12).toISOString(),
        stoppedAt: null,
        faultCode: null,
        work: {
          archiveRecoveryId: "migration-settled-recovery",
          originalDiscArchiveId: "migration-requested-archive",
          attemptId: "migration-settled-attempt",
          status: "claimed",
          verificationId: null,
          requestedAt: null,
          claimedBy: "migration-settled-worker",
          claimToken: "migration-settled-token",
          claimedAt: new Date(11).toISOString(),
          passCursorLba: 0,
          admittedDevicePath: "/dev/synthetic-dvd",
          admittedDeviceId: "1",
          admittedDeviceInode: "2",
          createdAt: new Date(5).toISOString(),
          updatedAt: new Date(12).toISOString(),
        },
        createdAt: new Date(1).toISOString(),
        updatedAt: new Date(12).toISOString(),
      }),
    );
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    for (const state of ["requested", "claimed"] as const) {
      const prefix = `migration-${state}`;
      expect(migrated.archiveRecoveryWork.requestStop({
        mutationKey: `${prefix}-stop-key`,
        archiveRecoveryId: `${prefix}-recovery` as ArchiveRecoveryId,
        attemptId: `${prefix}-attempt` as ArchiveRecoveryAttemptId,
      })).toMatchObject({
        pauseReason: null,
        passHistory: [],
        work: {
          passNumber: 1,
          passDirection: "forward",
          passStartedAt: new Date(5),
          passStartedManifestRevision: null,
          passInitialUnrecoveredSectorCount: 2,
          passRecoveredSectorCount: 1,
          passObservationCount: null,
          passPositiveIntervalCount: null,
          passMinimumIntervalMs: null,
          passMaximumIntervalMs: null,
          passLastObservedAt: null,
          passCursorLba: 0,
        },
      });
    }
    const settledStopInput = {
      mutationKey: "migration-settled-stop-key",
      archiveRecoveryId:
        "migration-settled-recovery" as ArchiveRecoveryId,
      attemptId: "migration-settled-attempt" as ArchiveRecoveryAttemptId,
    };
    const settledReceipt = migrated.archiveRecoveryWork.requestStop(
      settledStopInput,
    );
    expect(settledReceipt).toMatchObject({
      pauseReason: null,
      passHistory: [],
      work: {
        passNumber: 1,
        passDirection: "forward",
        passStartedAt: new Date(5),
        passStartedManifestRevision: null,
        passInitialUnrecoveredSectorCount: 2,
        passRecoveredSectorCount: 1,
        passObservationCount: null,
        passPositiveIntervalCount: null,
        passMinimumIntervalMs: null,
        passMaximumIntervalMs: null,
        passLastObservedAt: null,
        passCursorLba: 0,
      },
    });
    const laterEvidence = new DatabaseSync(databasePath);
    laterEvidence.prepare(`
      INSERT INTO dvd_archive_recovery_reads (
        id, original_disc_archive_id, from_manifest_id,
        from_manifest_revision, start_lba, sector_count, outcome,
        from_classification, meaningful_transition,
        evidence_digest, created_at
      ) VALUES (?, ?, ?, 2, 1, 1, 'recovered',
        'skipped_untested', 1, ?, 13)
    `).run(
      "migration-requested-later-read",
      "migration-requested-archive",
      "migration-requested-manifest-2",
      settledReadDigest,
    );
    laterEvidence.close();
    expect(migrated.archiveRecoveryWork.requestStop(settledStopInput))
      .toEqual(settledReceipt);
    migrated.close();
    const verified = new DatabaseSync(databasePath);
    try {
      expect(verified.prepare(`
        SELECT archive_recovery_id, status, requested_at, claimed_by,
               claim_token, claimed_at, pass_number, pass_direction,
               pass_started_at, pass_initial_unrecovered_sector_count,
               pass_recovered_sector_count, pass_cursor_lba,
               admitted_device_path, admitted_device_id,
               admitted_device_inode
        FROM archive_recovery_work
        ORDER BY archive_recovery_id
      `).all()).toEqual([
        {
          archive_recovery_id: "migration-claimed-recovery",
          status: "claimed",
          requested_at: 10,
          claimed_by: "migration-worker",
          claim_token: "migration-token",
          claimed_at: 11,
          pass_number: 1,
          pass_direction: "forward",
          pass_started_at: 5,
          pass_initial_unrecovered_sector_count: 2,
          pass_recovered_sector_count: 1,
          pass_cursor_lba: 0,
          admitted_device_path: "/dev/synthetic-dvd",
          admitted_device_id: "1",
          admitted_device_inode: "2",
        },
        {
          archive_recovery_id: "migration-requested-recovery",
          status: "requested",
          requested_at: 10,
          claimed_by: null,
          claim_token: null,
          claimed_at: null,
          pass_number: 1,
          pass_direction: "forward",
          pass_started_at: 5,
          pass_initial_unrecovered_sector_count: 2,
          pass_recovered_sector_count: 1,
          pass_cursor_lba: 0,
          admitted_device_path: null,
          admitted_device_id: null,
          admitted_device_inode: null,
        },
      ]);
      expect(verified.prepare(`
        SELECT work.archive_recovery_id,
               work.pass_started_at <= MIN(reads.created_at) AS chronological
        FROM archive_recovery_work work
        INNER JOIN dvd_archive_recovery_reads reads
          ON reads.original_disc_archive_id = work.original_disc_archive_id
        GROUP BY work.archive_recovery_id, work.pass_started_at
        ORDER BY work.archive_recovery_id
      `).all()).toEqual([
        {
          archive_recovery_id: "migration-claimed-recovery",
          chronological: 1,
        },
        {
          archive_recovery_id: "migration-requested-recovery",
          chronological: 1,
        },
      ]);
      expect(verified.prepare(`
        SELECT id, status, pause_reason, pass_history
        FROM archive_recoveries
        ORDER BY id
      `).all()).toEqual([
        {
          id: "migration-claimed-recovery",
          status: "running",
          pause_reason: null,
          pass_history: "[]",
        },
        {
          id: "migration-requested-recovery",
          status: "eligible",
          pause_reason: null,
          pass_history: "[]",
        },
      ]);
      expect(verified.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      verified.close();
    }
  }, 10_000);

  it("migrates historical Disc Inspections without inventing settling evidence", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const settlingMigration = "20260822142722_disc-inspection-settling";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < settlingMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-settling-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) values
        ('running-drive', '/dev/running', 1, 1, 1, 1, 1),
        ('completed-drive', '/dev/completed', 1, 1, 1, 1, 1),
        ('failed-drive', '/dev/failed', 1, 1, 1, 1, 1),
        ('aborted-drive', '/dev/aborted', 1, 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'completed-disc', 'completed-drive', 'dvd', 'completed-fingerprint',
        'scanned', 1, 1, 1
      );
      insert into disc_inspections (
        id, optical_drive_id, detected_disc_id, media_generation, is_current,
        status, phase, phase_started_at, attempt_started_at, started_at,
        completed_at, created_at, updated_at
      ) values
        ('running-inspection', 'running-drive', null, 'running-generation', 1,
          'running', 'reading_metadata', 1, 1, 1, null, 1, 1),
        ('completed-inspection', 'completed-drive', 'completed-disc',
          'completed-generation', 1, 'completed', 'confirming_media',
          1, 1, 1, 2, 1, 2),
        ('failed-inspection', 'failed-drive', null, 'failed-generation', 1,
          'failed', 'reading_metadata', 1, 1, 1, 2, 1, 2),
        ('aborted-inspection', 'aborted-drive', null, 'aborted-generation', 0,
          'aborted', 'confirming_media', 1, 1, 1, 2, 1, 2);
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(
      migrated.discInspections.list().map((inspection) => ({
        id: inspection.id,
        status: inspection.status,
        phase: inspection.phase,
        mediaCapacityBytes: inspection.mediaCapacityBytes,
        stableObservationCount: inspection.stableObservationCount,
        settlingQuietWindowStartedAt:
          inspection.settlingQuietWindowStartedAt,
        settlingStartedAt: inspection.settlingStartedAt,
        settlingResetCount: inspection.settlingResetCount,
      })),
    ).toEqual(expect.arrayContaining([
      {
        id: "running-inspection",
        status: "running",
        phase: "reading_metadata",
        mediaCapacityBytes: null,
        stableObservationCount: null,
        settlingQuietWindowStartedAt: null,
        settlingStartedAt: null,
        settlingResetCount: null,
      },
      {
        id: "completed-inspection",
        status: "completed",
        phase: "confirming_media",
        mediaCapacityBytes: null,
        stableObservationCount: null,
        settlingQuietWindowStartedAt: null,
        settlingStartedAt: null,
        settlingResetCount: null,
      },
      {
        id: "failed-inspection",
        status: "failed",
        phase: "reading_metadata",
        mediaCapacityBytes: null,
        stableObservationCount: null,
        settlingQuietWindowStartedAt: null,
        settlingStartedAt: null,
        settlingResetCount: null,
      },
      {
        id: "aborted-inspection",
        status: "aborted",
        phase: "confirming_media",
        mediaCapacityBytes: null,
        stableObservationCount: null,
        settlingQuietWindowStartedAt: null,
        settlingStartedAt: null,
        settlingResetCount: null,
      },
    ]));
    migrated.close();
  });

  it("migrates historical Archive Jobs without inventing read-failure evidence", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const readFailureMigration = "20260822175220_striped_kabuki";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < readFailureMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-read-failure-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) values ('historical-drive', '/dev/historical', 1, 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'historical-disc', 'historical-drive', 'dvd',
        'historical-fingerprint', 'approved', 1, 1, 1
      );
      insert into archive_requests (
        id, detected_disc_id, status, priority, created_at, updated_at
      ) values (
        'historical-request', 'historical-disc', 'needs_attention', 0, 1, 2
      );
      insert into archive_jobs (
        id, archive_request_id, detected_disc_id, attempt_ordinal, status,
        priority, progress_phase, progress_percent, progress_bytes,
        last_progress_at, started_at, completed_at, error_message, created_at,
        updated_at
      ) values (
        'historical-job', 'historical-request', 'historical-disc', 1, 'failed',
        0, 'copying', 25, 2048, 2, 1, 2, 'legacy read error', 1, 2
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.archiveJobs.list()).toEqual([
      expect.objectContaining({
        id: "historical-job",
        failureDetailVersion: null,
        readFailureStage: null,
        readFailureCategory: null,
        readFailureClassifierVersion: null,
        readFailureLba: null,
        readFailureRequestedBlockCount: null,
        readFailureRetryCount: null,
        readFailureScsiStatus: null,
        readFailureHostStatus: null,
        readFailureDriverStatus: null,
        readFailureSenseKey: null,
        readFailureAsc: null,
        readFailureAscq: null,
      }),
    ]);
    migrated.close();
  });

  it("migrates historical Original Disc Archives to unknown integrity", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const integrityMigration = "20260814192709_steep_king_cobra";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < integrityMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-integrity-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values (
        'historical-drive', '/dev/historical', 1, 1, 1, 1
      );
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'historical-disc', 'historical-drive', 'dvd',
        'historical-fingerprint', 'archived', 1, 1, 1
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values (
        'historical-archive', 'historical-disc', 'dvd', 'iso',
        '/media/originals/historical.iso', 'historical-fingerprint', 1, 1, 1
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        id: "historical-archive",
        integrity: "unknown",
        integrityPolicyVersion: null,
        badSectorCount: null,
        badAreaCount: null,
        badSectorRanges: null,
      }),
    ]);
    migrated.close();
  });

  it("preserves version-one salvage evidence without inventing title counts", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const versionOneMigration = "20260814192709_steep_king_cobra";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name <= versionOneMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-v2-salvage-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values ('v1-drive', '/dev/v1', 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'v1-disc', 'v1-drive', 'dvd', 'v1-fingerprint', 'archived', 1, 1, 1
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, integrity, integrity_policy_version, bad_sector_count,
        bad_area_count, bad_sector_ranges, archived_at, created_at, updated_at
      ) values (
        'v1-archive', 'v1-disc', 'dvd', 'iso',
        '/media/originals/v1.iso', 'v1-fingerprint', 'watchable_salvage',
        'dvd-watchable-salvage-v1', 1, 1,
        '[{"startLba":10,"sectorCount":1}]', 1, 1, 1
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        id: "v1-archive",
        integrity: "watchable_salvage",
        integrityPolicyVersion: "dvd-watchable-salvage-v1",
        badSectorCount: 1,
        badAreaCount: 1,
        badSectorRanges: [{ startLba: 10, sectorCount: 1 }],
        badSectorCountsByTitle: null,
      }),
    ]);
    migrated.close();
  });

  it("serializes simultaneous first openers of a fresh database", async () => {
    for (let round = 0; round < 3; round += 1) {
      const results = await runBarrierWorkers({
        count: 8,
        databasePath: createTestDatabasePath(),
        mode: "open",
      });
      expect(results).toEqual(Array.from({ length: 8 }, () => "ok"));
    }
  }, 30_000);

  it("adds supersession history without rewriting existing Encode Job provenance", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const supersessionMigration =
      "20260812180200_hard_smiling_tiger";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < supersessionMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-supersession-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values (
        'pre-supersession-drive', '/dev/pre-supersession', 1, 1, 1, 1
      );
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'pre-supersession-disc', 'pre-supersession-drive', 'dvd',
        'pre-supersession-fingerprint', 'archived', 1, 1, 1
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, catalog_reviewed_at,
        catalog_review_outcome, created_at, updated_at
      ) values (
        'pre-supersession-archive', 'pre-supersession-disc', 'dvd', 'iso',
        '/media/originals/pre-supersession.iso',
        'pre-supersession-fingerprint', 1, 1, 'reviewed_with_selections',
        1, 1
      );
      insert into media_items (
        id, kind, title, created_at, updated_at
      ) values (
        'pre-supersession-movie', 'movie', 'Pre-supersession Movie', 1, 1
      );
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) values (
        'pre-supersession-selection', 'pre-supersession-archive',
        'pre-supersession-movie', 'dvd:main-feature', 'main_feature', 1, 1
      );
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, is_active, settings,
        created_at, updated_at
      ) values (
        'pre-supersession-profile', 'pre-supersession-profile',
        'Pre-supersession profile', 'dvd_video', 1, 1, '{}', 1, 1
      );
      insert into encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path, status,
        progress_percent, completed_at, created_at, updated_at
      ) values (
        'pre-supersession-job', 'pre-supersession-selection',
        'pre-supersession-profile', '/media/movies/pre-supersession.mkv',
        'completed', 100, 2, 1, 2
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.catalog.listDiscSelections({
      ids: ["pre-supersession-selection" as DiscSelectionId],
    })).toEqual([expect.objectContaining({
      id: "pre-supersession-selection",
      mediaItemId: "pre-supersession-movie",
      sourceIdentity: { kind: "main_feature" },
    })]);
    expect(migrated.encodeJobs.list()).toEqual([expect.objectContaining({
      id: "pre-supersession-job",
      discSelectionId: "pre-supersession-selection",
      encodingProfileId: "pre-supersession-profile",
      outputPath: "/media/movies/pre-supersession.mkv",
      status: "completed",
    })]);
    expect(migrated.catalog.listDiscSelectionSupersessions({
      discSelectionIds: ["pre-supersession-selection" as DiscSelectionId],
    })).toEqual([]);
    migrated.close();

    const verified = new DatabaseSync(databasePath);
    expect(verified.prepare("pragma foreign_key_check").all()).toEqual([]);
    expect(() => verified.exec(`
      insert into disc_selection_supersessions (
        superseded_disc_selection_id, replacement_disc_selection_id,
        created_at
      ) values (
        'pre-supersession-selection', 'pre-supersession-selection', 3
      )
    `)).toThrow(/disc_selection_supersessions_distinct_selections_check/);
    verified.close();
  });

  it("migrates archive intent separately from started Archive Job attempts", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) &&
        name < "20260812151540_disc-inspection-archive-requests")
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`predecessor-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) values ('migration-drive', '/dev/sr0', 1, 1, 1, 1, 1);

      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values
        ('queued-disc', 'migration-drive', 'dvd', 'queued-fingerprint',
          'approved', 10, 10, 10),
        ('inspecting-disc', 'migration-drive', 'dvd', 'inspecting-fingerprint',
          'approved', 20, 20, 20),
        ('running-disc', 'migration-drive', 'dvd', 'running-fingerprint',
          'approved', 30, 30, 30),
        ('completed-disc', 'migration-drive', 'dvd', 'completed-fingerprint',
          'archived', 40, 40, 40),
        ('failed-disc', 'migration-drive', 'dvd', 'failed-fingerprint',
          'approved', 50, 50, 50),
        ('approved-without-job', 'migration-drive', 'dvd',
          'approved-without-job-fingerprint', 'approved', 60, 60, 60);

      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values (
        'completed-archive', 'completed-disc', 'dvd', 'iso',
        '/media/originals/completed.iso', 'completed-fingerprint', 45, 45, 45
      );

      insert into archive_jobs (
        id, detected_disc_id, status, priority, progress_phase,
        progress_percent, created_at, updated_at
      ) values (
        'queued-job', 'queued-disc', 'queued', 50, 'waiting', 0, 10, 10
      );
      insert into archive_jobs (
        id, detected_disc_id, status, priority, progress_phase,
        progress_percent, inspection_token, inspection_updated_at,
        created_at, updated_at
      ) values (
        'inspecting-job', 'inspecting-disc', 'queued', 40,
        'inspecting_drive', 0, 'inspection-token', 20, 20, 20
      );
      insert into archive_jobs (
        id, detected_disc_id, status, priority, progress_phase,
        progress_percent, claimed_by, claim_token, claimed_at, started_at,
        created_at, updated_at
      ) values (
        'running-job', 'running-disc', 'running', 30, 'copying', 35,
        'worker', 'running-token', 31, 31, 30, 32
      );
      insert into archive_jobs (
        id, detected_disc_id, original_disc_archive_id, status, priority,
        progress_phase, progress_percent, claimed_by, claim_token, claimed_at,
        started_at, completed_at, created_at, updated_at
      ) values (
        'completed-job', 'completed-disc', 'completed-archive', 'completed',
        20, 'finalizing', 100, 'worker', 'completed-token', 41, 41, 45, 40, 45
      );
      insert into archive_jobs (
        id, detected_disc_id, status, priority, progress_phase,
        progress_percent, claimed_by, claim_token, claimed_at, started_at,
        error_message, created_at, updated_at
      ) values (
        'failed-job', 'failed-disc', 'failed', 10, 'copying', 55,
        'worker', 'failed-token', 51, 51, 'read failed', 50, 52
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.archiveRequests.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ detectedDiscId: "queued-disc", status: "pending" }),
        expect.objectContaining({ detectedDiscId: "inspecting-disc", status: "pending" }),
        expect.objectContaining({ detectedDiscId: "running-disc", status: "running" }),
        expect.objectContaining({ detectedDiscId: "completed-disc", status: "fulfilled" }),
        expect.objectContaining({ detectedDiscId: "failed-disc", status: "needs_attention" }),
        expect.objectContaining({
          detectedDiscId: "approved-without-job",
          status: "pending",
        }),
      ]),
    );
    expect(migrated.archiveJobs.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "running-job",
          attemptOrdinal: 1,
          status: "running",
        }),
        expect.objectContaining({
          id: "completed-job",
          attemptOrdinal: 1,
          status: "completed",
        }),
        expect.objectContaining({
          id: "failed-job",
          attemptOrdinal: 1,
          status: "failed",
        }),
      ]),
    );
    expect(migrated.archiveJobs.list()).toHaveLength(3);
    migrated.close();

    const verified = new DatabaseSync(databasePath);
    expect(verified.prepare("pragma foreign_key_check").all()).toEqual([]);
    verified.close();
  });

  it("keeps cross-query reads coherent while another facade commits", () => {
    const databasePath = createTestDatabasePath();
    const reader = openTestDatabase(databasePath);
    const writer = openTestDatabase(databasePath);
    const drive = writer.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = writer.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "consistent-snapshot-disc",
    });
    writer.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const request = writer.archiveRequests.create({ detectedDiscId: disc.id });

    const snapshot = reader.readConsistentSnapshot((snapshotAccess) => {
      const detectedDiscsBeforeCommit =
        snapshotAccess.catalog.listDetectedDiscs();
      writer.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: "/media/originals/Consistent Snapshot.iso",
        fingerprint: "consistent-snapshot-disc",
      });

      return {
        detectedDiscsBeforeCommit,
        detectedDiscsAfterCommit:
          snapshotAccess.catalog.listDetectedDiscs(),
        archiveRequestsAfterCommit: snapshotAccess.archiveRequests.list(),
        archivesAfterCommit:
          snapshotAccess.catalog.listOriginalDiscArchives(),
      };
    });

    expect(snapshot.detectedDiscsBeforeCommit).toEqual([
      expect.objectContaining({ id: disc.id, status: "approved" }),
    ]);
    expect(snapshot.detectedDiscsAfterCommit).toEqual([
      expect.objectContaining({ id: disc.id, status: "approved" }),
    ]);
    expect(snapshot.archiveRequestsAfterCommit).toEqual([
      expect.objectContaining({ id: request.id, status: "pending" }),
    ]);
    expect(snapshot.archivesAfterCommit).toEqual([]);
    expect(reader.catalog.listDetectedDiscs()).toEqual([
      expect.objectContaining({ id: disc.id, status: "archived" }),
    ]);
    expect(reader.archiveRequests.list(["fulfilled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    expect(reader.catalog.listOriginalDiscArchives()).toHaveLength(1);

    reader.close();
    writer.close();
  });

  it("creates the catalog graph and enforces its domain uniqueness rules", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Internal DVD drive",
      isPresent: true,
    });
    const rediscoveredDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    expect(rediscoveredDrive).toMatchObject({
      id: drive.id,
      displayName: "Internal DVD drive",
    });

    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "disc-fingerprint",
      volumeLabel: "MY_MOVIE",
    });
    expect(
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: "disc-fingerprint",
        volumeLabel: "MY_MOVIE",
      }).id,
    ).toBe(disc.id);
    expect(() =>
      access.catalog.updateDetectedDiscStatus(disc.id, "approved"),
    ).toThrow(InvalidStatusTransitionError);
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    expect(access.catalog.listDetectedDiscs(["approved"])).toEqual([
      expect.objectContaining({ id: disc.id, status: "approved" }),
    ]);

    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/My Movie/My Movie.iso",
      fingerprint: "disc-fingerprint",
    });
    expect(() =>
      access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: "/media/originals/My Movie/copy.iso",
        fingerprint: "disc-fingerprint",
      }),
    ).toThrow();
    expect(access.catalog.listDetectedDiscs(["archived"])).toEqual([
      expect.objectContaining({ id: disc.id, status: "archived" }),
    ]);

    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "My Movie",
      year: 2001,
    });
    const trailer = access.catalog.createMediaItem({
      kind: "trailer",
      title: "My Movie Trailer",
      parentId: movie.id,
    });
    expect(access.catalog.listMediaItems()).toEqual([
      expect.objectContaining({ id: movie.id, parentId: null }),
      expect.objectContaining({ id: trailer.id, parentId: movie.id }),
    ]);

    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: createDiscSelectionSourceIdentity({
        kind: "main_feature",
      }),
    });
    const overlappingSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: trailer.id,
      sourceIdentity: createDiscSelectionSourceIdentity({
        kind: "main_feature",
      }),
    });

    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({ id: archive.id, fingerprint: "disc-fingerprint" }),
    ]);
    expect(selection.mediaItemId).toBe(movie.id);
    expect(selection.sourceIdentity).toEqual({ kind: "main_feature" });
    expect(overlappingSelection).toMatchObject({
      mediaItemId: trailer.id,
      sourceIdentity: { kind: "main_feature" },
    });
    expect(overlappingSelection.id).not.toBe(selection.id);
    access.close();
  });

  it("creates a Mapping Proposal atomically against the current catalog revision", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"b".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [2, 3, 4, 5].map((number) => ({
          number,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Atomic Proposal.iso",
      fingerprint: contentId,
    });

    const created = access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: archive.updatedAt,
      mediaItem: {
        kind: "movie",
        title: "Atomic Proposal",
        year: 2005,
      },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
        label: "Disc two",
      },
    });

    expect(created.mediaItem).toMatchObject({
      kind: "movie",
      title: "Atomic Proposal",
      year: 2005,
    });
    expect(created.discSelection).toMatchObject({
      mediaItemId: created.mediaItem.id,
      originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
      label: "Disc two",
    });

    const mediaItemsBeforeFailure = access.catalog.listMediaItems();
    const selectionsBeforeFailure = access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    });
    expect(() =>
      access.catalog.createMappingProposal({
        originalDiscArchiveId: archive.id,
        catalogRevision: archive.updatedAt,
        mediaItem: { kind: "movie", title: "Stale Proposal" },
        discSelection: {
          sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
        },
      })
    ).toThrow(
      "Catalog review changed; reload before saving Mapping Proposal",
    );
    expect(access.catalog.listMediaItems()).toEqual(mediaItemsBeforeFailure);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(selectionsBeforeFailure);

    const currentRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(() =>
      access.catalog.createMappingProposal({
        originalDiscArchiveId: archive.id,
        catalogRevision: currentRevision,
        mediaItem: { kind: "movie", title: "Duplicate Proposal" },
        discSelection: {
          sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
        },
      })
    ).toThrow("Assisted Mapping cannot use an overlapping DVD source");
    expect(access.catalog.listMediaItems()).toEqual(mediaItemsBeforeFailure);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(selectionsBeforeFailure);

    const partialOwner = access.catalog.createMediaItem({
      kind: "bonus_feature",
      title: "Partial source owner",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: partialOwner.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 5,
        chapterStart: 2,
        chapterEnd: 4,
      },
    });
    const catalogBeforeCoordinateOverlaps = {
      mediaItems: access.catalog.listMediaItems(),
      discSelections: access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      }),
    };
    const overlapRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    for (const sourceIdentity of [
      { kind: "dvd_title", titleNumber: 5 },
      {
        kind: "dvd_chapters",
        titleNumber: 5,
        chapterStart: 4,
        chapterEnd: 6,
      },
    ] as const) {
      expect(() => access.catalog.createMappingProposal({
        originalDiscArchiveId: archive.id,
        catalogRevision: overlapRevision,
        mediaItem: { kind: "movie", title: "Coordinate overlap" },
        discSelection: { sourceIdentity },
      })).toThrow("Assisted Mapping cannot use an overlapping DVD source");
      expect(access.catalog.listMediaItems()).toEqual(
        catalogBeforeCoordinateOverlaps.mediaItems,
      );
      expect(access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      })).toEqual(catalogBeforeCoordinateOverlaps.discSelections);
    }
    expect(access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: overlapRevision,
      mediaItem: { kind: "movie", title: "Disjoint chapters" },
      discSelection: {
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 5,
          chapterStart: 5,
          chapterEnd: 6,
        },
      },
    }).discSelection).toMatchObject({
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 5,
        chapterStart: 5,
        chapterEnd: 6,
      },
    });
    const revisionAfterDisjointProposal =
      access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt;

    const unconventionalParent = access.catalog.createMediaItem({
      kind: "other",
      title: "Imported unconventional parent",
    });
    expect(access.catalog.createMediaItem({
      parentId: unconventionalParent.id,
      kind: "bonus_feature",
      title: "Flexible general-editor child",
    })).toMatchObject({ parentId: unconventionalParent.id });
    const catalogBeforeAssistedValidation = {
      mediaItems: access.catalog.listMediaItems(),
      discSelections: access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      }),
    };
    expect(() => access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: revisionAfterDisjointProposal,
      mediaItem: {
        parentId: unconventionalParent.id,
        kind: "bonus_feature",
        title: "Invalid assisted child",
      },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 3 },
      },
    })).toThrow(
      "Assisted Mapping can attach a Trailer or Bonus Feature only",
    );
    expect(access.catalog.listMediaItems()).toEqual(
      catalogBeforeAssistedValidation.mediaItems,
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(catalogBeforeAssistedValidation.discSelections);

    const attachedExtra = access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: revisionAfterDisjointProposal,
      mediaItem: {
        parentId: created.mediaItem.id,
        kind: "bonus_feature",
        title: "Valid assisted child",
      },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 3 },
      },
    });
    expect(attachedExtra.mediaItem).toMatchObject({
      parentId: created.mediaItem.id,
      kind: "bonus_feature",
    });
    const revisionAfterExtra = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const existingItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Existing catalog identity",
    });
    const itemCountBeforeReuse = access.catalog.listMediaItems().length;
    const reused = access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: revisionAfterExtra,
      existingMediaItemId: existingItem.id,
      existingMediaItemTmdbIdentity: {
        mediaType: "movie",
        tmdbId: 77_001,
      },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 4 },
      },
    });
    expect(reused).toMatchObject({
      mediaItem: { id: existingItem.id, title: "Existing catalog identity" },
      discSelection: {
        mediaItemId: existingItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 4 },
      },
    });
    expect(access.catalog.listMediaItems()).toHaveLength(itemCountBeforeReuse);
    expect(access.catalog.findMediaItemByTmdbIdentity({
      mediaType: "movie",
      tmdbId: 77_001,
    })).toEqual(existingItem);
    expect(access.catalog.findTmdbIdentityByMediaItemId(existingItem.id))
      .toEqual({ mediaType: "movie", tmdbId: 77_001 });
    const revisionAfterReuse = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(() => access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: revisionAfterReuse,
      mediaItem: { kind: "season", title: "Unnumbered Season" },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 5 },
      },
    })).toThrow(
      "A Season requires an approved number and a top-level TV Show parent.",
    );
    access.close();
  });

  it("accepts an automatic movie proposal and completes its review atomically", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"1".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [1, 2].map((number) => ({
          number,
          durationSeconds: 5_400,
          chapters: 12,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Automatic Movie.iso",
      fingerprint: contentId,
    });

    const accepted = access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: archive.updatedAt,
      mediaItem: {
        kind: "movie",
        title: "Automatic Movie",
        year: 1999,
        tmdbIdentity: { mediaType: "movie", tmdbId: 10_350 },
      },
      discSelection: { sourceIdentity: { kind: "main_feature" } },
      completeReview: true,
    });

    expect(access.catalog.findMediaItemByTmdbIdentity({
      mediaType: "movie",
      tmdbId: 10_350,
    })).toEqual(accepted.mediaItem);
    expect(() =>
      access.catalog.updateMediaItem(accepted.mediaItem.id, {
        kind: "other",
      })
    ).toThrow("Media Item kind must match its TMDB identity");
    expect(access.catalog.findMediaItemByTmdbIdentity({
      mediaType: "movie",
      tmdbId: 10_350,
    })).toEqual(accepted.mediaItem);
    expect(access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0])
      .toMatchObject({
        catalogReviewOutcome: "reviewed_with_selections",
        catalogReviewedAt: expect.any(Date),
      });

    const beforeRejectedAcceptance = {
      mediaItems: access.catalog.listMediaItems(),
      selections: access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      }),
    };
    const currentRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(() => access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: currentRevision,
      mediaItem: { kind: "movie", title: "Must roll back" },
      discSelection: {
        sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
      },
      completeReview: true,
    })).toThrow("reload before accepting the automatic proposal");
    expect(access.catalog.listMediaItems()).toEqual(
      beforeRejectedAcceptance.mediaItems,
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(beforeRejectedAcceptance.selections);
    access.close();
  });

  it("rolls back automatic acceptance while legacy cutover is pending", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/automatic-legacy",
      isPresent: true,
    });
    const contentId = `sha256:${"a".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 5_400,
          chapters: 12,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Automatic Legacy.iso",
      fingerprint: contentId,
    });
    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare(`
      update original_disc_archives
      set legacy_cutover_pending = 1
      where id = ?
    `).run(archive.id);
    sqlite.close();

    expect(() => access.catalog.createMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: archive.updatedAt,
      mediaItem: { kind: "movie", title: "Must roll back" },
      discSelection: { sourceIdentity: { kind: "main_feature" } },
      completeReview: true,
    })).toThrow("legacy cutover repair is pending");
    expect(access.catalog.listMediaItems()).toEqual([]);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual([]);
    expect(access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0])
      .toMatchObject({
        catalogReviewedAt: null,
        catalogReviewOutcome: "needs_review",
        legacyCutoverPending: true,
      });
    access.close();
  });

  it("keeps exact-overlap Disc Selection identities and Encode Job provenance distinct", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"e".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [1, 2].map((number) => ({
          number,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Exact Overlap.iso",
      fingerprint: contentId,
    });
    const items = ["Concert", "Concert copy", "Song", "Song translation"]
      .map((title) => access.catalog.createMediaItem({ kind: "movie", title }));

    const wholeTitleSelections = items.slice(0, 2).map((mediaItem) =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      })
    );
    const exactChapterSelections = items.slice(2).map((mediaItem) =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 2,
          chapterStart: 3,
          chapterEnd: 5,
        },
      })
    );

    expect(new Set([
      ...wholeTitleSelections,
      ...exactChapterSelections,
    ].map(({ id }) => id)).size).toBe(4);
    expect(completeCatalogReview(access, archive.id)).toMatchObject({
      catalogReviewOutcome: "reviewed_with_selections",
    });

    const profile = access.encodingProfiles.create({
      key: "exact-overlap",
      displayName: "Exact overlap",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const historicalSelection = wholeTitleSelections[0]!;
    const historicalJob = access.encodeJobs.enqueue({
      discSelectionId: historicalSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Exact Overlap.mkv",
    });
    const reviewedArchive = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!;
    const correction = access.catalog.correctDiscSelection(
      historicalSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: reviewedArchive.updatedAt,
        mediaItemId: historicalSelection.mediaItemId,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        reason: "Keep a corrected identity for the same intentional source.",
      },
    );

    expect(correction.discSelection.id).not.toBe(historicalSelection.id);
    expect(correction.discSelection.sourceIdentity).toEqual(
      wholeTitleSelections[1]!.sourceIdentity,
    );
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: historicalJob.id,
        discSelectionId: historicalSelection.id,
        status: "cancelled",
      }),
    ]);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [historicalSelection.id],
    })).toEqual([
      expect.objectContaining({
        supersededDiscSelectionId: historicalSelection.id,
        replacementDiscSelectionId: correction.discSelection.id,
      }),
    ]);
    access.close();
  });

  it("creates one numbered Episode and whole-title Disc Selection per episodic proposal entry", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"6".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [2, 4, 5, 7].map((number) => ({
          number,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Episodic Proposal.iso",
      fingerprint: contentId,
    });

    const created = access.catalog.createEpisodicMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: archive.updatedAt,
      tvShow: {
        choice: "create_new",
        title: "Example Show",
        year: 2004,
      },
      season: {
        choice: "create_new",
        title: "Example Show Season 2",
        seasonNumber: 2,
      },
      episodes: [
        { titleNumber: 2, title: "Arrival", episodeNumber: 7 },
        { titleNumber: 4, title: "Departure", episodeNumber: 9 },
        { titleNumber: 7, title: "Return", episodeNumber: 8 },
      ],
    });

    expect(created).toMatchObject({
      tvShow: {
        kind: "tv_show",
        parentId: null,
        title: "Example Show",
        year: 2004,
      },
      season: {
        kind: "season",
        title: "Example Show Season 2",
        seasonNumber: 2,
      },
      episodes: [
        {
          mediaItem: { kind: "episode", title: "Arrival", episodeNumber: 7 },
          discSelection: {
            sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
          },
        },
        {
          mediaItem: { kind: "episode", title: "Departure", episodeNumber: 9 },
          discSelection: {
            sourceIdentity: { kind: "dvd_title", titleNumber: 4 },
          },
        },
        {
          mediaItem: { kind: "episode", title: "Return", episodeNumber: 8 },
          discSelection: {
            sourceIdentity: { kind: "dvd_title", titleNumber: 7 },
          },
        },
      ],
    });
    expect(created.season.parentId).toBe(created.tvShow.id);
    expect(created.episodes.every(({ mediaItem, discSelection }) =>
      mediaItem.parentId === created.season.id &&
      discSelection.mediaItemId === mediaItem.id
    )).toBe(true);
    expect(access.catalog.listMediaItems()).toHaveLength(5);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toHaveLength(3);

    access.catalog.deleteDiscSelection(
      created.episodes[2]!.discSelection.id,
    );
    const catalogBeforeIntraProposalOverlap = {
      mediaItems: access.catalog.listMediaItems(),
      discSelections: access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      }),
    };
    expect(() => access.catalog.createEpisodicMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      tvShow: { choice: "create_new", title: "Duplicate Source Show" },
      season: {
        choice: "create_new",
        title: "Duplicate Source Show Season 1",
        seasonNumber: 1,
      },
      episodes: [
        { titleNumber: 7, title: "First mapping", episodeNumber: 1 },
        { titleNumber: 7, title: "Second mapping", episodeNumber: 2 },
      ],
    })).toThrow("Assisted Mapping cannot use an overlapping DVD source");
    expect(access.catalog.listMediaItems()).toEqual(
      catalogBeforeIntraProposalOverlap.mediaItems,
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(catalogBeforeIntraProposalOverlap.discSelections);

    const partialOwner = access.catalog.createMediaItem({
      kind: "bonus_feature",
      title: "Partially mapped episode source",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: partialOwner.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 5,
        chapterStart: 2,
        chapterEnd: 4,
      },
    });

    const catalogBeforeOverlap = {
      mediaItems: access.catalog.listMediaItems(),
      discSelections: access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
      }),
    };
    const currentRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(() => access.catalog.createEpisodicMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: currentRevision,
      tvShow: { choice: "create_new", title: "Overlapping Show" },
      season: {
        choice: "create_new",
        title: "Overlapping Show Season 1",
        seasonNumber: 1,
      },
      episodes: [{
        titleNumber: 5,
        title: "Overlapping Episode",
        episodeNumber: 1,
      }],
    })).toThrow("Assisted Mapping cannot use an overlapping DVD source");
    expect(access.catalog.listMediaItems()).toEqual(
      catalogBeforeOverlap.mediaItems,
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(catalogBeforeOverlap.discSelections);
    access.close();
  });

  it("reuses an explicit TV Show and can create or reuse its numbered Season", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"7".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [1, 2].map((number) => ({
          number,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Reused Episodic Hierarchy.iso",
      fingerprint: contentId,
    });
    const show = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Existing Show",
    });
    const firstSeason = access.catalog.createMediaItem({
      parentId: show.id,
      kind: "season",
      title: "Existing Season",
      seasonNumber: 1,
    });
    const existingEpisode = access.catalog.createMediaItem({
      parentId: firstSeason.id,
      kind: "episode",
      title: "Locally edited first episode",
      episodeNumber: 1,
    });

    const reused = access.catalog.createEpisodicMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: archive.updatedAt,
      tvShow: { choice: "use_existing", mediaItemId: show.id },
      season: { choice: "use_existing", mediaItemId: firstSeason.id },
      episodes: [{
        titleNumber: 1,
        title: "First",
        episodeNumber: 1,
        existingMediaItemId: existingEpisode.id,
      }],
    });
    const revision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const createdSeason = access.catalog.createEpisodicMappingProposal({
      originalDiscArchiveId: archive.id,
      catalogRevision: revision,
      tvShow: { choice: "use_existing", mediaItemId: show.id },
      season: {
        choice: "create_new",
        title: "Existing Show Season 2",
        seasonNumber: 2,
      },
      episodes: [{ titleNumber: 2, title: "Second", episodeNumber: 1 }],
    });

    expect(reused).toMatchObject({
      tvShow: { id: show.id },
      season: { id: firstSeason.id },
      episodes: [{ mediaItem: { id: existingEpisode.id } }],
    });
    expect(createdSeason).toMatchObject({
      tvShow: { id: show.id },
      season: {
        parentId: show.id,
        kind: "season",
        seasonNumber: 2,
      },
    });
    expect(access.catalog.listMediaItems()).toHaveLength(5);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toHaveLength(2);
    access.close();
  });

  it("applies bounded offset pagination consistently across catalog lists", () => {
    vi.useFakeTimers();
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const catalogEntries = Array.from({ length: 3 }, (_, index) => {
      vi.setSystemTime(new Date(`2026-08-10T12:00:0${index}.000Z`));
      const fingerprint = `bounded-catalog-page-${index}`;
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      const archive = access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/Bounded Catalog Page ${index}.iso`,
        fingerprint,
      });
      const mediaItem = access.catalog.createMediaItem({
        kind: "movie",
        title: `Bounded Catalog Page ${index}`,
      });
      const discSelection = access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: { kind: "main_feature" },
      });
      return { archive, mediaItem, discSelection };
    });

    expect(access.catalog.listOriginalDiscArchives({ limit: 1, offset: 1 }))
      .toEqual([expect.objectContaining({ id: catalogEntries[1]!.archive.id })]);
    expect(access.catalog.listMediaItems({ limit: 1, offset: 1 })).toEqual([
      expect.objectContaining({ id: catalogEntries[1]!.mediaItem.id }),
    ]);
    expect(access.catalog.searchMediaItems({
      query: "Bounded_Catalog",
      limit: 1,
      offset: 1,
    })).toEqual([
      expect.objectContaining({ id: catalogEntries[1]!.mediaItem.id }),
    ]);
    const unicodeMediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Été à Montréal",
    });
    expect(access.catalog.searchMediaItems({
      query: "ÉTÉ_MONTRÉAL",
      limit: 1,
    })).toEqual([
      expect.objectContaining({ id: unicodeMediaItem.id }),
    ]);
    expect(access.catalog.listDiscSelections({ limit: 1, offset: 1 })).toEqual([
      expect.objectContaining({ id: catalogEntries[1]!.discSelection.id }),
    ]);

    expect(() => access.catalog.listOriginalDiscArchives({ offset: 1 }))
      .toThrow("Original Disc Archive offset requires a bounded limit");
    expect(() => access.catalog.listMediaItems({ offset: 1 }))
      .toThrow("Media Item offset requires a bounded limit");
    expect(() => access.catalog.searchMediaItems({
      query: "Bounded",
      limit: 101,
    })).toThrow(
      "Media Item search limit must be a safe integer between 1 and 100",
    );
    expect(() => access.catalog.listDiscSelections({ offset: 1 }))
      .toThrow("Disc Selection offset requires a bounded limit");
    expect(() => access.catalog.getCatalogReviewCoverage(
      "missing-archive" as OriginalDiscArchiveId,
    )).toThrow(RecordNotFoundError);
    access.close();
  });

  it("lists bounded Catalog Review views with reviewed search and outcome filters", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const createArchive = (suffix: string, volumeLabel: string) => {
      const fingerprint = `catalog-review-history-${suffix}`;
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        volumeLabel,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      return access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/${suffix}.iso`,
        fingerprint,
      });
    };
    const pending = createArchive("pending", "QUEUE_DISC");
    const reviewed = createArchive("reviewed", "HIDDEN_LABEL");
    const archiveOnly = createArchive("archive-only", "ARCHIVE_ONLY_FIND");
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Needle Movie",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: reviewed.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, reviewed.id);
    access.catalog.completeCatalogReview(
      archiveOnly.id,
      archiveOnly.updatedAt,
      "archive_only",
    );

    expect(access.catalog.listCatalogReviewArchives({
      view: "needs_review",
      limit: 20,
    })).toEqual([
      expect.objectContaining({ id: pending.id, discLabel: "QUEUE_DISC" }),
    ]);
    expect(access.catalog.listCatalogReviewArchives({
      view: "reviewed",
      query: "needle",
      limit: 20,
    })).toEqual([
      expect.objectContaining({
        id: reviewed.id,
        catalogReviewOutcome: "reviewed_with_selections",
        mappedMediaItemCount: 1,
        mappedMediaItemTitles: ["Needle Movie"],
      }),
    ]);
    expect(access.catalog.listCatalogReviewArchives({
      view: "reviewed",
      query: "archive only find",
      outcome: "archive_only",
      limit: 20,
    })).toEqual([
      expect.objectContaining({
        id: archiveOnly.id,
        discLabel: "ARCHIVE_ONLY_FIND",
        mappedMediaItemCount: 0,
        mappedMediaItemTitles: [],
      }),
    ]);
    expect(access.catalog.listCatalogReviewArchives({
      view: "reviewed",
      outcome: "reviewed_with_selections",
      limit: 20,
    }).map(({ id }) => id)).toEqual([reviewed.id]);
    expect(() => access.catalog.listCatalogReviewArchives({
      view: "reviewed",
      limit: 101,
    })).toThrow("Catalog Review archive limit must be between 1 and 100");
    access.close();
  });

  it("orders immutable Catalog Review evidence choices by monotonic catalog revision", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-24T18:00:00.000Z"));
    const fixture = createDvdTitleIdentityArchiveFixture(
      "catalog-choice-history",
    );
    const sqlite = new DatabaseSync(fixture.databasePath);
    sqlite.prepare(`
      UPDATE archive_recoveries
      SET status = 'stopped', stop_operation_id = 'synthetic-stop',
          stop_requested_at = 2, stopped_at = 3, updated_at = 3
      WHERE original_disc_archive_id = ?
    `).run(fixture.archive.id);
    sqlite.close();

    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    const recordChoice = (
      choice: "archive_only" | "reopen",
      mutationKey: string,
      catalogRevision: Date,
    ) => fixture.access.catalog.recordCatalogReviewEvidenceChoice({
      originalDiscArchiveId: fixture.archive.id,
      choice,
      mutationKey,
      catalogRevision,
      checkpointRevision: header.currentManifestRevision,
      checkpointDigest: header.currentManifestDigest,
    });
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic durable archive-only mapping",
    });
    const existingSelection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const openArchive = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!;
    const archived = recordChoice(
      "archive_only",
      "catalog-choice-history-archive-1",
      openArchive.updatedAt,
    );
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "catalog-choice-history-mapping",
      expectedCatalogRevision: archived.resultingArchive.updatedAt,
      mutation: {
        action: "create",
        selection: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
          sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        },
      },
    })).toThrow(CatalogMappingEvidenceUnavailableError);
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "catalog-choice-history-delete",
      expectedCatalogRevision: archived.resultingArchive.updatedAt,
      mutation: {
        action: "delete",
        discSelectionId: existingSelection.id,
      },
    })).toThrow(CatalogMappingEvidenceUnavailableError);
    expect(fixture.access.catalog.listDiscSelections({
      originalDiscArchiveId: fixture.archive.id,
    })).toEqual([expect.objectContaining({ id: existingSelection.id })]);
    expect(fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]).toMatchObject({ catalogReviewOutcome: "archive_only" });
    vi.setSystemTime(new Date("2026-10-24T17:00:00.000Z"));
    const reopened = recordChoice(
      "reopen",
      "catalog-choice-history-reopen",
      archived.resultingArchive.updatedAt,
    );
    const archivedAgain = recordChoice(
      "archive_only",
      "catalog-choice-history-archive-2",
      reopened.resultingArchive.updatedAt,
    );

    const history = fixture.access.catalog.listCatalogReviewEvidenceChoices(
      fixture.archive.id,
      { limit: 100 },
    );
    expect(history.map(({ choice }) => choice)).toEqual([
      "archive_only",
      "reopen",
      "archive_only",
    ]);
    expect(history.map(({ catalogRevision }) => catalogRevision.getTime()))
      .toEqual([
        reopened.resultingArchive.updatedAt.getTime(),
        archived.resultingArchive.updatedAt.getTime(),
        openArchive.updatedAt.getTime(),
      ]);
    expect(archivedAgain.recordedAt.getTime()).toBeLessThan(
      archived.recordedAt.getTime(),
    );
    const unrelated = createDvdTitleIdentityArchiveFixture(
      "catalog-choice-unrelated",
      {
        access: fixture.access,
        databasePath: fixture.databasePath,
        fingerprintCharacter: "8",
      },
    );
    const unrelatedHeader = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      unrelated.archive.id,
    )!;
    const unrelatedRecovery = fixture.access.catalog.findArchiveRecovery(
      unrelated.archive.id,
    )!;
    fixture.access.close();

    const evidenceDatabase = new DatabaseSync(fixture.databasePath);
    const cloneChoice = (overrides: string) => `
      INSERT INTO catalog_review_evidence_choices (
        id, original_disc_archive_id, choice, catalog_revision,
        checkpoint_revision, checkpoint_digest, archive_recovery_id,
        archive_recovery_attempt_id, archive_recovery_status, recorded_at
      )
      SELECT 'invalid-${overrides}', original_disc_archive_id, choice,
        catalog_revision, checkpoint_revision,
        ${overrides === "digest" ? "'INVALID'" : "checkpoint_digest"},
        ${overrides === "recovery-id" ? "'   '" : "archive_recovery_id"},
        ${overrides === "attempt-id" ? "''" : "archive_recovery_attempt_id"},
        ${overrides === "status" ? "'invalid'" : "archive_recovery_status"},
        recorded_at
      FROM catalog_review_evidence_choices
      WHERE id = ?
    `;
    for (const invalidField of [
      "digest",
      "recovery-id",
      "attempt-id",
      "status",
    ]) {
      expect(() => evidenceDatabase.prepare(cloneChoice(invalidField)).run(
        history[0]!.id,
      )).toThrow();
    }
    const insertChoice = evidenceDatabase.prepare(`
      INSERT INTO catalog_review_evidence_choices (
        id, original_disc_archive_id, choice, catalog_revision,
        checkpoint_revision, checkpoint_digest, archive_recovery_id,
        archive_recovery_attempt_id, archive_recovery_status, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    expect(() => insertChoice.run(
      "stale-checkpoint-choice",
      fixture.archive.id,
      "reopen",
      archivedAgain.resultingArchive.updatedAt.getTime(),
      header.currentManifestRevision + 1,
      header.currentManifestDigest,
      history[0]!.archiveRecoveryId,
      history[0]!.archiveRecoveryAttemptId,
      history[0]!.archiveRecoveryStatus,
      archivedAgain.recordedAt.getTime(),
    )).toThrow(/inconsistent/i);
    expect(() => insertChoice.run(
      "cross-archive-choice",
      fixture.archive.id,
      "reopen",
      archivedAgain.resultingArchive.updatedAt.getTime(),
      header.currentManifestRevision,
      header.currentManifestDigest,
      unrelatedRecovery.id,
      unrelatedRecovery.attemptId,
      unrelatedRecovery.status,
      archivedAgain.recordedAt.getTime(),
    )).toThrow(/inconsistent|foreign key/i);
    expect(() => insertChoice.run(
      "nonterminal-archive-only-choice",
      unrelated.archive.id,
      "archive_only",
      unrelated.archive.updatedAt.getTime(),
      unrelatedHeader.currentManifestRevision,
      unrelatedHeader.currentManifestDigest,
      unrelatedRecovery.id,
      unrelatedRecovery.attemptId,
      unrelatedRecovery.status,
      archivedAgain.recordedAt.getTime(),
    )).toThrow(/inconsistent/i);
    expect(() => evidenceDatabase.prepare(`
      UPDATE catalog_review_evidence_choices
      SET recorded_at = recorded_at + 1
      WHERE id = ?
    `).run(history[0]!.id)).toThrow(/immutable/i);
    expect(() => evidenceDatabase.prepare(`
      DELETE FROM catalog_review_evidence_choices WHERE id = ?
    `).run(history[0]!.id)).toThrow(/immutable/i);
    evidenceDatabase.exec("PRAGMA foreign_keys = ON");
    evidenceDatabase.prepare(`
      DELETE FROM archive_recovery_work WHERE archive_recovery_id = ?
    `).run(history[0]!.archiveRecoveryId);
    expect(() => evidenceDatabase.prepare(`
      UPDATE archive_recoveries SET
        attempt_id = 'synthetic-next-catalog-choice-attempt',
        attempt_ordinal = attempt_ordinal + 1,
        status = 'eligible', stop_operation_id = NULL,
        stop_requested_at = NULL, stopped_at = NULL,
        updated_at = updated_at + 1
      WHERE id = ?
    `).run(history[0]!.archiveRecoveryId)).not.toThrow();
    expect(evidenceDatabase.prepare(`
      SELECT count(*) AS count FROM catalog_review_evidence_choices
      WHERE original_disc_archive_id = ?
    `).get(fixture.archive.id)).toEqual({ count: 3 });
    evidenceDatabase.close();
  });

  it("rejects a Catalog Review evidence choice when an older manifest is inconsistent", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "catalog-choice-inconsistent",
    );
    advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const header = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      3,
    );
    const sqlite = new DatabaseSync(fixture.databasePath);
    const initialManifestId = sqlite.prepare(`
      SELECT id FROM dvd_archive_evidence_manifests
      WHERE original_disc_archive_id = ? AND revision = 1
    `).get(fixture.archive.id) as { id: string };
    sqlite.prepare(`
      UPDATE archive_recoveries
      SET status = 'stopped', stop_operation_id = 'synthetic-stop',
          stop_requested_at = 2, stopped_at = 3, updated_at = 3
      WHERE original_disc_archive_id = ?
    `).run(fixture.archive.id);
    sqlite.exec("DROP TRIGGER dvd_evidence_manifest_update_guard");
    sqlite.prepare(`
      UPDATE dvd_archive_evidence_manifests
      SET manifest_digest = ?
      WHERE id = ?
    `).run("f".repeat(64), initialManifestId.id);
    sqlite.close();

    expect(() => fixture.access.catalog.recordCatalogReviewEvidenceChoice({
      originalDiscArchiveId: fixture.archive.id,
      choice: "archive_only",
      mutationKey: "catalog-choice-inconsistent",
      catalogRevision: fixture.archive.updatedAt,
      checkpointRevision: header.manifestRevision,
      checkpointDigest: header.manifestDigest,
    })).toThrow(/evidence digest does not match/i);
    expect(fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]).toMatchObject({
      catalogReviewOutcome: "needs_review",
      catalogReviewedAt: null,
    });
    expect(fixture.access.catalog.listCatalogReviewEvidenceChoices(
      fixture.archive.id,
      { limit: 100 },
    )).toEqual([]);
    fixture.access.close();
  });

  it("keeps partially cataloged archives in review until review is explicitly completed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T18:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "catalog-review-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Catalog Review.iso",
      fingerprint: "catalog-review-disc",
    });

    expect(archive.catalogReviewedAt).toBeNull();
    expect(
      access.catalog.listOriginalDiscArchives({ needsCatalogReviewOnly: true }),
    ).toEqual([expect.objectContaining({ id: archive.id })]);

    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Catalog Review",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" },
    });
    expect(
      access.catalog.listOriginalDiscArchives({ needsCatalogReviewOnly: true }),
    ).toEqual([expect.objectContaining({ id: archive.id })]);

    vi.setSystemTime(new Date("2026-08-03T18:05:00.000Z"));
    expect(completeCatalogReview(access, archive.id)).toMatchObject({
      id: archive.id,
      catalogReviewedAt: new Date("2026-08-03T18:05:00.000Z"),
    });
    expect(
      access.catalog.listOriginalDiscArchives({ needsCatalogReviewOnly: true }),
    ).toEqual([]);
    access.close();
  });

  it("persists an explicit Archive-only Review and reopens it when a Disc Selection is added", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "archive-only-review-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Archive Only Review.iso",
      fingerprint: "archive-only-review-disc",
    });
    const completeReview = access.catalog.completeCatalogReview as unknown as (
      id: OriginalDiscArchiveId,
      revision: Date,
      outcome: "reviewed_with_selections" | "archive_only",
    ) => ReturnType<typeof access.catalog.completeCatalogReview> & {
      catalogReviewOutcome: string;
    };

    expect(archive).toMatchObject({
      catalogReviewedAt: null,
      catalogReviewOutcome: "needs_review",
    });
    expect(() =>
      completeReview(archive.id, archive.updatedAt, "reviewed_with_selections")
    ).toThrow("Catalog review requires at least one Disc Selection");

    const archiveOnly = completeReview(
      archive.id,
      archive.updatedAt,
      "archive_only",
    );
    expect(archiveOnly).toMatchObject({
      catalogReviewedAt: expect.any(Date),
      catalogReviewOutcome: "archive_only",
    });
    expect(access.catalog.listOriginalDiscArchives({
      needsCatalogReviewOnly: true,
    })).toEqual([]);
    expect(access.catalog.listDiscSelections({ encodeEligibleOnly: true }))
      .toEqual([]);

    const mediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Archive-only Review Reopened",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const reopened = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]! as typeof archive & { catalogReviewOutcome: string };
    expect(reopened).toMatchObject({
      catalogReviewedAt: null,
      catalogReviewOutcome: "needs_review",
    });
    expect(reopened.updatedAt.getTime()).toBeGreaterThan(
      archiveOnly.updatedAt.getTime(),
    );
    expect(() =>
      completeReview(reopened.id, reopened.updatedAt, "archive_only")
    ).toThrow("Archive-only Review cannot contain Disc Selections");

    const reviewedWithSelections = completeReview(
      reopened.id,
      reopened.updatedAt,
      "reviewed_with_selections",
    );
    expect(reviewedWithSelections).toMatchObject({
      catalogReviewedAt: expect.any(Date),
      catalogReviewOutcome: "reviewed_with_selections",
    });
    expect(access.catalog.listDiscSelections({ encodeEligibleOnly: true }))
      .toHaveLength(1);
    access.close();
  });

  it("never leaves Archive-only Review approved after a concurrent Disc Selection is created", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "concurrent-archive-only-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Concurrent Archive Only.iso",
      fingerprint: "concurrent-archive-only-disc",
    });
    const mediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Concurrent Archive-only Selection",
    });

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        {
          operation: "complete-catalog-review",
          originalDiscArchiveId: archive.id,
          catalogRevision: archive.updatedAt,
          catalogReviewOutcome: "archive_only",
        },
        {
          operation: "create-disc-selection",
          originalDiscArchiveId: archive.id,
          mediaItemId: mediaItem.id,
        },
      ],
    });

    const outcomes = results.map((result) =>
      typeof result === "object" && result !== null
        ? result.outcome
        : result,
    );
    expect(outcomes).toContain("created");
    expect(outcomes.every((outcome) =>
      outcome === "created" || outcome === "reviewed" || outcome === "rejected"
    )).toBe(true);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toHaveLength(1);
    expect(access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0])
      .toMatchObject({
        catalogReviewedAt: null,
        catalogReviewOutcome: "needs_review",
      });
    expect(access.catalog.listDiscSelections({ encodeEligibleOnly: true }))
      .toEqual([]);
    access.close();
  });

  it("serializes concurrent exact-overlap creation without merging identities", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "concurrent-exact-overlap-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Concurrent Exact Overlap.iso",
      fingerprint: "concurrent-exact-overlap-disc",
    });
    const mediaItems = ["Concert", "Alternate catalog identity"].map(
      (title) => access.catalog.createMediaItem({ kind: "movie", title }),
    );

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: mediaItems.map((mediaItem) => ({
        operation: "create-disc-selection" as const,
        originalDiscArchiveId: archive.id,
        mediaItemId: mediaItem.id,
      })),
    });

    expect(results).toEqual([
      expect.objectContaining({ outcome: "created" }),
      expect.objectContaining({ outcome: "created" }),
    ]);
    expect(new Set(results.map((result) =>
      typeof result === "object" && result !== null ? result.id : undefined
    )).size).toBe(2);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toHaveLength(2);
    const currentArchive = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!;
    expect(access.catalog.completeCatalogReview(
      archive.id,
      currentArchive.updatedAt,
      "reviewed_with_selections",
    )).toMatchObject({ catalogReviewOutcome: "reviewed_with_selections" });
    access.close();
  });

  it("reopens catalog review when a Disc Selection is added after completion", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"a".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Reopened Review.iso",
      fingerprint: contentId,
    });
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Main Movie",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);

    const fixtureShow = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Archive Show" });
    const fixtureSeason = access.catalog.createMediaItem({
      kind: "season", title: "Season 1", parentId: fixtureShow.id, seasonNumber: 1,
    });
    const episode = access.catalog.createMediaItem({
      kind: "episode",
      title: "Newly Found Episode",
      episodeNumber: 1,
      parentId: fixtureSeason.id,
    });
    const added = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: episode.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 1,
        chapterEnd: 4,
      },
    });
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({ catalogReviewedAt: null });
    expect(
      access.catalog.listOriginalDiscArchives({ needsCatalogReviewOnly: true }),
    ).toEqual([expect.objectContaining({ id: archive.id })]);

    const profile = access.encodingProfiles.create({
      key: "review-boundary",
      displayName: "Review boundary",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    expect(() =>
      access.encodeJobs.enqueue({
        discSelectionId: added.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Newly Found Episode.mkv",
      }),
    ).toThrow(DomainInvariantError);
    completeCatalogReview(access, archive.id);
    expect(
      access.encodeJobs.enqueue({
        discSelectionId: added.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Newly Found Episode.mkv",
      }),
    ).toMatchObject({ status: "queued" });
    access.close();
  });

  it("updates a job-free Disc Selection in place while distinguishing omission from label clearing", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "job-free-selection-update",
      selectionLabel: "Director's cut",
    });
    if (!correctedItem) {
      throw new Error("Expected a Media Item update target");
    }
    const reviewedRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;

    const updated = access.catalog.updateDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        mediaItemId: correctedItem.id,
      },
    );

    expect(updated).toMatchObject({
      id: mistakenSelection.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
      label: "Director's cut",
    });
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({
      catalogReviewOutcome: "needs_review",
      catalogReviewedAt: null,
      updatedAt: expect.any(Date),
    });
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt.getTime(),
    ).toBeGreaterThan(reviewedRevision.getTime());

    const cleared = access.catalog.updateDiscSelection(updated.id, {
      originalDiscArchiveId: archive.id,
      label: null,
    });
    expect(cleared).toMatchObject({
      id: mistakenSelection.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
      label: null,
    });
    expect(() =>
      access.catalog.updateDiscSelection(cleared.id, {
        originalDiscArchiveId: archive.id,
      } as unknown as Parameters<
        typeof access.catalog.updateDiscSelection
      >[1])
    ).toThrow("Disc Selection update requires at least one change");
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(access.catalog.updateDiscSelection(cleared.id, {
      originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    })).toMatchObject({
      id: cleared.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });

    const rangeTarget = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 2,
        chapterEnd: 5,
      },
    });
    const rangeEditable = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 6,
        chapterEnd: 8,
      },
    });
    expect(access.catalog.updateDiscSelection(rangeEditable.id, {
      originalDiscArchiveId: archive.id,
      sourceIdentity: rangeTarget.sourceIdentity,
    })).toMatchObject({
      id: rangeEditable.id,
      sourceIdentity: rangeTarget.sourceIdentity,
    });
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: cleared.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      }),
      expect.objectContaining({
        id: rangeEditable.id,
        sourceIdentity: rangeTarget.sourceIdentity,
      }),
    ]));
    access.close();
  });

  it("uses identical archived DVD coordinates for creation, repair, and review completion", () => {
    const databasePath = createTestDatabasePath();
    let access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"c".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 2,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Coordinate Decisions.iso",
      fingerprint: contentId,
    });
    const fixtureShow = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Archive Show" });
    const fixtureSeason = access.catalog.createMediaItem({
      kind: "season", title: "Season 1", parentId: fixtureShow.id, seasonNumber: 1,
    });
    const episode = access.catalog.createMediaItem({
      kind: "episode",
      title: "Coordinate Decisions",
      episodeNumber: 1,
      parentId: fixtureSeason.id,
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: episode.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 2,
        chapterStart: 3,
        chapterEnd: 6,
      },
    });
    expect(selection).toMatchObject({
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 2,
        chapterStart: 3,
        chapterEnd: 6,
      },
    });

    const repaired = access.catalog.repairDiscSelection(selection.id, {
      originalDiscArchiveId: archive.id,
      mediaItemId: episode.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 2,
        chapterStart: 4,
        chapterEnd: 8,
      },
    });
    expect(repaired).toMatchObject({
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 2,
        chapterStart: 4,
        chapterEnd: 8,
      },
    });

    const outOfBounds = {
      originalDiscArchiveId: archive.id,
      mediaItemId: episode.id,
      sourceIdentity: {
        kind: "dvd_chapters" as const,
        titleNumber: 2,
        chapterStart: 7,
        chapterEnd: 9,
      },
    };
    const chapterError = /must not exceed DVD title 2's 8 chapters/;
    expect(() => access.catalog.createDiscSelection(outOfBounds))
      .toThrow(chapterError);
    expect(() => access.catalog.repairDiscSelection(repaired.id, outOfBounds))
      .toThrow(chapterError);
    expect(completeCatalogReview(access, archive.id)).toMatchObject({
      catalogReviewedAt: expect.any(Date),
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare(
      `update disc_selections
       set source_key = 'dvd:title:2:chapters:4-9', chapter_end = 9
       where id = ?`,
    ).run(repaired.id);
    sqlite.close();

    access = openTestDatabase(databasePath);
    expect(() => completeCatalogReview(access, archive.id))
      .toThrow(chapterError);
    access.close();
  });

  it("uses identical archived DVD scan and title decisions across selection callers", () => {
    const databasePath = createTestDatabasePath();
    let access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const createArchive = (
      suffix: string,
      fingerprint: string,
      scanData?: unknown,
    ) => {
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        ...(scanData === undefined ? {} : { scanData }),
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      const archive = access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/${suffix}.iso`,
        fingerprint,
      });
      const mediaItem = access.catalog.createMediaItem({
        kind: "movie",
        title: suffix,
      });
      return { archive, mediaItem };
    };

    const unreviewable = createArchive(
      "Unreviewable Selection Evidence",
      `sha256:${"e".repeat(64)}`,
    );
    const unreviewableSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: unreviewable.archive.id,
      mediaItemId: unreviewable.mediaItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const unreviewableTitle = {
      originalDiscArchiveId: unreviewable.archive.id,
      mediaItemId: unreviewable.mediaItem.id,
      sourceIdentity: { kind: "dvd_title" as const, titleNumber: 1 },
    };
    const scanError = /reviewable DVD title map/;
    expect(() => access.catalog.createDiscSelection(unreviewableTitle))
      .toThrow(scanError);
    expect(() =>
      access.catalog.repairDiscSelection(
        unreviewableSelection.id,
        unreviewableTitle,
      )
    ).toThrow(scanError);

    const contentId = `sha256:${"d".repeat(64)}`;
    const missingTitle = createArchive(
      "Missing Title Evidence",
      contentId,
      {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 2,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    );
    const missingTitleSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: missingTitle.archive.id,
      mediaItemId: missingTitle.mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
    });
    const absentTitle = {
      originalDiscArchiveId: missingTitle.archive.id,
      mediaItemId: missingTitle.mediaItem.id,
      sourceIdentity: { kind: "dvd_title" as const, titleNumber: 1 },
    };
    const titleError = /DVD title 1 is not present in the archived scan/;
    expect(() => access.catalog.createDiscSelection(absentTitle))
      .toThrow(titleError);
    expect(() =>
      access.catalog.repairDiscSelection(
        missingTitleSelection.id,
        absentTitle,
      )
    ).toThrow(titleError);
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    const persistTitle = sqlite.prepare(
      `update disc_selections
       set source_key = ?, kind = 'dvd_title', title_number = 1,
           chapter_start = null, chapter_end = null
       where id = ?`,
    );
    persistTitle.run("dvd:title:1", unreviewableSelection.id);
    persistTitle.run("dvd:title:1", missingTitleSelection.id);
    sqlite.close();

    access = openTestDatabase(databasePath);
    expect(() => completeCatalogReview(access, unreviewable.archive.id))
      .toThrow(scanError);
    expect(() => completeCatalogReview(access, missingTitle.archive.id))
      .toThrow(titleError);
    access.close();
  });

  it("computes whole-archive Review Coverage from immutable scan evidence", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/catalog-review-coverage",
      isPresent: true,
    });
    const contentId = `sha256:${"c".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [
          { number: 1, durationSeconds: 5_400, chapters: 12 },
          { number: 2, durationSeconds: 2_400, chapters: 8 },
          { number: 3, durationSeconds: 1_800, chapters: 6 },
          { number: 4, durationSeconds: 90, chapters: 1 },
          { number: 5, durationSeconds: 120, chapters: 0 },
        ].map((title) => ({
          ...title,
          audioStreams: [],
          subtitles: [],
        })),
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Catalog Review Coverage.iso",
      fingerprint: contentId,
    });
    const items = ["Movie", "Episode A", "Episode B"].map((title) =>
      access.catalog.createMediaItem({ kind: "movie", title })
    );
    const createSelection = (
      mediaItemIndex: number,
      sourceIdentity: Parameters<
        typeof access.catalog.createDiscSelection
      >[0]["sourceIdentity"],
    ) => access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: items[mediaItemIndex]!.id,
      sourceIdentity,
    });
    createSelection(0, { kind: "dvd_title", titleNumber: 1 });
    createSelection(1, {
      kind: "dvd_chapters",
      titleNumber: 1,
      chapterStart: 3,
      chapterEnd: 4,
    });
    createSelection(1, {
      kind: "dvd_chapters",
      titleNumber: 2,
      chapterStart: 1,
      chapterEnd: 3,
    });
    createSelection(2, {
      kind: "dvd_chapters",
      titleNumber: 2,
      chapterStart: 3,
      chapterEnd: 5,
    });
    createSelection(1, {
      kind: "dvd_chapters",
      titleNumber: 3,
      chapterStart: 1,
      chapterEnd: 3,
    });
    createSelection(2, {
      kind: "dvd_chapters",
      titleNumber: 3,
      chapterStart: 4,
      chapterEnd: 6,
    });
    createSelection(0, { kind: "main_feature" });
    createSelection(0, { kind: "dvd_title", titleNumber: 5 });
    createSelection(1, { kind: "dvd_title", titleNumber: 5 });

    expect(access.catalog.getCatalogReviewCoverage(archive.id)).toEqual({
      discSelectionCount: 9,
      mediaItemsWithSelections: 3,
      mappedTitles: 3,
      partiallyMappedTitles: 1,
      unmappedTitles: 1,
      mainFeatureSelections: 1,
      titles: [
        { titleNumber: 1, status: "mapped", hasOverlap: true },
        { titleNumber: 2, status: "partially_mapped", hasOverlap: true },
        { titleNumber: 3, status: "mapped", hasOverlap: false },
        { titleNumber: 4, status: "unmapped", hasOverlap: false },
        { titleNumber: 5, status: "mapped", hasOverlap: true },
      ],
    });
    access.close();
  });

  it("validates a large catalog outside the SQLite writer lock without weakening review or encode checks", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const contentId = `sha256:${"b".repeat(64)}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 100_000,
          chapters: 100_000,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Large Catalog.iso",
      fingerprint: contentId,
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Large Catalog",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });

    const profile = access.encodingProfiles.create({
      key: "large-catalog",
      displayName: "Large catalog",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });

    const sqlite = new DatabaseSync(databasePath);
    const selectionCount = 5_000;
    const insertSelection = sqlite.prepare(`
      insert into disc_selections (
        id,
        original_disc_archive_id,
        media_item_id,
        source_key,
        kind,
        title_number,
        chapter_start,
        chapter_end,
        created_at,
        updated_at
      ) values (?, ?, ?, ?, 'dvd_chapters', 1, ?, ?, 0, 0)
    `);
    sqlite.exec("begin");
    for (let chapter = 1; chapter <= selectionCount; chapter += 1) {
      insertSelection.run(
        `large-selection-${String(chapter).padStart(6, "0")}`,
        archive.id,
        item.id,
        `dvd:title:1:chapters:${chapter}-${chapter}`,
        chapter,
        chapter,
      );
    }
    sqlite.prepare(`
      update original_disc_archives
      set updated_at = updated_at + 1
      where id = ?
    `).run(archive.id);
    sqlite.exec("commit");

    expect(access.catalog.getCatalogReviewCoverage(archive.id)).toEqual({
      discSelectionCount: selectionCount + 1,
      mediaItemsWithSelections: 1,
      mappedTitles: 0,
      partiallyMappedTitles: 1,
      unmappedTitles: 0,
      mainFeatureSelections: 1,
      titles: [{
        titleNumber: 1,
        status: "partially_mapped",
        hasOverlap: false,
      }],
    });

    const finalSelectionId =
      `large-selection-${String(selectionCount).padStart(6, "0")}`;
    const canonicalFinalSourceKey =
      `dvd:title:1:chapters:${selectionCount}-${selectionCount}`;
    sqlite.prepare(`
      update disc_selections
      set source_key = 'legacy:noncanonical'
      where id = ?
    `).run(finalSelectionId);
    sqlite.prepare(`
      update original_disc_archives
      set updated_at = updated_at + 1
      where id = ?
    `).run(archive.id);

    expect(() => completeCatalogReview(access, archive.id)).toThrow(
      "Catalog review requires canonical Disc Selection source keys",
    );

    sqlite.prepare(`
      update disc_selections
      set source_key = ?
      where id = ?
    `).run(canonicalFinalSourceKey, finalSelectionId);
    sqlite.prepare(`
      update original_disc_archives
      set updated_at = updated_at + 1
      where id = ?
    `).run(archive.id);
    sqlite.exec("pragma busy_timeout = 0");

    const concurrentSelectionId = "concurrent-large-selection" as DiscSelectionId;
    const staleReviewRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const staleReviewResults = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: [{
          operation: "complete-catalog-review",
          originalDiscArchiveId: archive.id,
          catalogRevision: staleReviewRevision,
        }],
      },
      {
        beforeRelease() {
          sqlite.exec("begin immediate");
        },
        async afterOperationsStart() {
          await new Promise((resolve) => setTimeout(resolve, 250));
          insertSelection.run(
            concurrentSelectionId,
            archive.id,
            item.id,
            `dvd:title:1:chapters:${selectionCount + 1}-${selectionCount + 1}`,
            selectionCount + 1,
            selectionCount + 1,
          );
          sqlite.prepare(`
            update original_disc_archives
            set catalog_reviewed_at = null, updated_at = updated_at + 1
            where id = ?
          `).run(archive.id);
          sqlite.exec("commit");
        },
      },
    );
    expect(staleReviewResults).toEqual([{ outcome: "rejected" }]);
    expect(access.catalog.listDiscSelections({ ids: [concurrentSelectionId] }))
      .toHaveLength(1);
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({ catalogReviewedAt: null });

    let writerAcquiredDuringReviewValidation = false;
    const reviewRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const reviewResults = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: Array.from({ length: 2 }, () => ({
          operation: "complete-catalog-review" as const,
          originalDiscArchiveId: archive.id,
          catalogRevision: reviewRevision,
        })),
      },
      {
        async afterOperationsStart() {
          await new Promise((resolve) => setTimeout(resolve, 10));
          try {
            sqlite.exec("begin immediate");
            sqlite.prepare(`
              update encoding_profiles
              set display_name = display_name || ' reviewed'
              where id = ?
            `).run(profile.id);
            sqlite.exec("commit");
            writerAcquiredDuringReviewValidation = true;
          } catch {
            // The assertion below reports whether validation held the writer.
          }
        },
      },
    );
    expect(writerAcquiredDuringReviewValidation).toBe(true);
    expect(reviewResults).toEqual(expect.arrayContaining([
      { outcome: "reviewed", id: archive.id },
      { outcome: "rejected" },
    ]));

    sqlite.prepare(`
      update disc_selections
      set source_key = 'legacy:noncanonical'
      where id = ?
    `).run(finalSelectionId);
    sqlite.prepare(`
      update original_disc_archives
      set updated_at = updated_at + 1
      where id = ?
    `).run(archive.id);
    expect(() =>
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Large Catalog invalid.mkv",
      }),
    ).toThrow("Catalog review requires canonical Disc Selection source keys");

    sqlite.prepare(`
      update disc_selections
      set source_key = ?
      where id = ?
    `).run(canonicalFinalSourceKey, finalSelectionId);
    sqlite.prepare(`
      update original_disc_archives
      set updated_at = updated_at + 1
      where id = ?
    `).run(archive.id);

    let writerAcquiredDuringEncodeValidation = false;
    const encodeResults = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: [{
          operation: "enqueue-encode",
          discSelectionId: selection.id,
          encodingProfileId: profile.id,
          outputPath: "/media/movies/Large Catalog.mkv",
        }],
      },
      {
        async afterOperationsStart() {
          await new Promise((resolve) => setTimeout(resolve, 10));
          try {
            sqlite.exec("begin immediate");
            sqlite.prepare(`
              update encoding_profiles
              set display_name = display_name || ' enqueued'
              where id = ?
            `).run(profile.id);
            sqlite.exec("commit");
            writerAcquiredDuringEncodeValidation = true;
          } catch {
            // The assertion below reports whether validation held the writer.
          }
        },
      },
    );
    expect(writerAcquiredDuringEncodeValidation).toBe(true);
    expect(encodeResults).toEqual([
      expect.objectContaining({ outcome: "enqueued" }),
    ]);

    sqlite.close();
    access.close();
  }, 20_000);

  it("lists only Disc Selections currently eligible for encoding", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const createSelection = (suffix: string) => {
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `encode-eligibility-${suffix}`,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      const archive = access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/Encode Eligibility ${suffix}.iso`,
        fingerprint: `encode-eligibility-${suffix}`,
      });
      const item = access.catalog.createMediaItem({
        kind: "movie",
        title: `Encode Eligibility ${suffix}`,
      });
      const selection = access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: item.id,
        sourceIdentity: { kind: "main_feature" },
      });
      return { archive, selection };
    };
    const unreviewed = createSelection("unreviewed");
    const reviewed = createSelection("reviewed");
    completeCatalogReview(access, reviewed.archive.id);

    expect(access.catalog.listDiscSelections({ encodeEligibleOnly: true }))
      .toEqual([expect.objectContaining({ id: reviewed.selection.id })]);
    expect(access.catalog.listDiscSelections()).toEqual([
      expect.objectContaining({ id: unreviewed.selection.id }),
      expect.objectContaining({ id: reviewed.selection.id }),
    ]);
    access.close();
  });

  it("preserves dependent Encode Job history when removing a Disc Selection", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "bounded-selection-removal",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Bounded Removal.iso",
      fingerprint: "bounded-selection-removal",
    });
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Bounded Removal",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "preserved-removal-history",
      displayName: "Preserved removal history",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Bounded Removal.mkv",
    });

    expect(() => access.catalog.deleteDiscSelection(selection.id))
      .toThrow(/cannot be deleted.*Encode Job history/i);
    expect(access.catalog.listDiscSelections({ ids: [selection.id] }))
      .toEqual([expect.objectContaining({ id: selection.id })]);
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({ id: job.id, status: "queued" }),
    ]);
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({ catalogReviewedAt: expect.any(Date) });
    access.close();
  });

  it("corrects completed Encode Job provenance by superseding its Disc Selection", () => {
    const {
      access,
      archive,
      mistakenItem,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "completed-selection-correction",
    });
    if (!correctedItem) {
      throw new Error("Expected completed correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "completed-selection-correction",
      displayName: "Completed selection correction",
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30 Surround" },
    });
    const queued = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Mistaken Movie.mkv",
    });
    const claim = access.encodeJobs.claimNext("completed-correction-worker");
    if (!claim) {
      throw new Error("Expected completed correction Encode Job claim");
    }
    const completed = access.encodeJobs.complete(claim);
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(access.catalog.listDiscSelectionActionAvailability({
      ids: [mistakenSelection.id],
    })).toEqual([{
      discSelectionId: mistakenSelection.id,
      state: "locked_provenance",
      availableActions: ["correct"],
      reason:
        `Encode Job ${completed.id} is completed; correct this Disc Selection by supersession to preserve its provenance`,
      relatedEncodeJob: { id: completed.id, status: "completed" },
    }]);

    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        reason: "The main-feature choice encoded the wrong cut.",
      },
    );

    expect(correction.discSelection).toMatchObject({
      originalDiscArchiveId: archive.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(correction.discSelection.id).not.toBe(mistakenSelection.id);
    expect(correction.supersession).toMatchObject({
      supersededDiscSelectionId: mistakenSelection.id,
      replacementDiscSelectionId: correction.discSelection.id,
      reason: "The main-feature choice encoded the wrong cut.",
    });
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual([expect.objectContaining({ id: correction.discSelection.id })]);
    expect(access.catalog.listDiscSelections({ ids: [mistakenSelection.id] }))
      .toEqual([expect.objectContaining({
        id: mistakenSelection.id,
        mediaItemId: mistakenItem.id,
        sourceIdentity: { kind: "main_feature" },
      })]);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [
        mistakenSelection.id,
        correction.discSelection.id,
      ],
    })).toEqual([correction.supersession]);
    expect(() => access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: Array.from(
        { length: 101 },
        () => mistakenSelection.id,
      ),
    })).toThrow(
      "Disc Selection supersession lookup is limited to 100 records",
    );
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: queued.id,
        discSelectionId: mistakenSelection.id,
        encodingProfileId: profile.id,
        outputPath: queued.outputPath,
        status: completed.status,
      }),
    ]);
    expect(access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0])
      .toMatchObject({
        catalogReviewOutcome: "needs_review",
        catalogReviewedAt: null,
      });
    completeCatalogReview(access, archive.id);
    expect(access.catalog.listDiscSelectionActionAvailability({
      ids: [correction.discSelection.id],
    })).toEqual([{
      discSelectionId: correction.discSelection.id,
      state: "correction_lineage",
      availableActions: ["correct", "remove"],
      reason:
        "This Disc Selection belongs to immutable correction lineage; correct it by supersession or remove it while retaining history",
      relatedEncodeJob: null,
    }]);
    expect(() => access.catalog.repairDiscSelection(
      correction.discSelection.id,
      {
        originalDiscArchiveId: archive.id,
        mediaItemId: mistakenItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    )).toThrow("belongs to immutable correction lineage");
    const secondCorrection = access.catalog.correctDiscSelection(
      correction.discSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: mistakenItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        reason: "The replacement was also mistaken.",
      },
    );
    expect(access.catalog.listDiscSelections({
      ids: [correction.discSelection.id],
    })).toEqual([expect.objectContaining({
      id: correction.discSelection.id,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    })]);
    expect(access.catalog.listDiscSelectionSupersessions({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([correction.supersession, secondCorrection.supersession]);
    expect(() => access.catalog.listDiscSelectionSupersessions({
      originalDiscArchiveId: archive.id,
      limit: 102,
    })).toThrow(
      "Disc Selection supersession history limit must be a safe integer between 1 and 101",
    );
    expect(
      access.catalog.deleteDiscSelection(secondCorrection.discSelection.id),
    ).toMatchObject({
      id: secondCorrection.discSelection.id,
      deletedEncodeJobs: 0,
      deletionComplete: true,
    });
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual([]);
    expect(access.catalog.listDiscSelections({
      ids: [secondCorrection.discSelection.id],
    })).toEqual([
      expect.objectContaining({ id: secondCorrection.discSelection.id }),
    ]);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [
        mistakenSelection.id,
        correction.discSelection.id,
        secondCorrection.discSelection.id,
      ],
    })).toEqual([correction.supersession, secondCorrection.supersession]);
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: queued.id,
        discSelectionId: mistakenSelection.id,
        status: "completed",
      }),
    ]);
    access.close();
  });

  it("proposes corrected replacement defaults and completes review with explicit opt-out", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-opt-out",
    });
    if (!correctedItem) {
      throw new Error("Expected replacement plan correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-plan-opt-out",
      displayName: "Replacement plan opt-out",
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30 Surround" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement plan opt-out.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-plan-opt-out");
    if (!claim) {
      throw new Error("Expected replacement plan predecessor claim");
    }
    access.encodeJobs.complete(claim);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );

    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([{
      predecessorEncodeJobId: predecessor.id,
      replacementDiscSelectionId: correction.discSelection.id,
      proposedEncodingProfileId: profile.id,
      proposedOutputPath: predecessor.outputPath,
      predecessorStatus: "completed",
      predecessorReady: true,
      releasesFailedOutputReservation: false,
    }]);

    const completion = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [],
    );

    expect(completion).toMatchObject({
      archive: {
        id: archive.id,
        catalogReviewOutcome: "reviewed_with_selections",
        catalogReviewedAt: expect.any(Date),
      },
      replacementEncodeJobs: [],
    });
    expect(access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([{
      replacementDiscSelectionId: correction.discSelection.id,
      predecessorEncodeJob: {
        id: predecessor.id,
        status: "completed",
      },
      replacementEncodeJob: null,
    }]);
    expect(
      access.catalog.deleteDiscSelection(correction.discSelection.id),
    ).toMatchObject({
      id: correction.discSelection.id,
      deletionComplete: true,
    });
    expect(access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([{
      replacementDiscSelectionId: correction.discSelection.id,
      predecessorEncodeJob: {
        id: predecessor.id,
        status: "completed",
      },
      replacementEncodeJob: null,
    }]);
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: predecessor.id,
        status: "completed",
      }),
    ]);
    access.close();
  });

  it("atomically completes review and admits an opted-in corrected replacement", () => {
    vi.useFakeTimers();
    const firstCompletionAt = new Date("2026-08-26T07:00:00.000Z");
    vi.setSystemTime(firstCompletionAt);
    const databasePath = createTestDatabasePath();
    const logicalOutputDirectory = join(dirname(databasePath), "logical-media");
    const canonicalOutputDirectory = join(
      dirname(databasePath),
      "canonical-media",
    );
    const outputPath = join(
      logicalOutputDirectory,
      "Replacement plan opt-in.mkv",
    );
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      databasePath,
      key: "replacement-plan-opt-in",
    });
    if (!correctedItem) {
      throw new Error("Expected replacement opt-in correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-plan-opt-in",
      displayName: "Replacement plan opt-in",
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30 Surround" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath,
    });
    const predecessorClaim = access.encodeJobs.claimNext(
      "replacement-plan-predecessor",
    );
    if (!predecessorClaim) {
      throw new Error("Expected completed replacement predecessor claim");
    }
    access.encodeJobs.complete(predecessorClaim);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );

    const completion = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
      }],
    );

    expect(completion.replacementEncodeJobs).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        predecessorEncodeJobId: predecessor.id,
        discSelectionId: correction.discSelection.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
        status: "queued",
        replaceExistingOutput: true,
      }),
    ]);
    const replacement = completion.replacementEncodeJobs[0]!;
    expect(replacement.id).not.toBe(predecessor.id);
    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([]);
    expect(access.encodeJobs.claimNext("replacement-plan-successor"))
      .toMatchObject({
        id: replacement.id,
        predecessorEncodeJobId: predecessor.id,
        status: "running",
      });
    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      completedAt: null,
      id: replacement.id,
      predecessorEncodeJobId: predecessor.id,
      status: "running",
    }));
    const replacementClaim = access.encodeJobs.list(["running"])[0] as
      RunningEncodeJob;
    expect(() =>
      access.encodeJobs.complete({
        ...replacementClaim,
        predecessorEncodeJobId: null,
      })
    ).toThrow(StaleJobAttemptError);
    expect(() => access.encodeJobs.complete(replacementClaim)).toThrow(
      "Corrected replacement Encode Job completion requires publication provenance",
    );
    expect(access.encodeJobs.list(["running"])).toContainEqual(
      expect.objectContaining({
        id: replacement.id,
        replaceExistingOutput: true,
        status: "running",
      }),
    );
    const priorOutputIdentity =
      "1048576:2048:4096:1710000000000" as EncodeOutputFilesystemIdentity;
    const publishedOutputIdentity =
      "1048576:2048:8192:1710000000000" as EncodeOutputFilesystemIdentity;
    const logicalRetainedOutputPath =
      `${replacement.outputPath}.failed.${replacementClaim.claimToken}`;
    access.encodeJobs.recordReplacementOutputIdentity(
      replacementClaim,
      priorOutputIdentity,
    );
    const publication = access.encodeJobs.registerPartialCleanup(
      replacementClaim,
      { publicationPending: true },
    );
    expect(() =>
      access.encodeJobs.beginPublicationMutation(
        replacementClaim,
        publication,
      )
    ).toThrow(
      "Corrected publication mutation requires retained output authority",
    );
    expect(() =>
      access.encodeJobs.beginPublicationMutation(
        replacementClaim,
        publication,
        logicalRetainedOutputPath,
      )
    ).toThrow("Encode Job output directory is unavailable");
    mkdirSync(canonicalOutputDirectory);
    symlinkSync(canonicalOutputDirectory, logicalOutputDirectory, "dir");
    const retainedOutputPath = join(
      realpathSync(canonicalOutputDirectory),
      basename(logicalRetainedOutputPath),
    );
    expect(() =>
      access.encodeJobs.beginPublicationMutation(
        replacementClaim,
        publication,
        join("/unrelated", basename(retainedOutputPath)),
      )
    ).toThrow(
      "Retained Encode output path does not match the Encode Job output",
    );
    const fencedPublication = access.encodeJobs.beginPublicationMutation(
      replacementClaim,
      publication,
      retainedOutputPath,
    );
    expect(() =>
      access.encodeJobs.completePublishedClaim(
        replacementClaim,
        fencedPublication,
        () => true,
      )
    ).toThrow("Retained Encode output provenance is incomplete");
    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      completedAt: null,
      id: replacement.id,
      status: "completed",
      publicationCompletionPending: true,
    }));
    expect(access.encodeJobs.listRetainedOutputs([replacement.id])).toEqual([]);
    expect(() =>
      access.encodeJobs.completePublishedPartial(
        fencedPublication,
        () => true,
        {
          retainedOutputPath: `${retainedOutputPath}.forged`,
          retainedOutputIdentity: priorOutputIdentity,
        },
      )
    ).toThrow("Retained Encode output path conflicts with publication authority");
    expect(access.encodeJobs.listRetainedOutputs([replacement.id])).toEqual([]);
    const finalizedReplacement = access.encodeJobs.completePublishedPartial(
      fencedPublication,
      () => true,
      {
        retainedOutputPath,
        retainedOutputIdentity: priorOutputIdentity,
        publishedOutputValidation: {
          result: "passed",
          filesystemIdentity: publishedOutputIdentity,
          completeness: "complete",
        },
      },
    );
    expect(finalizedReplacement.job).toMatchObject({
      completedAt: firstCompletionAt,
      id: replacement.id,
      outputValidationResult: "passed",
      outputValidationFilesystemIdentity: publishedOutputIdentity,
      outputValidatedAt: firstCompletionAt,
      outputCompleteness: "complete",
      replacementOutputIdentity: null,
      status: "completed",
    });
    expect(() =>
      access.encodeJobs.completePublishedPartial(
        fencedPublication,
        () => true,
      )
    ).toThrow("Retained Encode output provenance is incomplete");
    vi.setSystemTime(new Date("2026-08-26T07:01:00.000Z"));
    const replayedPublication = access.encodeJobs.completePublishedPartial(
      fencedPublication,
      () => true,
      {
        retainedOutputPath,
        retainedOutputIdentity: priorOutputIdentity,
        publishedOutputValidation: {
          result: "passed",
          filesystemIdentity: publishedOutputIdentity,
          completeness: "complete",
        },
      },
    );
    expect(replayedPublication).toMatchObject({
      job: expect.objectContaining({
        completedAt: firstCompletionAt,
        outputValidationResult: "passed",
        outputValidationFilesystemIdentity: publishedOutputIdentity,
        outputValidatedAt: firstCompletionAt,
        outputCompleteness: "complete",
      }),
    });
    access.encodeJobs.completePartialCleanup(fencedPublication);
    const sqlite = new DatabaseSync(databasePath);
    expect(sqlite.prepare(
      "select count(*) as count from corrected_encode_publication_authorities",
    ).get()).toEqual({ count: 0 });
    sqlite.close();
    const retainedOutput = access.encodeJobs.listRetainedOutputs([
      replacement.id,
    ])[0]!;
    expect([retainedOutput]).toEqual([{
      id: expect.any(String),
      predecessorEncodeJobId: predecessor.id,
      replacementEncodeJobId: replacement.id,
      sourceEncodeJobId: predecessor.id,
      retainedOutputPath,
      filesystemIdentity: priorOutputIdentity,
      validationResult: null,
      validationFilesystemIdentity: null,
      validatedAt: null,
      completeness: null,
      state: "retained",
      cleanupEligible: true,
      retainedAt: expect.any(Date),
    }]);
    access.readConsistentSnapshot((snapshot) => {
      expect(snapshot.encodeJobs).not.toHaveProperty("listRetainedOutputs");
      expect(snapshot.encodeJobs).not.toHaveProperty("findRetainedOutput");
      expect(snapshot.encodeJobs).not.toHaveProperty("findOutputValidation");
      expect(
        snapshot.encodeJobs.listRetainedOutputSummaries([replacement.id]),
      ).toEqual([{
        id: expect.any(String),
        predecessorEncodeJobId: predecessor.id,
        replacementEncodeJobId: replacement.id,
        sourceEncodeJobId: predecessor.id,
        validationResult: null,
        validatedAt: null,
        completeness: null,
        state: "retained",
        cleanupEligible: true,
        retainedAt: expect.any(Date),
      }]);
      expect(snapshot.encodeJobs
        .listDiscSelectionCorrectionRetainedOutputSummaries({
          originalDiscArchiveId: archive.id,
          limit: 1,
        })).toEqual([{
          replacementDiscSelectionId: correction.discSelection.id,
          retainedOutput: {
            id: expect.any(String),
            predecessorEncodeJobId: predecessor.id,
            replacementEncodeJobId: replacement.id,
            sourceEncodeJobId: predecessor.id,
            validationResult: null,
            validatedAt: null,
            completeness: null,
            state: "retained",
            cleanupEligible: true,
            retainedAt: expect.any(Date),
          },
        }]);
      expect(snapshot.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
        originalDiscArchiveId: archive.id,
        limit: 1,
      })).toEqual([{
        replacementDiscSelectionId: correction.discSelection.id,
        predecessorEncodeJob: {
          id: predecessor.id,
          status: "completed",
        },
        replacementEncodeJob: {
          id: replacement.id,
          status: "completed",
        },
      }]);
    });
    access.readEncodeOutputInspectionSnapshot((snapshot) => {
      expect(snapshot.encodeJobs.findOutputValidation(predecessor.id, priorOutputIdentity, new Date(0))).toBeNull();
      expect(snapshot.encodeJobs.findRetainedOutput(
        retainedOutput.id,
      )).toMatchObject({
        retainedOutputPath,
        filesystemIdentity: priorOutputIdentity,
        sourceEncodeJobId: predecessor.id,
      });
    });
    expect(access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
      originalDiscArchiveId: archive.id,
      limit: 1,
    })).toEqual([{
      replacementDiscSelectionId: correction.discSelection.id,
      predecessorEncodeJob: {
        id: predecessor.id,
        status: "completed",
      },
      replacementEncodeJob: {
        id: replacement.id,
        status: "completed",
      },
    }]);
    expect(access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
      originalDiscArchiveId: archive.id,
      limit: 1,
      offset: 1,
    })).toEqual([]);
    expect(() =>
      access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
        originalDiscArchiveId: archive.id,
        limit: 102,
      })
    ).toThrow(
      "Disc Selection correction Encode Job history limit must be a safe integer between 1 and 101",
    );
    expect(() => access.encodeJobs
      .listDiscSelectionCorrectionRetainedOutputSummaries({
        originalDiscArchiveId: archive.id,
        limit: 102,
      })).toThrow(
        "Disc Selection correction Retained Encode output history limit must be a safe integer between 1 and 101",
      );
    const reencodeCompletionAt = new Date("2026-08-26T07:05:00.000Z");
    vi.setSystemTime(reencodeCompletionAt);
    const requeuedReplacement = access.encodeJobs.requeue(replacement.id);
    const reencodeClaim = access.encodeJobs.claimNext("corrected-reencoder");
    if (!reencodeClaim || reencodeClaim.id !== requeuedReplacement.id) {
      throw new Error("Expected corrected re-encode claim");
    }
    const correctedOutputIdentity =
      "corrected-reencode-identity" as EncodeOutputFilesystemIdentity;
    access.encodeJobs.recordReplacementOutputIdentity(
      reencodeClaim,
      correctedOutputIdentity,
    );
    const reencodePublication = access.encodeJobs.registerPartialCleanup(
      reencodeClaim,
      { publicationPending: true },
    );
    const correctedOutputPath = join(
      realpathSync(canonicalOutputDirectory),
      `${basename(replacement.outputPath)}.failed.${reencodeClaim.claimToken}`,
    );
    const fencedReencodePublication = access.encodeJobs
      .beginPublicationMutation(
        reencodeClaim,
        reencodePublication,
        correctedOutputPath,
      );
    const finalizedReencode = access.encodeJobs.completePublishedClaim(
      reencodeClaim,
      fencedReencodePublication,
      () => true,
      {
        retainedOutputPath: correctedOutputPath,
        retainedOutputIdentity: correctedOutputIdentity,
      },
    );
    expect(finalizedReencode).toMatchObject({
      completedAt: reencodeCompletionAt,
      id: replacement.id,
      status: "completed",
    });
    access.encodeJobs.completePartialCleanup(fencedReencodePublication);
    expect(access.encodeJobs.listRetainedOutputs([replacement.id])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          predecessorEncodeJobId: predecessor.id,
          replacementEncodeJobId: replacement.id,
          sourceEncodeJobId: predecessor.id,
          retainedOutputPath,
          filesystemIdentity: priorOutputIdentity,
        }),
        expect.objectContaining({
          predecessorEncodeJobId: predecessor.id,
          replacementEncodeJobId: replacement.id,
          sourceEncodeJobId: replacement.id,
          retainedOutputPath: correctedOutputPath,
          filesystemIdentity: correctedOutputIdentity,
        }),
      ]),
    );
    const retainedHistory = access.encodeJobs.listRetainedOutputs([
      replacement.id,
    ]);
    expect(retainedHistory).toHaveLength(2);
    expect(access.encodeJobs.listRetainedOutputSummaries(
      [replacement.id],
      { limit: 1 },
    ).map(({ id }) => id)).toEqual([retainedHistory[1]!.id]);
    vi.setSystemTime(new Date("2026-08-26T07:06:00.000Z"));
    access.encodeJobs.requeue(replacement.id);
    const secondReencodeClaim = access.encodeJobs.claimNext(
      "corrected-second-reencoder",
    );
    if (!secondReencodeClaim || secondReencodeClaim.id !== replacement.id) {
      throw new Error("Expected second corrected re-encode claim");
    }
    const secondCorrectedIdentity =
      "corrected-second-reencode-identity" as EncodeOutputFilesystemIdentity;
    access.encodeJobs.recordReplacementOutputIdentity(
      secondReencodeClaim,
      secondCorrectedIdentity,
    );
    const secondPublication = access.encodeJobs.registerPartialCleanup(
      secondReencodeClaim,
      { publicationPending: true },
    );
    const secondCorrectedOutputPath = join(
      realpathSync(canonicalOutputDirectory),
      `${basename(replacement.outputPath)}.failed.${secondReencodeClaim.claimToken}`,
    );
    const secondFencedPublication = access.encodeJobs.beginPublicationMutation(
      secondReencodeClaim,
      secondPublication,
      secondCorrectedOutputPath,
    );
    access.encodeJobs.completePublishedClaim(
      secondReencodeClaim,
      secondFencedPublication,
      () => true,
      {
        retainedOutputPath: secondCorrectedOutputPath,
        retainedOutputIdentity: secondCorrectedIdentity,
      },
    );
    access.encodeJobs.completePartialCleanup(secondFencedPublication);
    const sourcePage = access.encodeJobs.listRetainedOutputSummaryPageBySource(
      [predecessor.id, replacement.id],
      { limit: 1 },
    );
    expect(sourcePage.outputs).toHaveLength(2);
    expect(sourcePage.outputs.map(({ sourceEncodeJobId }) =>
      sourceEncodeJobId)).toEqual(expect.arrayContaining([
        predecessor.id,
        replacement.id,
      ]));
    expect(sourcePage.truncatedSourceEncodeJobIds).toEqual([
      replacement.id,
    ]);
    expect(access.encodeJobs
      .listDiscSelectionCorrectionRetainedOutputSummaries({
        originalDiscArchiveId: archive.id,
        limit: 3,
      }).map(({ retainedOutput }) => retainedOutput.id)).toEqual(
        access.encodeJobs.listRetainedOutputs([replacement.id])
          .map(({ id }) => id),
      );
    access.close();
  });

  it("blocks corrected replacement insertion for a DVD evidence archive before changing review state", () => {
    const databasePath = createTestDatabasePath();
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      databasePath,
      key: "replacement-plan-evidence-fence",
    });
    if (!correctedItem) throw new Error("Expected correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-plan-evidence-fence",
      displayName: "Replacement evidence fence",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement evidence fence.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-evidence-fence");
    if (!claim) throw new Error("Expected predecessor claim");
    access.encodeJobs.complete(claim);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "main_feature" },
      },
    );
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "replacement-plan-evidence-fence",
    );

    expect(() => access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      catalogRevision,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
      }],
    )).toThrow(DvdRecoveryEvidenceEncodingUnavailableError);
    expect(access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0])
      .toMatchObject({
        catalogReviewOutcome: "needs_review",
        catalogReviewedAt: null,
      });
    expect(access.catalog.listDiscSelections({
      ids: [correction.discSelection.id],
    })).toEqual([expect.objectContaining({
      id: correction.discSelection.id,
    })]);
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: predecessor.id,
        predecessorEncodeJobId: null,
        reservesOutputPath: true,
      }),
    ]);
    access.close();
  });

  it.each([
    {
      description: "Archive Boundary Evidence",
      suffix: "boundary",
      digestOverrides: { boundaryEvidenceDigest: "0".repeat(64) },
    },
    {
      description: "manifest",
      suffix: "manifest",
      digestOverrides: { manifestDigest: "0".repeat(64) },
    },
    {
      description: "Unrecovered Source map",
      suffix: "source-map",
      digestOverrides: { unrecoveredSourceRangesDigest: "0".repeat(64) },
    },
  ])(
    "rejects a persisted DVD evidence $description digest mismatch at the authoritative read boundary",
    ({ suffix, digestOverrides }) => {
      const databasePath = createTestDatabasePath();
      const { access, archive } = createDiscSelectionCorrectionFixture({
        databasePath,
        key: `evidence-digest-mismatch-${suffix}`,
      });
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        archive.id,
        `evidence-digest-mismatch-${suffix}`,
        digestOverrides,
      );

      expect(() => access.catalog.findDvdArchiveEvidenceHeader(archive.id))
        .toThrow("digest does not match its contents");
      access.close();
    },
  );

  it("stably traverses persisted correction jobs and retained outputs beyond multiple page boundaries", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/correction-history-boundaries",
      isPresent: true,
    });
    const createArchive = (suffix: string, fill: string) => {
      const contentId = `sha256:${fill.repeat(64)}`;
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: contentId,
        scanData: {
          schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
          contentId,
          titles: [{
            number: 1,
            durationSeconds: 100_000,
            chapters: 100_000,
            audioStreams: [],
            subtitles: [],
          }],
        },
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      return access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/${suffix}.iso`,
        fingerprint: contentId,
      });
    };
    const archive = createArchive("Correction History Boundaries", "d");
    const unrelatedArchive = createArchive(
      "Unrelated Correction History",
      "e",
    );
    const mistakenItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Correction History Mistake",
    });
    const correctedItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Correction History Correction",
    });
    const profile = access.encodingProfiles.create({
      key: "correction-history-boundaries",
      displayName: "Correction history boundaries",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const historySize = 201;
    const selections = Array.from({ length: historySize }, (_, index) =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: mistakenItem.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: index + 1,
          chapterEnd: index + 1,
        },
      })
    );
    completeCatalogReview(access, archive.id);
    const predecessors = selections.map((selection, index) =>
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: profile.id,
        outputPath: `/media/movies/correction-history-${String(index).padStart(3, "0")}.mkv`,
      })
    );
    for (let index = 0; index < historySize; index += 1) {
      const claim = access.encodeJobs.claimNext(
        `correction-history-predecessor-${index}`,
      );
      if (!claim) {
        throw new Error("Expected correction-history predecessor claim");
      }
      access.encodeJobs.complete(claim);
    }
    const corrections = selections.map((selection, index) =>
      access.catalog.correctDiscSelection(selection.id, {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: index + 1,
          chapterEnd: index + 1,
        },
        reason: `Correction history ${index}`,
      })
    );
    const expectedPredecessorIds = [...predecessors]
      .sort((left, right) =>
        left.createdAt.getTime() - right.createdAt.getTime() ||
        left.id.localeCompare(right.id)
      )
      .map(({ id }) => id);
    const firstPageBeforeDelayedReplacements = access.encodeJobs
      .listDiscSelectionCorrectionEncodeJobLinks({
        originalDiscArchiveId: archive.id,
        limit: 100,
        offset: 0,
      });
    expect(firstPageBeforeDelayedReplacements).toHaveLength(100);
    expect(firstPageBeforeDelayedReplacements.every(
      ({ replacementEncodeJob }) => replacementEncodeJob === null,
    )).toBe(true);

    const unrelatedSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: unrelatedArchive.id,
      mediaItemId: mistakenItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    completeCatalogReview(access, unrelatedArchive.id);
    const unrelatedPredecessor = access.encodeJobs.enqueue({
      discSelectionId: unrelatedSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/unrelated-correction-history.mkv",
    });
    const unrelatedClaim = access.encodeJobs.claimNext(
      "unrelated-correction-history",
    );
    if (!unrelatedClaim) {
      throw new Error("Expected unrelated correction-history claim");
    }
    access.encodeJobs.complete(unrelatedClaim);
    const unrelatedCorrection = access.catalog.correctDiscSelection(
      unrelatedSelection.id,
      {
        originalDiscArchiveId: unrelatedArchive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [unrelatedArchive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );

    const sqlite = new DatabaseSync(databasePath);
    const insertReplacement = sqlite.prepare(`
      insert into encode_jobs (
        id,
        predecessor_encode_job_id,
        disc_selection_id,
        encoding_profile_id,
        output_path,
        reserves_output_path,
        status,
        created_at,
        updated_at
      ) values (?, ?, ?, ?, ?, 0, 'completed', ?, ?)
    `);
    const insertRetainedOutput = sqlite.prepare(`
      insert into retained_encode_outputs (
        id,
        predecessor_encode_job_id,
        replacement_encode_job_id,
        source_encode_job_id,
        retained_output_path,
        filesystem_identity,
        state,
        cleanup_eligible,
        retained_at
      ) values (?, ?, ?, ?, ?, ?, 'retained', 1, ?)
    `);
    const replacementIds: EncodeJobId[] = [];
    const retainedOutputIds: string[] = [];
    sqlite.exec("begin");
    for (let index = 0; index < historySize; index += 1) {
      const suffix = String(index).padStart(3, "0");
      const replacementId = `boundary-replacement-${suffix}` as EncodeJobId;
      const retainedOutputId = `boundary-retained-${suffix}`;
      replacementIds.push(replacementId);
      retainedOutputIds.push(retainedOutputId);
      insertReplacement.run(
        replacementId,
        predecessors[index]!.id,
        corrections[index]!.discSelection.id,
        profile.id,
        `/media/movies/correction-history-replacement-${suffix}.mkv`,
        1_000 + index,
        1_000 + index,
      );
      insertRetainedOutput.run(
        retainedOutputId,
        predecessors[index]!.id,
        replacementId,
        predecessors[index]!.id,
        `/media/movies/correction-history-retained-${suffix}.mkv`,
        `correction-history-identity-${suffix}`,
        2_000 + index,
      );
    }
    const repeatedRetainedOutputId = "boundary-retained-repeat";
    retainedOutputIds.push(repeatedRetainedOutputId);
    insertRetainedOutput.run(
      repeatedRetainedOutputId,
      predecessors[0]!.id,
      replacementIds[0]!,
      replacementIds[0]!,
      "/media/movies/correction-history-retained-repeat.mkv",
      "correction-history-identity-repeat",
      5_000,
    );
    const unrelatedReplacementId = "unrelated-boundary-replacement";
    insertReplacement.run(
      unrelatedReplacementId,
      unrelatedPredecessor.id,
      unrelatedCorrection.discSelection.id,
      profile.id,
      "/media/movies/unrelated-correction-history-replacement.mkv",
      9_000,
      9_000,
    );
    insertRetainedOutput.run(
      "unrelated-boundary-retained",
      unrelatedPredecessor.id,
      unrelatedReplacementId,
      unrelatedPredecessor.id,
      "/media/movies/unrelated-correction-history-retained.mkv",
      "unrelated-correction-history-identity",
      9_000,
    );
    sqlite.exec("commit");
    expect(sqlite.prepare("pragma foreign_key_check").all()).toEqual([]);
    sqlite.close();

    const correctionJobPages = [0, 100, 200].map((offset) =>
      access.encodeJobs.listDiscSelectionCorrectionEncodeJobLinks({
        originalDiscArchiveId: archive.id,
        limit: 100,
        offset,
      })
    );
    expect(correctionJobPages.map((page) => page.length)).toEqual([100, 100, 1]);
    const traversedPredecessorIds = correctionJobPages.flatMap((page) =>
      page.map(({ predecessorEncodeJob }) => predecessorEncodeJob.id)
    );
    expect(traversedPredecessorIds).toEqual(expectedPredecessorIds);
    const traversedReplacementIds = correctionJobPages.flatMap((page) =>
      page.map(({ replacementEncodeJob }) => {
        if (replacementEncodeJob === null) {
          throw new Error("Expected persisted correction replacement");
        }
        return replacementEncodeJob.id;
      })
    );
    const replacementIdByPredecessorId = new Map(
      predecessors.map((predecessor, index) => [
        predecessor.id,
        replacementIds[index]!,
      ]),
    );
    expect(traversedReplacementIds).toEqual(
      expectedPredecessorIds.map(
        (predecessorId) => replacementIdByPredecessorId.get(predecessorId),
      ),
    );
    expect(new Set(traversedReplacementIds).size).toBe(historySize);
    expect(traversedReplacementIds).not.toContain(unrelatedReplacementId);
    const delayedReplacementTraversal = [
      firstPageBeforeDelayedReplacements,
      correctionJobPages[1]!,
      correctionJobPages[2]!,
    ].flatMap((page) =>
      page.map(({ predecessorEncodeJob }) => predecessorEncodeJob.id)
    );
    expect(delayedReplacementTraversal).toEqual(expectedPredecessorIds);
    expect(new Set(delayedReplacementTraversal).size).toBe(historySize);

    const retainedOutputPages = [0, 100, 200].map((offset) =>
      access.encodeJobs
        .listDiscSelectionCorrectionRetainedOutputSummaries({
          originalDiscArchiveId: archive.id,
          limit: 100,
          offset,
        })
    );
    expect(retainedOutputPages.map((page) => page.length)).toEqual([100, 100, 2]);
    const traversedRetainedOutputIds = retainedOutputPages.flatMap((page) =>
      page.map(({ retainedOutput }) => retainedOutput.id)
    );
    expect(traversedRetainedOutputIds).toEqual(retainedOutputIds);
    expect(new Set(traversedRetainedOutputIds).size).toBe(historySize + 1);
    expect(traversedRetainedOutputIds).not.toContain(
      "unrelated-boundary-retained",
    );
    access.close();
  });

  it("keeps a corrected replacement waiting until its predecessor cancellation is terminal", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-waits-for-cancellation",
    });
    if (!correctedItem) {
      throw new Error("Expected waiting replacement correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-waits-for-cancellation",
      displayName: "Replacement waits for cancellation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement waits for cancellation.mkv",
    });
    const predecessorClaim = access.encodeJobs.claimNext(
      "replacement-waiting-predecessor",
    );
    if (!predecessorClaim) {
      throw new Error("Expected running replacement predecessor");
    }
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    const completion = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
      }],
    );
    const replacement = completion.replacementEncodeJobs[0]!;

    expect(replacement).toMatchObject({
      predecessorEncodeJobId: predecessor.id,
      discSelectionId: correction.discSelection.id,
      status: "queued",
      replaceExistingOutput: false,
    });
    expect(access.encodeJobs.claimNext("replacement-must-wait")).toBeNull();
    expect(access.encodeJobs.completeCancellation(predecessorClaim))
      .toMatchObject({ id: predecessor.id, status: "cancelled" });
    expect(access.encodeJobs.claimNext("replacement-ready-after-cancel"))
      .toMatchObject({
        id: replacement.id,
        predecessorEncodeJobId: predecessor.id,
        status: "running",
      });
    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      id: replacement.id,
      predecessorEncodeJobId: predecessor.id,
      status: "running",
    }));
    access.close();
  });

  it("preserves retained-final semantics when predecessor cancellation wins", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-retained-final-cancellation",
    });
    if (!correctedItem) {
      throw new Error("Expected retained-final correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-retained-final-cancellation",
      displayName: "Replacement retained final cancellation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath:
        "/media/movies/Replacement retained final cancellation.mkv",
    });
    const initialClaim = access.encodeJobs.claimNext("retained-final-initial");
    if (!initialClaim) {
      throw new Error("Expected initial retained-final claim");
    }
    access.encodeJobs.complete(initialClaim);
    access.encodeJobs.requeue(predecessor.id);
    const predecessorClaim = access.encodeJobs.claimNext(
      "retained-final-predecessor",
    );
    if (!predecessorClaim) {
      throw new Error("Expected retained-final predecessor claim");
    }
    expect(predecessorClaim.replaceExistingOutput).toBe(true);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    const replacement = access.catalog
      .completeCatalogReviewWithReplacements(
        archive.id,
        access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
          .updatedAt,
        "reviewed_with_selections",
        [{
          predecessorEncodeJobId: predecessor.id,
          encodingProfileId: profile.id,
          outputPath: predecessor.outputPath,
        }],
      ).replacementEncodeJobs[0]!;

    expect(access.encodeJobs.completeCancellation(predecessorClaim))
      .toMatchObject({
        id: predecessor.id,
        status: "cancelled",
        replaceExistingOutput: true,
      });
    expect(access.encodeJobs.claimNext("retained-final-successor"))
      .toMatchObject({
        id: replacement.id,
        predecessorEncodeJobId: predecessor.id,
        replaceExistingOutput: true,
        status: "running",
      });
    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
        id: replacement.id,
        predecessorEncodeJobId: predecessor.id,
        discSelectionId: correction.discSelection.id,
        replaceExistingOutput: true,
        status: "running",
      }));
    access.close();
  });

  it.each([
    ["before predecessor cancellation finishes", "cancelled", false, true],
    ["after predecessor cancellation finishes", "cancelled", false, false],
    ["after predecessor completion wins", "completed", true, false],
  ] as const)(
    "keeps a cancelled same-path corrected successor reserved %s",
    (
      _label,
      predecessorOutcome,
      terminalizeBeforeCorrection,
      cancelBeforeTerminal,
    ) => {
      const key = `cancel-corrected-successor-${predecessorOutcome}`;
      const {
        access,
        archive,
        correctedItems: [correctedItem],
        mistakenSelection,
      } = createDiscSelectionCorrectionFixture({ key });
      if (!correctedItem) throw new Error("Expected cancellation target");
      const profile = access.encodingProfiles.create({
        key,
        displayName: key,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const competingProfile = access.encodingProfiles.create({
        key: `${key}-competing`,
        displayName: `${key} competing`,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const predecessor = access.encodeJobs.enqueue({
        discSelectionId: mistakenSelection.id,
        encodingProfileId: profile.id,
        outputPath: `/media/movies/${key}.mkv`,
      });
      const claim = access.encodeJobs.claimNext(`${key}-predecessor`);
      if (!claim) throw new Error("Expected predecessor claim");
      if (terminalizeBeforeCorrection) {
        access.encodeJobs.complete(claim);
      }
      const correction = access.catalog.correctDiscSelection(
        mistakenSelection.id,
        {
          originalDiscArchiveId: archive.id,
          catalogRevision: access.catalog.listOriginalDiscArchives({
            ids: [archive.id],
          })[0]!.updatedAt,
          mediaItemId: correctedItem.id,
          sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        },
      );
      const successor = access.catalog.completeCatalogReviewWithReplacements(
        archive.id,
        access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
          .updatedAt,
        "reviewed_with_selections",
        [{
          predecessorEncodeJobId: predecessor.id,
          encodingProfileId: profile.id,
          outputPath: predecessor.outputPath,
        }],
      ).replacementEncodeJobs[0]!;

      if (predecessorOutcome === "cancelled" && !cancelBeforeTerminal) {
        access.encodeJobs.completeCancellation(claim);
      }
      expect(access.encodeJobs.requestCancellation(successor.id)).toMatchObject({
        id: successor.id,
        predecessorEncodeJobId: predecessor.id,
        status: "cancelled",
        reservesOutputPath: true,
      });
      if (predecessorOutcome === "cancelled" && cancelBeforeTerminal) {
        access.encodeJobs.completeCancellation(claim);
      }

      expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: predecessor.id,
          status: predecessorOutcome,
          reservesOutputPath: false,
        }),
        expect.objectContaining({
          id: successor.id,
          status: "cancelled",
          reservesOutputPath: true,
        }),
      ]));
      expect(() => access.encodeJobs.enqueue({
        discSelectionId: correction.discSelection.id,
        encodingProfileId: competingProfile.id,
        outputPath: predecessor.outputPath,
      })).toThrow(
        `Encode Job output is already assigned: ${predecessor.outputPath}`,
      );
      access.close();
    },
  );

  it("keeps a terminal predecessor waiting until fenced cleanup is complete", () => {
    const { access, archive, correctedItems: [correctedItem], mistakenSelection } =
      createDiscSelectionCorrectionFixture({ key: "replacement-cleanup-wait" });
    if (!correctedItem) throw new Error("Expected cleanup correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-cleanup-wait",
      displayName: "Replacement cleanup wait",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement cleanup wait.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-cleanup-wait");
    if (!claim) throw new Error("Expected cleanup predecessor claim");
    const cleanup = access.encodeJobs.registerPartialCleanup(claim);
    access.encodeJobs.fail(claim, "Failed with cleanup pending");
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });

    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })[0]).toMatchObject({
      predecessorEncodeJobId: predecessor.id,
      predecessorStatus: "failed",
      predecessorReady: false,
      releasesFailedOutputReservation: false,
    });
    access.encodeJobs.completePartialCleanup(cleanup);
    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })[0]).toMatchObject({
      predecessorReady: true,
      releasesFailedOutputReservation: true,
    });
    access.close();
  });

  it("queues exactly one corrected replacement when review completions race across connections", async () => {
    const databasePath = createTestDatabasePath();
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-review-race",
      databasePath,
    });
    if (!correctedItem) throw new Error("Expected correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-review-race",
      displayName: "Replacement review race",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement review race.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-review-race");
    if (!claim) throw new Error("Expected predecessor claim");
    access.encodeJobs.complete(claim);
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const operation = {
      operation: "complete-catalog-review-with-replacements" as const,
      originalDiscArchiveId: archive.id,
      catalogRevision,
      replacements: [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
      }],
    };

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [operation, operation],
    });

    expect(results.map((result) =>
      typeof result === "object" && result !== null && "outcome" in result
        ? result.outcome
        : result
    ).sort()).toEqual(["rejected", "reviewed"]);
    expect(access.encodeJobs.list().filter(
      (job) => job.predecessorEncodeJobId === predecessor.id,
    )).toHaveLength(1);
    access.close();
  });

  it("transfers a corrected output reservation without a multi-process competitor gap", async () => {
    const databasePath = createTestDatabasePath();
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-reservation-succession-race",
      databasePath,
    });
    if (!correctedItem) throw new Error("Expected correction target");
    const competingItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Competing reservation owner",
    });
    const competingSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: competingItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "replacement-reservation-succession-race",
      displayName: "Replacement reservation succession race",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Reservation succession race.mkv",
    });
    const claim = access.encodeJobs.claimNext("reservation-predecessor");
    if (!claim) throw new Error("Expected predecessor claim");
    access.encodeJobs.complete(claim);
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        {
          operation: "complete-catalog-review-with-replacements",
          originalDiscArchiveId: archive.id,
          catalogRevision,
          replacements: [{
            predecessorEncodeJobId: predecessor.id,
            encodingProfileId: profile.id,
            outputPath: predecessor.outputPath,
          }],
        },
        {
          operation: "enqueue-encode",
          discSelectionId: competingSelection.id,
          encodingProfileId: profile.id,
          outputPath: predecessor.outputPath,
        },
      ],
    });

    expect(results.map((result) =>
      typeof result === "object" && result !== null && "outcome" in result
        ? result.outcome
        : result
    ).sort()).toEqual(["rejected", "reviewed"]);
    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: predecessor.id,
        reservesOutputPath: false,
      }),
      expect.objectContaining({
        predecessorEncodeJobId: predecessor.id,
        outputPath: predecessor.outputPath,
        reservesOutputPath: true,
        status: "queued",
      }),
    ]));
    expect(access.encodeJobs.list().filter(
      (job) => job.discSelectionId === competingSelection.id,
    )).toEqual([]);
    access.close();
  });

  it.each([
    ["without a retained final", false, false],
    ["with a retained final", true, true],
  ] as const)("admits a failed predecessor %s with the correct reservation mode", (
    _label,
    retainedFinal,
    expectedReplaceExistingOutput,
  ) => {
    const key = `replacement-failed-${retainedFinal ? "retained" : "empty"}`;
    const { access, archive, correctedItems: [correctedItem], mistakenSelection } =
      createDiscSelectionCorrectionFixture({ key });
    if (!correctedItem) throw new Error("Expected failed correction target");
    const profile = access.encodingProfiles.create({
      key,
      displayName: key,
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: `/media/movies/${key}.mkv`,
    });
    let claim = access.encodeJobs.claimNext(`${key}-initial`);
    if (!claim) throw new Error("Expected failed predecessor claim");
    if (retainedFinal) {
      access.encodeJobs.complete(claim);
      access.encodeJobs.requeue(predecessor.id);
      claim = access.encodeJobs.claimNext(`${key}-replacement`);
      if (!claim) throw new Error("Expected retained-final retry claim");
    }
    access.encodeJobs.fail(claim, "Predecessor failed", {
      preserveReplacementAuthority: retainedFinal,
    });
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "main_feature" },
      },
    );
    const successor = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: predecessor.outputPath,
      }],
    ).replacementEncodeJobs[0]!;

    expect(access.encodeJobs.claimNext(`${key}-successor`)).toMatchObject({
      id: successor.id,
      predecessorEncodeJobId: predecessor.id,
      replaceExistingOutput: expectedReplaceExistingOutput,
      status: "running",
    });
    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      id: successor.id,
      discSelectionId: correction.discSelection.id,
      replaceExistingOutput: expectedReplaceExistingOutput,
      status: "running",
    }));
    access.close();
  });

  it("releases a failed non-retained predecessor reservation after explicit opt-out", () => {
    const { access, archive, correctedItems: [correctedItem], mistakenSelection } =
      createDiscSelectionCorrectionFixture({ key: "replacement-failed-opt-out" });
    if (!correctedItem) throw new Error("Expected opt-out correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-failed-opt-out",
      displayName: "Replacement failed opt-out",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement failed opt-out.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-failed-opt-out");
    if (!claim) throw new Error("Expected opt-out predecessor claim");
    access.encodeJobs.fail(claim, "No final retained");
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });

    access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [],
    );

    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      id: predecessor.id,
      status: "failed",
      reservesOutputPath: false,
      replaceExistingOutput: false,
    }));
    access.close();
  });

  it("releases a failed non-retained predecessor when its successor uses another path", () => {
    const { access, archive, correctedItems: [correctedItem], mistakenSelection } =
      createDiscSelectionCorrectionFixture({
        key: "replacement-failed-changed-path",
      });
    if (!correctedItem) throw new Error("Expected changed-path correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-failed-changed-path",
      displayName: "Replacement failed changed path",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement failed prior path.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-failed-changed-path");
    if (!claim) throw new Error("Expected changed-path predecessor claim");
    access.encodeJobs.fail(claim, "No final retained");
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const successor = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Replacement failed corrected path.mkv",
      }],
    ).replacementEncodeJobs[0]!;

    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: predecessor.id,
        reservesOutputPath: false,
        replaceExistingOutput: false,
      }),
      expect.objectContaining({
        id: successor.id,
        reservesOutputPath: true,
        replaceExistingOutput: false,
      }),
    ]));
    access.close();
  });

  it("keeps a failed predecessor reservation fenced until cleanup finishes", () => {
    const { access, archive, correctedItems: [correctedItem], mistakenSelection } =
      createDiscSelectionCorrectionFixture({
        key: "replacement-failed-cleanup-reservation",
      });
    if (!correctedItem) throw new Error("Expected cleanup correction target");
    const profile = access.encodingProfiles.create({
      key: "replacement-failed-cleanup-reservation",
      displayName: "Replacement failed cleanup reservation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement failed cleanup.mkv",
    });
    const claim = access.encodeJobs.claimNext(
      "replacement-failed-cleanup-reservation",
    );
    if (!claim) throw new Error("Expected cleanup predecessor claim");
    const cleanup = access.encodeJobs.registerPartialCleanup(claim);
    access.encodeJobs.fail(claim, "Cleanup remains fenced");
    access.catalog.correctDiscSelection(mistakenSelection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [],
    );

    expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
      id: predecessor.id,
      reservesOutputPath: true,
      partialCleanupOutputPath: predecessor.outputPath,
    }));
    expect(access.encodeJobs.completePartialCleanup(cleanup)).toMatchObject({
      id: predecessor.id,
      status: "failed",
      reservesOutputPath: false,
      partialCleanupOutputPath: null,
    });
    access.close();
  });

  it("carries an unqueued predecessor plan through repeated correction lineage", () => {
    const {
      access,
      archive,
      correctedItems: [firstCorrectedItem, finalCorrectedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-lineage",
      correctedItemCount: 2,
    });
    if (!firstCorrectedItem || !finalCorrectedItem) {
      throw new Error("Expected repeated correction targets");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-plan-lineage",
      displayName: "Replacement plan lineage",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement plan lineage.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-lineage-initial");
    if (!claim) {
      throw new Error("Expected replacement lineage predecessor claim");
    }
    access.encodeJobs.complete(claim);
    const firstCorrection = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: firstCorrectedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [],
    );
    const finalCorrection = access.catalog.correctDiscSelection(
      firstCorrection.discSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: finalCorrectedItem.id,
        sourceIdentity: { kind: "main_feature" },
      },
    );

    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([{
      predecessorEncodeJobId: predecessor.id,
      replacementDiscSelectionId: finalCorrection.discSelection.id,
      proposedEncodingProfileId: profile.id,
      proposedOutputPath: predecessor.outputPath,
      predecessorStatus: "completed",
      predecessorReady: true,
      releasesFailedOutputReservation: false,
    }]);
    const replacement = access.catalog
      .completeCatalogReviewWithReplacements(
        archive.id,
        access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
          .updatedAt,
        "reviewed_with_selections",
        [{
          predecessorEncodeJobId: predecessor.id,
          encodingProfileId: profile.id,
          outputPath: predecessor.outputPath,
        }],
      ).replacementEncodeJobs[0]!;
    expect(replacement).toMatchObject({
      predecessorEncodeJobId: predecessor.id,
      discSelectionId: finalCorrection.discSelection.id,
    });
    access.close();
  });

  it("queues distinct same-profile replacements for every predecessor in repeated correction lineage", () => {
    const {
      access,
      archive,
      correctedItems: [firstCorrectedItem, finalCorrectedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-multiple-lineage-jobs",
      correctedItemCount: 2,
    });
    if (!firstCorrectedItem || !finalCorrectedItem) {
      throw new Error("Expected repeated correction targets");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-plan-multiple-lineage-jobs",
      displayName: "Replacement plan multiple lineage jobs",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const firstPredecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement lineage first.mkv",
    });
    const firstClaim = access.encodeJobs.claimNext(
      "replacement-multiple-lineage-first",
    );
    if (!firstClaim) throw new Error("Expected first lineage claim");
    access.encodeJobs.complete(firstClaim);
    const firstCorrection = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: firstCorrectedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [],
    );

    const secondPredecessor = access.encodeJobs.enqueue({
      discSelectionId: firstCorrection.discSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement lineage second.mkv",
    });
    const secondClaim = access.encodeJobs.claimNext(
      "replacement-multiple-lineage-second",
    );
    if (!secondClaim) throw new Error("Expected second lineage claim");
    access.encodeJobs.complete(secondClaim);
    const finalCorrection = access.catalog.correctDiscSelection(
      firstCorrection.discSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: finalCorrectedItem.id,
        sourceIdentity: { kind: "main_feature" },
      },
    );
    const plans = access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    });
    expect(plans.map((plan) => plan.predecessorEncodeJobId)).toEqual([
      firstPredecessor.id,
      secondPredecessor.id,
    ]);

    const replacements = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      plans.map((plan) => ({
        predecessorEncodeJobId: plan.predecessorEncodeJobId,
        encodingProfileId: plan.proposedEncodingProfileId,
        outputPath: plan.proposedOutputPath,
      })),
    ).replacementEncodeJobs;

    expect(replacements).toHaveLength(2);
    expect(replacements).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predecessorEncodeJobId: firstPredecessor.id,
        discSelectionId: finalCorrection.discSelection.id,
        encodingProfileId: profile.id,
      }),
      expect.objectContaining({
        predecessorEncodeJobId: secondPredecessor.id,
        discSelectionId: finalCorrection.discSelection.id,
        encodingProfileId: profile.id,
      }),
    ]));

    const ordinary = access.encodeJobs.enqueue({
      discSelectionId: finalCorrection.discSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement lineage ordinary.mkv",
    });
    expect(ordinary).toMatchObject({
      predecessorEncodeJobId: null,
      discSelectionId: finalCorrection.discSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement lineage ordinary.mkv",
    });
    expect(replacements.map(({ id }) => id)).not.toContain(ordinary.id);
    access.close();
  });

  it("queues many corrected replacements after validating the target once", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-many-jobs",
    });
    if (!correctedItem) {
      throw new Error("Expected correction target");
    }
    const profiles = Array.from({ length: 20 }, (_, index) =>
      access.encodingProfiles.create({
        key: `replacement-plan-many-jobs-${index + 1}`,
        displayName: `Replacement plan many jobs ${index + 1}`,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      })
    );
    const predecessors = profiles.map((profile, index) => {
      const predecessor = access.encodeJobs.enqueue({
        discSelectionId: mistakenSelection.id,
        encodingProfileId: profile.id,
        outputPath: `/media/movies/Synthetic replacement ${index + 1}.mkv`,
      });
      const claim = access.encodeJobs.claimNext(
        `replacement-many-jobs-${index + 1}`,
      );
      if (!claim || claim.id !== predecessor.id) {
        throw new Error("Expected synthetic replacement predecessor claim");
      }
      access.encodeJobs.complete(claim);
      return predecessor;
    });
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    const plans = access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    });

    const replacements = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      plans.map((plan) => ({
        predecessorEncodeJobId: plan.predecessorEncodeJobId,
        encodingProfileId: plan.proposedEncodingProfileId,
        outputPath: plan.proposedOutputPath,
      })),
    ).replacementEncodeJobs;

    expect(plans).toHaveLength(predecessors.length);
    expect(replacements).toHaveLength(predecessors.length);
    expect(new Set(replacements.map((replacement) => replacement.id)).size)
      .toBe(predecessors.length);
    expect(replacements).toEqual(expect.arrayContaining(
      predecessors.map((predecessor) => expect.objectContaining({
        predecessorEncodeJobId: predecessor.id,
        discSelectionId: correction.discSelection.id,
        encodingProfileId: predecessor.encodingProfileId,
      })),
    ));
    access.close();
  });

  it("bounds corrected replacement plan pages at the public facade", () => {
    const { access, archive } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-limit",
    });
    expect(() => access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 102,
    })).toThrow("Corrected Encode replacement plan limit cannot exceed 101");
    expect(() => access.catalog.listRearchiveEncodeReplacementPlans({
      targetArchiveId: archive.id,
      limit: 102,
    })).toThrow("Re-archive replacement plan limit cannot exceed 101");
    access.close();
  });

  it("accepts explicit corrected profile and output overrides without moving prior output", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-plan-overrides",
    });
    if (!correctedItem) {
      throw new Error("Expected replacement override correction target");
    }
    const priorProfile = access.encodingProfiles.create({
      key: "replacement-plan-prior-profile",
      displayName: "Replacement plan prior profile",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const overrideProfile = access.encodingProfiles.create({
      key: "replacement-plan-override-profile",
      displayName: "Replacement plan override profile",
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30 Surround" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: priorProfile.id,
      outputPath: "/media/movies/Replacement plan prior output.mkv",
    });
    const claim = access.encodeJobs.claimNext("replacement-override-initial");
    if (!claim) {
      throw new Error("Expected replacement override predecessor claim");
    }
    access.encodeJobs.complete(claim);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    expect(access.catalog.listCorrectedEncodeReplacementPlans({
      originalDiscArchiveId: archive.id,
      limit: 100,
    })).toEqual([expect.objectContaining({
      proposedEncodingProfileId: priorProfile.id,
      proposedOutputPath: predecessor.outputPath,
    })]);
    const overriddenPath =
      "/media/movies/Replacement plan corrected destination.mkv";
    const replacement = access.catalog
      .completeCatalogReviewWithReplacements(
        archive.id,
        access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
          .updatedAt,
        "reviewed_with_selections",
        [{
          predecessorEncodeJobId: predecessor.id,
          encodingProfileId: overrideProfile.id,
          outputPath: overriddenPath,
        }],
      ).replacementEncodeJobs[0]!;

    expect(replacement).toMatchObject({
      predecessorEncodeJobId: predecessor.id,
      discSelectionId: correction.discSelection.id,
      encodingProfileId: overrideProfile.id,
      outputPath: overriddenPath,
      replaceExistingOutput: false,
    });
    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: predecessor.id,
        outputPath: predecessor.outputPath,
        status: "completed",
      }),
      expect.objectContaining({
        id: replacement.id,
        outputPath: overriddenPath,
        status: "queued",
      }),
    ]));
    access.close();
  });

  it("rechecks predecessor eligibility after a concurrent database writer commits", async () => {
    const databasePath = createTestDatabasePath();
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "replacement-claim-predecessor-race",
      databasePath,
    });
    if (!correctedItem) {
      throw new Error("Expected predecessor-race correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "replacement-claim-predecessor-race",
      displayName: "Replacement claim predecessor race",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Replacement claim predecessor.mkv",
    });
    const predecessorClaim = access.encodeJobs.claimNext(
      "replacement-claim-predecessor-race",
    );
    if (!predecessorClaim) {
      throw new Error("Expected predecessor-race claim");
    }
    access.encodeJobs.complete(predecessorClaim);
    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision: access.catalog.listOriginalDiscArchives({
          ids: [archive.id],
        })[0]!.updatedAt,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    const successor = access.catalog.completeCatalogReviewWithReplacements(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
      [{
        predecessorEncodeJobId: predecessor.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Replacement claim successor.mkv",
      }],
    ).replacementEncodeJobs[0]!;
    expect(successor).toMatchObject({
      discSelectionId: correction.discSelection.id,
      predecessorEncodeJobId: predecessor.id,
      status: "queued",
    });

    const concurrentWriter = new DatabaseSync(databasePath);
    concurrentWriter.exec("PRAGMA busy_timeout = 5000");
    concurrentWriter.exec("BEGIN IMMEDIATE");
    concurrentWriter.prepare(`
      UPDATE encode_jobs
      SET status = 'queued', progress_percent = 0,
          claimed_by = NULL, claim_token = NULL, claimed_at = NULL,
          started_at = NULL, completed_at = NULL, error_message = NULL,
          updated_at = updated_at + 1
      WHERE id = ?
    `).run(predecessor.id);

    const results = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: [{ operation: "claim-encode" }],
      },
      {
        async afterOperationsStart() {
          await new Promise((resolve) => setTimeout(resolve, 100));
          concurrentWriter.exec("COMMIT");
        },
      },
    );

    expect(results).toEqual([{ outcome: "rejected" }]);
    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: predecessor.id, status: "queued" }),
      expect.objectContaining({ id: successor.id, status: "queued" }),
    ]));
    concurrentWriter.close();
    access.close();
  }, 20_000);

  it("requests general cancellation for queued and running jobs during correction", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "active-selection-correction",
    });
    if (!correctedItem) {
      throw new Error("Expected active correction target");
    }
    const runningProfile = access.encodingProfiles.create({
      key: "active-correction-running",
      displayName: "Active correction running",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const queuedProfile = access.encodingProfiles.create({
      key: "active-correction-queued",
      displayName: "Active correction queued",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const runningJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: runningProfile.id,
      outputPath: "/media/movies/Active Mistake running.mkv",
    });
    const runningClaim = access.encodeJobs.claimNext(
      "active-correction-worker",
    );
    if (!runningClaim) {
      throw new Error("Expected active correction Encode Job claim");
    }
    const queuedJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: queuedProfile.id,
      outputPath: "/media/movies/Active Mistake queued.mkv",
    });
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;

    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );

    expect(correction.discSelection.id).not.toBe(mistakenSelection.id);
    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: runningJob.id,
        discSelectionId: mistakenSelection.id,
        status: "cancellation_requested",
      }),
      expect.objectContaining({
        id: queuedJob.id,
        discSelectionId: mistakenSelection.id,
        status: "cancelled",
      }),
    ]));
    expect(access.encodeJobs.completeCancellation(runningClaim)).toMatchObject({
      id: runningJob.id,
      discSelectionId: mistakenSelection.id,
      status: "cancelled",
    });
    access.close();
  });

  it("preserves failed and cancelled outcomes when their selection is corrected", () => {
    const {
      access,
      archive,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "terminal-selection-correction",
    });
    if (!correctedItem) {
      throw new Error("Expected terminal correction target");
    }
    const failedProfile = access.encodingProfiles.create({
      key: "terminal-correction-failed",
      displayName: "Terminal correction failed",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const cancelledProfile = access.encodingProfiles.create({
      key: "terminal-correction-cancelled",
      displayName: "Terminal correction cancelled",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const failedJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: failedProfile.id,
      outputPath: "/media/movies/Terminal Mistake failed.mkv",
    });
    const failedClaim = access.encodeJobs.claimNext(
      "terminal-correction-worker",
    );
    if (!failedClaim) {
      throw new Error("Expected terminal correction Encode Job claim");
    }
    access.encodeJobs.fail(failedClaim, "Wrong source failed to encode");
    const cancelledJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: cancelledProfile.id,
      outputPath: "/media/movies/Terminal Mistake cancelled.mkv",
    });
    access.encodeJobs.requestCancellation(cancelledJob.id);
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;

    const correction = access.catalog.correctDiscSelection(
      mistakenSelection.id,
      {
        originalDiscArchiveId: archive.id,
        catalogRevision,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "main_feature" },
      },
    );

    expect(correction.supersession.reason).toBeNull();
    expect(access.encodeJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: failedJob.id,
        discSelectionId: mistakenSelection.id,
        encodingProfileId: failedProfile.id,
        outputPath: failedJob.outputPath,
        status: "failed",
        errorMessage: "Wrong source failed to encode",
      }),
      expect.objectContaining({
        id: cancelledJob.id,
        discSelectionId: mistakenSelection.id,
        encodingProfileId: cancelledProfile.id,
        outputPath: cancelledJob.outputPath,
        status: "cancelled",
      }),
    ]));
    access.close();
  });

  it("commits one complete supersession when corrections race across connections", async () => {
    const databasePath = createTestDatabasePath();
    const {
      access,
      archive,
      mistakenItem,
      correctedItems: [firstCorrectedItem, secondCorrectedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "concurrent-selection-correction",
      databasePath,
      correctedItemCount: 2,
    });
    if (!firstCorrectedItem || !secondCorrectedItem) {
      throw new Error("Expected concurrent correction targets");
    }
    const profile = access.encodingProfiles.create({
      key: "concurrent-selection-correction",
      displayName: "Concurrent selection correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const queuedJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Concurrent Mistake.mkv",
    });
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [firstCorrectedItem, secondCorrectedItem].map(
        (item, index) => ({
          operation: "correct-disc-selection" as const,
          discSelectionId: mistakenSelection.id,
          originalDiscArchiveId: archive.id,
          catalogRevision,
          mediaItemId: item.id,
          reason: `Concurrent correction ${index + 1}`,
        }),
      ),
    });

    const winner = results.find((result) =>
      typeof result === "object" &&
      result !== null &&
      result.outcome === "corrected"
    );
    const winnerId = typeof winner === "object" && winner !== null
      ? winner.id
      : undefined;
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: "corrected" }),
      { outcome: "rejected" },
    ]));
    expect(winnerId).toEqual(expect.any(String));
    const activeSelections = access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    });
    expect(activeSelections).toEqual([
      expect.objectContaining({ id: winnerId }),
    ]);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [mistakenSelection.id],
    })).toEqual([
      expect.objectContaining({
        supersededDiscSelectionId: mistakenSelection.id,
        replacementDiscSelectionId: activeSelections[0]!.id,
        reason: expect.stringMatching(/^Concurrent correction [12]$/),
      }),
    ]);
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: queuedJob.id,
        discSelectionId: mistakenSelection.id,
        status: "cancelled",
      }),
    ]);
    expect(() =>
      access.catalog.correctDiscSelection(mistakenSelection.id, {
        originalDiscArchiveId: archive.id,
        catalogRevision,
        mediaItemId: mistakenItem.id,
        sourceIdentity: { kind: "main_feature" },
      })
    ).toThrow(/already been superseded or deactivated/);
    access.close();
  });

  it("preserves every job history while corrections contend across connections", async () => {
    const databasePath = createTestDatabasePath();
    const completedFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-completed-correction",
      databasePath,
      contentIdFill: "1",
    });
    const completedProfile = completedFixture.access.encodingProfiles.create({
      key: "matrix-completed-correction",
      displayName: "Matrix completed correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const completedJob = completedFixture.access.encodeJobs.enqueue({
      discSelectionId: completedFixture.mistakenSelection.id,
      encodingProfileId: completedProfile.id,
      outputPath: "/media/movies/Matrix completed correction.mkv",
    });
    const completedClaim = completedFixture.access.encodeJobs.claimNext(
      "matrix-completed-worker",
    );
    if (!completedClaim) {
      throw new Error("Expected completed matrix claim");
    }
    completedFixture.access.encodeJobs.complete(completedClaim);

    const failedFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-failed-correction",
      databasePath,
      contentIdFill: "2",
    });
    const failedProfile = failedFixture.access.encodingProfiles.create({
      key: "matrix-failed-correction",
      displayName: "Matrix failed correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const failedJob = failedFixture.access.encodeJobs.enqueue({
      discSelectionId: failedFixture.mistakenSelection.id,
      encodingProfileId: failedProfile.id,
      outputPath: "/media/movies/Matrix failed correction.mkv",
    });
    const failedClaim = failedFixture.access.encodeJobs.claimNext(
      "matrix-failed-worker",
    );
    if (!failedClaim) {
      throw new Error("Expected failed matrix claim");
    }
    failedFixture.access.encodeJobs.fail(failedClaim, "Matrix failure");

    const cancelledFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-cancelled-correction",
      databasePath,
      contentIdFill: "3",
    });
    const cancelledProfile =
      cancelledFixture.access.encodingProfiles.create({
        key: "matrix-cancelled-correction",
        displayName: "Matrix cancelled correction",
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
    const cancelledJob = cancelledFixture.access.encodeJobs.enqueue({
      discSelectionId: cancelledFixture.mistakenSelection.id,
      encodingProfileId: cancelledProfile.id,
      outputPath: "/media/movies/Matrix cancelled correction.mkv",
    });
    cancelledFixture.access.encodeJobs.requestCancellation(cancelledJob.id);

    const runningFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-running-correction",
      databasePath,
      contentIdFill: "4",
    });
    const runningProfile = runningFixture.access.encodingProfiles.create({
      key: "matrix-running-correction",
      displayName: "Matrix running correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const runningJob = runningFixture.access.encodeJobs.enqueue({
      discSelectionId: runningFixture.mistakenSelection.id,
      encodingProfileId: runningProfile.id,
      outputPath: "/media/movies/Matrix running correction.mkv",
    });
    const runningClaim = runningFixture.access.encodeJobs.claimNext(
      "matrix-running-worker",
    );
    if (!runningClaim) {
      throw new Error("Expected running matrix claim");
    }

    const legacyFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-legacy-correction",
      databasePath,
      contentIdFill: "5",
    });
    const legacyProfile = legacyFixture.access.encodingProfiles.create({
      key: "matrix-legacy-correction",
      displayName: "Matrix legacy correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const legacyJob = legacyFixture.access.encodeJobs.enqueue({
      discSelectionId: legacyFixture.mistakenSelection.id,
      encodingProfileId: legacyProfile.id,
      outputPath: "/media/movies/Matrix legacy correction.mkv",
    });
    const legacyClaim = legacyFixture.access.encodeJobs.claimNext(
      "matrix-legacy-worker",
    );
    if (!legacyClaim) {
      throw new Error("Expected legacy matrix claim");
    }
    legacyFixture.access.encodeJobs.complete(legacyClaim);
    const legacySqlite = new DatabaseSync(databasePath);
    legacySqlite.prepare(`
      update disc_selections set source_key = 'caller:matrix-legacy'
      where id = ?
    `).run(legacyFixture.mistakenSelection.id);
    legacySqlite.close();

    const queuedFixture = createDiscSelectionCorrectionFixture({
      key: "matrix-queued-correction",
      databasePath,
      contentIdFill: "6",
    });
    const queuedProfile = queuedFixture.access.encodingProfiles.create({
      key: "matrix-queued-correction",
      displayName: "Matrix queued correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const queuedJob = queuedFixture.access.encodeJobs.enqueue({
      discSelectionId: queuedFixture.mistakenSelection.id,
      encodingProfileId: queuedProfile.id,
      outputPath: "/media/movies/Matrix queued correction.mkv",
    });

    const fixtures = [
      completedFixture,
      failedFixture,
      cancelledFixture,
      queuedFixture,
      runningFixture,
      legacyFixture,
    ] as const;
    const revisions = fixtures.map((fixture) =>
      fixture.access.catalog.listOriginalDiscArchives({
        ids: [fixture.archive.id],
      })[0]!.updatedAt
    );
    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: fixtures.map((fixture, index) => ({
        operation: "correct-disc-selection" as const,
        discSelectionId: fixture.mistakenSelection.id,
        originalDiscArchiveId: fixture.archive.id,
        catalogRevision: revisions[index]!,
        mediaItemId: fixture.correctedItems[0]!.id,
        reason: `Matrix correction ${index + 1}`,
      })),
    });

    expect(results.slice(0, 5)).toEqual(
      Array.from({ length: 5 }, () =>
        expect.objectContaining({ outcome: "corrected" })
      ),
    );
    expect(results[5]).toEqual({ outcome: "rejected" });
    for (const fixture of fixtures.slice(0, 5)) {
      expect(fixture.access.catalog.listDiscSelectionSupersessions({
        discSelectionIds: [fixture.mistakenSelection.id],
      })).toEqual([
        expect.objectContaining({
          supersededDiscSelectionId: fixture.mistakenSelection.id,
        }),
      ]);
    }
    expect(legacyFixture.access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [legacyFixture.mistakenSelection.id],
    })).toEqual([]);
    expect(completedFixture.access.encodeJobs.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: completedJob.id, status: "completed" }),
        expect.objectContaining({ id: failedJob.id, status: "failed" }),
        expect.objectContaining({ id: cancelledJob.id, status: "cancelled" }),
        expect.objectContaining({ id: queuedJob.id, status: "cancelled" }),
        expect.objectContaining({
          id: runningJob.id,
          status: "cancellation_requested",
        }),
        expect.objectContaining({ id: legacyJob.id, status: "completed" }),
      ]),
    );
    expect(legacyFixture.access.catalog.listDiscSelections({
      originalDiscArchiveId: legacyFixture.archive.id,
    })).toEqual([
      expect.objectContaining({ id: legacyFixture.mistakenSelection.id }),
    ]);
    for (const fixture of fixtures) {
      fixture.access.close();
    }
  });

  it("rejects a stale correction without partially superseding or cancelling", () => {
    const {
      access,
      archive,
      mistakenItem,
      correctedItems: [correctedItem],
      mistakenSelection,
    } = createDiscSelectionCorrectionFixture({
      key: "stale-selection-correction",
    });
    if (!correctedItem) {
      throw new Error("Expected stale correction target");
    }
    const profile = access.encodingProfiles.create({
      key: "stale-selection-correction",
      displayName: "Stale selection correction",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const queuedJob = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Stale Correction Mistake.mkv",
    });
    const reviewedArchive = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!;
    const staleRevision = new Date(reviewedArchive.updatedAt.getTime() - 1);

    expect(() =>
      access.catalog.correctDiscSelection(mistakenSelection.id, {
        originalDiscArchiveId: archive.id,
        catalogRevision: staleRevision,
        mediaItemId: correctedItem.id,
        sourceIdentity: { kind: "main_feature" },
        reason: "This write lost the catalog revision race.",
      })
    ).toThrow(
      "Catalog review changed; reload before saving Disc Selection correction",
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toEqual([expect.objectContaining({
      id: mistakenSelection.id,
      mediaItemId: mistakenItem.id,
    })]);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [mistakenSelection.id],
    })).toEqual([]);
    expect(access.encodeJobs.list()).toEqual([expect.objectContaining({
      id: queuedJob.id,
      discSelectionId: mistakenSelection.id,
      status: "queued",
    })]);
    expect(access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]).toEqual(reviewedArchive);
    access.close();
  });

  it("exposes only recovery actions for unsafe legacy Disc Selections and preserves quarantine history", () => {
    const databasePath = createTestDatabasePath();
    let access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"3".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Unsafe Legacy Selection.iso",
      fingerprint: contentId,
    });
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Unsafe Legacy Selection",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "unsafe-legacy-selection",
      displayName: "Unsafe legacy selection",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Unsafe Legacy Selection.mkv",
    });
    const claim = access.encodeJobs.claimNext("legacy-worker");
    if (!claim) {
      throw new Error("Expected unsafe legacy Encode Job claim");
    }
    const completedJob = access.encodeJobs.complete(claim);
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare(`
      update disc_selections
      set source_key = 'caller:title-one'
      where id = ?
    `).run(selection.id);
    sqlite.close();

    access = openTestDatabase(databasePath);
    const availability = access.catalog.listDiscSelectionActionAvailability({
      ids: [selection.id],
    });
    expect(availability).toEqual([{
      discSelectionId: selection.id,
      state: "needs_repair",
      availableActions: ["repair", "remove"],
      reason:
        "Unsafe legacy Disc Selection; repair or remove it before completing Catalog Review",
      relatedEncodeJob: null,
    }]);
    expect(JSON.stringify(availability)).not.toContain(completedJob.outputPath);
    const legacyCatalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    expect(() =>
      access.catalog.correctDiscSelection(selection.id, {
        originalDiscArchiveId: archive.id,
        catalogRevision: legacyCatalogRevision,
        mediaItemId: movie.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        reason: "This is legacy repair, not an ordinary correction.",
      })
    ).toThrow("needs unsafe legacy repair, not ordinary correction");
    expect(() =>
      access.catalog.listDiscSelectionActionAvailability({
        ids: Array.from({ length: 101 }, () => selection.id),
      })
    ).toThrow(
      "Disc Selection action availability is limited to 100 records",
    );

    const cutoverSqlite = new DatabaseSync(databasePath);
    cutoverSqlite.prepare(`
      update original_disc_archives
      set legacy_cutover_pending = 1
      where id = ?
    `).run(archive.id);
    expect(access.catalog.listDiscSelectionActionAvailability({
      ids: [selection.id],
    })).toEqual([{
      discSelectionId: selection.id,
      state: "changes_unavailable",
      availableActions: [],
      reason:
        "Disc Selection changes are unavailable while legacy cutover repair is pending",
      relatedEncodeJob: null,
    }]);
    expect(() =>
      access.catalog.repairDiscSelection(selection.id, {
        originalDiscArchiveId: archive.id,
        mediaItemId: movie.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      })
    ).toThrow(
      "Disc Selections cannot be changed while legacy cutover repair is pending",
    );
    cutoverSqlite.prepare(`
      update original_disc_archives
      set legacy_cutover_pending = 0
      where id = ?
    `).run(archive.id);
    cutoverSqlite.close();

    const repaired = access.catalog.repairDiscSelection(selection.id, {
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(repaired.id).not.toBe(selection.id);
    expect(access.catalog.listDiscSelectionSupersessions({
      discSelectionIds: [selection.id, repaired.id],
    })).toEqual([]);
    expect(access.catalog.listDiscSelections({ ids: [selection.id] }))
      .toEqual([expect.objectContaining({ id: selection.id })]);
    expect(access.encodeJobs.list(["completed"]))
      .toEqual([expect.objectContaining({
        id: completedJob.id,
        discSelectionId: selection.id,
      })]);
    expect(access.catalog.listDiscSelectionActionAvailability({
      ids: [selection.id, repaired.id],
    })).toEqual([expect.objectContaining({
      discSelectionId: repaired.id,
      state: "editable",
    })]);
    access.catalog.deleteDiscSelection(repaired.id);
    expect(() => access.catalog.deleteMediaItem(movie.id)).toThrow(
      "Media Item deletion is unavailable: 1 Disc Selection reference",
    );
    expect(access.catalog.listDiscSelections({ ids: [selection.id] }))
      .toEqual([expect.objectContaining({ id: selection.id })]);
    expect(access.encodeJobs.list(["completed"]))
      .toEqual([expect.objectContaining({ id: completedJob.id })]);
    access.close();
  });

  it("does not enqueue after a concurrent Disc Selection reopens review", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"c".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 300,
          chapters: 1,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Concurrent Review.iso",
      fingerprint: contentId,
    });
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "Concurrent Review",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const extra = access.catalog.createMediaItem({
      kind: "bonus_feature",
      title: "Concurrent Extra",
    });
    const profile = access.encodingProfiles.create({
      key: "concurrent-review",
      displayName: "Concurrent review",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    completeCatalogReview(access, archive.id);

    const concurrentSqlite = new DatabaseSync(databasePath);
    concurrentSqlite.exec("pragma busy_timeout = 5000");
    const timestamp = Date.now();
    const results = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: [{
          operation: "enqueue-encode",
          discSelectionId: selection.id,
          encodingProfileId: profile.id,
          outputPath: "/media/movies/Concurrent Review.mkv",
        }],
      },
      {
        beforeRelease() {
          concurrentSqlite.exec("begin immediate");
        },
        async afterRelease() {
          await new Promise((resolve) => setTimeout(resolve, 100));
          concurrentSqlite.prepare(`
            insert into disc_selections (
              id,
              original_disc_archive_id,
              media_item_id,
              source_key,
              kind,
              title_number,
              chapter_start,
              chapter_end,
              label,
              created_at,
              updated_at
            ) values (?, ?, ?, 'dvd:title:1', 'dvd_title', 1, null, null, null, ?, ?)
          `).run(
            "concurrent-extra-selection",
            archive.id,
            extra.id,
            timestamp,
            timestamp,
          );
          concurrentSqlite.prepare(`
            update original_disc_archives
            set catalog_reviewed_at = null,
                catalog_review_outcome = 'needs_review',
                updated_at = ?
            where id = ?
          `).run(timestamp, archive.id);
          concurrentSqlite.exec("commit");
        },
      },
    );
    concurrentSqlite.close();

    expect(results).toEqual([{ outcome: "rejected" }]);
    expect(access.encodeJobs.list()).toEqual([]);
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({ catalogReviewedAt: null });
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: archive.id,
    })).toHaveLength(2);
    access.close();
  });

  it("retains Media Item title trimming for explicit facade writes", () => {
    const access = openTestDatabase();
    const item = access.catalog.createMediaItem({
      kind: "other",
      title: "  Created title  ",
    });

    expect(item.title).toBe("Created title");
    expect(
      access.catalog.updateMediaItem(item.id, { title: "  Updated title  " }),
    ).toMatchObject({ title: "Updated title" });
    access.close();
  });

  it("deletes an unused leaf Media Item", () => {
    const access = openTestDatabase();
    const item = access.catalog.createMediaItem({
      kind: "other",
      title: "Mistaken unused item",
    });

    expect(access.catalog.deleteMediaItem(item.id)).toEqual(item);
    expect(access.catalog.listMediaItems({ ids: [item.id] })).toEqual([]);
    access.close();
  });

  it("explains why a Media Item with children cannot be deleted", () => {
    const access = openTestDatabase();
    const parent = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Referenced parent",
    });
    const child = access.catalog.createMediaItem({
      parentId: parent.id,
      kind: "season",
      title: "Referenced child",
      seasonNumber: 1,
    });

    expect(() => access.catalog.deleteMediaItem(parent.id)).toThrow(
      "Media Item deletion is unavailable: 1 child Media Item",
    );
    expect(access.catalog.listMediaItems({ ids: [parent.id, child.id] }))
      .toHaveLength(2);
    access.close();
  });

  it("allows ordinary metadata changes to an unreferenced parent without acknowledgement", () => {
    const access = openTestDatabase();
    const parent = access.catalog.createMediaItem({ kind: "tv_show", title: "Example Show" });
    access.catalog.createMediaItem({ kind: "season", title: "Season One", parentId: parent.id,
      seasonNumber: 1 });
    expect(access.catalog.updateMediaItem(parent.id, { title: "Corrected Show" }, {
      requirePreviewIfAffected: true,
    }).title).toBe("Corrected Show");
    access.close();
  });

  it("preserves active Disc Selection references when deleting a Media Item", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "active-media-item-reference",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Active Reference.iso",
      fingerprint: "active-media-item-reference",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Referenced movie",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });

    expect(() => access.catalog.updateMediaItem(item.id, { title: "Revised movie" }, {
      expectedUpdatedAt: item.updatedAt,
      expectedReferencedArchiveCount: 0,
      expectedChildCount: 0,
      requirePreviewIfAffected: true,
    })).toThrow("Media Item changed; preview again before saving");
    expect(() => access.catalog.updateMediaItem(item.id, { title: "Revised movie" }, {
      requirePreviewIfAffected: true,
    })).toThrow("Preview and acknowledge the current Media Item revision");
    const impact = access.catalog.inspectMediaItemImpact(item.id);
    access.catalog.deleteDiscSelection(selection.id);
    const replacement = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const replacementImpact = access.catalog.inspectMediaItemImpact(item.id);
    expect(replacementImpact.affectedArchiveCount).toBe(impact.affectedArchiveCount);
    expect(replacementImpact.revision).not.toBe(impact.revision);
    expect(() => access.catalog.updateMediaItem(item.id, { title: "Revised movie" }, {
      expectedUpdatedAt: item.updatedAt,
      expectedImpactRevision: impact.revision,
    })).toThrow("Media Item changed; preview again before saving");

    expect(() => access.catalog.deleteMediaItem(item.id)).toThrow(
      "Media Item deletion is unavailable: 1 Disc Selection reference",
    );
    expect(access.catalog.listMediaItems({ ids: [item.id] })).toHaveLength(1);
    expect(access.catalog.listDiscSelections({ ids: [replacement.id] }))
      .toHaveLength(1);
    expect(access.catalog.listMediaItemMaintenance({
      ids: [item.id],
      currentArchiveId: archive.id,
    })).toEqual([{
      mediaItemId: item.id,
      childCount: 0,
      discSelectionReferenceCount: 1,
      referencedArchiveCount: 1,
      otherArchiveCount: 0,
      deletionAvailability: {
        state: "unavailable",
        reason: "1 Disc Selection reference",
      },
    }]);
    access.close();
  });

  it("reports the other archives affected by a shared Media Item edit", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Shared movie",
    });
    const archives = ["first", "second"].map((suffix) => {
      const fingerprint = `shared-media-item-${suffix}`;
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      const archive = access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/Shared ${suffix}.iso`,
        fingerprint,
      });
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: item.id,
        sourceIdentity: { kind: "main_feature" },
      });
      return archive;
    });

    expect(access.catalog.listMediaItemMaintenance({
      ids: [item.id],
      currentArchiveId: archives[0]!.id,
    })[0]).toMatchObject({
      discSelectionReferenceCount: 2,
      referencedArchiveCount: 2,
      otherArchiveCount: 1,
      deletionAvailability: {
        state: "unavailable",
        reason: "2 Disc Selection references",
      },
    });
    access.close();
  });

  it("creates and edits an acyclic Media Item hierarchy with every catalog kind", () => {
    const access = openTestDatabase();
    const show = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "The Show",
    });
    const season = access.catalog.createMediaItem({
      parentId: show.id,
      kind: "season",
      title: "Season One",
      seasonNumber: 1,
    });
    const episode = access.catalog.createMediaItem({
      parentId: season.id,
      kind: "episode",
      title: "Pilot",
      episodeNumber: 1,
    });
    const movie = access.catalog.createMediaItem({
      kind: "movie",
      title: "The Movie",
    });
    const trailer = access.catalog.createMediaItem({
      parentId: movie.id,
      kind: "trailer",
      title: "Trailer",
    });
    const bonus = access.catalog.createMediaItem({
      parentId: movie.id,
      kind: "bonus_feature",
      title: "Behind the Scenes",
    });
    const other = access.catalog.createMediaItem({
      parentId: episode.id,
      kind: "other",
      title: "Local Recording",
      year: 1800,
      seasonNumber: 0,
      episodeNumber: 1,
    });
    expect(
      access.catalog.updateMediaItem(other.id, {
        parentId: undefined,
        kind: undefined,
        title: undefined,
        year: undefined,
        seasonNumber: undefined,
        episodeNumber: undefined,
      }),
    ).toMatchObject({
      id: other.id,
      parentId: episode.id,
      kind: "other",
      title: "Local Recording",
      year: 1800,
      seasonNumber: 0,
      episodeNumber: 1,
    });
    const nextSeason = access.catalog.createMediaItem({
      parentId: show.id,
      kind: "season",
      title: "Season Two",
      seasonNumber: 2,
    });
    expect(() =>
      access.catalog.updateMediaItem(episode.id, { parentId: show.id }),
    ).toThrow("An Episode requires an approved number and a numbered Season under a TV Show.");
    expect(
      access.catalog.updateMediaItem(episode.id, {
        parentId: nextSeason.id,
        title: "The Pilot",
        episodeNumber: 2,
      }),
    ).toMatchObject({
      id: episode.id,
      parentId: nextSeason.id,
      title: "The Pilot",
      episodeNumber: 2,
    });
    expect(() =>
      access.catalog.updateMediaItem(show.id, { parentId: episode.id }),
    ).toThrow(DomainInvariantError);
    expect(access.catalog.listMediaItems()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: show.id, kind: "tv_show" }),
        expect.objectContaining({ id: season.id, kind: "season" }),
        expect.objectContaining({ id: episode.id, kind: "episode" }),
        expect.objectContaining({ id: movie.id, kind: "movie" }),
        expect.objectContaining({ id: trailer.id, kind: "trailer" }),
        expect.objectContaining({ id: bonus.id, kind: "bonus_feature" }),
        expect.objectContaining({
          id: other.id,
          parentId: episode.id,
          kind: "other",
          year: 1800,
          seasonNumber: 0,
          episodeNumber: 1,
        }),
      ]),
    );
    access.close();
  });

  it("rejects unsupported Media Item kinds on create and update", () => {
    const access = openTestDatabase();

    for (const kind of invalidMediaItemKinds) {
      expect(() =>
        access.catalog.createMediaItem({
          kind: kind as never,
          title: "Unsupported item",
        }),
      ).toThrow(DomainInvariantError);
    }
    const item = access.catalog.createMediaItem({
      kind: "other",
      title: "Valid item",
    });
    for (const kind of invalidMediaItemKinds) {
      expect(() =>
        access.catalog.updateMediaItem(item.id, {
          kind: kind as never,
        }),
      ).toThrow(DomainInvariantError);
    }

    access.close();
  });

  it("rejects every invalid Media Item field on create and update", () => {
    const access = openTestDatabase();

    for (const [label, field, value] of invalidMediaItemFields) {
      expect(
        () =>
          access.catalog.createMediaItem({
            kind: "other",
            title: "Valid title",
            [field]: value,
          } as never),
        `create: ${label}`,
      ).toThrow(DomainInvariantError);
    }

    const item = access.catalog.createMediaItem({
      kind: "other",
      title: "Valid item",
    });
    for (const [label, field, value] of invalidMediaItemFields) {
      expect(
        () =>
          access.catalog.updateMediaItem(
            item.id,
            { [field]: value } as never,
          ),
        `update: ${label}`,
      ).toThrow(DomainInvariantError);
    }
    expect(access.catalog.listMediaItems({ ids: [item.id] })[0]).toMatchObject({
      title: "Valid item",
      year: null,
      seasonNumber: null,
      episodeNumber: null,
    });

    access.close();
  });

  it("rejects missing and malformed Media Item parents on create and update", () => {
    const access = openTestDatabase();
    const missingParentId = "missing-media-item" as MediaItemId;

    expect(() =>
      access.catalog.createMediaItem({
        parentId: missingParentId,
        kind: "other",
        title: "Missing parent",
      }),
    ).toThrow(RecordNotFoundError);
    expect(() =>
      access.catalog.createMediaItem({
        parentId: "" as MediaItemId,
        kind: "other",
        title: "Malformed parent",
      }),
    ).toThrow(DomainInvariantError);

    const item = access.catalog.createMediaItem({
      kind: "other",
      title: "Valid item",
    });
    expect(() =>
      access.catalog.updateMediaItem(item.id, { parentId: missingParentId }),
    ).toThrow(RecordNotFoundError);
    expect(() =>
      access.catalog.updateMediaItem(item.id, { parentId: item.id }),
    ).toThrow(DomainInvariantError);
    expect(access.catalog.listMediaItems({ ids: [item.id] })[0]).toMatchObject({
      parentId: null,
    });

    access.close();
  });

  it("allows more than the hierarchy depth limit as siblings", () => {
    const access = openTestDatabase();
    const parent = access.catalog.createMediaItem({
      kind: "movie",
      title: "Sibling parent",
    });
    const siblingCount = MAX_MEDIA_ITEM_HIERARCHY_DEPTH + 1;

    for (let sibling = 1; sibling <= siblingCount; sibling += 1) {
      access.catalog.createMediaItem({
        parentId: parent.id,
        kind: "bonus_feature",
        title: `Sibling ${sibling}`,
      });
    }

    expect(access.catalog.listMediaItems()).toHaveLength(siblingCount + 1);
    access.close();
  });

  it("bounds Media Item hierarchy depth at the catalog mutation boundary", () => {
    const access = openTestDatabase();
    let parent = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Hierarchy root",
    });
    for (let depth = 1; depth < MAX_MEDIA_ITEM_HIERARCHY_DEPTH; depth += 1) {
      parent = access.catalog.createMediaItem({
        parentId: parent.id,
        kind: "bonus_feature",
        title: `Hierarchy level ${depth}`,
      });
    }

    expect(() =>
      access.catalog.createMediaItem({
        parentId: parent.id,
        kind: "bonus_feature",
        title: `Hierarchy level ${MAX_MEDIA_ITEM_HIERARCHY_DEPTH}`,
      }),
    ).toThrow(DomainInvariantError);
    access.close();
  });

  it("rejects reparenting a maximum-depth Media Item subtree", () => {
    const access = openTestDatabase();
    const root = access.catalog.createMediaItem({
      kind: "other",
      title: "Hierarchy root",
    });
    let parent = root;
    for (let depth = 1; depth < MAX_MEDIA_ITEM_HIERARCHY_DEPTH; depth += 1) {
      parent = access.catalog.createMediaItem({
        parentId: parent.id,
        kind: "bonus_feature",
        title: `Hierarchy level ${depth}`,
      });
    }
    const newRoot = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "New hierarchy root",
    });

    expect(() =>
      access.catalog.updateMediaItem(root.id, { parentId: newRoot.id })
    ).toThrow("Media Item hierarchy exceeds the supported depth");
    expect(access.catalog.listMediaItems({ ids: [root.id] })[0]).toMatchObject({
      id: root.id,
      parentId: null,
    });
    access.close();
  });

  it("serializes Media Item hierarchy validation with concurrent reparenting", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const root = access.catalog.createMediaItem({
      kind: "other",
      title: "Concurrent hierarchy root",
    });
    let parent = root;
    for (
      let depth = 1;
      depth < MAX_MEDIA_ITEM_HIERARCHY_DEPTH - 1;
      depth += 1
    ) {
      parent = access.catalog.createMediaItem({
        parentId: parent.id,
        kind: "bonus_feature",
        title: `Concurrent hierarchy level ${depth}`,
      });
    }
    const newRoot = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Concurrent new root",
    });
    const concurrentSqlite = new DatabaseSync(databasePath);
    concurrentSqlite.exec("pragma busy_timeout = 5000");
    concurrentSqlite.exec("pragma foreign_keys = on");

    const results = await runBarrierWorkers(
      {
        databasePath,
        mode: "operation",
        operations: [{
          operation: "create-media-item",
          parentId: parent.id,
          title: "Concurrent over-depth item",
        }],
      },
      {
        beforeRelease() {
          concurrentSqlite.exec("begin immediate");
        },
        async afterRelease() {
          await new Promise((resolve) => setTimeout(resolve, 100));
          concurrentSqlite.prepare(`
            update media_items
            set parent_id = ?
            where id = ?
          `).run(newRoot.id, root.id);
          concurrentSqlite.exec("commit");
        },
      },
    );

    expect(results).toEqual([{ outcome: "rejected" }]);
    expect(access.catalog.listMediaItems()).toHaveLength(
      MAX_MEDIA_ITEM_HIERARCHY_DEPTH,
    );
    expect(access.catalog.listMediaItems({ ids: [root.id] })[0]).toMatchObject({ parentId: newRoot.id });
    concurrentSqlite.close();
    access.close();
  });

  it("maps main-feature, title, and bounded multi-episode selections to one Media Item each", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"d".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [
          {
            number: 1,
            durationSeconds: 2_400,
            chapters: 8,
            audioStreams: [],
            subtitles: [],
          },
          {
            number: 2,
            durationSeconds: 180,
            chapters: 2,
            audioStreams: [],
            subtitles: [],
          },
        ],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Episode Disc.iso",
      fingerprint: contentId,
    });
    const show = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Chapter Show",
    });
    const season = access.catalog.createMediaItem({
      parentId: show.id,
      kind: "season",
      title: "Season 1",
      seasonNumber: 1,
    });
    const firstEpisode = access.catalog.createMediaItem({
      parentId: season.id,
      kind: "episode",
      title: "Episode 1",
      episodeNumber: 1,
    });
    const secondEpisode = access.catalog.createMediaItem({
      parentId: season.id,
      kind: "episode",
      title: "Episode 2",
      episodeNumber: 2,
    });
    const trailer = access.catalog.createMediaItem({
      parentId: show.id,
      kind: "trailer",
      title: "Trailer",
    });
    const mainFeature = access.catalog.createMediaItem({
      kind: "movie",
      title: "Main Feature",
    });

    const selections = [
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: mainFeature.id,
        sourceIdentity: { kind: "main_feature" },
      }),
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: trailer.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
      }),
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: firstEpisode.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 1,
          chapterEnd: 4,
        },
      }),
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: secondEpisode.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 5,
          chapterEnd: 8,
        },
      }),
    ];

    expect(selections.map((selection) => selection.mediaItemId)).toEqual([
      mainFeature.id,
      trailer.id,
      firstEpisode.id,
      secondEpisode.id,
    ]);
    const sourceIdentities = selections.map(
      (selection) => selection.sourceIdentity,
    );
    expect(sourceIdentities).toEqual([
      { kind: "main_feature" },
      { kind: "dvd_title", titleNumber: 2 },
      {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 1,
        chapterEnd: 4,
      },
      {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 5,
        chapterEnd: 8,
      },
    ]);
    expect(() =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: firstEpisode.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 8,
          chapterEnd: 9,
        },
      }),
    ).toThrow(DomainInvariantError);
    expect(() =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: trailer.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 3 },
      }),
    ).toThrow(DomainInvariantError);
    access.close();

    const reopened = openTestDatabase(databasePath);
    const reopenedSourceIdentities = reopened.catalog
      .listDiscSelections({
        originalDiscArchiveId: archive.id,
      })
      .map((selection) => selection.sourceIdentity);
    expect(reopenedSourceIdentities).toHaveLength(sourceIdentities.length);
    expect(reopenedSourceIdentities).toEqual(
      expect.arrayContaining(sourceIdentities),
    );
    reopened.close();
  });

  it("reconciles discovered Optical Drives without changing missing drives' last-seen time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-26T18:00:00.000Z"));
    const access = openTestDatabase();
    const internalDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Internal drive",
      isEnabled: true,
      isPresent: true,
    });

    vi.setSystemTime(new Date("2026-07-26T18:05:00.000Z"));
    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr1",
          displayName: "USB drive",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: internalDrive.id,
        devicePath: "/dev/sr0",
        isEnabled: true,
        isPresent: false,
        lastSeenAt: new Date("2026-07-26T18:00:00.000Z"),
      }),
      expect.objectContaining({
        devicePath: "/dev/sr1",
        isEnabled: false,
        isPresent: true,
        lastSeenAt: new Date("2026-07-26T18:05:00.000Z"),
      }),
    ]);

    vi.setSystemTime(new Date("2026-07-26T18:10:00.000Z"));
    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          displayName: "Internal drive rediscovered",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: internalDrive.id,
        displayName: "Internal drive rediscovered",
        isEnabled: false,
        isPresent: true,
        lastSeenAt: new Date("2026-07-26T18:10:00.000Z"),
      }),
      expect.objectContaining({
        devicePath: "/dev/sr1",
        isPresent: false,
        lastSeenAt: new Date("2026-07-26T18:05:00.000Z"),
      }),
    ]);

    access.close();
  });

  it("defaults replacement hardware at an enabled device path to disabled", () => {
    const access = openTestDatabase();
    const original = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        displayName: "Original drive",
        vendor: "Pioneer",
        product: "DVD-RW",
        serialNumber: "ORIGINAL-001",
        isConfiguredDevice: true,
      },
    ])[0]!;

    const configuredReplacement = {
      devicePath: "/dev/sr0",
      displayName: "Replacement drive",
      vendor: "Pioneer",
      product: "DVD-RW",
      serialNumber: "REPLACEMENT-002",
      isConfiguredDevice: true,
    };
    expect(
      access.catalog.reconcileOpticalDrives([
        {
          ...configuredReplacement,
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        serialNumber: "REPLACEMENT-002",
        isEnabled: false,
        isPresent: true,
      }),
    ]);
    expect(
      access.catalog.reconcileOpticalDrives([configuredReplacement]),
    ).toEqual([
      expect.objectContaining({ id: original.id, isEnabled: false }),
    ]);

    access.close();
  });

  it.each<{
    caseName: string;
    existingEnabled?: boolean;
    existingSerial?: string;
    observedSerial: string;
    expectedEnabled: boolean;
  }>([
    {
      caseName: "preserves an independently enabled stable target",
      existingEnabled: true,
      existingSerial: "STABLE-002",
      observedSerial: "STABLE-002",
      expectedEnabled: true,
    },
    {
      caseName: "preserves an independently disabled stable target",
      existingEnabled: false,
      existingSerial: "STABLE-002",
      observedSerial: "STABLE-002",
      expectedEnabled: false,
    },
    {
      caseName: "leaves a new target disabled",
      observedSerial: "NEW-002",
      expectedEnabled: false,
    },
    {
      caseName: "disables an existing target whose identity changed",
      existingEnabled: true,
      existingSerial: "ORIGINAL-002",
      observedSerial: "REPLACEMENT-002",
      expectedEnabled: false,
    },
  ])("$caseName when a configured alias retargets", (testCase) => {
    const access = openTestDatabase();
    access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        serialNumber: "CONFIGURED-001",
        isConfiguredDevice: true,
      },
    ]);
    if (testCase.existingEnabled !== undefined) {
      access.catalog.upsertOpticalDrive({
        devicePath: "/dev/sr1",
        serialNumber: testCase.existingSerial,
        isEnabled: testCase.existingEnabled,
        isPresent: true,
      });
    }

    access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        serialNumber: "CONFIGURED-001",
        isConfiguredDevice: false,
      },
      {
        devicePath: "/dev/sr1",
        serialNumber: testCase.observedSerial,
        isConfiguredDevice: true,
      },
    ]);

    expect(
      access.catalog
        .listOpticalDrives()
        .find((drive) => drive.devicePath === "/dev/sr1"),
    ).toEqual(
      expect.objectContaining({
        isEnabled: testCase.expectedEnabled,
        serialNumber: testCase.observedSerial,
      }),
    );

    access.close();
  });

  it("keeps a pre-discovered disabled alias target disabled on later polls", () => {
    const access = openTestDatabase();
    access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        serialNumber: "CONFIGURED-001",
        isConfiguredDevice: true,
      },
      {
        devicePath: "/dev/sr1",
        serialNumber: "STABLE-002",
        isConfiguredDevice: false,
      },
    ]);
    const retargetedSnapshot = [
      {
        devicePath: "/dev/sr0",
        serialNumber: "CONFIGURED-001",
        isConfiguredDevice: false,
      },
      {
        devicePath: "/dev/sr1",
        serialNumber: "STABLE-002",
        isConfiguredDevice: true,
      },
    ];

    const enabledAfterEachPoll = [retargetedSnapshot, retargetedSnapshot].map(
      (snapshot) => {
        access.catalog.reconcileOpticalDrives(snapshot);
        return access.catalog
          .listOpticalDrives()
          .find((drive) => drive.devicePath === "/dev/sr1")?.isEnabled;
      },
    );

    expect(enabledAfterEachPoll).toEqual([false, false]);

    access.close();
  });

  it("disables uncertain same-path hardware after a disappearance", () => {
    const access = openTestDatabase();
    const original = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Original drive",
      vendor: "Pioneer",
      product: "DVD-RW",
      isEnabled: true,
      isPresent: true,
    });

    access.catalog.reconcileOpticalDrives([]);
    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          displayName: "Replacement drive",
          vendor: "Pioneer",
          product: "DVD-RW",
          serialNumber: "NEW-SERIAL",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        isEnabled: false,
        isPresent: true,
        serialNumber: "NEW-SERIAL",
      }),
    ]);

    access.close();
  });

  it("preserves authorization when a matching serial proves continuity", () => {
    const access = openTestDatabase();
    const original = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      serialNumber: "STABLE-SERIAL",
      isEnabled: true,
      isPresent: true,
    });

    access.catalog.reconcileOpticalDrives([]);
    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          serialNumber: "STABLE-SERIAL",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        isEnabled: true,
        isPresent: true,
      }),
    ]);

    access.close();
  });

  it("preserves logical identity and authorization across device-path renumbering", () => {
    const access = openTestDatabase();
    const original = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr2",
        serialNumber: "STABLE-RENUMBERED-SERIAL",
        isConfiguredDevice: true,
      },
    ])[0]!;

    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr1",
          serialNumber: "STABLE-RENUMBERED-SERIAL",
          isConfiguredDevice: true,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        devicePath: "/dev/sr1",
        isEnabled: true,
        isPresent: true,
      }),
    ]);

    access.close();
  });

  it("preserves a serial-proven drive when its new path has missing history", () => {
    const access = openTestDatabase();
    const original = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr2",
        serialNumber: "PHYSICAL-OPTICAL-DRIVE",
        isConfiguredDevice: true,
      },
      {
        devicePath: "/dev/sr1",
        serialNumber: "OLD-VIRTUAL-CDROM",
        isConfiguredDevice: false,
      },
    ]).find((drive) => drive.serialNumber === "PHYSICAL-OPTICAL-DRIVE")!;

    const reconciled = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr1",
        serialNumber: "PHYSICAL-OPTICAL-DRIVE",
        isConfiguredDevice: true,
      },
    ]);

    expect(reconciled).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: original.id,
        devicePath: "/dev/sr1",
        isEnabled: true,
        isPresent: true,
      }),
      expect.objectContaining({
        serialNumber: "OLD-VIRTUAL-CDROM",
        isEnabled: false,
        isPresent: false,
      }),
    ]));

    access.close();
  });

  it("separates replacement hardware from a serial-proven renumbered drive", () => {
    const access = openTestDatabase();
    const original = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        serialNumber: "MOVED-STABLE-DRIVE",
        isConfiguredDevice: true,
      },
    ])[0]!;

    const reconciled = access.catalog.reconcileOpticalDrives([
      {
        devicePath: "/dev/sr0",
        serialNumber: "REPLACEMENT-AT-OLD-PATH",
        isConfiguredDevice: false,
      },
      {
        devicePath: "/dev/sr1",
        serialNumber: "MOVED-STABLE-DRIVE",
        isConfiguredDevice: true,
      },
    ]);

    expect(reconciled).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: original.id,
        devicePath: "/dev/sr1",
        isEnabled: true,
        isPresent: true,
      }),
      expect.objectContaining({
        devicePath: "/dev/sr0",
        serialNumber: "REPLACEMENT-AT-OLD-PATH",
        isEnabled: false,
        isPresent: true,
      }),
    ]));

    access.close();
  });

  it("treats a matching serial as authoritative when model text changes", () => {
    const access = openTestDatabase();
    const original = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      vendor: "Pioneer",
      product: "DVD-RW",
      serialNumber: "STABLE-SERIAL",
      isEnabled: true,
      isPresent: true,
    });

    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          vendor: "HL-DT-ST",
          product: "DVDRAM",
          serialNumber: "STABLE-SERIAL",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        vendor: "HL-DT-ST",
        product: "DVDRAM",
        serialNumber: "STABLE-SERIAL",
        isEnabled: true,
      }),
    ]);

    access.close();
  });

  it("does not treat an empty serial as identity proof", () => {
    const access = openTestDatabase();
    const original = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      vendor: "Pioneer",
      product: "DVD-RW",
      serialNumber: "",
      isEnabled: true,
      isPresent: true,
    });

    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          vendor: "HL-DT-ST",
          product: "DVDRAM",
          serialNumber: "",
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        isEnabled: false,
      }),
    ]);

    access.close();
  });

  it.each([
    ["loses serial evidence", undefined],
    ["gains serial evidence", "NEW-SERIAL"],
  ])("disables a present same-model drive when it %s", (_case, nextSerial) => {
    const access = openTestDatabase();
    const original = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      vendor: "Pioneer",
      product: "DVD-RW",
      ...(nextSerial === undefined ? { serialNumber: "KNOWN-SERIAL" } : {}),
      isEnabled: true,
      isPresent: true,
    });

    expect(
      access.catalog.reconcileOpticalDrives([
        {
          devicePath: "/dev/sr0",
          vendor: "Pioneer",
          product: "DVD-RW",
          ...(nextSerial === undefined ? {} : { serialNumber: nextSerial }),
          isConfiguredDevice: false,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: original.id,
        isEnabled: false,
        serialNumber: nextSerial ?? null,
      }),
    ]);

    access.close();
  });

  it.each([
    ["gains", undefined, undefined, "Pioneer", "DVD-RW"],
    ["loses", "Pioneer", "DVD-RW", undefined, undefined],
  ])(
    "disables present same-path hardware when model identity evidence %s without serial proof",
    (_case, initialVendor, initialProduct, nextVendor, nextProduct) => {
      const access = openTestDatabase();
      const original = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/sr0",
        vendor: initialVendor,
        product: initialProduct,
        isEnabled: true,
        isPresent: true,
      });

      expect(
        access.catalog.reconcileOpticalDrives([
          {
            devicePath: "/dev/sr0",
            vendor: nextVendor,
            product: nextProduct,
            isConfiguredDevice: false,
          },
        ]),
      ).toEqual([
        expect.objectContaining({
          id: original.id,
          isEnabled: false,
          vendor: nextVendor ?? null,
          product: nextProduct ?? null,
        }),
      ]);

      access.close();
    },
  );

  it("does not apply a late configured-device default after an explicit disable", () => {
    const access = openTestDatabase();
    access.catalog.reconcileOpticalDrives([
      { devicePath: "/dev/sr0", isConfiguredDevice: false },
    ]);
    access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: false,
      isPresent: true,
    });

    expect(
      access.catalog.reconcileOpticalDrives([
        { devicePath: "/dev/sr0", isConfiguredDevice: true },
      ]),
    ).toEqual([
      expect.objectContaining({ devicePath: "/dev/sr0", isEnabled: false }),
    ]);

    access.close();
  });

  it("does not reinterpret a manually created disabled drive as pending configuration", () => {
    const access = openTestDatabase();
    access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });

    expect(
      access.catalog.reconcileOpticalDrives([
        { devicePath: "/dev/sr0", isConfiguredDevice: true },
      ]),
    ).toEqual([
      expect.objectContaining({ devicePath: "/dev/sr0", isEnabled: false }),
    ]);

    access.close();
  });

  it("enforces total filesystem-verification tuples after migration", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite.exec(`
      pragma foreign_keys = on;
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values ('verification-drive', '/dev/verification', 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'verification-disc', 'verification-drive', 'dvd',
        'verification-fingerprint', 'archived', 1, 1, 1
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values (
        'verification-archive', 'verification-disc', 'dvd', 'iso',
        '/media/originals/verification.iso', 'verification-fingerprint',
        1, 1, 1
      );
      insert into media_items (
        id, kind, title, created_at, updated_at
      ) values ('verification-item', 'movie', 'Verification', 1, 1);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) values (
        'verification-selection', 'verification-archive',
        'verification-item', 'dvd:main-feature', 'main_feature', 1, 1
      );
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, is_active, settings,
        created_at, updated_at
      ) values (
        'verification-profile', 'verification-profile',
        'Verification profile', 'dvd_video', 1, 1, '{}', 1, 1
      );
      insert into encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path,
        created_at, updated_at
      ) values (
        'verification-job', 'verification-selection', 'verification-profile',
        '/media/movies/verification.mkv', 1, 1
      );
    `);

    const validStatuses = [
      "accessible",
      "missing",
      "inaccessible",
      "error",
    ] as const;
    const partialTuples = [
      [null, "Verification message", 1],
      [null, null, 1],
      [null, "Verification message", null],
      ["accessible", null, null],
      ["accessible", "Verification message", null],
      ["accessible", null, 1],
    ] as const;
    const targets = [
      ["original_disc_archives", "verification-archive"],
      ["encode_jobs", "verification-job"],
    ] as const;

    try {
      for (const [table, id] of targets) {
        const update = sqlite.prepare(`
          update ${table}
          set verification_status = ?, verification_message = ?, verified_at = ?
          where id = ?
        `);

        expect(() => update.run(null, null, null, id)).not.toThrow();
        for (const status of validStatuses) {
          expect(() =>
            update.run(status, "Verification message", 1, id),
          ).not.toThrow();
        }
        for (const tuple of partialTuples) {
          expect(() => update.run(...tuple, id)).toThrow(
            /verification_check/,
          );
        }
      }
    } finally {
      sqlite.close();
    }
  });

  it("preserves a legacy disabled choice through migration and configured reconciliation", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    for (const migrationName of [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
    ]) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
      insert into __drizzle_migrations (hash, created_at, name) values
        ('legacy-core', 0, '20260722045326_core-catalog-and-queues'),
        ('legacy-profiles', 0, '20260726160810_encoding-profile-active-state');
      insert into optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) values ('legacy-drive', '/dev/sr0', 0, 1, 0, 0, 0);
    `);
    sqlite.close();

    const access = openTestDatabase(databasePath);
    expect(
      access.catalog.reconcileOpticalDrives([
        { devicePath: "/dev/sr0", isConfiguredDevice: true },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: "legacy-drive",
        devicePath: "/dev/sr0",
        isEnabled: false,
      }),
    ]);
    access.close();
  });

  it("queues current inspections on Auto Identification migration and waits for historical reinsertions", () => {
    const databasePath = createTestDatabasePath();
    const before = openTestDatabase(databasePath);
    const titles = [{ number: 1, durationSeconds: 5700, chapters: 2, audioStreams: [], subtitles: [] }];
    const inspect = (access: ReturnType<typeof openTestDatabase>, volumeLabel: string, devicePath: string) => {
      const drive = access.catalog.upsertOpticalDrive({ devicePath, isPresent: true, isEnabled: true });
      const fingerprint = createDvdMetadataFingerprint({ sizeBytes: 2048, volumeLabel, titles });
      const { inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id, mediaGeneration: volumeLabel,
        fingerprint, sizeBytes: 2048, volumeLabel,
        scanData: { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId: fingerprint, titles },
      });
      if (!inspection.discRecordId) throw new Error("Expected an associated Disc Record");
      return { drive, id: inspection.discRecordId };
    };
    const current = inspect(before, "PAPER_OBSERVATORY", "/dev/synthetic-current-migration");
    const historical = inspect(before, "PINE_LANTERN", "/dev/synthetic-historical-migration");
    before.discInspections.clearCurrent({ opticalDriveId: historical.drive.id });
    before.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite.exec(`
      DROP TABLE disc_identification_lookups;
      ALTER TABLE disc_records DROP COLUMN identification_automatic_evidence;
      DELETE FROM __drizzle_migrations WHERE name = '20261206000939_disc-identification-lookup';
    `);
    sqlite.close();

    const after = openTestDatabase(databasePath);
    try {
      expect(after.discIdentification.findLookup(current.id)).toMatchObject({ state: "pending", reason: "queued" });
      expect(after.discIdentification.findLookup(historical.id)).toBeNull();
      const reinserted = inspect(after, "PINE_LANTERN", "/dev/synthetic-reinserted-migration");
      expect(reinserted.id).toBe(historical.id);
      expect(after.discIdentification.findLookup(historical.id)).toMatchObject({ state: "pending", reason: "queued" });
    } finally {
      after.close();
    }
  });

  it("migrates a database that applied the preceding optical-drive migration", () => {
    const databasePath = createTestDatabasePath();
    const precedingSqlite = new DatabaseSync(databasePath);
    for (const migrationName of [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
    ]) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          precedingSqlite.exec(statement);
        }
      }
    }
    const precedingMigrationName =
      "20260802150655_optical-drive-configuration-default";
    precedingSqlite.exec(`ALTER TABLE \`optical_drives\` ADD \`configuration_default_applied\` integer DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE \`optical_drives\` ADD \`is_configured_target\` integer DEFAULT false NOT NULL;
CREATE TABLE __drizzle_migrations (
  id integer primary key,
  hash text not null,
  created_at numeric,
  name text,
  applied_at text
);
INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES
  ('legacy-core', 0, '20260722045326_core-catalog-and-queues'),
  ('legacy-profiles', 0, '20260726160810_encoding-profile-active-state'),
  ('legacy-optical-default', 0, '${precedingMigrationName}');`);
    precedingSqlite.exec(`
      insert into optical_drives (
        id, device_path, is_enabled, configuration_default_applied,
        is_configured_target, is_present, last_seen_at, created_at, updated_at
      ) values (
        'preceding-drive', '/dev/sr0', 0, 1, 1, 1, 0, 0, 0
      );
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'preceding-disc', 'preceding-drive', 'dvd', 'preceding-fingerprint',
        'archived', 100, 100, 100
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values (
        'preceding-archive', 'preceding-disc', 'dvd', 'iso',
        '/media/originals/preceding.iso', 'preceding-fingerprint', 200, 200, 200
      );
      insert into media_items (
        id, kind, title, created_at, updated_at
      ) values ('preceding-movie', 'movie', 'Preceding Movie', 300, 300);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) values (
        'preceding-selection', 'preceding-archive', 'preceding-movie',
        'dvd:main-feature', 'main_feature', 400, 456
      );
      insert into archive_jobs (
        id, detected_disc_id, original_disc_archive_id, status,
        progress_percent, started_at, completed_at, created_at, updated_at
      ) values (
        'preceding-archive-job', 'preceding-disc', 'preceding-archive',
        'completed', 100, 190, 200, 180, 200
      );
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'active-disc', 'preceding-drive', 'dvd', 'active-fingerprint',
        'approved', 500, 500, 500
      );
      insert into archive_jobs (
        id, detected_disc_id, status, progress_percent, claimed_by,
        claim_token, claimed_at, started_at, created_at, updated_at
      ) values (
        'active-archive-job', 'active-disc', 'running', 0, 'active-worker',
        'active-token', 500, 500, 500, 500
      );
    `);
    precedingSqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(
      migrated.catalog.reconcileOpticalDrives([
        { devicePath: "/dev/sr0", isConfiguredDevice: true },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: "preceding-drive",
        devicePath: "/dev/sr0",
        isEnabled: false,
      }),
    ]);
    expect(
      migrated.catalog.listOriginalDiscArchives({
        ids: ["preceding-archive" as OriginalDiscArchiveId],
      }),
    ).toEqual([
      expect.objectContaining({
        id: "preceding-archive",
        catalogReviewedAt: new Date(456),
      }),
    ]);
    expect(migrated.archiveJobs.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "preceding-archive-job",
        status: "completed",
        progressPhase: "finalizing",
        copyExtent: null,
      }),
      expect.objectContaining({
        id: "active-archive-job",
        status: "running",
        progressPhase: "preparing",
        copyExtent: null,
      }),
    ]));
    migrated.close();

    const sqlite = new DatabaseSync(databasePath);
    expect(
      sqlite
        .prepare("select name from pragma_table_info('optical_drives')")
        .all()
        .map(({ name }) => name),
    ).toEqual(
      expect.arrayContaining([
        "configuration_default_resolved",
        "is_configured_target",
      ]),
    );
    expect(
      sqlite
        .prepare("select name from pragma_table_info('optical_drives')")
        .all(),
    ).not.toContainEqual({ name: "configuration_default_applied" });
    expect(
      sqlite
        .prepare(
          "select name from pragma_table_info('original_disc_archives')",
        )
        .all(),
    ).toEqual(expect.arrayContaining([
      { name: "bad_sector_counts_by_title" },
      { name: "legacy_cutover_pending" },
      { name: "verification_message" },
      { name: "verification_status" },
      { name: "verified_at" },
    ]));
    expect(
      sqlite
        .prepare("select name from pragma_table_info('encode_jobs')")
        .all(),
    ).toEqual(expect.arrayContaining([
      { name: "partial_cleanup_lease_token" },
      { name: "publication_completion_pending" },
      { name: "publication_pending" },
      { name: "verification_message" },
      { name: "verification_status" },
      { name: "verified_at" },
    ]));
    expect(
      sqlite
        .prepare("select name from pragma_table_info('encode_jobs')")
        .all(),
    ).not.toContainEqual({ name: "corrected_publication_admitted" });
    expect(
      sqlite
        .prepare("select name from pragma_table_info('retained_encode_outputs')")
        .all(),
    ).toEqual(expect.arrayContaining([
      { name: "predecessor_encode_job_id" },
      { name: "replacement_encode_job_id" },
      { name: "retained_output_path" },
      { name: "filesystem_identity" },
      { name: "cleanup_eligible" },
      { name: "retained_at" },
    ]));
    expect(
      sqlite
        .prepare(
          "select name from pragma_table_info('corrected_encode_publication_authorities')",
        )
        .all(),
    ).toEqual(expect.arrayContaining([
      { name: "replacement_encode_job_id" },
      { name: "claim_token" },
      { name: "retained_output_path" },
      { name: "filesystem_identity" },
    ]));
    expect(
      sqlite
        .prepare("select name from pragma_table_info('archive_jobs')")
        .all(),
    ).toEqual(expect.arrayContaining([
      { name: "archive_request_id" },
      { name: "disc_inspection_id" },
      { name: "attempt_ordinal" },
      { name: "claim_token" },
      { name: "progress_phase" },
      { name: "failure_detail_version" },
      { name: "read_failure_category" },
      { name: "read_failure_classifier_version" },
      { name: "read_failure_lba" },
    ]));
    expect(
      sqlite
        .prepare(
          "select name from pragma_table_info('dvd_title_damage_assessments')",
        )
        .all(),
    ).toContainEqual({ name: "source_continuity" });
    expect(
      sqlite
        .prepare(
          "select name from __drizzle_migrations order by id desc limit 43",
        )
        .all(),
      ).toEqual([
        { name: "20261213215729_dvd-recovery-handoff" },
        { name: "20261208071229_saved-dvd-rescue-acceptance" },
        { name: "20261208050820_saved-dvd-rescue-review" },
        { name: "20261206141951_identification-release-context" },
        { name: "20261206134526_catalog-releases" },
        { name: "20261206121549_archive-review-rearchive" },
        { name: "20261206081826_encode-catalog-binding" },
        { name: "20261206081651_revive-tv-catalog-titles" },
        { name: "20261206074621_archive-playback-bindings" },
        { name: "20261206042255_artwork-language" },
        { name: "20261206021904_disc-artwork-preferences" },
        { name: "20261206003002_disc-intake-artwork" },
        { name: "20261206000939_disc-identification-lookup" },
        { name: "20261206000650_disc-catalog-persistence" },
        { name: "20261205224632_artwork-preview-cache" },
        { name: "20261205202335_disc-identification-candidate-signing" },
        { name: "20261205181438_disc-identification" },
        { name: "20261205160916_disc-records" },
        { name: "20261205154553_disc-inspection-evidence" },
        { name: "20261205145819_archive-job-copy-extent" },
        { name: "20261205055113_optical-drive-order" },
        { name: "20261205044845_optical-drive-empty-observation" },
        { name: "20261127002011_automatic-dvd-archiving" },
        { name: "20261029052209_worthless_gwen_stacy" },
        { name: "20261029042748_elite_gargoyle" },
        { name: "20261028235557_slippery_paladin" },
        { name: "20261028231111_encode-output-validations" },
        { name: "20261028221623_encode-claim-snapshots" },
        {
          name: "20261028200703_nervous_zuras",
        },
        {
          name: "20261028185457_great_magma",
        },
        {
          name: "20261028075636_flowery_grim_reaper",
        },
        {
          name: "20261028062114_huge_korath",
        },
        {
          name: "20261028031248_flowery_dorian_gray",
        },
        {
          name: "20261024192300_woozy_wasp",
        },
        {
          name: "20261024185350_archive-recovery-resume",
        },
        {
          name: "20261024175458_nappy_black_tom",
        },
        {
          name: "20261023141501_even_enchantress",
        },
        {
          name: "20261023134137_cynical_leopardon",
        },
        {
          name: "20261023075807_quick_mentor",
        },
        {
          name: "20261023052549_simple_harry_osborn",
        },
        {
          name: "20261023021122_fearless_morg",
        },
        {
          name: "20261023014315_faithful_triton",
        },
        {
          name: "20261023003003_ambiguous_gwen_stacy",
        },
      ]);
    expect(sqlite.prepare("select id, length(secret) as secretLength from disc_identification_signing_key").all())
      .toEqual([{ id: 1, secretLength: 64 }]);
    expect(
      sqlite
        .prepare(
          "select configuration_default_resolved as resolved from optical_drives where id = 'preceding-drive'",
        )
        .get(),
    ).toEqual({ resolved: 1 });
    sqlite.close();
  });

  it("migrates active-source uniqueness without rewriting selection or job provenance", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const overlapMigration =
      "20260814152555_allow-intentional-exact-overlaps";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < overlapMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-overlap-${migrationName}`, migrationName);
    }
    const contentId = `sha256:${"7".repeat(64)}`;
    const scanData = JSON.stringify({
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 8,
        audioStreams: [],
        subtitles: [],
      }],
    });
    sqlite.prepare(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values ('pre-overlap-drive', '/dev/pre-overlap', 1, 1, 1, 1)
    `).run();
    sqlite.prepare(`
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, scan_data,
        detected_at, created_at, updated_at
      ) values (
        'pre-overlap-disc', 'pre-overlap-drive', 'dvd', ?, 'archived', ?,
        1, 1, 1
      )
    `).run(contentId, scanData);
    sqlite.prepare(`
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, catalog_reviewed_at,
        catalog_review_outcome, created_at, updated_at
      ) values (
        'pre-overlap-archive', 'pre-overlap-disc', 'dvd', 'iso',
        '/media/originals/Pre-overlap.iso', ?, 1, 2,
        'reviewed_with_selections', 1, 2
      )
    `).run(contentId);
    sqlite.exec(`
      insert into media_items (
        id, kind, title, created_at, updated_at
      ) values
        ('pre-overlap-original-item', 'movie', 'Original identity', 1, 1),
        ('pre-overlap-new-item', 'movie', 'Intentional overlap', 1, 1);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        title_number, created_at, updated_at
      ) values (
        'pre-overlap-selection', 'pre-overlap-archive',
        'pre-overlap-original-item', 'dvd:title:1', 'dvd_title', 1, 1, 1
      );
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, is_active, settings,
        created_at, updated_at
      ) values (
        'pre-overlap-profile', 'pre-overlap-profile', 'Pre-overlap profile',
        'dvd_video', 1, 1, '{}', 1, 1
      );
      insert into encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path, status,
        progress_percent, completed_at, created_at, updated_at
      ) values (
        'pre-overlap-job', 'pre-overlap-selection', 'pre-overlap-profile',
        '/media/movies/Pre-overlap.mkv', 'completed', 100, 2, 1, 2
      );
    `);
    expect(
      sqlite.prepare(`
        select name from pragma_index_list('disc_selections')
        where name = 'disc_selections_archive_active_source_unique'
      `).get(),
    ).toEqual({ name: "disc_selections_archive_active_source_unique" });
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    const overlap = migrated.catalog.createDiscSelection({
      originalDiscArchiveId:
        "pre-overlap-archive" as OriginalDiscArchiveId,
      mediaItemId: "pre-overlap-new-item" as MediaItemId,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(overlap.id).not.toBe("pre-overlap-selection");
    expect(migrated.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: "pre-overlap-job",
        discSelectionId: "pre-overlap-selection",
        status: "completed",
      }),
    ]);
    const migratedArchive = migrated.catalog.listOriginalDiscArchives({
      ids: ["pre-overlap-archive" as OriginalDiscArchiveId],
    })[0]!;
    expect(migrated.catalog.completeCatalogReview(
      migratedArchive.id,
      migratedArchive.updatedAt,
      "reviewed_with_selections",
    )).toMatchObject({ catalogReviewOutcome: "reviewed_with_selections" });
    migrated.close();

    const verified = new DatabaseSync(databasePath);
    expect(
      verified.prepare(`
        select name from pragma_index_list('disc_selections')
        where name = 'disc_selections_archive_active_source_unique'
      `).get(),
    ).toBeUndefined();
    expect(
      verified.prepare(`
        select name, "unique" as is_unique
        from pragma_index_list('disc_selections')
        where name = 'disc_selections_archive_active_source_idx'
      `).get(),
    ).toEqual({
      name: "disc_selections_archive_active_source_idx",
      is_unique: 0,
    });
    expect(verified.prepare("pragma foreign_key_check").all()).toEqual([]);
    verified.close();
  });

  it("migrates existing Catalog Review state without inferring Archive only", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const migrationsRoot = new URL("../drizzle/", import.meta.url);
    const archiveOnlyMigration =
      "20260812160800_explicit-archive-only-review";
    const predecessorNames = readdirSync(migrationsRoot)
      .filter((name) => /^\d/.test(name) && name < archiveOnlyMigration)
      .sort();
    for (const migrationName of predecessorNames) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of predecessorNames) {
      recordMigration.run(`pre-archive-only-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values ('review-migration-drive', '/dev/review-migration', 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values
        ('pending-review-disc', 'review-migration-drive', 'dvd',
          'pending-review-fingerprint', 'archived', 1, 1, 1),
        ('completed-review-disc', 'review-migration-drive', 'dvd',
          'completed-review-fingerprint', 'archived', 2, 2, 2);
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, catalog_reviewed_at, created_at, updated_at
      ) values
        ('pending-review-archive', 'pending-review-disc', 'dvd', 'iso',
          '/media/originals/Pending Review.iso', 'pending-review-fingerprint',
          1, null, 1, 1),
        ('completed-review-archive', 'completed-review-disc', 'dvd', 'iso',
          '/media/originals/Completed Review.iso',
          'completed-review-fingerprint', 2, 3, 2, 3);
    `);
    sqlite.close();

    const access = openTestDatabase(databasePath);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        id: "pending-review-archive",
        catalogReviewedAt: null,
        catalogReviewOutcome: "needs_review",
      }),
      expect.objectContaining({
        id: "completed-review-archive",
        catalogReviewedAt: new Date(3),
        catalogReviewOutcome: "reviewed_with_selections",
      }),
    ]);
    expect(access.catalog.listOriginalDiscArchives()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ catalogReviewOutcome: "archive_only" }),
      ]),
    );
    access.close();

    const migratedSqlite = new DatabaseSync(databasePath);
    expect(() =>
      migratedSqlite.prepare(`
        update original_disc_archives
        set catalog_review_outcome = 'archive_only'
        where id = 'pending-review-archive'
      `).run()
    ).toThrow(/original_disc_archives_catalog_review_outcome_check/);
    migratedSqlite.close();
  });

  it("migrates existing Encode Job outcomes before accepting cancellation states", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const precedingMigrations = [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
      "20260802150655_optical-drive-configuration-default",
      "20260802190921_optical-drive-configuration-default-resolved",
      "20260803050348_pretty_living_mummy",
      "20260803175923_gorgeous_wendell_rand",
      "20260803213207_catalog-review-upgrade-guard",
      "20260804011718_catalog-item-other-kind",
      "20260804051834_legacy-cutover-fence",
      "20260804143147_durable-legacy-cutover-staging",
      "20260804182121_dizzy_wither",
      "20260804184603_tense_zzzax",
      "20260805005453_outstanding_texas_twister",
      "20260805015911_heavy_franklin_richards",
      "20260805022523_far_archangel",
      "20260805142313_glamorous_rage",
      "20260805163203_unique_gideon",
      "20260806204012_burly_johnny_storm",
      "20260807000001_explicit-filesystem-verification",
      "20260811051606_blue_oracle",
      "20260811214753_archive-job-progress-phase",
      "20260812011518_optical_drive_present_path_identity",
    ];
    for (const migrationName of precedingMigrations) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of precedingMigrations) {
      recordMigration.run(`pre-cancel-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) values ('pre-cancel-drive', '/dev/pre-cancel', 1, 1, 1, 1);
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'pre-cancel-disc', 'pre-cancel-drive', 'dvd', 'pre-cancel-disc',
        'archived', 1, 1, 1
      );
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, catalog_reviewed_at, created_at, updated_at
      ) values (
        'pre-cancel-archive', 'pre-cancel-disc', 'dvd', 'iso',
        '/media/originals/pre-cancel.iso', 'pre-cancel-disc', 1, 1, 1, 1
      );
      insert into media_items (
        id, kind, title, created_at, updated_at
      ) values ('pre-cancel-movie', 'movie', 'Pre-cancel Movie', 1, 1);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) values (
        'pre-cancel-selection', 'pre-cancel-archive', 'pre-cancel-movie',
        'dvd:main-feature', 'main_feature', 1, 1
      );
      insert into archive_jobs (
        id, detected_disc_id, original_disc_archive_id, status,
        progress_phase, progress_percent, created_at, updated_at
      ) values (
        'pre-cancel-archive-job', 'pre-cancel-disc', 'pre-cancel-archive',
        'completed', 'finalizing', 100, 1, 1
      );
    `);
    const insertProfile = sqlite.prepare(`
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, is_active, settings,
        created_at, updated_at
      ) values (?, ?, ?, 'dvd_video', 1, 1, '{}', 1, 1)
    `);
    const insertJob = sqlite.prepare(`
      insert into encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path,
        reserves_output_path, status, progress_percent, created_at, updated_at
      ) values (?, 'pre-cancel-selection', ?, ?, ?, ?, ?, 1, 1)
    `);
    for (const [index, status] of [
      "queued",
      "running",
      "completed",
      "failed",
    ].entries()) {
      const profileId = `pre-cancel-profile-${status}`;
      insertProfile.run(profileId, profileId, `Pre-cancel ${status}`);
      insertJob.run(
        `pre-cancel-job-${status}`,
        profileId,
        `/media/movies/pre-cancel-${status}.mkv`,
        status === "failed" ? 0 : 1,
        status,
        status === "completed" ? 100 : index,
      );
    }
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(
      migrated.encodeJobs.list().map((job) => ({
        id: job.id,
        status: job.status,
      })),
    ).toEqual(expect.arrayContaining([
      { id: "pre-cancel-job-queued", status: "queued" },
      { id: "pre-cancel-job-running", status: "running" },
      { id: "pre-cancel-job-completed", status: "completed" },
      { id: "pre-cancel-job-failed", status: "failed" },
    ]));
    expect(
      migrated.encodeJobs.requestCancellation(
        "pre-cancel-job-queued" as EncodeJobId,
      ),
    ).toMatchObject({ status: "cancelled" });
    migrated.close();

    const migratedSqlite = new DatabaseSync(databasePath);
    expect(() =>
      migratedSqlite.prepare(`
        update encode_jobs set status = 'cancellation_requested'
        where id = ?
      `).run("pre-cancel-job-running")
    ).not.toThrow();
    expect(() =>
      migratedSqlite.prepare(`
        update encode_jobs set status = 'unsupported' where id = ?
      `).run("pre-cancel-job-queued")
    ).toThrow(/encode_jobs_status_check/);
    expect(() =>
      migratedSqlite.prepare(`
        update archive_jobs set status = 'cancelled' where id = ?
      `).run("pre-cancel-archive-job")
    ).toThrow(/archive_jobs_status_check/);
    migratedSqlite.close();
  });

  it("backfills tentative completion authority from the immediate predecessor", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const precedingMigrations = [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
      "20260802150655_optical-drive-configuration-default",
      "20260802190921_optical-drive-configuration-default-resolved",
      "20260803050348_pretty_living_mummy",
      "20260803175923_gorgeous_wendell_rand",
      "20260803213207_catalog-review-upgrade-guard",
      "20260804011718_catalog-item-other-kind",
      "20260804051834_legacy-cutover-fence",
      "20260804143147_durable-legacy-cutover-staging",
      "20260804182121_dizzy_wither",
      "20260804184603_tense_zzzax",
      "20260805005453_outstanding_texas_twister",
      "20260805015911_heavy_franklin_richards",
      "20260805022523_far_archangel",
      "20260805142313_glamorous_rage",
      "20260805163203_unique_gideon",
    ];
    for (const migrationName of precedingMigrations) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      CREATE TABLE __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      INSERT INTO __drizzle_migrations (hash, created_at, name)
      VALUES (?, 0, ?)
    `);
    for (const migrationName of precedingMigrations) {
      recordMigration.run(`predecessor-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      INSERT INTO optical_drives (
        id, device_path, is_present, last_seen_at, created_at, updated_at
      ) VALUES ('predecessor-drive', '/dev/predecessor', 1, 1, 1, 1);
      INSERT INTO detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) VALUES (
        'predecessor-disc', 'predecessor-drive', 'dvd',
        'predecessor-fingerprint', 'archived', 1, 1, 1
      );
      INSERT INTO original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, catalog_reviewed_at, created_at, updated_at
      ) VALUES (
        'predecessor-archive', 'predecessor-disc', 'dvd', 'iso',
        '/media/originals/predecessor.iso', 'predecessor-fingerprint',
        1, 1, 1, 1
      );
      INSERT INTO media_items (
        id, kind, title, created_at, updated_at
      ) VALUES ('predecessor-movie', 'movie', 'Predecessor', 1, 1);
      INSERT INTO disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) VALUES (
        'predecessor-selection', 'predecessor-archive', 'predecessor-movie',
        'dvd:main-feature', 'main_feature', 1, 1
      );
      INSERT INTO encoding_profiles (
        id, key, display_name, media_domain, version, is_active, settings,
        created_at, updated_at
      ) VALUES (
        'predecessor-profile', 'predecessor-profile', 'Predecessor profile',
        'dvd_video', 1, 1, '{}', 1, 1
      );
      INSERT INTO encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path, status,
        partial_cleanup_output_path, partial_cleanup_claim_token,
        partial_cleanup_lease_token, publication_pending, claimed_by,
        claim_token, claimed_at, started_at, completed_at, created_at,
        updated_at
      ) VALUES (
        'predecessor-job', 'predecessor-selection', 'predecessor-profile',
        '/media/movies/predecessor.mkv', 'completed',
        '/media/movies/predecessor.mkv', 'predecessor-claim',
        'predecessor-mutation', 1, 'predecessor-worker',
        'predecessor-claim', 1, 1, 2, 1, 2
      );
    `);
    sqlite.close();

    const migrated = openTestDatabase(databasePath);
    expect(migrated.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: "predecessor-job",
        publicationCompletionPending: true,
        publicationPending: true,
        status: "completed",
      }),
    ]);
    const cleanup = migrated.encodeJobs.listPendingPartialCleanups()[0];
    if (!cleanup) {
      throw new Error("Expected predecessor publication provenance");
    }
    migrated.encodeJobs.completePartialCleanup(cleanup);
    expect(migrated.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: "predecessor-job",
        partialCleanupClaimToken: null,
        publicationCompletionPending: false,
        publicationPending: false,
        status: "failed",
      }),
    ]);
    migrated.close();
  });

  it("fails closed when upgrading caller-era unsafe Disc Selections", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const precedingMigrations = [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
      "20260802150655_optical-drive-configuration-default",
      "20260802190921_optical-drive-configuration-default-resolved",
      "20260803050348_pretty_living_mummy",
    ];
    for (const migrationName of precedingMigrations) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of precedingMigrations) {
      recordMigration.run(`legacy-${migrationName}`, migrationName);
    }
    const contentId = `sha256:${"a".repeat(64)}`;
    sqlite.prepare(`
      insert into optical_drives (
        id, device_path, is_enabled, is_present, last_seen_at, created_at,
        updated_at
      ) values (?, ?, 1, 1, 0, 0, 0)
    `).run("legacy-drive", "/dev/sr0");
    const insertDetectedDisc = sqlite.prepare(`
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, scan_data,
        detected_at, created_at, updated_at
      ) values (?, ?, 'dvd', ?, 'archived', ?, 0, 0, 0)
    `);
    const titleMapFor = (fingerprint: string) => JSON.stringify({
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 1_800,
        chapters: 4,
        audioStreams: [],
        subtitles: [],
      }],
    });
    insertDetectedDisc.run(
      "duplicate-disc",
      "legacy-drive",
      contentId,
      titleMapFor(contentId),
    );
    const noncanonicalContentId = `sha256:${"b".repeat(64)}`;
    insertDetectedDisc.run(
      "noncanonical-disc",
      "legacy-drive",
      noncanonicalContentId,
      titleMapFor(noncanonicalContentId),
    );
    const scanInvalidContentId = `sha256:${"c".repeat(64)}`;
    insertDetectedDisc.run(
      "scan-invalid-disc",
      "legacy-drive",
      scanInvalidContentId,
      titleMapFor(scanInvalidContentId),
    );
    sqlite.exec(`
      insert into detected_discs (
        id, optical_drive_id, disc_kind, fingerprint, status, detected_at,
        created_at, updated_at
      ) values (
        'safe-disc', 'legacy-drive', 'dvd', 'safe-legacy', 'archived', 0, 0, 0
      );
    `);
    sqlite.exec(`
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values
        ('duplicate-archive', 'duplicate-disc', 'dvd', 'iso',
          '/media/originals/Duplicate Legacy.iso', '${contentId}', 0, 0, 0),
        ('noncanonical-archive', 'noncanonical-disc', 'dvd', 'iso',
          '/media/originals/Noncanonical Legacy.iso', '${noncanonicalContentId}', 0, 0, 0),
        ('scan-invalid-archive', 'scan-invalid-disc', 'dvd', 'iso',
          '/media/originals/Scan Invalid Legacy.iso', '${scanInvalidContentId}', 0, 0, 0);
      insert into media_items (id, kind, title, created_at, updated_at) values
        ('legacy-episode-1', 'episode', 'Legacy Episode One', 0, 0),
        ('legacy-episode-1-copy', 'episode', 'Legacy Episode One Copy', 0, 0),
        ('legacy-main', 'movie', 'Legacy Main Feature', 0, 0),
        ('legacy-main-alias', 'movie', 'Legacy Main Feature Alias', 0, 0),
        ('legacy-noncanonical', 'bonus_feature', 'Noncanonical', 0, 0),
        ('legacy-missing-title', 'bonus_feature', 'Missing Title', 0, 0),
        ('safe-main-item', 'movie', 'Safe Main Feature', 0, 0);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        title_number, chapter_start, chapter_end, created_at, updated_at
      ) values
        ('duplicate-a', 'duplicate-archive', 'legacy-episode-1',
          'dvd:title:1', 'dvd_title', 1, null, null, 0, 100),
        ('duplicate-b', 'duplicate-archive', 'legacy-episode-1-copy',
          'caller:title-one-copy', 'dvd_title', 1, null, null, 0, 200),
        ('duplicate-main-a', 'duplicate-archive', 'legacy-main',
          'dvd:main-feature', 'main_feature', null, null, null, 0, 210),
        ('duplicate-main-b', 'duplicate-archive', 'legacy-main-alias',
          'caller:main', 'main_feature', null, null, null, 0, 220),
        ('noncanonical', 'noncanonical-archive', 'legacy-noncanonical',
          'caller:title-one', 'dvd_title', 1, null, null, 0, 250),
        ('missing-title', 'scan-invalid-archive', 'legacy-missing-title',
          'dvd:title:999', 'dvd_title', 999, null, null, 0, 300);
      insert into original_disc_archives (
        id, detected_disc_id, disc_kind, archive_format, archive_path,
        fingerprint, archived_at, created_at, updated_at
      ) values
        ('safe-archive', 'safe-disc', 'dvd', 'iso',
          '/media/originals/Safe Legacy.iso', 'safe-legacy', 0, 0, 0);
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        created_at, updated_at
      ) values
        ('safe-main', 'safe-archive', 'safe-main-item',
          'dvd:main-feature', 'main_feature', 0, 400);
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, settings,
        created_at, updated_at
      ) values
        ('legacy-profile', 'legacy', 'Legacy DVD', 'dvd_video', 1, '{"preset":"Fast 480p30"}', 0, 0);
      insert into encode_jobs (
        id, disc_selection_id, encoding_profile_id, output_path, status,
        progress_percent, claimed_by, claim_token, claimed_at, started_at,
        completed_at, error_message, created_at, updated_at
      ) values
        ('unsafe-job', 'missing-title', 'legacy-profile',
          '/media/movies/Unsafe Legacy.mkv', 'queued', 0, null, null, null,
          null, null, null, 0, 0),
        ('completed-history', 'noncanonical', 'legacy-profile',
          '/media/movies/Completed Legacy.mkv', 'completed', 100,
          'legacy-worker', 'legacy-claim', 100, 100, 200, null, 0, 200),
        ('failed-history', 'duplicate-b', 'legacy-profile',
          '/media/movies/Failed Legacy.mkv', 'failed', 41,
          'legacy-worker', 'failed-claim', 300, 300, null,
          'legacy transcode failed', 0, 400),
        ('completed-main-history', 'duplicate-main-a', 'legacy-profile',
          '/media/movies/Completed Main Legacy.mkv', 'completed', 100,
          'legacy-worker', 'completed-main-claim', 500, 500, 600, null, 0, 600),
        ('failed-main-alias-history', 'duplicate-main-b', 'legacy-profile',
          '/media/movies/Failed Main Alias Legacy.mkv', 'failed', 59,
          'legacy-worker', 'failed-main-alias-claim', 700, 700, null,
          'legacy main alias transcode failed', 0, 800);
    `);
    sqlite.close();

    const access = openTestDatabase(databasePath);
    for (const archiveId of [
      "duplicate-archive",
      "noncanonical-archive",
      "scan-invalid-archive",
    ]) {
      expect(
        access.catalog.listOriginalDiscArchives({
          ids: [archiveId as OriginalDiscArchiveId],
        })[0],
      ).toMatchObject({ catalogReviewedAt: null });
    }
    expect(
      access.catalog.listOriginalDiscArchives({
        ids: ["safe-archive" as OriginalDiscArchiveId],
      })[0],
    ).toMatchObject({ catalogReviewedAt: new Date(400) });
    expect(() =>
      completeCatalogReview(
        access,
        "duplicate-archive" as OriginalDiscArchiveId,
      )
    ).toThrow(/canonical Disc Selection source keys/);
    expect(() =>
      completeCatalogReview(
        access,
        "noncanonical-archive" as OriginalDiscArchiveId,
      )
    ).toThrow(/canonical Disc Selection source keys/);
    expect(() =>
      completeCatalogReview(
        access,
        "scan-invalid-archive" as OriginalDiscArchiveId,
      )
    ).toThrow(/DVD title 999 is not present/);
    expect(() =>
      access.encodeJobs.enqueue({
        discSelectionId: "missing-title" as DiscSelectionId,
        encodingProfileId: "legacy-profile" as EncodingProfileId,
        outputPath: "/media/movies/Still Unsafe.mkv",
      })
    ).toThrow(DomainInvariantError);
    expect(access.encodeJobs.claimNext("upgrade-worker")).toBeNull();
    expect(access.encodeJobs.list(["failed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "unsafe-job",
          errorMessage: expect.stringContaining("catalog review"),
        }),
        expect.objectContaining({
          id: "failed-history",
          progressPercent: 41,
          errorMessage: "legacy transcode failed",
        }),
        expect.objectContaining({
          id: "failed-main-alias-history",
          progressPercent: 59,
          errorMessage: "legacy main alias transcode failed",
        }),
      ]),
    );
    expect(access.encodeJobs.list(["completed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "completed-history",
          progressPercent: 100,
          completedAt: new Date(200),
          errorMessage: null,
        }),
        expect.objectContaining({
          id: "completed-main-history",
          progressPercent: 100,
          completedAt: new Date(600),
          errorMessage: null,
        }),
      ]),
    );
    expect(() =>
      access.encodeJobs.requeue("unsafe-job" as EncodeJobId)
    ).toThrow(InvalidStatusTransitionError);
    expect(access.encodeJobs.claimNext("requeued-upgrade-worker")).toBeNull();

    const repairedDuplicate = access.catalog.repairDiscSelection(
      "duplicate-b" as DiscSelectionId,
      {
        originalDiscArchiveId: "duplicate-archive" as OriginalDiscArchiveId,
        mediaItemId: "legacy-episode-1-copy" as MediaItemId,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 1,
          chapterEnd: 1,
        },
      },
    );
    expect(repairedDuplicate).toMatchObject({
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 1,
        chapterEnd: 1,
      },
    });
    expect(repairedDuplicate.id).not.toBe("duplicate-b");
    expect(access.catalog.listDiscSelections({
      ids: ["duplicate-b" as DiscSelectionId],
    })).toEqual([
      expect.objectContaining({
        id: "duplicate-b",
        sourceIdentity: {
          kind: "dvd_title",
          titleNumber: 1,
        },
      }),
    ]);
    expect(access.encodeJobs.list(["failed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "failed-history",
          discSelectionId: "duplicate-b",
          progressPercent: 41,
          errorMessage: "legacy transcode failed",
        }),
      ]),
    );
    expect(
      access.catalog.deleteDiscSelection(
        "duplicate-main-b" as DiscSelectionId,
      ),
    ).toMatchObject({
      id: "duplicate-main-b",
      deletedEncodeJobs: 0,
      deletionComplete: true,
    });
    expect(access.catalog.listDiscSelections({
      ids: ["duplicate-main-b" as DiscSelectionId],
    })).toEqual([
      expect.objectContaining({
        id: "duplicate-main-b",
        sourceIdentity: { kind: "main_feature" },
      }),
    ]);
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: "duplicate-archive" as OriginalDiscArchiveId,
    })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "duplicate-main-a" }),
      ]),
    );
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId: "duplicate-archive" as OriginalDiscArchiveId,
    })).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "duplicate-main-b" }),
      ]),
    );
    expect(access.encodeJobs.list(["failed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "failed-main-alias-history",
          discSelectionId: "duplicate-main-b",
          progressPercent: 59,
          errorMessage: "legacy main alias transcode failed",
        }),
      ]),
    );
    expect(access.encodeJobs.list(["completed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "completed-main-history",
          discSelectionId: "duplicate-main-a",
          completedAt: new Date(600),
        }),
      ]),
    );

    const repairedNoncanonical = access.catalog.repairDiscSelection(
      "noncanonical" as DiscSelectionId,
      {
        originalDiscArchiveId:
          "noncanonical-archive" as OriginalDiscArchiveId,
        mediaItemId: "legacy-noncanonical" as MediaItemId,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    expect(repairedNoncanonical).toMatchObject({
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(repairedNoncanonical.id).not.toBe("noncanonical");
    expect(access.catalog.listDiscSelections({
      ids: ["noncanonical" as DiscSelectionId],
    })).toEqual([
      expect.objectContaining({
        id: "noncanonical",
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      }),
    ]);
    expect(access.encodeJobs.list(["completed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "completed-history",
          discSelectionId: "noncanonical",
          progressPercent: 100,
          completedAt: new Date(200),
          errorMessage: null,
        }),
      ]),
    );

    const repairedMissingTitle = access.catalog.repairDiscSelection(
      "missing-title" as DiscSelectionId,
      {
        originalDiscArchiveId:
          "scan-invalid-archive" as OriginalDiscArchiveId,
        mediaItemId: "legacy-missing-title" as MediaItemId,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      },
    );
    expect(repairedMissingTitle).toMatchObject({
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(repairedMissingTitle.id).not.toBe("missing-title");
    expect(access.catalog.listDiscSelections({
      originalDiscArchiveId:
        "scan-invalid-archive" as OriginalDiscArchiveId,
    })).toEqual([
      expect.objectContaining({
        id: repairedMissingTitle.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      }),
    ]);
    expect(access.catalog.listDiscSelections({
      ids: ["missing-title" as DiscSelectionId],
    })).toEqual([
      expect.objectContaining({
        id: "missing-title",
        sourceIdentity: { kind: "dvd_title", titleNumber: 999 },
      }),
    ]);
    expect(access.encodeJobs.list(["failed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "unsafe-job",
          discSelectionId: "missing-title",
          errorMessage: expect.stringContaining("catalog review"),
        }),
      ]),
    );

    for (const archiveId of [
      "duplicate-archive",
      "noncanonical-archive",
      "scan-invalid-archive",
    ]) {
      expect(
        completeCatalogReview(
          access,
          archiveId as OriginalDiscArchiveId,
        ),
      ).toMatchObject({ catalogReviewedAt: expect.any(Date) });
    }
    access.encodingProfiles.setActive({
      id: "legacy-profile" as EncodingProfileId,
      mediaDomain: "dvd_video",
      isActive: true,
    });
    const repairedJob = access.encodeJobs.enqueue({
      discSelectionId: repairedMissingTitle.id,
      encodingProfileId: "legacy-profile" as EncodingProfileId,
      outputPath: "/media/movies/Unsafe Legacy.mkv",
    });
    expect(repairedJob).toMatchObject({
      discSelectionId: repairedMissingTitle.id,
      status: "queued",
    });
    expect(repairedJob.id).not.toBe("unsafe-job");
    expect(access.encodeJobs.claimNext("repaired-upgrade-worker")).toMatchObject({
      id: repairedJob.id,
      discSelectionId: repairedMissingTitle.id,
      status: "running",
    });
    expect(access.encodeJobs.list(["failed"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "unsafe-job",
          discSelectionId: "missing-title",
          errorMessage: expect.stringContaining("catalog review"),
        }),
      ]),
    );
    access.close();
  });

  it("upgrades existing Media Items to support the catch-all catalog kind", () => {
    const databasePath = createTestDatabasePath();
    const sqlite = new DatabaseSync(databasePath);
    const precedingMigrations = [
      "20260722045326_core-catalog-and-queues",
      "20260726160810_encoding-profile-active-state",
      "20260802150655_optical-drive-configuration-default",
      "20260802190921_optical-drive-configuration-default-resolved",
      "20260803050348_pretty_living_mummy",
      "20260803175923_gorgeous_wendell_rand",
      "20260803213207_catalog-review-upgrade-guard",
    ];
    for (const migrationName of precedingMigrations) {
      const migration = readFileSync(
        new URL(`../drizzle/${migrationName}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) {
          sqlite.exec(statement);
        }
      }
    }
    sqlite.exec(`
      create table __drizzle_migrations (
        id integer primary key,
        hash text not null,
        created_at numeric,
        name text,
        applied_at text
      );
    `);
    const recordMigration = sqlite.prepare(`
      insert into __drizzle_migrations (hash, created_at, name)
      values (?, 0, ?)
    `);
    for (const migrationName of precedingMigrations) {
      recordMigration.run(`legacy-${migrationName}`, migrationName);
    }
    sqlite.exec(`
      insert into media_items (
        id, parent_id, kind, title, created_at, updated_at
      ) values
        ('legacy-movie', null, 'movie', 'Legacy Movie', 100, 100),
        (
          'legacy-extra', 'legacy-movie', 'bonus_feature', 'Legacy Extra',
          100, 100
        );
    `);
    sqlite.close();

    const access = openTestDatabase(databasePath);
    const other = access.catalog.createMediaItem({
      kind: "other",
      title: "Local Recording",
    });

    expect(access.catalog.listMediaItems()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "legacy-movie", kind: "movie" }),
        expect.objectContaining({
          id: "legacy-extra",
          parentId: "legacy-movie",
          kind: "bonus_feature",
        }),
        expect.objectContaining({ id: other.id, kind: "other" }),
      ]),
    );
    access.close();

    const upgradedSqlite = new DatabaseSync(databasePath);
    expect(upgradedSqlite.prepare("pragma foreign_key_check").all()).toEqual(
      [],
    );
    upgradedSqlite.close();
  });

  it("rejects malformed and resource-unbounded DVD scans at the catalog facade", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"a".repeat(64)}`;
    const baseTitle = {
      number: 1,
      durationSeconds: 1,
      chapters: 1,
      audioStreams: [],
      subtitles: [],
    };

    for (const scanData of [
      { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId, titles: [{}] },
      {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: Array.from({ length: MAX_DVD_TITLES + 1 }, (_, index) => ({
          ...baseTitle,
          number: index + 1,
        })),
      },
    ]) {
      expect(() =>
        access.catalog.registerDetectedDisc({
          opticalDriveId: drive.id,
          discKind: "dvd",
          fingerprint: contentId,
          scanData,
        }),
      ).toThrow(DomainInvariantError);
    }
    expect(access.catalog.listDetectedDiscs()).toEqual([]);
    access.close();
  });

  it("rejects a DVD scan whose content identity differs from its fingerprint", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });

    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `sha256:${"a".repeat(64)}`,
        scanData: {
          schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
          contentId: `sha256:${"b".repeat(64)}`,
          titles: [
            {
              number: 1,
              durationSeconds: 1,
              chapters: 1,
              audioStreams: [],
              subtitles: [],
            },
          ],
        },
      }),
    ).toThrow(DomainInvariantError);
    expect(access.catalog.listDetectedDiscs()).toEqual([]);
    access.close();
  });

  it("does not advance a Detected Disc version for identical scan data", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-26T18:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const input = {
      opticalDriveId: drive.id,
      discKind: "dvd" as const,
      fingerprint: `sha256:${"a".repeat(64)}`,
      volumeLabel: "UNCHANGED_DISC",
      scanData: {
        schemaVersion: 2,
        contentId: `sha256:${"a".repeat(64)}`,
        titles: [
          {
            number: 1,
            durationSeconds: 1,
            chapters: 1,
            audioStreams: [],
            subtitles: [],
          },
        ],
      },
    };
    const first = access.catalog.registerDetectedDisc(input);

    vi.setSystemTime(new Date("2026-07-26T18:05:00.000Z"));
    const repeated = access.catalog.registerDetectedDisc(input);

    expect(repeated.detectedAt).toEqual(first.detectedAt);
    expect(repeated.updatedAt).toEqual(first.updatedAt);
    access.close();
  });

  it("requires positive safe integer Encoding Profile versions", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const profile = access.encodingProfiles.create({
      key: "version-boundary",
      displayName: "Version boundary",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite
      .prepare("update encoding_profiles set version = ? where id = ?")
      .run(Number.MAX_SAFE_INTEGER, profile.id);
    sqlite.close();

    const reopened = openTestDatabase(databasePath);
    expect(() =>
      reopened.encodingProfiles.createVersion({
        sourceProfileId: profile.id,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      }),
    ).toThrow(DomainInvariantError);
    reopened.close();

    const directSql = new DatabaseSync(databasePath);
    expect(() =>
      directSql
        .prepare(`
          insert into encoding_profiles (
            id, key, display_name, media_domain, version, settings,
            created_at, updated_at
          ) values (?, ?, ?, 'dvd_video', ?, '{}', 0, 0)
        `)
        .run(
          "fractional-profile-version",
          "fractional-version",
          "Fractional version",
          1.5,
        ),
    ).toThrow();
    directSql.close();
  });

  it("creates an active first Encoding Profile version within its media domain", () => {
    const access = openTestDatabase();

    const dvdProfile = access.encodingProfiles.create({
      key: "library",
      displayName: "DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    const audioProfile = access.encodingProfiles.create({
      key: "library",
      displayName: "Audio library",
      mediaDomain: "audio",
      settings: { codec: "flac" },
    });

    expect(dvdProfile).toEqual(
      expect.objectContaining({
        key: "library",
        mediaDomain: "dvd_video",
        version: 1,
        isActive: true,
      }),
    );
    expect(
      access.encodingProfiles.list({ mediaDomain: "dvd_video" }),
    ).toEqual([expect.objectContaining({ id: dvdProfile.id })]);
    expect(
      access.encodingProfiles.list({ mediaDomain: "dvd_video" }),
    ).not.toContainEqual(expect.objectContaining({ id: audioProfile.id }));
    expect(() =>
      access.encodingProfiles.create({
        key: "library",
        displayName: "Duplicate DVD library",
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 576p25", container: "mkv" },
      }),
    ).toThrow(DomainInvariantError);

    access.close();
  });

  it("migrates historical active state without rewriting legacy settings", () => {
    const sqlite = new DatabaseSync(createTestDatabasePath());
    const prePrMigration = readFileSync(
      new URL(
        "../drizzle/20260722045326_core-catalog-and-queues/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of prePrMigration.split("--> statement-breakpoint")) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
    sqlite.exec(`
      insert into encoding_profiles (
        id, key, display_name, media_domain, version, settings,
        created_at, updated_at
      ) values
        ('dvd-v1', 'library', 'DVD library', 'dvd_video', 1,
          '{"preset":"Fast 480p30"}', 0, 0),
        ('dvd-v2', 'library', 'DVD library', 'dvd_video', 2, '{}', 0, 0),
        ('audio-v1', 'library', 'Audio library', 'audio', 1, '{}', 0, 0);
    `);
    const migration = readFileSync(
      new URL(
        "../drizzle/20260726160810_encoding-profile-active-state/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }

    expect(
      sqlite
        .prepare(`
          select id, is_active as isActive
          from encoding_profiles
          order by id
        `)
        .all(),
    ).toEqual([
      { id: "audio-v1", isActive: 1 },
      { id: "dvd-v1", isActive: 0 },
      { id: "dvd-v2", isActive: 1 },
    ]);
    expect(
      sqlite
        .prepare("select settings from encoding_profiles where id = 'dvd-v1'")
        .get(),
    ).toEqual({ settings: '{"preset":"Fast 480p30"}' });
    expect(() =>
      sqlite
        .prepare(`
          update encoding_profiles
          set is_active = 1
          where id = 'dvd-v1'
        `)
        .run(),
    ).toThrow();
    sqlite.close();
  });

  it("creates sequential immutable Encoding Profile versions without crossing media domains", () => {
    const access = openTestDatabase();
    const versionOne = access.encodingProfiles.create({
      key: "library",
      displayName: "DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });

    const versionTwo = access.encodingProfiles.createVersion({
      sourceProfileId: versionOne.id,
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30", container: "mkv" },
    });

    expect(versionTwo).toEqual(
      expect.objectContaining({
        key: "library",
        displayName: "DVD library",
        mediaDomain: "dvd_video",
        version: 2,
        isActive: false,
        settings: { preset: "HQ 480p30", container: "mkv" },
      }),
    );
    expect(
      access.encodingProfiles.find({
        key: "library",
        mediaDomain: "dvd_video",
        version: 1,
      }),
    ).toEqual(
      expect.objectContaining({
        id: versionOne.id,
        isActive: true,
        settings: { preset: "Fast 480p30", container: "mkv" },
      }),
    );
    expect(() =>
      access.encodingProfiles.createVersion({
        sourceProfileId: versionOne.id,
        mediaDomain: "audio",
        settings: { codec: "flac" },
      }),
    ).toThrow(DomainInvariantError);

    access.close();
  });

  it("allocates every Encoding Profile version under simultaneous writers", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const versionOne = access.encodingProfiles.create({
      key: "concurrent-library",
      displayName: "Concurrent DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        {
          operation: "create-profile-version",
          sourceProfileId: versionOne.id,
          preset: "HQ 480p30",
        },
        {
          operation: "create-profile-version",
          sourceProfileId: versionOne.id,
          preset: "Super HQ 480p30",
        },
      ],
    });

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: "versioned", version: 2 }),
        expect.objectContaining({ outcome: "versioned", version: 3 }),
      ]),
    );
    expect(
      access.encodingProfiles
        .list({ mediaDomain: "dvd_video" })
        .map((profile) => profile.version),
    ).toEqual([1, 2, 3]);
    access.close();
  });

  it("activates at most one Encoding Profile version and permits deactivation", () => {
    const access = openTestDatabase();
    const versionOne = access.encodingProfiles.create({
      key: "library",
      displayName: "DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    const versionTwo = access.encodingProfiles.createVersion({
      sourceProfileId: versionOne.id,
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30", container: "mkv" },
    });

    expect(
      access.encodingProfiles.setActive({
        id: versionTwo.id,
        mediaDomain: "dvd_video",
        isActive: true,
      }),
    ).toEqual(expect.objectContaining({ id: versionTwo.id, isActive: true }));
    expect(
      access.encodingProfiles.list({
        mediaDomain: "dvd_video",
        activeOnly: true,
      }),
    ).toEqual([expect.objectContaining({ id: versionTwo.id })]);
    expect(
      access.encodingProfiles.find({
        key: "library",
        mediaDomain: "dvd_video",
        version: 1,
      }),
    ).toEqual(expect.objectContaining({ id: versionOne.id, isActive: false }));

    access.encodingProfiles.setActive({
      id: versionTwo.id,
      mediaDomain: "dvd_video",
      isActive: false,
    });
    expect(
      access.encodingProfiles.list({
        mediaDomain: "dvd_video",
        activeOnly: true,
      }),
    ).toEqual([]);
    expect(() =>
      access.encodingProfiles.setActive({
        id: versionTwo.id,
        mediaDomain: "audio",
        isActive: true,
      }),
    ).toThrow(DomainInvariantError);

    access.close();
  });

  it("serializes simultaneous Encoding Profile activations", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const versionOne = access.encodingProfiles.create({
      key: "concurrent-activation",
      displayName: "Concurrent activation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    const versionTwo = access.encodingProfiles.createVersion({
      sourceProfileId: versionOne.id,
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30", container: "mkv" },
    });
    const versionThree = access.encodingProfiles.createVersion({
      sourceProfileId: versionTwo.id,
      mediaDomain: "dvd_video",
      settings: { preset: "Super HQ 480p30", container: "mkv" },
    });

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        { operation: "activate-profile-version", id: versionTwo.id },
        { operation: "activate-profile-version", id: versionThree.id },
      ],
    });

    expect(results).toEqual([
      expect.objectContaining({ outcome: "activated", id: versionTwo.id }),
      expect.objectContaining({ outcome: "activated", id: versionThree.id }),
    ]);
    expect(
      access.encodingProfiles.list({
        mediaDomain: "dvd_video",
        activeOnly: true,
      }),
    ).toHaveLength(1);
    access.close();
  });

  it("creates archives only from matching approved detected discs", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "approved-disc",
    });
    const archiveInput = {
      detectedDiscId: disc.id,
      discKind: "dvd" as const,
      archiveFormat: "iso" as const,
      archivePath: "/media/originals/Approved Disc.iso",
      fingerprint: "approved-disc",
    };

    expect(() =>
      access.catalog.createOriginalDiscArchive(archiveInput),
    ).toThrow(InvalidStatusTransitionError);
    access.catalog.updateDetectedDiscStatus(disc.id, "rejected");
    expect(() =>
      access.catalog.createOriginalDiscArchive(archiveInput),
    ).toThrow(InvalidStatusTransitionError);

    access.catalog.updateDetectedDiscStatus(disc.id, "detected");
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    expect(() =>
      access.catalog.updateDetectedDiscStatus(disc.id, "archived"),
    ).toThrow(InvalidStatusTransitionError);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    expect(access.catalog.listDetectedDiscs(["approved"])).toEqual([
      expect.objectContaining({ id: disc.id, status: "approved" }),
    ]);
    expect(() =>
      access.catalog.createOriginalDiscArchive({
        ...archiveInput,
        discKind: "blu_ray",
      }),
    ).toThrow();
    expect(() =>
      access.catalog.createOriginalDiscArchive({
        ...archiveInput,
        fingerprint: "different-disc",
      }),
    ).toThrow();
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    expect(access.catalog.listDetectedDiscs(["approved"])).toEqual([
      expect.objectContaining({ id: disc.id }),
    ]);

    const collisionDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "collision-disc",
    });
    access.catalog.updateDetectedDiscStatus(collisionDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(collisionDisc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      ...archiveInput,
      detectedDiscId: collisionDisc.id,
      fingerprint: "collision-disc",
    });
    expect(() =>
      access.catalog.createOriginalDiscArchive(archiveInput),
    ).toThrow();
    expect(access.catalog.listDetectedDiscs(["approved"])).toEqual([
      expect.objectContaining({ id: disc.id }),
    ]);

    const archive = access.catalog.createOriginalDiscArchive({
      ...archiveInput,
      archivePath: "/media/originals/Approved Disc unique.iso",
    });
    expect(archive.detectedDiscId).toBe(disc.id);
    expect(access.catalog.listDetectedDiscs(["archived"])).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: disc.id })]),
    );
    access.close();
  });

  it("preserves archived disc identity when the same media is rediscovered", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "immutable-disc",
      volumeLabel: "ORIGINAL_LABEL",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Immutable Disc.iso",
      fingerprint: "immutable-disc",
    });

    expect(
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: "immutable-disc",
        volumeLabel: "REFRESHED_LABEL",
      }),
    ).toMatchObject({
      id: disc.id,
      discKind: "dvd",
      volumeLabel: "REFRESHED_LABEL",
      status: "archived",
    });
    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "blu_ray",
        fingerprint: "immutable-disc",
      }),
    ).toThrow(DomainInvariantError);
    expect(access.catalog.listDetectedDiscs(["archived"])).toEqual([
      expect.objectContaining({ id: disc.id, discKind: "dvd" }),
    ]);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({ id: archive.id, discKind: "dvd" }),
    ]);
    access.close();
  });

  it("freezes archived DVD scan evidence after catalog review", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const contentId = `sha256:${"b".repeat(64)}`;
    const archivedScan = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId,
      titles: [{
        number: 1,
        durationSeconds: 2_400,
        chapters: 8,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: archivedScan,
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Frozen Evidence.iso",
      fingerprint: contentId,
    });
    const fixtureShow = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Archive Show" });
    const fixtureSeason = access.catalog.createMediaItem({
      kind: "season", title: "Season 1", parentId: fixtureShow.id, seasonNumber: 1,
    });
    const episode = access.catalog.createMediaItem({
      kind: "episode",
      title: "Episode Two",
      parentId: fixtureSeason.id,
      episodeNumber: 2,
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: episode.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 5,
        chapterEnd: 8,
      },
    });
    const reviewed = completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "frozen-evidence",
      displayName: "Frozen evidence",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Frozen Evidence.mkv",
    });

    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: contentId,
        scanData: {
          ...archivedScan,
          titles: [{ ...archivedScan.titles[0]!, chapters: 4 }],
        },
      })
    ).toThrow(DomainInvariantError);
    expect(
      access.catalog.listDetectedDiscs(["archived"], { ids: [disc.id] })[0],
    ).toMatchObject({ scanData: archivedScan });
    expect(
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0],
    ).toMatchObject({ catalogReviewedAt: reviewed.catalogReviewedAt });
    expect(access.encodeJobs.claimNext("frozen-evidence-worker")).toMatchObject({
      id: job.id,
      discSelectionId: selection.id,
      status: "running",
    });
    access.close();
  });

  it("rejects reviewed-data changes while approval remains active", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const fingerprint = `sha256:${"c".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [
        {
          number: 1,
          durationSeconds: 3600,
          chapters: 12,
          audioStreams: [],
          subtitles: [],
        },
      ],
    };
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint,
      scanData,
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });

    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "blu_ray",
        fingerprint,
        scanData,
      }),
    ).toThrow(DomainInvariantError);
    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        scanData: {
          ...scanData,
          titles: [{ ...scanData.titles[0]!, number: 2, chapters: 4 }],
        },
      }),
    ).toThrow(DomainInvariantError);

    expect(
      access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        volumeLabel: "REFRESHED_LABEL",
        scanData,
      }),
    ).toMatchObject({
      id: disc.id,
      discKind: "dvd",
      status: "approved",
      scanData,
      volumeLabel: "REFRESHED_LABEL",
    });
    expect(access.archiveRequests.list(["pending"])).toEqual([
      expect.objectContaining({ id: request.id, detectedDiscId: disc.id }),
    ]);
    access.close();
  });

  it("recognizes archived fingerprints across drives and never claims duplicate preservation", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isPresent: true,
    });
    const firstDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: firstDrive.id,
      discKind: "dvd",
      fingerprint: "cross-drive-archived-disc",
    });
    access.catalog.updateDetectedDiscStatus(firstDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(firstDisc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      detectedDiscId: firstDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cross Drive Archived Disc.iso",
      fingerprint: "cross-drive-archived-disc",
    });

    const rediscovered = access.catalog.registerDetectedDisc({
      opticalDriveId: secondDrive.id,
      discKind: "dvd",
      fingerprint: "cross-drive-archived-disc",
    });
    expect(rediscovered).toMatchObject({
      opticalDriveId: secondDrive.id,
      discKind: "dvd",
      fingerprint: "cross-drive-archived-disc",
      status: "archived",
    });
    expect(() =>
      access.archiveRequests.create({ detectedDiscId: rediscovered.id }),
    ).toThrow(DomainInvariantError);

    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: secondDrive.id,
        discKind: "blu_ray",
        fingerprint: "cross-drive-archived-disc",
      }),
    ).toThrow(DomainInvariantError);
    access.close();
  });

  it("re-archives a legacy raw-hash source rediscovered by metadata fingerprint", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isEnabled: true,
      isPresent: true,
    });
    const rawFingerprint = `sha256:${"a".repeat(64)}`;
    const volumeLabel = "LEGACY_ARCHIVE";
    const sizeBytes = 8 * 2_048;
    const publishedSizeBytes = 6 * 2_048;
    const titles = [{
      number: 1,
      durationSeconds: 5_400,
      chapters: 18,
      audioStreams: [{
        id: 1,
        languageCode: "en",
        language: "English",
        format: "ac3",
        channels: 6,
      }],
      subtitles: [{
        id: 1,
        languageCode: "en",
        language: "English",
        content: "Normal",
      }],
    }];
    const source = completeDiscInspection(access, {
      opticalDriveId: firstDrive.id,
      mediaGeneration: "legacy-raw-source",
      fingerprint: rawFingerprint,
      sizeBytes,
      volumeLabel,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId: rawFingerprint,
        titles,
      },
    });
    access.archiveRequests.create({ detectedDiscId: source.disc.id });
    const sourceClaim = access.archiveJobs.startForInspection(
      source.inspection.id,
      "legacy-source-worker",
    )!;
    const sourceJob = access.archiveJobs.publish(sourceClaim, {
      archivePath: "/media/originals/Legacy Archive.iso",
      boundaryEvidence: createCorrectedDvdArchiveBoundaryEvidence({
        reportedSizeBytes: sizeBytes,
        publishedSizeBytes,
        firstExcludedLba: 6,
        maximumReferencedLba: 5,
        outOfRangeEvidence: {
          classifierVersion: "scsi-read-classifier-v2",
          scsiStatus: 2,
          hostStatus: 0,
          driverStatus: 8,
          senseResponseCode: 0x70,
          senseKey: 0x05,
          asc: 0x21,
          ascq: 0,
        },
      }),
      sizeBytes: publishedSizeBytes,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });
    const archive = access.catalog.listOriginalDiscArchives({
      ids: [sourceJob.originalDiscArchiveId!],
    })[0]!;
    access.discInspections.clearCurrent({ opticalDriveId: firstDrive.id });
    const metadataFingerprint = createDvdMetadataFingerprint({
      sizeBytes,
      titles,
      volumeLabel,
    });
    const request = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000346",
      sourceArchiveId: archive.id,
    });

    const rediscovered = completeDiscInspection(access, {
      opticalDriveId: secondDrive.id,
      mediaGeneration: "legacy-metadata-rediscovery",
      fingerprint: metadataFingerprint,
      sizeBytes,
      volumeLabel,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId: metadataFingerprint,
        titles,
      },
    });

    expect(rediscovered.disc).toMatchObject({
      opticalDriveId: secondDrive.id,
      fingerprint: metadataFingerprint,
      status: "archived",
    });
    expect(() =>
      access.archiveRequests.create({ detectedDiscId: rediscovered.disc.id }),
    ).toThrow(DomainInvariantError);
    expect(
      access.archiveRequests.hasPendingRequestForDetectedDiscFingerprint(
        rediscovered.disc.id,
      ),
    ).toBe(true);
    expect(access.archiveRequests.waitingStatus(request.id)).toEqual({
      code: "ready_for_archive_worker",
    });
    const claim = access.archiveJobs.startForInspection(
      rediscovered.inspection.id,
      "legacy-rearchive-worker",
    )!;
    const completed = access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/Legacy Archive Fresh Copy.iso",
      boundaryEvidence:
        createNormalDvdArchiveBoundaryEvidenceForTest(sizeBytes),
      sizeBytes,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });
    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        id: archive.id,
        fingerprint: rawFingerprint,
        sizeBytes: publishedSizeBytes,
        boundaryReportedSizeBytes: sizeBytes,
      }),
      expect.objectContaining({
        id: completed.originalDiscArchiveId,
        fingerprint: metadataFingerprint,
        rearchiveSourceArchiveId: archive.id,
      }),
    ]);
    const rawSourceRequest = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000343",
      sourceArchiveId: archive.id,
    });
    expect(() => access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000342",
      sourceArchiveId: completed.originalDiscArchiveId!,
    })).toThrow("Matching archive work is already active for this disc");
    expect(access.archiveRequests.list(["pending"]))
      .toEqual([expect.objectContaining({ id: rawSourceRequest.id })]);
    access.close();
  });

  it("reports unavailable continuity evidence for a matching migrated archive", () => {
    const access = openTestDatabase();
    const fingerprint = `dvdmeta-sha256:${"b".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 4_800,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const sourceDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/migrated-source",
      isPresent: true,
    });
    const sourceDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: sourceDrive.id,
      discKind: "dvd",
      fingerprint,
      scanData,
    });
    access.catalog.updateDetectedDiscStatus(sourceDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(sourceDisc.id, "approved");
    const sourceArchive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: sourceDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Synthetic Migrated Archive.iso",
      fingerprint,
    });
    const request = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000345",
      sourceArchiveId: sourceArchive.id,
    });
    const currentDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/migrated-current",
      isEnabled: true,
      isPresent: true,
    });
    const current = completeDiscInspection(access, {
      opticalDriveId: currentDrive.id,
      mediaGeneration: "migrated-current-generation",
      fingerprint,
      scanData,
      sizeBytes: 4_096,
    });

    expect(access.archiveRequests.waitingStatus(request.id)).toEqual({
      code: "source_continuity_unavailable",
    });
    expect(access.archiveJobs.startForInspection(
      current.inspection.id,
      "migrated-rearchive-worker",
    )).toBeNull();
    access.close();
  });

  it("rejects fresh re-archive requests for unsupported disc kinds", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/unsupported-rearchive-source",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "blu_ray",
      fingerprint: "synthetic-blu-ray-source",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "blu_ray",
      archiveFormat: "iso",
      archivePath: "/media/originals/Synthetic Blu-ray Source.iso",
      fingerprint: disc.fingerprint,
    });

    expect(() => access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000344",
      sourceArchiveId: archive.id,
    })).toThrow("Fresh re-archive requests are supported only for DVD archives");
    access.close();
  });

  it("bounds re-archive source reads and returns only the latest relevant request", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/rearchive-history-source",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-rearchive-history",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Synthetic Re-archive History.iso",
      fingerprint: disc.fingerprint,
    });
    const first = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000340",
      sourceArchiveId: archive.id,
    });
    access.archiveRequests.cancel(first.id);
    const latest = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000341",
      sourceArchiveId: archive.id,
    });

    expect(access.archiveRequests.listForRearchiveSources([archive.id]))
      .toEqual([expect.objectContaining({ id: latest.id })]);
    expect(() => access.archiveRequests.listForRearchiveSources(
      Array.from(
        { length: 257 },
        (_, index) => `synthetic-archive-${index}` as OriginalDiscArchiveId,
      ),
    )).toThrow("related Original Disc Archive reads are limited to 256 roots");
    access.close();
  });

  it("normalizes missing lineage when replaying a legacy Archive Request outcome", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/legacy-request-replay",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-legacy-request-replay",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const mutationKey = "00000000-0000-4000-8000-000000000339";
    const original = access.archiveRequests.submit({
      mutationKey,
      detectedDiscId: disc.id,
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    const stored = sqlite.prepare(
      "SELECT outcome FROM mutation_invocations WHERE key = ?",
    ).get(mutationKey) as { outcome: string };
    const legacyOutcome = JSON.parse(stored.outcome) as Record<string, unknown>;
    delete legacyOutcome.rearchiveSourceArchiveId;
    sqlite.prepare(
      "UPDATE mutation_invocations SET outcome = ? WHERE key = ?",
    ).run(JSON.stringify(legacyOutcome), mutationKey);
    sqlite.close();

    const replayAccess = openTestDatabase(databasePath);
    expect(replayAccess.archiveRequests.submit({
      mutationKey,
      detectedDiscId: disc.id,
    })).toMatchObject({
      id: original.id,
      rearchiveSourceArchiveId: null,
    });
    replayAccess.close();
  });

  it("ignores unrelated active disc kinds when checking re-archive identity", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/rearchive-active-bound",
      isPresent: true,
    });
    const sourceDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-bounded-rearchive-source",
    });
    access.catalog.updateDetectedDiscStatus(sourceDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(sourceDisc.id, "approved");
    const sourceArchive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: sourceDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Synthetic Bounded Source.iso",
      fingerprint: sourceDisc.fingerprint,
    });
    for (let index = 0; index < 257; index += 1) {
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "blu_ray",
        fingerprint: `synthetic-unrelated-blu-ray-${index}`,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.archiveRequests.create({ detectedDiscId: disc.id });
    }

    expect(access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000338",
      sourceArchiveId: sourceArchive.id,
    })).toMatchObject({
      rearchiveSourceArchiveId: sourceArchive.id,
      status: "pending",
    });
    access.close();
  });

  it("rejects contradictory cross-drive kinds before archive publication", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isPresent: true,
    });
    const earlierObservation = access.catalog.registerDetectedDisc({
      opticalDriveId: secondDrive.id,
      discKind: "blu_ray",
      fingerprint: "contradictory-pre-publication-disc",
    });

    expect(() =>
      access.catalog.registerDetectedDisc({
        opticalDriveId: firstDrive.id,
        discKind: "dvd",
        fingerprint: "contradictory-pre-publication-disc",
      }),
    ).toThrow(DomainInvariantError);
    expect(access.catalog.listDetectedDiscs()).toEqual([
      expect.objectContaining({
        id: earlierObservation.id,
        discKind: "blu_ray",
        status: "detected",
      }),
    ]);
    access.close();
  });

  it("marks every existing cross-drive observation archived on publication", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isPresent: true,
    });
    const earlierObservation = access.catalog.registerDetectedDisc({
      opticalDriveId: secondDrive.id,
      discKind: "dvd",
      fingerprint: "reverse-order-cross-drive-disc",
    });
    const archiveSource = access.catalog.registerDetectedDisc({
      opticalDriveId: firstDrive.id,
      discKind: "dvd",
      fingerprint: "reverse-order-cross-drive-disc",
    });
    access.catalog.updateDetectedDiscStatus(earlierObservation.id, "scanned");
    access.catalog.updateDetectedDiscStatus(archiveSource.id, "scanned");
    access.catalog.updateDetectedDiscStatus(archiveSource.id, "approved");

    access.catalog.createOriginalDiscArchive({
      detectedDiscId: archiveSource.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Reverse Order Cross Drive.iso",
      fingerprint: "reverse-order-cross-drive-disc",
    });

    expect(access.catalog.listDetectedDiscs(["archived"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: earlierObservation.id }),
        expect.objectContaining({ id: archiveSource.id }),
      ]),
    );
    expect(access.catalog.listDetectedDiscs(["scanned", "approved"])).toEqual(
      [],
    );
    access.close();
  });

  it("rechecks archived fingerprints globally when claiming cross-drive work", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isEnabled: true,
      isPresent: true,
    });
    const firstDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: firstDrive.id,
      discKind: "dvd",
      fingerprint: "claim-global-archive-check",
    });
    access.catalog.updateDetectedDiscStatus(firstDisc.id, "scanned");
    const second = completeDiscInspection(access, {
      opticalDriveId: secondDrive.id,
      mediaGeneration: "global-archive-generation",
      fingerprint: "claim-global-archive-check",
    });
    const request = access.archiveRequests.create({
      detectedDiscId: second.disc.id,
    });
    const concurrentSqlite = new DatabaseSync(databasePath);
    concurrentSqlite.exec("PRAGMA foreign_keys = ON");
    concurrentSqlite.exec("BEGIN IMMEDIATE");
    concurrentSqlite
      .prepare(`
        update detected_discs
        set status = 'archived', updated_at = 0
        where id = ?
      `)
      .run(firstDisc.id);
    concurrentSqlite
      .prepare(`
        insert into original_disc_archives (
          id, detected_disc_id, disc_kind, archive_format, archive_path,
          fingerprint, archived_at, created_at, updated_at
        ) values (?, ?, 'dvd', 'iso', ?, ?, 0, 0, 0)
      `)
      .run(
        "global-archive-guard",
        firstDisc.id,
        "/media/originals/Claim Global Archive Check.iso",
        "claim-global-archive-check",
      );
    concurrentSqlite.exec("COMMIT");
    concurrentSqlite.close();

    expect(
      access.archiveJobs.startForInspection(
        second.inspection.id,
        "global-fingerprint-worker",
      ),
    ).toBeNull();
    expect(access.archiveJobs.list()).toEqual([]);
    expect(access.archiveRequests.list(["fulfilled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    access.close();
  });

  it("rejects persisted Disc Selections whose fields contradict their kind", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "selection-shape-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Selection Shape.iso",
      fingerprint: "selection-shape-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Selection Shape",
    });
    for (const titleNumber of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        access.catalog.createDiscSelection({
          originalDiscArchiveId: archive.id,
          mediaItemId: item.id,
          sourceIdentity: { kind: "dvd_title", titleNumber },
        }),
      ).toThrow(DomainInvariantError);
    }
    expect(() =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: item.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 1.5,
          chapterEnd: 2,
        },
      }),
    ).toThrow(DomainInvariantError);
    expect(() =>
      access.catalog.createDiscSelection({
        originalDiscArchiveId: archive.id,
        mediaItemId: item.id,
        sourceIdentity: {
          kind: "dvd_chapters",
          titleNumber: 1,
          chapterStart: 1,
          chapterEnd: 2.5,
        },
      }),
    ).toThrow(DomainInvariantError);
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    const insertSelection = sqlite.prepare(`
      insert into disc_selections (
        id, original_disc_archive_id, media_item_id, source_key, kind,
        title_number, chapter_start, chapter_end, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
    `);
    expect(() =>
      insertSelection.run(
        "invalid-main-feature",
        archive.id,
        item.id,
        "invalid:main-feature",
        "main_feature",
        1,
        null,
        null,
      ),
    ).toThrow();
    expect(() =>
      insertSelection.run(
        "invalid-dvd-title",
        archive.id,
        item.id,
        "invalid:dvd-title",
        "dvd_title",
        null,
        null,
        null,
      ),
    ).toThrow();
    expect(() =>
      insertSelection.run(
        "invalid-dvd-chapters",
        archive.id,
        item.id,
        "invalid:dvd-chapters",
        "dvd_chapters",
        1,
        null,
        null,
      ),
    ).toThrow();
    expect(() =>
      insertSelection.run(
        "invalid-fractional-title",
        archive.id,
        item.id,
        "invalid:fractional-title",
        "dvd_title",
        1.5,
        null,
        null,
      ),
    ).toThrow();
    expect(() =>
      insertSelection.run(
        "invalid-fractional-chapters",
        archive.id,
        item.id,
        "invalid:fractional-chapters",
        "dvd_chapters",
        1,
        2.5,
        3.5,
      ),
    ).toThrow();
    sqlite.close();
  });

  it("claims settling and only lets the owner advance readiness evidence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T00:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });

    const first = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "101",
      mediaCapacityBytes: 2_048,
    });
    expect(first.claim).not.toBeNull();
    expect(first.inspection).toMatchObject({
      attemptCount: 1,
      isCurrent: true,
      phase: "settling",
      mediaGeneration: "101",
      mediaCapacityBytes: 2_048,
      stableObservationCount: 1,
      settlingQuietWindowStartedAt: new Date("2026-08-11T00:00:00.000Z"),
      settlingStartedAt: new Date("2026-08-11T00:00:00.000Z"),
      settlingResetCount: 0,
      status: "running",
    });
    expect(
      access.discInspections.beginOrResume({
        opticalDriveId: drive.id,
        mediaGeneration: "101",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        id: first.inspection.id,
        phase: "settling",
        stableObservationCount: 1,
      },
      claim: null,
    });
    expect(() =>
      access.discInspections.record(first.claim!, {
        type: "metadata",
        volumeLabel: "TOO_EARLY",
        titleCount: 1,
        chapterCount: 1,
        audioStreamCount: 0,
        subtitleStreamCount: 0,
        totalBytes: 2_048,
      }),
    ).toThrow(DomainInvariantError);
    expect(access.discInspections.list({ ids: [first.inspection.id] })).toEqual([
      expect.objectContaining({
        phase: "settling",
        stableObservationCount: 1,
        volumeLabel: null,
      }),
    ]);

    vi.advanceTimersByTime(2_500);
    expect(
      access.discInspections.recordSettlingObservation(first.claim!, {
        mediaGeneration: "101",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        id: first.inspection.id,
        phase: "settling",
        stableObservationCount: 2,
      },
      claim: { id: first.inspection.id },
    });

    vi.advanceTimersByTime(2_500);
    const settled = access.discInspections.recordSettlingObservation(
      first.claim!,
      {
        mediaGeneration: "101",
        mediaCapacityBytes: 2_048,
      },
    );
    expect(settled).toMatchObject({
      inspection: {
        id: first.inspection.id,
        phase: "reading_metadata",
        stableObservationCount: 3,
      },
      claim: { id: first.inspection.id },
    });
    access.close();
  });

  it("requires three fresh matching valid observations after invalid evidence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T00:10:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const started = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "unready-101",
      mediaCapacityBytes: null,
    });
    expect(started).toMatchObject({
      inspection: {
        phase: "settling",
        mediaCapacityBytes: null,
        stableObservationCount: 0,
        settlingQuietWindowStartedAt: null,
        settlingStartedAt: new Date("2026-08-11T00:10:00.000Z"),
      },
      claim: { id: started.inspection.id },
    });

    vi.advanceTimersByTime(2_500);
    expect(
      access.discInspections.recordSettlingObservation(started.claim!, {
        mediaGeneration: "unready-101",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        phase: "settling",
        stableObservationCount: 1,
      },
    });
    vi.advanceTimersByTime(2_500);
    expect(
      access.discInspections.recordSettlingObservation(started.claim!, {
        mediaGeneration: "unready-101",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        phase: "settling",
        stableObservationCount: 2,
      },
    });

    vi.advanceTimersByTime(1_000);
    expect(
      access.discInspections.recordSettlingObservation(started.claim!, {
        mediaGeneration: "unready-101",
        mediaCapacityBytes: null,
      }),
    ).toMatchObject({
      inspection: {
        phase: "settling",
        mediaCapacityBytes: null,
        stableObservationCount: 0,
        settlingQuietWindowStartedAt: null,
        settlingResetCount: 1,
      },
    });

    vi.advanceTimersByTime(2_500);
    access.discInspections.recordSettlingObservation(started.claim!, {
      mediaGeneration: "unready-101",
      mediaCapacityBytes: 2_048,
    });
    vi.advanceTimersByTime(2_500);
    access.discInspections.recordSettlingObservation(started.claim!, {
      mediaGeneration: "unready-101",
      mediaCapacityBytes: 2_048,
    });
    vi.advanceTimersByTime(2_500);
    expect(
      access.discInspections.recordSettlingObservation(started.claim!, {
        mediaGeneration: "unready-101",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        phase: "reading_metadata",
        stableObservationCount: 3,
        settlingResetCount: 1,
      },
    });
    access.close();
  });

  it("recovers an expired settling claim with a fresh quiet-window proof", () => {
    vi.useFakeTimers();
    const startedAt = new Date("2026-08-11T00:15:00.000Z");
    vi.setSystemTime(startedAt);
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const original = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });

    vi.advanceTimersByTime(2_500);
    access.discInspections.recordSettlingObservation(original.claim!, {
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });
    vi.setSystemTime(
      new Date(
        startedAt.getTime() + 2_500 + DISC_INSPECTION_LEASE_DURATION_MS + 1,
      ),
    );
    const recoveredAt = new Date(Date.now());
    const recovered = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });
    expect(recovered).toMatchObject({
      inspection: {
        id: original.inspection.id,
        attemptCount: 2,
        phase: "settling",
        stableObservationCount: 1,
        settlingQuietWindowStartedAt: recoveredAt,
        settlingStartedAt: recoveredAt,
      },
      claim: { id: original.inspection.id },
    });
    expect(recovered.claim?.claimToken).not.toBe(original.claim?.claimToken);
    expect(access.discInspections.listAttempts(original.inspection.id)).toEqual([
      expect.objectContaining({
        attemptNumber: 1,
        outcome: "interrupted",
        phase: "settling",
        reasonCode: "worker_interrupted",
      }),
    ]);
    expect(
      access.discInspections.beginOrResume({
        opticalDriveId: drive.id,
        mediaGeneration: "201",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: { stableObservationCount: 1 },
      claim: null,
    });

    vi.advanceTimersByTime(2_500);
    access.discInspections.recordSettlingObservation(recovered.claim!, {
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });
    vi.advanceTimersByTime(2_500);
    expect(
      access.discInspections.recordSettlingObservation(recovered.claim!, {
        mediaGeneration: "201",
        mediaCapacityBytes: 2_048,
      }),
    ).toMatchObject({
      inspection: {
        id: original.inspection.id,
        attemptCount: 2,
        phase: "reading_metadata",
        stableObservationCount: 3,
      },
    });

    expect(() =>
      access.discInspections.renew(original.claim!),
    ).toThrow(StaleJobAttemptError);
    access.close();
  });

  it("resets changed provisional evidence while recovering the same insertion", () => {
    vi.useFakeTimers();
    const startedAt = new Date("2026-08-11T00:30:00.000Z");
    vi.setSystemTime(startedAt);
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const original = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "301",
      mediaCapacityBytes: 2_048,
    });
    vi.advanceTimersByTime(DISC_INSPECTION_LEASE_DURATION_MS + 1);
    const recovered = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "302",
      mediaCapacityBytes: 4_096,
    });

    expect(access.discInspections.list()).toEqual([
      expect.objectContaining({
        id: original.inspection.id,
        attemptCount: 2,
        mediaGeneration: "302",
        mediaCapacityBytes: 4_096,
        phase: "settling",
        stableObservationCount: 1,
        settlingQuietWindowStartedAt: new Date(Date.now()),
        settlingResetCount: 1,
      }),
    ]);
    expect(recovered.claim).toEqual(
      expect.objectContaining({
        id: original.inspection.id,
        mediaGeneration: "302",
      }),
    );
    expect(access.discInspections.listAttempts(original.inspection.id)).toEqual([
      expect.objectContaining({
        attemptNumber: 1,
        outcome: "interrupted",
        phase: "settling",
      }),
    ]);
    access.close();
  });

  it("persists inspection findings and retains legacy hash-progress compatibility", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T01:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    let started = beginSettledDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });
    expect(started.claim).not.toBeNull();

    const metadata = access.discInspections.record(started.claim!, {
      type: "metadata",
      volumeLabel: "LANGUAGE_DISC",
      titleCount: 12,
      chapterCount: 48,
      audioStreamCount: 6,
      subtitleStreamCount: 4,
      totalBytes: 1_000,
    });
    expect(metadata).toMatchObject({
      phase: "confirming_media",
      volumeLabel: "LANGUAGE_DISC",
      totalBytes: 1_000,
      bytesHashed: null,
    });
    expect(
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 440,
        bytesPerSecond: null,
        etaSeconds: null,
      }),
    ).toMatchObject({ bytesHashed: 440, bytesPerSecond: null });
    expect(
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 640,
        bytesPerSecond: 100,
        etaSeconds: 4,
      }),
    ).toMatchObject({
      bytesHashed: 640,
      bytesPerSecond: 100,
      etaSeconds: 4,
    });
    expect(
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 641,
        bytesPerSecond: 101,
        etaSeconds: 3,
      }),
    ).toMatchObject({
      bytesHashed: 641,
      bytesPerSecond: 101,
      etaSeconds: 3,
    });
    expect(access.discInspections.list({ ids: [started.inspection.id] })).toEqual([
      expect.objectContaining({
        bytesHashed: 640,
        bytesPerSecond: 100,
        etaSeconds: 4,
      }),
    ]);
    expect(() =>
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 639,
        bytesPerSecond: null,
        etaSeconds: null,
      }),
    ).toThrow(DomainInvariantError);

    for (let failure = 1; failure <= 5; failure += 1) {
      const failed = access.discInspections.record(started.claim!, {
        type: "retry",
        reasonCode: "drive_not_ready",
        diagnostic: "raw device output",
        retryAt: new Date(Date.now() + 1_000),
      });
      expect(failed.consecutiveFailureCount).toBe(failure);
      if (failure === 1) {
        expect(failed).toMatchObject({
          bytesHashed: 641,
          bytesPerSecond: 101,
          etaSeconds: 3,
        });
      }
      if (failure < 5) {
        expect(failed).toMatchObject({
          phase: "retry_wait",
          status: "running",
        });
        vi.advanceTimersByTime(1_001);
        started = beginSettledDiscInspection(access, {
          opticalDriveId: drive.id,
          mediaGeneration: "201",
          mediaCapacityBytes: 2_048,
        });
        expect(started.claim).not.toBeNull();
      } else {
        expect(failed.status).toBe("failed");
      }
    }
    expect(access.discInspections.listAttempts(started.inspection.id)).toHaveLength(5);

    const requested = access.discInspections.requestRetry(
      started.inspection.id,
    );
    expect(requested).toMatchObject({
      attemptCount: 5,
      consecutiveFailureCount: 5,
      manualRetryRequestedAt: expect.any(Date),
      status: "failed",
    });
    const manualAttempt = beginSettledDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "201",
      mediaCapacityBytes: 2_048,
    });
    expect(manualAttempt).toMatchObject({
      inspection: {
        attemptCount: 6,
        consecutiveFailureCount: 0,
        manualRetryRequestedAt: null,
        status: "running",
      },
      claim: { id: started.inspection.id },
    });
    expect(() => access.discInspections.requestRetry(started.inspection.id))
      .toThrow(InvalidStatusTransitionError);
    access.close();
  });

  it.each(["fail", "abort"] as const)(
    "flushes the newest coalesced inspection progress before %s",
    (terminalType) => {
      const access = openTestDatabase();
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/inspection-progress-${terminalType}`,
        isEnabled: true,
        isPresent: true,
      });
      const started = beginSettledDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `inspection-progress-${terminalType}`,
        mediaCapacityBytes: 2_048,
      });
      access.discInspections.record(started.claim!, {
        type: "metadata",
        volumeLabel: null,
        titleCount: 0,
        chapterCount: 0,
        audioStreamCount: 0,
        subtitleStreamCount: 0,
        totalBytes: 1_000,
      });
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 100,
        bytesPerSecond: 50,
        etaSeconds: 18,
      });
      access.discInspections.record(started.claim!, {
        type: "hash_progress",
        bytesHashed: 101,
        bytesPerSecond: null,
        etaSeconds: null,
      });
      expect(access.discInspections.list({ ids: [started.inspection.id] }))
        .toEqual([
          expect.objectContaining({
            bytesHashed: 100,
            bytesPerSecond: 50,
            etaSeconds: 18,
          }),
        ]);

      const terminal = access.discInspections.record(
        started.claim!,
        terminalType === "fail"
          ? {
              type: "fail",
              reasonCode: "invalid_metadata",
            }
          : {
              type: "abort",
              reasonCode: "media_changed",
            },
      );
      expect(terminal).toMatchObject({
        status: terminalType === "fail" ? "failed" : "aborted",
        bytesHashed: 101,
        bytesPerSecond: null,
        etaSeconds: null,
      });
      access.close();
    },
  );

  it("does not revive an inspection measurement after replacement metadata", () => {
    const access = openTestDatabase();
    try {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/synthetic-inspection-metadata", isEnabled: true, isPresent: true,
      });
      const { claim, inspection } = beginSettledDiscInspection(access, {
        opticalDriveId: drive.id, mediaGeneration: "synthetic-metadata-reset", mediaCapacityBytes: 2048,
      });
      const metadata = { type: "metadata", volumeLabel: null, titleCount: 0, chapterCount: 0,
        audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2048 } as const;
      access.discInspections.record(claim, metadata);
      access.discInspections.record(claim, {
        type: "hash_progress", bytesHashed: 1024, bytesPerSecond: null, etaSeconds: null,
      });
      access.discInspections.record(claim, { ...metadata, totalBytes: 512 });
      const failed = access.discInspections.record(claim, { type: "fail", reasonCode: "invalid_metadata" });
      expect(failed.bytesHashed).toBeNull();
      expect(access.discInspections.listAttempts(inspection.id)).toMatchObject([
        { outcome: "failed", bytesHashed: null, totalBytes: null },
      ]);
    } finally {
      access.close();
    }
  });

  it("defers a manual inspection retry until current media evidence is verified", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const started = beginSettledDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "failed-insertion",
      mediaCapacityBytes: 2_048,
    });
    access.discInspections.record(started.claim!, {
      type: "fail",
      reasonCode: "invalid_metadata",
    });

    expect(access.discInspections.requestRetry(started.inspection.id))
      .toMatchObject({
        manualRetryRequestedAt: expect.any(Date),
        status: "failed",
      });

    const replacement = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "replacement-insertion",
      mediaCapacityBytes: 2_048,
    });
    expect(replacement).toMatchObject({
      inspection: {
        mediaGeneration: "replacement-insertion",
        status: "running",
      },
      claim: { id: expect.any(String) },
    });
    expect(replacement.inspection.id).not.toBe(started.inspection.id);
    expect(access.discInspections.list({ ids: [started.inspection.id] }))
      .toEqual([
        expect.objectContaining({
          isCurrent: false,
          manualRetryRequestedAt: null,
          status: "failed",
        }),
      ]);
    access.close();
  });

  it("creates durable Archive Requests without creating Archive Jobs", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "301",
      fingerprint: "request-only-disc",
    });
    expect(
      access.archiveJobs.startForInspection(inspection.id, "idle-worker"),
    ).toBeNull();

    const request = access.archiveRequests.create({
      detectedDiscId: disc.id,
      priority: 25,
    });
    expect(request).toMatchObject({
      detectedDiscId: disc.id,
      priority: 25,
      status: "pending",
    });
    expect(access.archiveJobs.list()).toEqual([]);
    expect(
      access.archiveRequests.create({
        detectedDiscId: disc.id,
        priority: 30,
      }),
    ).toMatchObject({ id: request.id, priority: 30, status: "pending" });

    expect(access.archiveRequests.cancel(request.id)).toMatchObject({
      id: request.id,
      status: "cancelled",
    });
    const replacement = access.archiveRequests.create({
      detectedDiscId: disc.id,
    });
    expect(replacement.id).not.toBe(request.id);
    expect(replacement.status).toBe("pending");
    expect(access.archiveRequests.listRelevantForDetectedDiscs([disc.id]))
      .toEqual([expect.objectContaining({ id: replacement.id })]);
    access.close();
  });

  it("leaves an unrequested completed inspection idle before legacy reconciliation", () => {
    const access = openTestDatabase();
    const legacyDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/legacy",
      isPresent: true,
    });
    const legacyDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: legacyDrive.id,
      discKind: "dvd",
      fingerprint: "legacy-unresolved-fingerprint",
    });
    access.catalog.updateDetectedDiscStatus(legacyDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(legacyDisc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      detectedDiscId: legacyDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Legacy unresolved.iso",
      fingerprint: legacyDisc.fingerprint,
    });
    const currentDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/current",
      isEnabled: true,
      isPresent: true,
    });
    const { inspection } = completeDiscInspection(access, {
      opticalDriveId: currentDrive.id,
      mediaGeneration: "unrequested-current-disc",
      fingerprint: `sha256:${"a".repeat(64)}`,
    });

    expect(
      access.archiveJobs.startForInspection(inspection.id, "idle-worker"),
    ).toBeNull();
    expect(access.archiveJobs.list()).toEqual([]);
    access.close();
  });

  it("creates one Archive Job per started request attempt and transitions requests atomically", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "401",
      fingerprint: "attempt-disc",
    });
    const request = access.archiveRequests.create({
      detectedDiscId: disc.id,
    });

    const first = access.archiveJobs.startForInspection(
      inspection.id,
      "worker-1",
    );
    expect(first).toMatchObject({
      archiveRequestId: request.id,
      attemptOrdinal: 1,
      status: "running",
    });
    expect(
      access.archiveJobs.startForInspection(inspection.id, "worker-2"),
    ).toBeNull();
    const failed = access.archiveJobs.fail(first!, "read failed");
    expect(failed.status).toBe("failed");
    expect(access.archiveRequests.list(["needs_attention"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);

    expect(access.archiveRequests.retry(request.id)).toMatchObject({
      status: "pending",
    });
    const second = access.archiveJobs.startForInspection(
      inspection.id,
      "worker-2",
    );
    expect(second).toMatchObject({
      archiveRequestId: request.id,
      attemptOrdinal: 2,
      status: "running",
    });
    expect(access.archiveRequests.cancel(request.id)).toMatchObject({
      status: "cancellation_requested",
    });
    expect(access.archiveJobs.isCancellationRequested(second!)).toBe(true);
    expect(access.archiveJobs.abort(second!, "operator cancelled")).toMatchObject({
      attemptOrdinal: 2,
      status: "aborted",
    });
    expect(access.archiveJobs.listLatestForRequests([request.id])).toEqual([
      expect.objectContaining({
        id: second!.id,
        attemptOrdinal: 2,
        status: "aborted",
      }),
    ]);
    expect(access.archiveRequests.list(["cancelled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    expect(access.archiveJobs.list()).toEqual([
      expect.objectContaining({ attemptOrdinal: 1, status: "failed" }),
      expect.objectContaining({ attemptOrdinal: 2, status: "aborted" }),
    ]);
    access.close();
  });

  it.each(persistedClassificationVectors)(
    "persists the shared $name classification vector",
    ({ category, scsiStatus, hostStatus, driverStatus, senseKey, asc, ascq }) => {
      const access = openTestDatabase();
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/classification-${category}`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `classification-${category}`,
        fingerprint: `classification-${category}`,
      });
      access.archiveRequests.create({ detectedDiscId: disc.id });
      const claim = access.archiveJobs.startForInspection(
        inspection.id,
        `classification-${category}-worker`,
      )!;

      expect(access.archiveJobs.failWithReadFailure(claim, {
        stage: "initial_copy",
        category,
        classifierVersion: "scsi-read-classifier-v2",
        failingLba: 1_024,
        requestedBlockCount: 16,
        retryCount: 0,
        scsiStatus,
        hostStatus,
        driverStatus,
        senseKey,
        asc,
        ascq,
      })).toMatchObject({
        readFailureCategory: category,
        readFailureScsiStatus: scsiStatus,
        readFailureHostStatus: hostStatus,
        readFailureDriverStatus: driverStatus,
      });
      access.close();
    },
  );

  it.each([
    {
      category: "unknown",
      errorMessage: "The Optical Drive returned an unclassified read failure",
      evidence: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 5,
        asc: 32,
        ascq: 0,
      },
    },
    {
      category: "hardware_error",
      errorMessage: "The Optical Drive reported a hardware fault",
      evidence: {
        scsiStatus: 3,
        hostStatus: 0,
        driverStatus: 0x28,
        senseKey: 4,
        asc: 68,
        ascq: 0,
      },
    },
    {
      category: "transport_error",
      errorMessage: "Communication with the Optical Drive failed",
      evidence: {
        scsiStatus: 2,
        hostStatus: 0x13,
        driverStatus: 0,
        senseKey: 3,
        asc: 17,
        ascq: 0,
      },
    },
    {
      category: "protection_error",
      errorMessage: "DVD copy protection or region access failed",
      evidence: {
        scsiStatus: 3,
        hostStatus: 0,
        driverStatus: 0x28,
        senseKey: 5,
        asc: 111,
        ascq: 0x0a,
      },
    },
  ] as const)("keeps $category evidence immutable on the Archive Job attempt that observed it", ({
    category,
    errorMessage,
    evidence,
  }) => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "unknown-read-generation",
      fingerprint: "unknown-read-disc",
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const first = access.archiveJobs.startForInspection(
      inspection.id,
      "worker-1",
    )!;

    expect(
      access.archiveJobs.failWithReadFailure(first, {
        stage: "initial_copy",
        category,
        classifierVersion: "scsi-read-classifier-v2",
        failingLba: 1_024,
        requestedBlockCount: 16,
        retryCount: 2,
        ...evidence,
      }),
    ).toMatchObject({
      status: "failed",
      errorMessage,
      failureDetailVersion: "archive-failure-detail-v1",
      readFailureStage: "initial_copy",
      readFailureCategory: category,
      readFailureClassifierVersion: "scsi-read-classifier-v2",
      readFailureLba: 1_024,
      readFailureRequestedBlockCount: 16,
      readFailureRetryCount: 2,
      readFailureScsiStatus: evidence.scsiStatus,
      readFailureHostStatus: evidence.hostStatus,
      readFailureDriverStatus: evidence.driverStatus,
      readFailureSenseKey: evidence.senseKey,
      readFailureAsc: evidence.asc,
      readFailureAscq: evidence.ascq,
    });

    access.archiveRequests.retry(request.id);
    const second = access.archiveJobs.startForInspection(
      inspection.id,
      "worker-2",
    )!;
    access.archiveJobs.fail(second, "A later attempt failed differently");

    expect(access.archiveJobs.list()).toEqual([
      expect.objectContaining({
        id: first.id,
        attemptOrdinal: 1,
        readFailureLba: 1_024,
        readFailureRetryCount: 2,
      }),
      expect.objectContaining({
        id: second.id,
        attemptOrdinal: 2,
        failureDetailVersion: "archive-failure-detail-v1",
        readFailureStage: null,
        readFailureCategory: null,
        readFailureClassifierVersion: null,
        readFailureLba: null,
        readFailureRequestedBlockCount: null,
        readFailureRetryCount: null,
        readFailureScsiStatus: null,
        readFailureHostStatus: null,
        readFailureDriverStatus: null,
        readFailureSenseKey: null,
        readFailureAsc: null,
        readFailureAscq: null,
      }),
    ]);
    access.close();
  });

  it.each([
    {
      category: "not_ready",
      errorMessage: "The Optical Drive was not ready to read the disc",
      senseKey: 0x02,
      asc: 0x04,
      ascq: 0x01,
    },
    {
      category: "unit_attention",
      errorMessage: "The Optical Drive reported a media change",
      senseKey: 0x06,
      asc: 0x28,
      ascq: 0x00,
    },
  ] as const)(
    "persists exact $category evidence and leaves the Archive Request retryable",
    ({ category, errorMessage, senseKey, asc, ascq }) => {
      const access = openTestDatabase();
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/sr0",
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `${category}-generation`,
        fingerprint: `${category}-disc`,
      });
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const claim = access.archiveJobs.startForInspection(
        inspection.id,
        `${category}-worker`,
      )!;

      expect(access.archiveJobs.failWithReadFailure(claim, {
        stage: "initial_copy",
        category,
        classifierVersion: "scsi-read-classifier-v1",
        failingLba: 2_048,
        requestedBlockCount: 31,
        retryCount: 0,
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey,
        asc,
        ascq,
      })).toMatchObject({
        status: "failed",
        errorMessage,
        failureDetailVersion: "archive-failure-detail-v1",
        readFailureStage: "initial_copy",
        readFailureCategory: category,
        readFailureLba: 2_048,
        readFailureRequestedBlockCount: 31,
        readFailureRetryCount: 0,
        readFailureSenseKey: senseKey,
        readFailureAsc: asc,
        readFailureAscq: ascq,
      });
      expect(access.archiveRequests.list(["needs_attention"])).toEqual([
        expect.objectContaining({ id: request.id }),
      ]);
      expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
      access.close();
    },
  );

  it.each([
    {
      category: "hardware_error",
      evidence: {
        scsiStatus: null,
        hostStatus: null,
        driverStatus: null,
        senseKey: null,
        asc: null,
        ascq: null,
      },
    },
    {
      category: "transport_error",
      evidence: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 3,
        asc: 17,
        ascq: 0,
      },
    },
    {
      category: "protection_error",
      evidence: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 5,
        asc: 33,
        ascq: 0,
      },
    },
  ] as const)("rejects $category evidence that contradicts its category", ({
    category,
    evidence,
  }) => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: `${category}-generation`,
      fingerprint: `${category}-disc`,
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const job = access.archiveJobs.startForInspection(
      inspection.id,
      `${category}-worker`,
    )!;

    expect(() =>
      access.archiveJobs.failWithReadFailure(job, {
        stage: "initial_copy",
        category,
        classifierVersion: "scsi-read-classifier-v1",
        failingLba: 1_024,
        requestedBlockCount: 16,
        retryCount: 2,
        ...evidence,
      }),
    ).toThrow("read failure evidence does not match category");
    expect(access.archiveJobs.list(["running"])).toEqual([
      expect.objectContaining({ id: job.id }),
    ]);
    expect(access.archiveRequests.list(["running"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    access.close();
  });

  it.each([
    { category: "not_ready", senseKey: 0x02, asc: 0x04, ascq: 0x01 },
    { category: "unit_attention", senseKey: 0x06, asc: 0x28, ascq: 0x00 },
    { category: "hardware_error", senseKey: 0x04, asc: 0x44, ascq: 0x00 },
    { category: "protection_error", senseKey: 0x07, asc: 0x27, ascq: 0x00 },
  ] as const)(
    "rejects null required $category evidence at the SQLite boundary",
    ({ category, senseKey, asc, ascq }) => {
      const databasePath = createTestDatabasePath();
      const access = openTestDatabase(databasePath);
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/${category}-constraint`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `${category}-constraint`,
        fingerprint: `${category}-constraint`,
      });
      access.archiveRequests.create({ detectedDiscId: disc.id });
      const job = access.archiveJobs.startForInspection(
        inspection.id,
        `${category}-constraint-worker`,
      )!;
      access.archiveJobs.failWithReadFailure(job, {
        stage: "initial_copy",
        category,
        classifierVersion: "scsi-read-classifier-v1",
        failingLba: 1_024,
        requestedBlockCount: 16,
        retryCount: 2,
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey,
        asc,
        ascq,
      });
      access.close();

      const sqlite = new DatabaseSync(databasePath);
      const constraint = /archive_jobs_read_failure_category_evidence_check/;
      expect(() =>
        sqlite.prepare(`
          update archive_jobs
          set read_failure_scsi_status = null,
              read_failure_host_status = null,
              read_failure_driver_status = null
          where id = ?
        `).run(job.id),
      ).toThrow(constraint);
      expect(() =>
        sqlite.prepare(`
          update archive_jobs
          set read_failure_sense_key = null
          where id = ?
        `).run(job.id),
      ).toThrow(constraint);
      sqlite.close();
    },
  );

  it("persists out-of-range evidence without relabeling it as disc damage", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "out-of-range-generation",
      fingerprint: "out-of-range-disc",
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const job = access.archiveJobs.startForInspection(
      inspection.id,
      "boundary-worker",
    )!;

    expect(access.archiveJobs.failWithReadFailure(job, {
      stage: "initial_copy",
      category: "out_of_range",
      classifierVersion: "scsi-read-classifier-v1",
      failingLba: 2_048,
      requestedBlockCount: 31,
      retryCount: 0,
      scsiStatus: 2,
      hostStatus: 0,
      driverStatus: 8,
      senseKey: 5,
      asc: 33,
      ascq: 0,
    })).toMatchObject({
      status: "failed",
      errorMessage:
        "The Optical Drive reported a readable-boundary disagreement",
      failureDetailVersion: "archive-failure-detail-v1",
      readFailureCategory: "out_of_range",
      readFailureLba: 2_048,
      readFailureSenseKey: 5,
      readFailureAsc: 33,
      readFailureAscq: 0,
    });
    expect(access.archiveRequests.list(["needs_attention"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    access.close();
  });

  it("continues an Archive Request on another matching Optical Drive", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isEnabled: true,
      isPresent: true,
    });
    const fingerprint = `dvdmeta-sha256:${"4".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const first = completeDiscInspection(access, {
      opticalDriveId: firstDrive.id,
      mediaGeneration: "generation-1",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
      volumeLabel: "MATCHING_DISC",
    });
    const request = access.archiveRequests.create({
      detectedDiscId: first.disc.id,
    });
    const firstAttempt = access.archiveJobs.startForInspection(
      first.inspection.id,
      "worker-1",
    )!;
    access.archiveJobs.fail(firstAttempt, "unreadable sector");
    const inconsistentSourceObservation = completeDiscInspection(access, {
      opticalDriveId: firstDrive.id,
      mediaGeneration: "later-inconsistent-source-observation",
      fingerprint,
      scanData,
      sizeBytes: 5 * 2_048,
      volumeLabel: "MATCHING_DISC",
    });
    expect(inconsistentSourceObservation.disc.id).toBe(first.disc.id);

    const second = completeDiscInspection(access, {
      opticalDriveId: secondDrive.id,
      mediaGeneration: "generation-2",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
      volumeLabel: "MATCHING_DISC",
    });
    expect(access.archiveRequests.create({ detectedDiscId: second.disc.id }))
      .toMatchObject({
        id: request.id,
        detectedDiscId: first.disc.id,
        status: "pending",
      });
    expect(
      access.archiveRequests.hasPendingRequestForDetectedDiscFingerprint(
        second.disc.id,
      ),
    ).toBe(true);
    const secondAttempt = access.archiveJobs.startForInspection(
      second.inspection.id,
      "worker-2",
    );

    expect(secondAttempt).toMatchObject({
      archiveRequestId: request.id,
      attemptOrdinal: 2,
      detectedDiscId: second.disc.id,
      status: "running",
    });
    const attempts = access.archiveJobs.list();
    expect(attempts.map(({ id, detectedDiscId }) => ({ id, detectedDiscId })))
      .toEqual([
        { id: firstAttempt.id, detectedDiscId: first.disc.id },
        { id: secondAttempt!.id, detectedDiscId: second.disc.id },
      ]);
    expect(
      access.catalog
        .listDetectedDiscs(undefined, {
          ids: attempts.map(({ detectedDiscId }) => detectedDiscId),
        })
        .map(({ id, opticalDriveId }) => ({ id, opticalDriveId })),
    ).toEqual([
      { id: first.disc.id, opticalDriveId: firstDrive.id },
      { id: second.disc.id, opticalDriveId: secondDrive.id },
    ]);
    expect(JSON.stringify(attempts)).not.toContain("/dev/sr");
    access.close();
  });

  it.each([
    {
      identityCase: "fingerprint",
      fingerprintSuffix: "6",
      sizeBytes: 4 * 2_048,
    },
    {
      identityCase: "declared size",
      fingerprintSuffix: "5",
      sizeBytes: 5 * 2_048,
    },
  ])(
    "does not reuse an Archive Request with mismatched $identityCase",
    ({ fingerprintSuffix, sizeBytes }) => {
      const access = openTestDatabase();
      const firstDrive = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/source",
        isEnabled: true,
        isPresent: true,
      });
      const secondDrive = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/candidate",
        isEnabled: true,
        isPresent: true,
      });
      const fingerprint = `dvdmeta-sha256:${"5".repeat(64)}`;
      const candidateFingerprint =
        `dvdmeta-sha256:${fingerprintSuffix.repeat(64)}`;
      const titleMap = (contentId: string) => ({
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 3_600,
          chapters: 10,
          audioStreams: [],
          subtitles: [],
        }],
      });
      const source = completeDiscInspection(access, {
        opticalDriveId: firstDrive.id,
        mediaGeneration: "source-generation",
        fingerprint,
        scanData: titleMap(fingerprint),
        sizeBytes: 4 * 2_048,
      });
      const request = access.archiveRequests.create({
        detectedDiscId: source.disc.id,
      });
      const firstAttempt = access.archiveJobs.startForInspection(
        source.inspection.id,
        "source-worker",
      )!;
      access.archiveJobs.fail(firstAttempt, "unreadable sector");
      const candidate = completeDiscInspection(access, {
        opticalDriveId: secondDrive.id,
        mediaGeneration: "candidate-generation",
        fingerprint: candidateFingerprint,
        scanData: titleMap(candidateFingerprint),
        sizeBytes,
      });

      const separateRequest = access.archiveRequests.create({
        detectedDiscId: candidate.disc.id,
      });

      expect(separateRequest).toMatchObject({
        detectedDiscId: candidate.disc.id,
        status: "pending",
      });
      expect(separateRequest.id).not.toBe(request.id);
      expect(access.archiveRequests.list(["needs_attention"])).toEqual([
        expect.objectContaining({ id: request.id }),
      ]);
      access.close();
    },
  );

  it("does not bypass cancellation through a matching second Optical Drive", () => {
    const access = openTestDatabase();
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-source",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-candidate",
      isEnabled: true,
      isPresent: true,
    });
    const fingerprint = `dvdmeta-sha256:${"c".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const source = completeDiscInspection(access, {
      opticalDriveId: firstDrive.id,
      mediaGeneration: "cancel-source-generation",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
    });
    const request = access.archiveRequests.create({
      detectedDiscId: source.disc.id,
    });
    const running = access.archiveJobs.startForInspection(
      source.inspection.id,
      "cancel-source-worker",
    )!;
    expect(access.archiveRequests.cancel(request.id).status)
      .toBe("cancellation_requested");
    const candidate = completeDiscInspection(access, {
      opticalDriveId: secondDrive.id,
      mediaGeneration: "cancel-candidate-generation",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
    });

    expect(access.archiveRequests.create({ detectedDiscId: candidate.disc.id }))
      .toMatchObject({
        id: request.id,
        detectedDiscId: source.disc.id,
        status: "cancellation_requested",
      });
    expect(access.archiveRequests.list()).toHaveLength(1);
    expect(access.archiveJobs.startForInspection(
      candidate.inspection.id,
      "cancel-candidate-worker",
    )).toBeNull();
    expect(access.archiveJobs.isCancellationRequested(running)).toBe(true);
    access.close();
  });

  it("rejects incomplete or mismatched alternate-drive identity evidence", () => {
    const access = openTestDatabase();
    const fingerprint = `dvdmeta-sha256:${"5".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const completeEvidence = ({
      devicePath,
      evidenceFingerprint,
      evidenceScanData,
      mediaGeneration,
      totalBytes,
    }: {
      devicePath: string;
      evidenceFingerprint: string;
      evidenceScanData?: unknown;
      mediaGeneration: string;
      totalBytes?: number;
    }) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath,
        isEnabled: true,
        isPresent: true,
      });
      return {
        ...completeDiscInspection(access, {
          fingerprint: evidenceFingerprint,
          mediaGeneration,
          opticalDriveId: drive.id,
          scanData: evidenceScanData,
          sizeBytes: totalBytes,
          volumeLabel: "IDENTITY_EVIDENCE",
        }),
        drive,
      };
    };
    const source = completeEvidence({
      devicePath: "/dev/source",
      evidenceFingerprint: fingerprint,
      evidenceScanData: scanData,
      mediaGeneration: "source-generation",
      totalBytes: 4 * 2_048,
    });
    const request = access.archiveRequests.create({
      detectedDiscId: source.disc.id,
    });
    const missingTitleMap = completeEvidence({
      devicePath: "/dev/missing-title-map",
      evidenceFingerprint: fingerprint,
      mediaGeneration: "missing-title-map-generation",
      totalBytes: 4 * 2_048,
    });
    const wrongSize = completeEvidence({
      devicePath: "/dev/wrong-size",
      evidenceFingerprint: fingerprint,
      evidenceScanData: scanData,
      mediaGeneration: "wrong-size-generation",
      totalBytes: 5 * 2_048,
    });
    const otherFingerprint = `dvdmeta-sha256:${"6".repeat(64)}`;
    const mismatchedFingerprint = completeEvidence({
      devicePath: "/dev/wrong-fingerprint",
      evidenceFingerprint: otherFingerprint,
      evidenceScanData: {
        ...scanData,
        contentId: otherFingerprint,
      },
      mediaGeneration: "wrong-fingerprint-generation",
      totalBytes: 4 * 2_048,
    });

    for (const candidate of [
      missingTitleMap,
      wrongSize,
      mismatchedFingerprint,
    ]) {
      expect(
        access.archiveJobs.startForInspection(
          candidate.inspection.id,
          `worker-${candidate.drive.devicePath}`,
        ),
      ).toBeNull();
    }
    expect(access.archiveJobs.list()).toEqual([]);
    expect(access.archiveRequests.list(["pending"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    access.close();
  });

  it("rejects ambiguous matching requests before starting an Archive Job", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const fingerprint = `dvdmeta-sha256:${"7".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const completeEvidence = (devicePath: string, mediaGeneration: string) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath,
        isEnabled: true,
        isPresent: true,
      });
      return completeDiscInspection(access, {
        fingerprint,
        mediaGeneration,
        opticalDriveId: drive.id,
        scanData,
        sizeBytes: 4 * 2_048,
        volumeLabel: "AMBIGUOUS_DISC",
      });
    };
    const first = completeEvidence("/dev/request-source-1", "generation-1");
    const second = completeEvidence("/dev/request-source-2", "generation-2");
    const candidate = completeEvidence("/dev/candidate", "generation-3");
    access.archiveRequests.create({ detectedDiscId: first.disc.id });
    const legacyWriter = new DatabaseSync(databasePath);
    try {
      // Older versions could leave both pending when neither request had run.
      legacyWriter.prepare("UPDATE detected_discs SET status = 'approved' WHERE id = ?")
        .run(second.disc.id);
      legacyWriter.prepare(`
        INSERT INTO archive_requests (id, detected_disc_id, created_at, updated_at)
        VALUES ('legacy-ambiguous-request', ?, 1, 1)
      `).run(second.disc.id);
    } finally {
      legacyWriter.close();
    }

    expect(() =>
      access.archiveJobs.startForInspection(
        candidate.inspection.id,
        "ambiguous-worker",
      )
    ).toThrow("Disc identity matches multiple pending Archive Requests");
    expect(access.archiveJobs.list()).toEqual([]);
    access.close();
  });

  it("flushes coalesced Archive Job progress on failure, abort, and recovery", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T06:00:00.000Z"));
    const access = openTestDatabase();
    const startAttempt = (index: number) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/archive-progress-${index}`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `archive-progress-${index}`,
        fingerprint: `archive-progress-${index}`,
      });
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const claim = access.archiveJobs.startForInspection(
        inspection.id,
        `archive-progress-worker-${index}`,
      )!;
      return { claim, request };
    };

    const failed = startAttempt(1);
    access.archiveJobs.updateProgress(failed.claim, {
      phase: "copying",
      progressPercent: 10,
    });
    access.archiveJobs.updateProgress(failed.claim, {
      phase: "copying",
      progressPercent: 11,
    });
    expect(access.archiveJobs.fail(failed.claim, "copy failed")).toMatchObject({
      status: "failed",
      progressPhase: "copying",
      progressPercent: 11,
    });

    const aborted = startAttempt(2);
    access.archiveJobs.updateProgress(aborted.claim, {
      phase: "verifying",
      progressPercent: 40,
    });
    access.archiveJobs.updateProgress(aborted.claim, {
      phase: "verifying",
      progressPercent: 41,
    });
    access.archiveRequests.cancel(aborted.request.id);
    expect(
      access.archiveJobs.abort(aborted.claim, "operator cancelled"),
    ).toMatchObject({
      status: "aborted",
      progressPhase: "verifying",
      progressPercent: 41,
    });

    const expired = startAttempt(3);
    access.archiveJobs.updateProgress(expired.claim, {
      phase: "copying",
      progressPercent: 70,
    });
    access.archiveJobs.updateProgress(expired.claim, {
      phase: "copying",
      progressPercent: 71,
    });
    vi.advanceTimersByTime(ARCHIVE_JOB_LEASE_DURATION_MS + 1);
    expect(access.archiveJobs.recoverExpiredClaims()).toEqual([
      expect.objectContaining({
        id: expired.claim.id,
        status: "failed",
        progressPhase: "copying",
        progressPercent: 71,
      }),
    ]);
    access.close();
  });

  it("tracks Archive Job forward progress separately from lease renewal", () => {
    vi.useFakeTimers();
    const startedAt = new Date("2026-08-20T20:04:10.000Z");
    vi.setSystemTime(startedAt);
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/archive-forward-progress",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "archive-forward-progress",
      fingerprint: "archive-forward-progress",
    });
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "archive-forward-progress-worker",
    )!;

    expect(claim).toMatchObject({
      progressBytes: 0,
      progressEtaSeconds: null,
      lastProgressAt: startedAt,
    });

    vi.advanceTimersByTime(20_000);
    const renewed = access.archiveJobs.renewClaim(claim);
    expect(renewed.updatedAt).toEqual(new Date("2026-08-20T20:04:30.000Z"));
    expect(renewed.lastProgressAt).toEqual(startedAt);

    vi.advanceTimersByTime(40_000);
    const advanced = access.archiveJobs.updateProgress(claim, {
      phase: "copying",
      progressPercent: 9,
      progressBytes: 638_000_000,
      etaSeconds: 420,
    });
    expect(advanced).toMatchObject({
      progressBytes: 638_000_000,
      progressEtaSeconds: 420,
      lastProgressAt: new Date("2026-08-20T20:05:10.000Z"),
    });
    const advancedClaim: RunningArchiveJob = {
      ...advanced,
      status: "running",
      claimToken: claim.claimToken,
    };
    vi.advanceTimersByTime(100);
    const coalesced = access.archiveJobs.updateProgress(advancedClaim, {
      phase: "copying",
      progressPercent: 9,
      progressBytes: 638_001_024,
      etaSeconds: 419,
    });
    expect(coalesced.updatedAt).toEqual(advanced.updatedAt);
    expect(coalesced).toMatchObject({
      progressBytes: 638_001_024,
      progressEtaSeconds: 419,
      lastProgressAt: new Date("2026-08-20T20:05:10.100Z"),
    });

    vi.advanceTimersByTime(20_000);
    access.archiveJobs.renewClaim(claim);
    vi.advanceTimersByTime(40_000);
    const unchanged = access.archiveJobs.updateProgress(claim, {
      phase: "copying",
      progressPercent: 9,
      progressBytes: 638_000_000,
    });
    expect(unchanged.updatedAt).toEqual(new Date("2026-08-20T20:06:10.100Z"));
    expect(unchanged.progressEtaSeconds).toBeNull();
    expect(unchanged.lastProgressAt).toEqual(
      new Date("2026-08-20T20:05:10.100Z"),
    );

    vi.advanceTimersByTime(20_000);
    access.archiveJobs.renewClaim(claim);
    vi.advanceTimersByTime(40_000);
    expect(
      access.archiveJobs.updateProgress(claim, {
        phase: "copying",
        progressPercent: 9,
        progressBytes: 638_002_048,
      }),
    ).toMatchObject({
      progressBytes: 638_002_048,
      progressEtaSeconds: null,
      lastProgressAt: new Date("2026-08-20T20:07:10.100Z"),
    });
    expect(() => access.archiveJobs.updateProgress(claim, {
      phase: "copying",
      progressPercent: 9,
      etaSeconds: -1,
    })).toThrow("etaSeconds must be a non-negative safe integer or null");
    access.archiveJobs.updateProgress(claim, {
      phase: "copying",
      progressPercent: 9,
      etaSeconds: 300,
    });
    expect(
      access.archiveJobs.abort(claim, "Archive cancelled by test"),
    ).toMatchObject({ progressEtaSeconds: null, status: "aborted" });
    access.close();
  });

  it("publishes archive provenance and fulfills matching request intent atomically", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "501",
      fingerprint: "publication-disc",
      sizeBytes: 2_048,
    });
    const request = access.archiveRequests.create({
      detectedDiscId: disc.id,
    });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "publisher",
    )!;
    expect(claim.discInspectionId).toBe(inspection.id);
    access.archiveJobs.updateProgress(claim, {
      phase: "copying",
      progressPercent: 60,
    });

    expect(() => access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/publication.iso",
      sizeBytes: 2_048,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
      integrityEvidence: {
        integrity: "clean_read",
        policyVersion: "",
        badSectorCount: 0,
        badAreaCount: 0,
        badSectorRanges: [],
      },
    })).toThrow(DomainInvariantError);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    expect(access.archiveJobs.list(["running"])).toEqual([
      expect.objectContaining({ id: claim.id }),
    ]);

    const validBoundaryEvidence =
      createNormalDvdArchiveBoundaryEvidenceForTest(2_048);
    const invalidBoundaryEvidence = [
      {},
      { ...validBoundaryEvidence, policyVersion: "x".repeat(129) },
      { ...validBoundaryEvidence, publishedSizeBytes: 999 },
      { ...validBoundaryEvidence, reportedSizeBytes: 9_000_000_001 },
      { ...validBoundaryEvidence, excludedSectorCount: 1 },
    ];
    for (const boundaryEvidence of invalidBoundaryEvidence) {
      expect(() => access.archiveJobs.publish(claim, {
        archivePath: "/media/originals/publication.iso",
        boundaryEvidence: boundaryEvidence as never,
        sizeBytes: 2_048,
        integrityEvidence: createCleanReadArchiveIntegrityEvidence(
          "dvd-recovery-v1",
        ),
      })).toThrow(DomainInvariantError);
      expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    }

    expect(() => access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/publication.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4_096),
      sizeBytes: 4_096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    })).toThrow(DomainInvariantError);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);

    const completed = access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/publication.iso",
      boundaryEvidence: validBoundaryEvidence,
      sizeBytes: 2_048,
      integrityEvidence: {
        integrity: "clean_read",
        policyVersion: "dvd-recovery-v1",
        badSectorCount: 0,
        badAreaCount: 0,
        badSectorRanges: [],
      },
    });
    expect(completed).toMatchObject({
      originalDiscArchiveId: expect.any(String),
      progressPercent: 100,
      status: "completed",
    });
    expect(access.archiveRequests.list(["fulfilled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    expect(access.catalog.listDetectedDiscs(["archived"])).toEqual([
      expect.objectContaining({ id: disc.id }),
    ]);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        archivePath: "/media/originals/publication.iso",
        fingerprint: "publication-disc",
        boundaryPolicyVersion: "dvd-archive-boundary-v2",
        boundaryReportedSizeBytes: 2_048,
        boundaryPublishedSizeBytes: 2_048,
        boundaryExcludedSectorCount: 0,
        boundaryFirstExcludedLba: 1,
        boundaryMaximumReferencedLba: null,
        boundaryReadFailureClassifierVersion: "scsi-read-classifier-v2",
        boundaryReadFailureScsiStatus: 2,
        boundaryReadFailureHostStatus: 0,
        boundaryReadFailureDriverStatus: 8,
        boundaryReadFailureSenseResponseCode: 0x72,
        boundaryReadFailureSenseKey: 0x05,
        boundaryReadFailureAsc: 0x21,
        boundaryReadFailureAscq: 0,
        integrity: "clean_read",
        integrityPolicyVersion: "dvd-recovery-v1",
        badSectorCount: 0,
        badAreaCount: 0,
        badSectorRanges: [],
      }),
    ]);
    expect(() => access.archiveJobs.fail(claim, "stale failure")).toThrow(
      StaleJobAttemptError,
    );
    access.close();
  });

  it("creates a fresh re-archive generation without adopting or overwriting its source", () => {
    const access = openTestDatabase();
    const fingerprint = `dvdmeta-sha256:${"9".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 5_400,
        chapters: 12,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const sourceDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/rearchive-source",
      isEnabled: true,
      isPresent: true,
    });
    const sourceDisc = completeDiscInspection(access, {
      opticalDriveId: sourceDrive.id,
      mediaGeneration: "rearchive-source-generation",
      fingerprint,
      scanData,
      sizeBytes: 4_096,
      volumeLabel: "SYNTHETIC_FEATURE",
    });
    const sourceRequest = access.archiveRequests.create({
      detectedDiscId: sourceDisc.disc.id,
    });
    const sourceClaim = access.archiveJobs.startForInspection(
      sourceDisc.inspection.id,
      "source-publisher",
    )!;
    const sourceJob = access.archiveJobs.publish(sourceClaim, {
      archivePath: "/media/originals/synthetic-source.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4_096),
      sizeBytes: 4_096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });
    const sourceArchive = access.catalog.listOriginalDiscArchives({
      ids: [sourceJob.originalDiscArchiveId!],
    })[0]!;
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic feature",
    });
    const sourceSelection = access.catalog.createDiscSelection({
      originalDiscArchiveId: sourceArchive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, sourceArchive.id);
    access.discInspections.clearCurrent({
      opticalDriveId: sourceDrive.id,
    });

    const request = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000347",
      sourceArchiveId: sourceArchive.id,
    });
    expect(request).toMatchObject({
      detectedDiscId: sourceArchive.detectedDiscId,
      rearchiveSourceArchiveId: sourceArchive.id,
      status: "pending",
    });
    expect(access.archiveRequests.waitingStatus(request.id)).toMatchObject({
      code: "matching_disc_required",
    });
    expect(access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000348",
      sourceArchiveId: sourceArchive.id,
    })).toMatchObject({ id: request.id });

    const wrongFingerprint = `dvdmeta-sha256:${"8".repeat(64)}`;
    const wrongDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/rearchive-wrong-disc",
      isEnabled: true,
      isPresent: true,
    });
    const wrongDisc = completeDiscInspection(access, {
      opticalDriveId: wrongDrive.id,
      mediaGeneration: "rearchive-wrong-generation",
      fingerprint: wrongFingerprint,
      scanData: { ...scanData, contentId: wrongFingerprint },
      sizeBytes: 4_096,
      volumeLabel: "SYNTHETIC_FEATURE",
    });
    expect(access.archiveJobs.startForInspection(
      wrongDisc.inspection.id,
      "wrong-disc-worker",
    )).toBeNull();
    expect(access.archiveRequests.waitingStatus(request.id)).toMatchObject({
      code: "matching_disc_required",
    });

    const matchingDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/rearchive-matching-disc",
      isEnabled: true,
      isPresent: true,
    });
    const matchingDisc = completeDiscInspection(access, {
      opticalDriveId: matchingDrive.id,
      mediaGeneration: "rearchive-matching-generation",
      fingerprint,
      scanData,
      sizeBytes: 4_096,
      volumeLabel: "SYNTHETIC_FEATURE",
    });
    expect(matchingDisc.disc.status).toBe("archived");
    expect(access.archiveRequests.waitingStatus(request.id)).toMatchObject({
      code: "ready_for_archive_worker",
    });
    const failedClaim = access.archiveJobs.startForInspection(
      matchingDisc.inspection.id,
      "rearchive-worker-1",
    )!;
    access.archiveJobs.fail(failedClaim, "Synthetic fresh-copy failure");
    expect(access.catalog.listOriginalDiscArchives()).toHaveLength(1);
    expect(access.archiveRequests.find(request.id)?.status)
      .toBe("needs_attention");

    access.archiveRequests.retry(request.id);
    const successfulClaim = access.archiveJobs.startForInspection(
      matchingDisc.inspection.id,
      "rearchive-worker-2",
    )!;
    const completed = access.archiveJobs.publish(successfulClaim, {
      archivePath: "/media/originals/synthetic-fresh-generation.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4_096),
      sizeBytes: 4_096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });
    const replacement = access.catalog.listOriginalDiscArchives({
      ids: [completed.originalDiscArchiveId!],
    })[0]!;
    expect(replacement).toMatchObject({
      rearchiveSourceArchiveId: sourceArchive.id,
      archivePath: "/media/originals/synthetic-fresh-generation.iso",
      catalogReviewOutcome: "needs_review",
      catalogReviewedAt: null,
    });
    expect(access.catalog.listOriginalDiscArchives({
      ids: [sourceArchive.id],
    })[0]).toMatchObject({
      archivePath: "/media/originals/synthetic-source.iso",
      catalogReviewOutcome: "reviewed_with_selections",
    });
    expect(access.catalog.listDiscSelections({ ids: [sourceSelection.id] }))
      .toEqual([
        expect.objectContaining({
          id: sourceSelection.id,
          originalDiscArchiveId: sourceArchive.id,
        }),
      ]);

    const cancelled = access.archiveRequests.submitRearchive({
      mutationKey: "00000000-0000-4000-8000-000000000349",
      sourceArchiveId: replacement.id,
    });
    expect(access.archiveRequests.cancel(cancelled.id).status)
      .toBe("cancelled");
    expect(access.catalog.listOriginalDiscArchives()).toHaveLength(2);
    expect(access.archiveRequests.find(sourceRequest.id)?.status)
      .toBe("fulfilled");
    access.close();
  });

  it("resolves Archive Request replay before closed DVD evidence admission", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/evidence-request-replay",
      isEnabled: true,
      isPresent: true,
    });
    const first = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "evidence-request-replay-first",
      fingerprint: "evidence-request-replay-first",
      sizeBytes: 2_048,
    });
    const second = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "evidence-request-replay-second",
      fingerprint: "evidence-request-replay-second",
      sizeBytes: 2_048,
    });
    access.close();

    const mutationKey = "00000000-0000-4000-8000-000000000408";
    const blockedMutationKey = "00000000-0000-4000-8000-000000000409";
    const reuseMutationKey = "00000000-0000-4000-8000-000000000415";
    const reactivationMutationKey =
      "00000000-0000-4000-8000-000000000416";
    const requestId = "evidence-request-replay-request";
    const reactivationRequestId = "evidence-request-reactivation-request";
    const createdAt = new Date(1).toISOString();
    const semanticInput = JSON.stringify({
      detectedDiscId: first.disc.id,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
    });
    const outcome = {
      id: requestId,
      detectedDiscId: first.disc.id,
      rearchiveSourceArchiveId: null,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      status: "pending",
      priority: 0,
      cancellationRequestedAt: null,
      fulfilledAt: null,
      cancelledAt: null,
      createdAt,
      updatedAt: createdAt,
    };
    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare(`
      INSERT INTO archive_requests (
        id, detected_disc_id, evidence_format, status, priority,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', 0, 1, 1)
    `).run(requestId, first.disc.id, DVD_RECOVERY_EVIDENCE_FORMAT);
    sqlite.prepare(`
      INSERT INTO archive_requests (
        id, detected_disc_id, evidence_format, status, priority,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'needs_attention', 0, 1, 1)
    `).run(
      reactivationRequestId,
      second.disc.id,
      DVD_RECOVERY_EVIDENCE_FORMAT,
    );
    sqlite.prepare(`
      INSERT INTO mutation_invocations (
        key, operation, semantic_input, outcome, created_at
      ) VALUES (?, 'archive_request.submit', ?, ?, 1)
    `).run(mutationKey, semanticInput, JSON.stringify(outcome));
    sqlite.close();

    const gatedAccess = openTestDatabase(databasePath);
    expect(gatedAccess.archiveRequests.submit({
      mutationKey,
      detectedDiscId: first.disc.id,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
    })).toMatchObject({
      id: requestId,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      createdAt: new Date(1),
    });
    expect(() => gatedAccess.archiveRequests.submit({
      mutationKey,
      detectedDiscId: second.disc.id,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
    })).toThrow(MutationKeyConflictError);
    expect(() => gatedAccess.archiveRequests.submit({
      mutationKey: blockedMutationKey,
      detectedDiscId: first.disc.id,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
    })).toThrow(DvdRecoveryEvidenceAdmissionClosedError);
    expect(() => gatedAccess.archiveRequests.submit({
      mutationKey: reuseMutationKey,
      detectedDiscId: first.disc.id,
    })).toThrow(DvdRecoveryEvidenceAdmissionClosedError);
    expect(() => gatedAccess.archiveRequests.submit({
      mutationKey: reactivationMutationKey,
      detectedDiscId: second.disc.id,
    })).toThrow(DvdRecoveryEvidenceAdmissionClosedError);
    expect(gatedAccess.archiveRequests.find(reactivationRequestId as ArchiveRequestId))
      .toMatchObject({
        evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
        status: "needs_attention",
      });
    gatedAccess.close();

    const replayCheck = new DatabaseSync(databasePath);
    expect(replayCheck.prepare(`
      SELECT key
      FROM mutation_invocations
      WHERE key IN (?, ?, ?, ?)
      ORDER BY key
    `).all(
      mutationKey,
      blockedMutationKey,
      reuseMutationKey,
      reactivationMutationKey,
    )).toEqual([{ key: mutationKey }]);
    replayCheck.close();
  });

  it("resolves Encode Job mutation replay before current DVD evidence gates", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/evidence-encode-replay",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "evidence-encode-replay",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Evidence Encode Replay.iso",
      fingerprint: "evidence-encode-replay",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Evidence Encode Replay",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const profile = access.encodingProfiles.create({
      key: "evidence-encode-replay",
      displayName: "Evidence encode replay",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    completeCatalogReview(access, archive.id);
    const enqueueMutationKey = "00000000-0000-4000-8000-000000000410";
    const requeueMutationKey = "00000000-0000-4000-8000-000000000411";
    const blockedEnqueueKey = "00000000-0000-4000-8000-000000000412";
    const blockedRequeueKey = "00000000-0000-4000-8000-000000000413";
    const enqueueInput = {
      mutationKey: enqueueMutationKey,
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Evidence Encode Replay.mkv",
    };
    const enqueued = access.encodeJobs.enqueue(enqueueInput);
    access.encodeJobs.requestCancellation(enqueued.id);
    const requeued = access.encodeJobs.requeue(enqueued.id, {
      mutationKey: requeueMutationKey,
    });
    access.encodeJobs.requestCancellation(enqueued.id);
    const claimProfile = access.encodingProfiles.create({
      key: "evidence-encode-claim",
      displayName: "Evidence encode claim",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: claimProfile.id,
      outputPath: "/media/movies/Evidence Encode Claim.mkv",
    });
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "evidence-encode-replay",
    );
    removeDvdArchiveEvidenceHeaderForTest(databasePath, archive.id);

    expect(access.encodeJobs.enqueue(enqueueInput)).toEqual(enqueued);
    expect(() => access.encodeJobs.enqueue({
      ...enqueueInput,
      outputPath: "/media/movies/Evidence Encode Replay changed.mkv",
    })).toThrow(MutationKeyConflictError);
    expect(access.encodeJobs.requeue(enqueued.id, {
      mutationKey: requeueMutationKey,
    })).toEqual(requeued);
    expect(() => access.encodeJobs.requeue(enqueued.id, {
      mutationKey: requeueMutationKey,
      priority: 1,
    })).toThrow(MutationKeyConflictError);
    expect(() => access.encodeJobs.enqueue({
      ...enqueueInput,
      mutationKey: blockedEnqueueKey,
    })).toThrow(DvdRecoveryEvidenceEncodingUnavailableError);
    expect(() => access.encodeJobs.requeue(enqueued.id, {
      mutationKey: blockedRequeueKey,
    })).toThrow(DvdRecoveryEvidenceEncodingUnavailableError);
    expect(() => access.encodeJobs.resolveQueueLogicalJobs({
      discSelectionIds: [selection.id],
      encodingProfileId: profile.id,
    })).toThrow(DvdRecoveryEvidenceEncodingUnavailableError);
    expect(access.encodeJobs.listQueueDiscSelections({
      historyGroup: "not_encoded",
      limit: 10,
    })).toMatchObject({ selections: [], total: 0 });
    expect(access.encodeJobs.claimNext("headerless-evidence-worker")).toBeNull();
    access.close();

    const replayCheck = new DatabaseSync(databasePath);
    expect(replayCheck.prepare(`
      SELECT key
      FROM mutation_invocations
      WHERE key IN (?, ?, ?, ?)
      ORDER BY key
    `).all(
      enqueueMutationKey,
      requeueMutationKey,
      blockedEnqueueKey,
      blockedRequeueKey,
    )).toEqual([
      { key: enqueueMutationKey },
      { key: requeueMutationKey },
    ]);
    replayCheck.close();
  });

  it("rejects an Archive Recovery work reservation for a different archive", () => {
    const databasePath = createTestDatabasePath();
    const first = createDiscSelectionCorrectionFixture({
      databasePath,
      key: "recovery-work-pair-first",
      contentIdFill: "a",
    });
    first.access.close();
    const second = createDiscSelectionCorrectionFixture({
      databasePath,
      key: "recovery-work-pair-second",
      contentIdFill: "b",
    });
    second.access.close();
    const firstRecoveryId =
      "recovery-work-pair-first" as ArchiveRecoveryId;
    const secondRecoveryId =
      "recovery-work-pair-second" as ArchiveRecoveryId;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      first.archive.id,
      "recovery-work-pair-first",
      { archiveRecoveryId: firstRecoveryId },
    );
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      second.archive.id,
      "recovery-work-pair-second",
      { archiveRecoveryId: secondRecoveryId },
    );

    const sqlite = new DatabaseSync(databasePath);
    expect(() => sqlite.prepare(`
      INSERT INTO archive_recovery_work (
        archive_recovery_id, original_disc_archive_id, attempt_id, status,
        requested_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'requested', 1, 1, 1)
    `).run(
      firstRecoveryId,
      second.archive.id,
      `${firstRecoveryId}:attempt:1`,
    )).toThrow(/foreign key/i);
    expect(sqlite.prepare(`
      SELECT archive_recovery_id
      FROM archive_recovery_work
    `).all()).toEqual([]);
    sqlite.close();
  });

  it("rejects invalid Archive Recovery fault and Stop persistence shapes", () => {
    const databasePath = createTestDatabasePath();
    const fixture = createDiscSelectionCorrectionFixture({
      databasePath,
      key: "recovery-persistence-shape",
    });
    const recoveryId = "recovery-persistence-shape" as ArchiveRecoveryId;
    fixture.access.close();
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      fixture.archive.id,
      "recovery-persistence-shape",
      { archiveRecoveryId: recoveryId },
    );

    const sqlite = new DatabaseSync(databasePath);
    try {
      expect(() => sqlite.prepare(`UPDATE archive_recoveries
        SET status = 'faulted', fault_code = 'UNKNOWN_FAULT'
        WHERE id = ?`).run(recoveryId)).toThrow(/check constraint/i);
      expect(() => sqlite.prepare(`UPDATE archive_recoveries
        SET stop_operation_id = 'synthetic-stop', stop_requested_at = 1
        WHERE id = ?`).run(recoveryId)).toThrow(/check constraint/i);
      expect(sqlite.prepare(`SELECT status, stop_operation_id, fault_code
        FROM archive_recoveries WHERE id = ?`).get(recoveryId)).toEqual({
          status: "eligible",
          stop_operation_id: null,
          fault_code: null,
        });
    } finally {
      sqlite.close();
    }
  });

  it("skips an encode-owned verified candidate without starving the queue", () => {
    const databasePath = createTestDatabasePath();
    const blockedKey = "verified-candidate-a-blocked";
    const claimableKey = "verified-candidate-b-claimable";
    const blocked = createDiscSelectionCorrectionFixture({
      databasePath,
      key: blockedKey,
      contentIdFill: "a",
    });
    const claimable = createDiscSelectionCorrectionFixture({
      databasePath,
      key: claimableKey,
      contentIdFill: "b",
    });
    const profile = blocked.access.encodingProfiles.create({
      key: blockedKey,
      displayName: "Verified candidate blocked by Encode work",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const encode = blocked.access.encodeJobs.enqueue({
      discSelectionId: blocked.mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Verified Candidate Blocked.mkv",
    });
    const blockedRecoveryId =
      "verified-candidate-a-blocked-recovery" as ArchiveRecoveryId;
    const claimableRecoveryId =
      "verified-candidate-b-claimable-recovery" as ArchiveRecoveryId;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      blocked.archive.id,
      blockedKey,
      { archiveRecoveryId: blockedRecoveryId },
    );
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      claimable.archive.id,
      claimableKey,
      { archiveRecoveryId: claimableRecoveryId },
    );
    const blockedHeader = blocked.access.catalog.findDvdArchiveEvidenceHeader(
      blocked.archive.id,
    )!;
    const claimableHeader = claimable.access.catalog
      .findDvdArchiveEvidenceHeader(claimable.archive.id)!;
    const sqlite = new DatabaseSync(databasePath);
    const insertVerification = sqlite.prepare(`
      INSERT INTO dvd_disc_verifications (
        id, archive_recovery_id, archive_recovery_attempt_id,
        attempt_ordinal, original_disc_archive_id, disc_inspection_id,
        detected_disc_id, media_generation, source_metadata_fingerprint,
        observed_metadata_fingerprint, checkpoint_revision,
        checkpoint_digest, status, outcome, reasons, findings,
        budget_exhausted, worker_execution_id, claim_token, claimed_at,
        started_at, completed_at, failure_code, created_at, updated_at
      ) VALUES (
        ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 1, ?, 'completed', 'match', '[]', '[]',
        0, ?, NULL, NULL, 1, 1, NULL, 1, 1
      )
    `);
    for (const candidate of [{
      key: blockedKey,
      recoveryId: blockedRecoveryId,
      archive: blocked.archive,
      checkpointDigest: blockedHeader.currentManifestDigest,
    }, {
      key: claimableKey,
      recoveryId: claimableRecoveryId,
      archive: claimable.archive,
      checkpointDigest: claimableHeader.currentManifestDigest,
    }]) {
      insertVerification.run(
        `${candidate.key}-verification`,
        candidate.recoveryId,
        `${candidate.recoveryId}:attempt:1`,
        candidate.archive.id,
        `${candidate.key}-evidence-inspection`,
        candidate.archive.detectedDiscId,
        `${candidate.key}-evidence-generation`,
        candidate.archive.fingerprint,
        candidate.archive.fingerprint,
        candidate.checkpointDigest,
        `${candidate.key}-verification-worker`,
      );
    }
    sqlite.close();

    const claimed = blocked.access.archiveRecoveryWork
      .claimNextVerifiedCandidate("verified-candidate-worker");
    expect(claimed).toMatchObject({
      recovery: { id: claimableRecoveryId, status: "running" },
      claim: {
        archiveRecoveryId: claimableRecoveryId,
        status: "claimed",
        passStartedManifestRevision: 1,
        passObservationCount: 0,
        passPositiveIntervalCount: 0,
        passMinimumIntervalMs: null,
        passMaximumIntervalMs: null,
        passLastObservedAt: null,
      },
    });
    expect(blocked.access.catalog.findArchiveRecoveryById(blockedRecoveryId))
      .toMatchObject({ status: "eligible", work: null });
    expect(blocked.access.encodeJobs.find(encode.id))
      .toMatchObject({ status: "queued" });
    blocked.access.close();
    claimable.access.close();
  });

  it("blocks recovery request and claim when Encode Job work already owns the archive", () => {
    const databasePath = createTestDatabasePath();
    const { access, archive, mistakenSelection } =
      createDiscSelectionCorrectionFixture({
        databasePath,
        key: "encode-first-recovery-exclusion",
      });
    const profile = access.encodingProfiles.create({
      key: "encode-first-recovery-exclusion",
      displayName: "Encode first recovery exclusion",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const queued = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Encode First Recovery Exclusion.mkv",
    });
    const recoveryId =
      "encode-first-recovery" as ArchiveRecoveryId;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "encode-first-recovery-exclusion",
      { archiveRecoveryId: recoveryId },
    );
    expect(access.archiveRecoveryWork.findEncodeWorkConflict(recoveryId))
      .toMatchObject({
        archiveRecovery: { id: recoveryId },
        encodeJobs: [{ id: queued.id, status: "queued" }],
      });

    for (const attempt of [
      () => access.archiveRecoveryWork.request(recoveryId),
      () => access.archiveRecoveryWork.claim(
        recoveryId,
        "encode-first-recovery-worker",
      ),
    ]) {
      expect(attempt).toThrow(EncodeWorkConflictError);
      try {
        attempt();
      } catch (error) {
        expect(error).toMatchObject({
          code: "ENCODE_WORK_CONFLICT",
          current: {
            archiveRecovery: {
              id: recoveryId,
              originalDiscArchiveId: archive.id,
              work: null,
            },
            encodeJobs: [{ id: queued.id, status: "queued" }],
          },
        });
      }
    }
    expect(access.encodeJobs.find(queued.id)).toMatchObject({
      status: "queued",
    });
    expect(access.catalog.findArchiveRecovery(archive.id)).toMatchObject({
      id: recoveryId,
      work: null,
    });

    access.encodeJobs.requestCancellation(queued.id);
    expect(access.archiveRecoveryWork.request(recoveryId)).toMatchObject({
      archiveRecoveryId: recoveryId,
      status: "requested",
    });
    access.close();
  });

  it("blocks enqueue, requeue, and stale claims while recovery owns the archive", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
    const databasePath = createTestDatabasePath();
    const { access, archive, mistakenSelection } =
      createDiscSelectionCorrectionFixture({
        databasePath,
        key: "recovery-first-encode-exclusion",
      });
    const profile = access.encodingProfiles.create({
      key: "recovery-first-encode-exclusion",
      displayName: "Recovery first encode exclusion",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const failed = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Recovery First Encode Exclusion.mkv",
    });
    const failedClaim = access.encodeJobs.claimNext(
      "recovery-first-encode-worker",
    );
    if (failedClaim === null) throw new Error("Expected Encode Job claim");
    access.encodeJobs.fail(failedClaim, "Synthetic Encode failure");
    const staleProfile = access.encodingProfiles.create({
      key: "recovery-first-stale-claim",
      displayName: "Recovery first stale claim",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const stale = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: staleProfile.id,
      outputPath: "/media/movies/Recovery First Stale Claim.mkv",
    });
    const stalePreparationClaim = access.encodeJobs.claimNext(
      "recovery-first-stale-preparation",
    );
    if (stalePreparationClaim === null) {
      throw new Error("Expected stale Encode Job preparation claim");
    }
    access.encodeJobs.fail(
      stalePreparationClaim,
      "Synthetic stale queue preparation",
    );
    const recoveryId =
      "recovery-first-recovery" as ArchiveRecoveryId;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "recovery-first-encode-exclusion",
      { archiveRecoveryId: recoveryId },
    );
    expect(access.archiveRecoveryWork.request(recoveryId)).toMatchObject({
      status: "requested",
      requestedAt: new Date("2026-09-01T12:00:00.000Z"),
    });
    const recoveryClaim = access.archiveRecoveryWork.claim(
      recoveryId,
      "synthetic-recovery-worker",
    );
    expect(recoveryClaim).toMatchObject({
      archiveRecoveryId: recoveryId,
      status: "claimed",
      claimedBy: "synthetic-recovery-worker",
      passStartedManifestRevision: 1,
      passObservationCount: 0,
      passPositiveIntervalCount: 0,
      passMinimumIntervalMs: null,
      passMaximumIntervalMs: null,
      passLastObservedAt: null,
    });

    const enqueueMutationKey =
      "00000000-0000-4000-8000-000000000436";
    const requeueMutationKey =
      "00000000-0000-4000-8000-000000000437";
    for (const attempt of [
      () => access.encodeJobs.enqueue({
        mutationKey: enqueueMutationKey,
        discSelectionId: mistakenSelection.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Recovery First Fresh Encode.mkv",
      }),
      () => access.encodeJobs.requeue(failed.id, {
        mutationKey: requeueMutationKey,
      }),
    ]) {
      expect(attempt).toThrow(EncodeWorkConflictError);
      try {
        attempt();
      } catch (error) {
        expect(error).toMatchObject({
          code: "ENCODE_WORK_CONFLICT",
          current: {
            archiveRecovery: {
              id: recoveryId,
              originalDiscArchiveId: archive.id,
              work: expect.objectContaining({ status: "claimed" }),
            },
            encodeJobs: [],
          },
        });
      }
    }
    expect(access.encodeJobs.find(failed.id)).toMatchObject({
      status: "failed",
    });
    const staleQueue = new DatabaseSync(databasePath);
    staleQueue.prepare(`
      UPDATE encode_jobs
      SET status = 'queued',
          progress_phase = NULL,
          progress_percent = 0,
          progress_eta_seconds = NULL,
          claimed_by = NULL,
          claim_token = NULL,
          claimed_at = NULL,
          started_at = NULL,
          completed_at = NULL,
          error_message = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(Date.now(), stale.id);
    staleQueue.close();
    expect(access.encodeJobs.claimNext("stale-queue-worker")).toBeNull();
    expect(access.encodeJobs.find(stale.id)).toMatchObject({ status: "queued" });

    vi.advanceTimersByTime(ENCODE_JOB_LEASE_DURATION_MS + 1);
    access.close();
    const restarted = openTestDatabase(databasePath);
    expect(() => restarted.encodeJobs.requeue(failed.id, {
      mutationKey: "00000000-0000-4000-8000-000000000438",
    })).toThrow(EncodeWorkConflictError);
    expect(restarted.catalog.findArchiveRecovery(archive.id)).toMatchObject({
      work: expect.objectContaining({
        status: "claimed",
        claimToken: recoveryClaim.claimToken,
      }),
    });
    expect(restarted.archiveRecoveryWork.assertClaim(recoveryClaim))
      .toMatchObject({
        id: recoveryId,
        work: expect.objectContaining({
          claimToken: recoveryClaim.claimToken,
        }),
      });
    expect(restarted.archiveRecoveryWork.release(recoveryClaim)).toMatchObject({
      id: recoveryId,
      work: null,
    });
    expect(() => restarted.archiveRecoveryWork.assertClaim(recoveryClaim))
      .toThrow(StaleJobAttemptError);
    expect(() => restarted.encodeJobs.requeue(failed.id, {
      mutationKey: "00000000-0000-4000-8000-000000000439",
    })).toThrow(DvdRecoveryEvidenceEncodingUnavailableError);

    const replayCheck = new DatabaseSync(databasePath);
    expect(replayCheck.prepare(`
      SELECT key
      FROM mutation_invocations
      WHERE key IN (?, ?, ?)
      ORDER BY key
    `).all(
      enqueueMutationKey,
      requeueMutationKey,
      "00000000-0000-4000-8000-000000000438",
    )).toEqual([]);
    replayCheck.close();
    restarted.close();
  });

  it("keeps queue resolution unavailable across restart when the evidence gate opens", () => {
    const databasePath = createTestDatabasePath();
    const { access, archive, mistakenSelection } =
      createDiscSelectionCorrectionFixture({
        databasePath,
        key: "recovery-queue-resolution",
      });
    const profile = access.encodingProfiles.create({
      key: "recovery-queue-resolution",
      displayName: "Recovery queue resolution",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const failed = access.encodeJobs.enqueue({
      discSelectionId: mistakenSelection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Recovery Queue Resolution.mkv",
    });
    const encodeClaim = access.encodeJobs.claimNext(
      "recovery-queue-resolution-preparation",
    );
    if (encodeClaim === null) throw new Error("Expected Encode Job claim");
    access.encodeJobs.fail(encodeClaim, "Synthetic terminal Encode Job");
    const recoveryId = "recovery-queue-resolution" as ArchiveRecoveryId;
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "recovery-queue-resolution",
      { archiveRecoveryId: recoveryId },
    );
    access.close();

    const assertResolutionConflict = () => {
      const gateOpen = openEncodeExclusionTestDatabase(databasePath);
      try {
        expect(() => gateOpen.encodeJobs.resolveQueueLogicalJobs({
          discSelectionIds: [mistakenSelection.id],
          encodingProfileId: profile.id,
        })).toThrow(EncodeWorkConflictError);
        try {
          gateOpen.encodeJobs.resolveQueueLogicalJobs({
            discSelectionIds: [mistakenSelection.id],
            encodingProfileId: profile.id,
          });
        } catch (error) {
          expect(error).toMatchObject({
            code: "ENCODE_WORK_CONFLICT",
            current: {
              archiveRecovery: {
                id: recoveryId,
                originalDiscArchiveId: archive.id,
                work: { status: "requested" },
              },
              encodeJobs: [],
            },
          });
        }
        expect(gateOpen.encodeJobs.find(failed.id)).toMatchObject({
          status: "failed",
        });
      } finally {
        gateOpen.close();
      }
    };

    const gateOpen = openEncodeExclusionTestDatabase(databasePath);
    expect(gateOpen.archiveRecoveryWork.request(recoveryId)).toMatchObject({
      archiveRecoveryId: recoveryId,
      status: "requested",
    });
    gateOpen.close();
    assertResolutionConflict();
    assertResolutionConflict();
  });

  it.each([
    ["enqueue", "recovery-first", 0, 150],
    ["enqueue", "encode-first", 150, 0],
    ["requeue", "recovery-first", 0, 150],
    ["requeue", "encode-first", 150, 0],
    ["claim", "recovery-first", 0, 150],
    ["claim", "encode-first", 150, 0],
  ] as const)(
    "atomically resolves the %s race with %s ordering",
    async (operation, ordering, recoveryDelayMs, encodeDelayMs) => {
      const databasePath = createTestDatabasePath();
      const { access, archive, mistakenSelection } =
        createDiscSelectionCorrectionFixture({
          databasePath,
          key: `recovery-${operation}-race-${ordering}`,
        });
      const profile = access.encodingProfiles.create({
        key: `recovery-${operation}-race-${ordering}`,
        displayName: `Recovery ${operation} race ${ordering}`,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const recoveryId =
        `recovery-${operation}-race-${ordering}` as ArchiveRecoveryId;
      const existingJob = operation === "enqueue"
        ? null
        : access.encodeJobs.enqueue({
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath:
            `/media/movies/Recovery ${operation} Race ${ordering}.mkv`,
        });
      if (
        operation === "requeue" ||
        (operation === "claim" && ordering === "recovery-first")
      ) {
        const claim = access.encodeJobs.claimNext(
          `recovery-${operation}-race-preparation-${ordering}`,
        );
        if (claim === null) throw new Error("Expected Encode Job claim");
        access.encodeJobs.fail(claim, "Synthetic race predecessor failure");
      }
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        archive.id,
        `recovery-${operation}-race-${ordering}`,
        { archiveRecoveryId: recoveryId },
      );
      access.close();
      const exclusionAccess = openEncodeExclusionTestDatabase(databasePath);

      const encodeOperation: ConcurrentOperation = operation === "enqueue"
        ? {
          operation: "enqueue-encode",
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath:
            `/media/movies/Recovery Enqueue Race Fresh ${ordering}.mkv`,
          delayMs: encodeDelayMs,
        }
        : operation === "requeue"
        ? {
          operation: "requeue-encode",
          encodeJobId: existingJob!.id,
          mutationKey: `recovery-requeue-race-${ordering}`,
          delayMs: encodeDelayMs,
        }
        : ordering === "recovery-first"
        ? {
          operation: "queue-stale-and-claim-encode",
          encodeJobId: existingJob!.id,
          delayMs: encodeDelayMs,
        }
        : { operation: "claim-encode", delayMs: encodeDelayMs };

      const results = await runBarrierWorkers({
        databasePath,
        allowDvdRecoveryEvidenceEncodingForExclusionTest: true,
        mode: "operation",
        operations: [
          {
            operation: "request-archive-recovery",
            archiveRecoveryId: recoveryId,
            delayMs: recoveryDelayMs,
          },
          encodeOperation,
        ],
      });

      if (operation === "claim" && ordering === "encode-first") {
        expect(results[0]).toEqual({
          outcome: "rejected",
          code: "ENCODE_WORK_CONFLICT",
        });
        // Reservation-only fixtures cannot authorize unprepared source claims.
        expect(results[1]).toMatchObject({ outcome: "rejected" });
        expect(
          exclusionAccess.catalog.findArchiveRecovery(archive.id),
        ).toMatchObject({ id: recoveryId, work: null });
        expect(exclusionAccess.encodeJobs.list()).toEqual([
          expect.objectContaining({
            id: existingJob!.id,
            status: "queued",
          }),
        ]);
      } else if (ordering === "recovery-first") {
        expect(results[0]).toEqual({ outcome: "requested", id: recoveryId });
        expect(results[1]).toEqual(operation === "claim"
          ? { outcome: "rejected" }
          : { outcome: "rejected", code: "ENCODE_WORK_CONFLICT" });
        expect(
          exclusionAccess.catalog.findArchiveRecovery(archive.id),
        ).toMatchObject({
          id: recoveryId,
          work: expect.objectContaining({ status: "requested" }),
        });
        expect(exclusionAccess.encodeJobs.list()).toEqual(operation === "enqueue"
          ? []
          : [expect.objectContaining({
            id: existingJob!.id,
            status: operation === "requeue" ? "failed" : "queued",
          })]);
      } else {
        expect(results[0]).toEqual({
          outcome: "rejected",
          code: "ENCODE_WORK_CONFLICT",
        });
        expect(results[1]).toMatchObject({
          outcome: "enqueued",
        });
        expect(
          exclusionAccess.catalog.findArchiveRecovery(archive.id),
        ).toMatchObject({ id: recoveryId, work: null });
        expect(exclusionAccess.encodeJobs.list()).toEqual([
          expect.objectContaining({
            ...(existingJob === null ? {} : { id: existingJob.id }),
            status: "queued",
          }),
        ]);
      }
      exclusionAccess.close();
    },
  );

  it.each([
    ["enqueue", "resume-first", 0, 150],
    ["enqueue", "encode-first", 150, 0],
    ["requeue", "resume-first", 0, 150],
    ["requeue", "encode-first", 150, 0],
    ["claim", "resume-first", 0, 150],
    ["claim", "encode-first", 150, 0],
  ] as const)(
    "atomically resolves the Resume/%s race with %s ordering",
    async (operation, ordering, resumeDelayMs, encodeDelayMs) => {
      const databasePath = createTestDatabasePath();
      const { access, archive, mistakenSelection } =
        createDiscSelectionCorrectionFixture({
          databasePath,
          key: `resume-${operation}-race-${ordering}`,
        });
      const profile = access.encodingProfiles.create({
        key: `resume-${operation}-race-${ordering}`,
        displayName: `Resume ${operation} race ${ordering}`,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const recoveryId =
        `resume-${operation}-race-${ordering}` as ArchiveRecoveryId;
      const existingJob = operation === "enqueue"
        ? null
        : access.encodeJobs.enqueue({
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath: `/media/movies/Resume ${operation} Race ${ordering}.mkv`,
        });
      if (
        operation === "requeue" ||
        (operation === "claim" && ordering === "resume-first")
      ) {
        const claim = access.encodeJobs.claimNext(
          `resume-${operation}-race-preparation-${ordering}`,
        );
        if (claim === null) throw new Error("Expected Encode Job claim");
        access.encodeJobs.fail(claim, "Synthetic race predecessor failure");
      }
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        archive.id,
        `resume-${operation}-race-${ordering}`,
        { archiveRecoveryId: recoveryId },
      );
      const recovery = access.catalog.findArchiveRecovery(archive.id);
      const checkpoint = access.catalog.findDvdArchiveEvidenceHeader(
        archive.id,
      );
      if (recovery === null || checkpoint === null) {
        throw new Error("Expected resumable Archive Recovery");
      }
      access.dvdRecoveryStorage.record({
        contractVersion: "dvd-recovery-storage-preflight-v1",
        status: "supported",
        reasonCode: null,
        facts: {
          filesystemType: "synthetic-local",
          storageClass: "local",
          mutationProtection: {
            status: "verified",
            contract: "linux-rwf-atomic-v1",
            unitBytes: 4_096,
            memoryAlignmentBytes: 512,
          },
          journalReservationBytes: 1_048_576,
          journalPayloadBytes: 983_040,
          journalReservation: "verified",
          journalSynchronization: "verified",
          imageSynchronization: "verified",
          checkpointSynchronization: "verified",
          checkpointReplacement: "verified",
          directorySynchronization: "verified",
          crossProcessWriterExclusion: "verified",
          crossHostWriterExclusion: "not_applicable",
          disconnectionBehavior: "not_applicable",
        },
      });
      const paused = new DatabaseSync(databasePath);
      paused.prepare(`UPDATE archive_recoveries
        SET status = 'paused', pause_reason = 'no_progress', updated_at = 2
        WHERE id = ?`).run(recoveryId);
      paused.close();
      access.close();
      const exclusionAccess = openEncodeExclusionTestDatabase(databasePath);

      const encodeOperation: ConcurrentOperation = operation === "enqueue"
        ? {
          operation: "enqueue-encode",
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath:
            `/media/movies/Resume Enqueue Race Fresh ${ordering}.mkv`,
          delayMs: encodeDelayMs,
        }
        : operation === "requeue"
        ? {
          operation: "requeue-encode",
          encodeJobId: existingJob!.id,
          mutationKey: `resume-requeue-race-${ordering}`,
          delayMs: encodeDelayMs,
        }
        : ordering === "resume-first"
        ? {
          operation: "queue-stale-and-claim-encode",
          encodeJobId: existingJob!.id,
          delayMs: encodeDelayMs,
        }
        : { operation: "claim-encode", delayMs: encodeDelayMs };
      const resumeMutationKeys = {
        enqueue: {
          "resume-first": "00000000-0000-4000-8000-000000000491",
          "encode-first": "00000000-0000-4000-8000-000000000492",
        },
        requeue: {
          "resume-first": "00000000-0000-4000-8000-000000000493",
          "encode-first": "00000000-0000-4000-8000-000000000494",
        },
        claim: {
          "resume-first": "00000000-0000-4000-8000-000000000495",
          "encode-first": "00000000-0000-4000-8000-000000000496",
        },
      } as const;
      const results = await runBarrierWorkers({
        databasePath,
        allowDvdRecoveryEvidenceEncodingForExclusionTest: true,
        mode: "operation",
        operations: [{
          operation: "resume-archive-recovery",
          archiveRecoveryId: recoveryId,
          attemptId: recovery.attemptId,
          checkpointRevision: checkpoint.currentManifestRevision,
          checkpointDigest: checkpoint.currentManifestDigest,
          mutationKey: resumeMutationKeys[operation][ordering],
          delayMs: resumeDelayMs,
        }, encodeOperation],
      });

      const settled = exclusionAccess.catalog.findArchiveRecovery(archive.id);
      if (ordering === "resume-first") {
        expect(results[0]).toEqual({
          outcome: "waiting_for_disc",
          id: recoveryId,
        });
        expect(results[1]).toEqual(operation === "claim"
          ? { outcome: "rejected" }
          : { outcome: "rejected", code: "ENCODE_WORK_CONFLICT" });
        expect(settled).toMatchObject({
          id: recoveryId,
          status: "waiting_for_disc",
          resumeOperationId: expect.any(String),
          work: expect.objectContaining({ status: "requested" }),
        });
        expect(settled?.attemptId).not.toBe(recovery.attemptId);
        expect(exclusionAccess.encodeJobs.list()).toEqual(
          operation === "enqueue"
            ? []
            : [expect.objectContaining({
              id: existingJob!.id,
              status: operation === "requeue" ? "failed" : "queued",
            })],
        );
      } else {
        expect(results[0]).toEqual({
          outcome: "rejected",
          code: "ENCODE_WORK_CONFLICT",
        });
        expect(results[1]).toMatchObject({
          outcome: operation === "claim" ? "rejected" : "enqueued",
        });
        expect(settled).toMatchObject({
          id: recoveryId,
          status: "paused",
          attemptId: recovery.attemptId,
          resumeOperationId: null,
          work: null,
        });
        expect(exclusionAccess.encodeJobs.list()).toEqual([
          expect.objectContaining({
            ...(existingJob === null ? {} : { id: existingJob.id }),
            status: "queued",
          }),
        ]);
      }
      exclusionAccess.close();
    },
    20_000,
  );

  it.each([
    ["resume-first", 0, 150],
    ["reconciliation-first", 150, 0],
  ] as const)(
    "atomically resolves the Resume/reconciliation race with %s ordering",
    async (ordering, resumeDelayMs, reconciliationDelayMs) => {
      const databasePath = createTestDatabasePath();
      const key = `resume-reconcile-${ordering === "resume-first" ? "rf" : "cf"}`;
      const { access, archive } = createDiscSelectionCorrectionFixture({
        databasePath,
        key,
      });
      const recoveryId = `${key}-recovery` as ArchiveRecoveryId;
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        archive.id,
        key,
        { archiveRecoveryId: recoveryId },
      );
      const recovery = access.catalog.findArchiveRecovery(archive.id);
      const checkpoint = access.catalog.findDvdArchiveEvidenceHeader(
        archive.id,
      );
      if (recovery === null || checkpoint === null) {
        throw new Error("Expected resumable Archive Recovery");
      }
      access.dvdRecoveryStorage.record({
        contractVersion: "dvd-recovery-storage-preflight-v1",
        status: "supported",
        reasonCode: null,
        facts: {
          filesystemType: "synthetic-local",
          storageClass: "local",
          mutationProtection: {
            status: "verified",
            contract: "linux-rwf-atomic-v1",
            unitBytes: 4_096,
            memoryAlignmentBytes: 512,
          },
          journalReservationBytes: 1_048_576,
          journalPayloadBytes: 983_040,
          journalReservation: "verified",
          journalSynchronization: "verified",
          imageSynchronization: "verified",
          checkpointSynchronization: "verified",
          checkpointReplacement: "verified",
          directorySynchronization: "verified",
          crossProcessWriterExclusion: "verified",
          crossHostWriterExclusion: "not_applicable",
          disconnectionBehavior: "not_applicable",
        },
      });
      const sqlite = new DatabaseSync(databasePath);
      sqlite.prepare(`UPDATE archive_recoveries
        SET status = 'paused', pause_reason = 'no_progress', updated_at = 2
        WHERE id = ?`).run(recoveryId);
      sqlite.close();
      access.close();

      const results = await runBarrierWorkers({
        databasePath,
        allowDvdRecoveryEvidenceEncodingForExclusionTest: true,
        mode: "operation",
        operations: [{
          operation: "resume-archive-recovery",
          archiveRecoveryId: recoveryId,
          attemptId: recovery.attemptId,
          checkpointRevision: checkpoint.currentManifestRevision,
          checkpointDigest: checkpoint.currentManifestDigest,
          mutationKey: ordering === "resume-first"
            ? "00000000-0000-4000-8000-000000000497"
            : "00000000-0000-4000-8000-000000000498",
          delayMs: resumeDelayMs,
        }, {
          operation: "submit-recovery-reconciliation",
          archiveRecoveryId: recoveryId,
          mutationKey: ordering === "resume-first"
            ? "00000000-0000-4000-8000-000000000499"
            : "00000000-0000-4000-8000-000000000500",
          delayMs: reconciliationDelayMs,
        }],
      });

      const settledAccess = openEncodeExclusionTestDatabase(databasePath);
      const settled = settledAccess.catalog.findArchiveRecovery(archive.id);
      const latest = settledAccess.dvdRecoveryReconciliations
        .findLatestForRecovery(recoveryId);
      if (ordering === "resume-first") {
        expect(results[0]).toEqual({
          outcome: "waiting_for_disc",
          id: recoveryId,
        });
        expect(results[1]).toEqual({ outcome: "rejected" });
        expect(settled).toMatchObject({
          status: "waiting_for_disc",
          resumeOperationId: expect.any(String),
          work: { status: "requested" },
        });
        expect(latest).toBeNull();
      } else {
        expect(results[0]).toEqual({ outcome: "rejected" });
        expect(results[1]).toMatchObject({ outcome: "queued" });
        expect(settled).toMatchObject({
          status: "paused",
          attemptId: recovery.attemptId,
          resumeOperationId: null,
          work: null,
        });
        expect(latest).toMatchObject({ status: "queued" });
      }
      settledAccess.close();
    },
    20_000,
  );

  it.each([
    ["enqueue", "stop-first", 0, 150],
    ["enqueue", "encode-first", 150, 0],
    ["requeue", "stop-first", 0, 150],
    ["requeue", "encode-first", 150, 0],
    ["claim", "stop-first", 0, 150],
    ["claim", "encode-first", 150, 0],
  ] as const)(
    "atomically resolves the Stop/%s race with %s ordering",
    async (operation, ordering, stopDelayMs, encodeDelayMs) => {
      const databasePath = createTestDatabasePath();
      const { access, archive, mistakenSelection } =
        createDiscSelectionCorrectionFixture({
          databasePath,
          key: `stop-${operation}-race-${ordering}`,
        });
      const profile = access.encodingProfiles.create({
        key: `stop-${operation}-race-${ordering}`,
        displayName: `Stop ${operation} race ${ordering}`,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const recoveryId =
        `stop-${operation}-race-${ordering}` as ArchiveRecoveryId;
      const existingJob = operation === "enqueue"
        ? null
        : access.encodeJobs.enqueue({
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath: `/media/movies/Stop ${operation} Race ${ordering}.mkv`,
        });
      if (
        operation === "requeue" ||
        (operation === "claim" && ordering === "stop-first")
      ) {
        const claim = access.encodeJobs.claimNext(
          `stop-${operation}-race-preparation-${ordering}`,
        );
        if (claim === null) throw new Error("Expected Encode Job claim");
        access.encodeJobs.fail(claim, "Synthetic race predecessor failure");
      }
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        archive.id,
        `stop-${operation}-race-${ordering}`,
        { archiveRecoveryId: recoveryId },
      );
      const recovery = access.catalog.findArchiveRecovery(archive.id);
      if (recovery === null) throw new Error("Expected Archive Recovery");
      access.close();
      const exclusionAccess = openEncodeExclusionTestDatabase(databasePath);

      const encodeOperation: ConcurrentOperation = operation === "enqueue"
        ? {
          operation: "enqueue-encode",
          discSelectionId: mistakenSelection.id,
          encodingProfileId: profile.id,
          outputPath:
            `/media/movies/Stop Enqueue Race Fresh ${ordering}.mkv`,
          delayMs: encodeDelayMs,
        }
        : operation === "requeue"
        ? {
          operation: "requeue-encode",
          encodeJobId: existingJob!.id,
          mutationKey: `stop-requeue-race-${ordering}`,
          delayMs: encodeDelayMs,
        }
        : ordering === "stop-first"
        ? {
          operation: "queue-stale-and-claim-encode",
          encodeJobId: existingJob!.id,
          delayMs: encodeDelayMs,
        }
        : { operation: "claim-encode", delayMs: encodeDelayMs };
      const stopMutationKeys = {
        enqueue: {
          "stop-first": "00000000-0000-4000-8000-000000000481",
          "encode-first": "00000000-0000-4000-8000-000000000482",
        },
        requeue: {
          "stop-first": "00000000-0000-4000-8000-000000000483",
          "encode-first": "00000000-0000-4000-8000-000000000484",
        },
        claim: {
          "stop-first": "00000000-0000-4000-8000-000000000485",
          "encode-first": "00000000-0000-4000-8000-000000000486",
        },
      } as const;

      const results = await runBarrierWorkers({
        databasePath,
        allowDvdRecoveryEvidenceEncodingForExclusionTest: true,
        mode: "operation",
        operations: [{
          operation: "stop-archive-recovery",
          archiveRecoveryId: recoveryId,
          attemptId: recovery.attemptId,
          mutationKey: stopMutationKeys[operation][ordering],
          delayMs: stopDelayMs,
        }, encodeOperation],
      });

      if (ordering === "stop-first") {
        expect(results[0]).toEqual({
          outcome: "stopping",
          id: recoveryId,
        });
        expect(results[1]).toEqual(operation === "claim"
          ? { outcome: "rejected" }
          : { outcome: "rejected", code: "ENCODE_WORK_CONFLICT" });
        expect(exclusionAccess.catalog.findArchiveRecovery(archive.id))
          .toMatchObject({
            id: recoveryId,
            status: "stopping",
            work: expect.objectContaining({ status: "requested" }),
          });
        expect(exclusionAccess.encodeJobs.list()).toEqual(operation === "enqueue"
          ? []
          : [expect.objectContaining({
            id: existingJob!.id,
            status: operation === "requeue" ? "failed" : "queued",
          })]);
      } else {
        expect(results[0]).toEqual({
          outcome: "rejected",
          code: "ENCODE_WORK_CONFLICT",
        });
        expect(results[1]).toMatchObject({
          outcome: operation === "claim" ? "rejected" : "enqueued",
        });
        expect(exclusionAccess.catalog.findArchiveRecovery(archive.id))
          .toMatchObject({ id: recoveryId, status: "eligible", work: null });
        expect(exclusionAccess.encodeJobs.list()).toEqual([
          expect.objectContaining({
            ...(existingJob === null ? {} : { id: existingJob.id }),
            status: "queued",
          }),
        ]);
      }
      exclusionAccess.close();
    },
  );

  it("preserves Title Identity through renumbering and flags changed selected content", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-title-continuity",
      isPresent: true,
    });
    const contentId = `sha256:${"f".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 5_400,
          chapters: 10,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/synthetic-title-continuity.iso",
      fingerprint: contentId,
      sizeBytes: 2_048_000,
    });
    const mediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic feature",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    markArchiveWithDvdRecoveryEvidence(
      databasePath,
      archive.id,
      "synthetic-title-continuity",
      { archiveRecoveryId: "synthetic-title-continuity-recovery" },
    );
    const firstHeader = access.catalog.findDvdArchiveEvidenceHeader(archive.id)!;
    const titleObservation = (displayTitleNumber: number, cellId = 1) => ({
      displayTitleNumber,
      navigation: {
        videoTitleSetNumber: 1,
        titleSetTitleNumber: 1,
        programChainNumber: 1,
      },
      selectedPath: [{
        programNumber: 1,
        cellNumber: 1,
        vobId: 1,
        cellId,
      }, {
        programNumber: 1,
        cellNumber: 1,
        vobId: 1,
        cellId,
      }],
      angleNumber: 1,
      angleCount: 1,
      chapterStart: 1,
      chapterEnd: 10,
      chapterCount: 10,
      sourceExtents: [{ startLba: 10, sectorCount: 100 }],
    });

    const first = access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: archive.id,
      checkpoint: {
        manifestId: firstHeader.currentManifestId,
        manifestRevision: firstHeader.currentManifestRevision,
        manifestDigest: firstHeader.currentManifestDigest,
      },
      observations: [titleObservation(1)],
    });
    expect(first.items).toEqual([
      expect.objectContaining({
        mappingState: "mapped",
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "mapped",
        })],
        reviewContinuity: expect.objectContaining({ result: "initial" }),
      }),
    ]);
    const stableTitleIdentityId = first.items[0]!.titleIdentityId;

    const secondCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      databasePath,
      archive.id,
      2,
    );
    const second = access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: archive.id,
      checkpoint: secondCheckpoint,
      observations: [titleObservation(3)],
    });
    expect(second.items).toEqual([
      expect.objectContaining({
        titleIdentityId: stableTitleIdentityId,
        mappingState: "mapped",
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "mapped",
        })],
        reviewContinuity: expect.objectContaining({ result: "proved" }),
        observation: expect.objectContaining({ displayTitleNumber: 3 }),
      }),
    ]);
    expect(second.reviewSetIdentity).not.toBe(first.reviewSetIdentity);

    const thirdCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      databasePath,
      archive.id,
      3,
    );
    const thirdInput = {
      originalDiscArchiveId: archive.id,
      checkpoint: thirdCheckpoint,
      observations: [
        titleObservation(3, 2),
        {
          ...titleObservation(7),
          navigation: {
            videoTitleSetNumber: 2,
            titleSetTitleNumber: 1,
            programChainNumber: 1,
          },
          sourceExtents: [{ startLba: 500, sectorCount: 20 }],
        },
      ],
    };
    const third = access.catalog.recordDvdTitleIdentityObservations(thirdInput);
    expect(third.items).toEqual([
      expect.objectContaining({
        titleIdentityId: stableTitleIdentityId,
        mappingState: "needs_mapping_review",
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "needs_mapping_review",
        })],
        reviewContinuity: expect.objectContaining({ result: "uncertain" }),
        observation: expect.objectContaining({ displayTitleNumber: 3 }),
      }),
      expect.objectContaining({
        mappingState: "unmapped",
        discSelectionMappings: [],
        reviewContinuity: expect.objectContaining({ result: "new" }),
        observation: expect.objectContaining({ displayTitleNumber: 7 }),
      }),
    ]);
    expect(third.items[1]!.titleIdentityId).not.toBe(stableTitleIdentityId);
    expect(
      access.catalog.recordDvdTitleIdentityObservations(thirdInput)
        .reviewSetIdentity,
    ).toBe(third.reviewSetIdentity);
    expect(() => access.catalog.recordDvdTitleIdentityObservations({
      ...thirdInput,
      observations: [titleObservation(3)],
    })).toThrow(/immutable checkpoint record/i);

    const fourthCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      databasePath,
      archive.id,
      4,
    );
    const fourth = access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: archive.id,
      checkpoint: fourthCheckpoint,
      observations: [
        titleObservation(3, 3),
        titleObservation(9, 2),
      ],
    });
    expect(fourth.items).toEqual([
      expect.objectContaining({
        mappingState: "unmapped",
        reviewContinuity: expect.objectContaining({ result: "new" }),
        observation: expect.objectContaining({ displayTitleNumber: 3 }),
      }),
      expect.objectContaining({
        titleIdentityId: stableTitleIdentityId,
        mappingState: "needs_mapping_review",
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "needs_mapping_review",
        })],
        reviewContinuity: expect.objectContaining({ result: "proved" }),
        observation: expect.objectContaining({ displayTitleNumber: 9 }),
      }),
      expect.objectContaining({
        presentAtCurrentCheckpoint: false,
        mappingState: "unmapped",
        discSelectionMappings: [],
        reviewContinuity: expect.objectContaining({ result: "uncertain" }),
        observation: expect.objectContaining({ displayTitleNumber: 7 }),
      }),
    ]);
    expect(fourth.items[0]!.titleIdentityId).not.toBe(
      stableTitleIdentityId,
    );
    access.close();

    const evidenceDatabase = new DatabaseSync(databasePath);
    expect(() => evidenceDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET display_title_number = display_title_number + 1
      WHERE id = ?
    `).run(first.items[0]!.observation.id)).toThrow(/immutable/i);
    expect(() => evidenceDatabase.prepare(`
      DELETE FROM dvd_title_identity_sets
      WHERE manifest_id = ?
    `).run(first.checkpoint.manifestId)).toThrow(/immutable/i);
    expect(() => evidenceDatabase.prepare(`
      UPDATE dvd_title_identities
      SET created_at = created_at + 1
      WHERE id = ?
    `).run(stableTitleIdentityId)).toThrow(/immutable/i);
    evidenceDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    evidenceDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET navigation = ?
      WHERE id = ?
    `).run(JSON.stringify({
      videoTitleSetNumber: 9,
      titleSetTitleNumber: 1,
      programChainNumber: 1,
    }), fourth.items[0]!.observation.id);
    evidenceDatabase.close();

    const corruptedAccess = openTestDatabase(databasePath);
    expect(() =>
      corruptedAccess.catalog.readDvdTitleIdentityReviewSet(archive.id)
    ).toThrow(/content digest does not match/i);
    corruptedAccess.close();
  });

  it("keeps ambiguous same-number continuity independent of observation order", () => {
    const recordOrder = (cellIds: readonly number[]) => {
      const fixture = createDvdTitleIdentityArchiveFixture(
        `title-order-${cellIds.join("-")}`,
      );
      const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
        fixture.archive.id,
      )!;
      fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint: {
          manifestId: header.currentManifestId,
          manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
        },
        observations: [titleIdentityObservation(9)],
      });
      const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
        fixture.databasePath,
        fixture.archive.id,
        2,
      );
      const review = fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint,
        observations: cellIds.map((cellId) =>
          titleIdentityObservation(9, { cellId })
        ),
      });
      const summary = review.items.map((item) => ({
        presentAtCurrentCheckpoint: item.presentAtCurrentCheckpoint,
        continuityResult: item.reviewContinuity.result,
        mappingState: item.mappingState,
        contentDigest: item.observation.contentDigest,
      })).sort((left, right) =>
        left.contentDigest.localeCompare(right.contentDigest)
      );
      fixture.access.close();
      return summary;
    };

    const forward = recordOrder([2, 3]);
    const reversed = recordOrder([3, 2]);
    expect(reversed).toEqual(forward);
    expect(forward).toEqual(expect.arrayContaining([
      expect.objectContaining({
        presentAtCurrentCheckpoint: true,
        continuityResult: "new",
        mappingState: "unmapped",
      }),
      expect.objectContaining({
        presentAtCurrentCheckpoint: true,
        continuityResult: "new",
        mappingState: "unmapped",
      }),
      expect.objectContaining({
        presentAtCurrentCheckpoint: false,
        continuityResult: "uncertain",
        mappingState: "unmapped",
      }),
    ]));
  });

  it("does not auto-bind a later newly discovered title", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-later-discovery",
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic later discovery",
    });
    const selection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [],
    });
    const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const review = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(1)],
    });

    expect(review.items).toEqual([
      expect.objectContaining({
        mappingState: "unmapped",
        discSelectionMappings: [],
        reviewContinuity: expect.objectContaining({ result: "new" }),
      }),
    ]);
    const workflowEvidence = fixture.access.catalog
      .readDvdCatalogReviewWorkflowEvidence([{
        originalDiscArchiveId: fixture.archive.id,
        evidenceHeader: {
          ...header,
          currentManifestId: checkpoint.manifestId,
          currentManifestRevision: checkpoint.manifestRevision,
          currentManifestDigest: checkpoint.manifestDigest,
        },
      }]).get(fixture.archive.id);
    expect(workflowEvidence?.titleIdentity).toEqual({
      catalogMappingProjectionId:
        dvdTitleIdentityCatalogMappingProjectionDigest(
          review.checkpoint,
          review.items,
        ),
      currentMappingStates: ["unmapped"],
      currentDefaultAngleTitleCount: 1,
    });
    expect(fixture.access.catalog.listDiscSelections({
      ids: [selection.id],
    })).toHaveLength(1);
    fixture.access.close();
  });

  it("does not auto-bind when the first Title Identity set is recorded after the initial checkpoint", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-late-first-evidence",
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic late first evidence",
    });
    const selection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const review = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(1)],
    });

    expect(review.items).toEqual([
      expect.objectContaining({
        mappingState: "unmapped",
        discSelectionMappings: [],
        reviewContinuity: expect.objectContaining({ result: "initial" }),
      }),
    ]);
    expect(fixture.access.catalog.listDiscSelections({
      ids: [selection.id],
    })).toHaveLength(1);
    fixture.access.close();
  });

  it("binds operator mapping to the reviewed revision and current Title Identity evidence", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-revision-bound-mapping",
    );
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const reviewedRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;
    const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(2, { cellId: 2 })],
    });
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic current identity mapping",
    });
    const mutation = {
      action: "create" as const,
      selection: {
        originalDiscArchiveId: fixture.archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: { kind: "dvd_title" as const, titleNumber: 2 },
      },
    };
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: reviewedRevision,
      mutationKey: "synthetic-stale-current-identity-mapping",
      mutation,
    })).toThrow(/catalog review revision is stale/i);

    const currentRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;
    const created = fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: currentRevision,
      mutationKey: "synthetic-current-identity-mapping",
      mutation,
    });
    expect(created.discSelection.sourceIdentity).toEqual({
      kind: "dvd_title",
      titleNumber: 2,
    });
    expect(fixture.access.catalog.readDvdTitleIdentityReviewSet(
      fixture.archive.id,
    )?.items.find(({ presentAtCurrentCheckpoint }) =>
      presentAtCurrentCheckpoint
    )).toMatchObject({
      mappingState: "mapped",
      discSelectionMappings: [{
        discSelectionId: created.discSelection.id,
        mappingState: "mapped",
      }],
    });
    fixture.access.close();
  });

  it("does not treat a headerless marked archive as a legacy mapping source", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-headerless-current-mapping",
    );
    removeDvdArchiveEvidenceHeaderForTest(
      fixture.databasePath,
      fixture.archive.id,
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic headerless mapping",
    });
    const catalogRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;

    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: catalogRevision,
      mutationKey: "synthetic-headerless-current-mapping",
      mutation: {
        action: "create",
        selection: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
          sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        },
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(fixture.access.catalog.listDiscSelections({
      originalDiscArchiveId: fixture.archive.id,
    })).toEqual([]);
    fixture.access.close();
  });

  it("rejects mapping atomically when Archive Recovery has faulted", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-faulted-recovery-mapping",
    );
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const originalItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic existing recovery mapping",
    });
    const initialRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;
    const initialMutation = {
      action: "create" as const,
      selection: {
        originalDiscArchiveId: fixture.archive.id,
        mediaItemId: originalItem.id,
        sourceIdentity: { kind: "dvd_title" as const, titleNumber: 1 },
      },
    };
    const existing = fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: initialRevision,
      mutationKey: "synthetic-existing-recovery-mapping",
      mutation: initialMutation,
    });
    const sqlite = new DatabaseSync(fixture.databasePath);
    sqlite.prepare(`
      UPDATE archive_recoveries
      SET status = 'faulted', fault_code = 'CONSISTENCY_FAULT'
      WHERE original_disc_archive_id = ?
    `).run(fixture.archive.id);
    sqlite.close();
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic faulted recovery mapping",
    });
    const catalogRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;

    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: catalogRevision,
      mutationKey: "synthetic-faulted-recovery-mapping",
      mutation: {
        action: "create",
        selection: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
          sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        },
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: initialRevision,
      mutationKey: "synthetic-existing-recovery-mapping",
      mutation: initialMutation,
    }).discSelection.id).toBe(existing.discSelection.id);
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "synthetic-faulted-recovery-update",
      mutation: {
        action: "update",
        discSelectionId: existing.discSelection.id,
        changes: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
        },
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "synthetic-faulted-recovery-delete",
      mutation: {
        action: "delete",
        discSelectionId: existing.discSelection.id,
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(fixture.access.catalog.listDiscSelections({
      originalDiscArchiveId: fixture.archive.id,
    })).toEqual([expect.objectContaining({
      id: existing.discSelection.id,
      mediaItemId: originalItem.id,
    })]);
    fixture.access.close();
  });

  it("rejects main-feature mapping against current Title Identity evidence", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-main-feature-current-mapping",
    );
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic unsupported main feature",
    });
    const catalogRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;

    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: catalogRevision,
      mutationKey: "synthetic-current-main-feature-mapping",
      mutation: {
        action: "create",
        selection: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
          sourceIdentity: { kind: "main_feature" },
        },
      },
    })).toThrow(/exact DVD title or chapter range/i);
    expect(fixture.access.catalog.listDiscSelections({
      originalDiscArchiveId: fixture.archive.id,
    })).toEqual([]);
    fixture.access.close();
  });

  it("maps default angles without requiring duplicate multi-angle mappings", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-default-angle-workflow-mapping",
    );
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    const reviewSet = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [
        titleIdentityObservation(1, { angleCount: 2 }),
        titleIdentityObservation(1, {
          angleNumber: 2,
          angleCount: 2,
          cellId: 2,
        }),
      ],
    });
    expect(reviewSet.items).toHaveLength(2);
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic multi-angle feature",
    });
    const catalogRevision = fixture.access.catalog.listOriginalDiscArchives({
      ids: [fixture.archive.id],
    })[0]!.updatedAt;
    fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision: catalogRevision,
      mutationKey: "synthetic-default-angle-mapping",
      mutation: {
        action: "create",
        selection: {
          originalDiscArchiveId: fixture.archive.id,
          mediaItemId: mediaItem.id,
          sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
        },
      },
    });

    expect(fixture.access.catalog.readDvdCatalogReviewWorkflowEvidence([{
      originalDiscArchiveId: fixture.archive.id,
      evidenceHeader: header,
    }]).get(fixture.archive.id)?.titleIdentity?.currentMappingStates).toEqual([
      "mapped",
    ]);
    fixture.access.close();
  });

  it("rejects mapping mutations when only non-default angle evidence exists", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-non-default-angle-mapping",
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic alternate angle feature",
    });
    const selection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1, {
        angleNumber: 2,
        angleCount: 2,
      })],
    });

    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "synthetic-non-default-angle-update",
      mutation: {
        action: "update",
        discSelectionId: selection.id,
        changes: {
          originalDiscArchiveId: fixture.archive.id,
          label: "Alternate angle",
        },
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(() => fixture.access.catalog.mutateDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mutationKey: "synthetic-non-default-angle-delete",
      mutation: {
        action: "delete",
        discSelectionId: selection.id,
      },
    })).toThrow(/current Title Identity evidence/i);
    expect(fixture.access.catalog.listDiscSelections({ ids: [selection.id] }))
      .toEqual([expect.objectContaining({ id: selection.id })]);
    fixture.access.close();
  });

  it("does not repair a headerless marked archive from raw scan evidence", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-headerless-current-repair",
      { markEvidence: false },
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic headerless repair",
    });
    const selection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const sqlite = new DatabaseSync(fixture.databasePath);
    sqlite.prepare(`
      UPDATE disc_selections
      SET source_key = 'caller:title-one'
      WHERE id = ?
    `).run(selection.id);
    sqlite.close();
    markArchiveWithDvdRecoveryEvidence(
      fixture.databasePath,
      fixture.archive.id,
      "title-headerless-current-repair",
      { archiveRecoveryId: "title-headerless-current-repair-recovery" },
    );
    removeDvdArchiveEvidenceHeaderForTest(
      fixture.databasePath,
      fixture.archive.id,
    );

    expect(() => fixture.access.catalog.repairDiscSelection(selection.id, {
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    })).toThrow(/current Title Identity evidence/i);
    expect(fixture.access.catalog.listDiscSelections({ ids: [selection.id] }))
      .toEqual([expect.objectContaining({ id: selection.id })]);
    fixture.access.close();
  });

  it("keeps Catalog Review projection row volume bounded as Title Identity history grows", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-history-volume",
    );
    const initialHeader = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: initialHeader.currentManifestId,
        manifestRevision: initialHeader.currentManifestRevision,
        manifestDigest: initialHeader.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    let checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(2, { cellId: 2 })],
    });
    for (let revision = 3; revision <= 4; revision += 1) {
      checkpoint = advanceDvdTitleIdentityCheckpointForTest(
        fixture.databasePath,
        fixture.archive.id,
        revision,
      );
      fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint,
        observations: [titleIdentityObservation(revision, {
          cellId: revision,
        })],
      });
    }
    const statementAll = vi.spyOn(StatementSync.prototype, "all");
    const projectedRowCount = () => statementAll.mock.results.reduce(
      (total, result) => total +
        (Array.isArray(result.value) ? result.value.length : 0),
      0,
    );
    const maximumBoundParameterCount = () => statementAll.mock.calls.reduce(
      (maximum, parameters) => Math.max(maximum, parameters.length),
      0,
    );
    const readProjection = () => fixture.access.catalog
      .readDvdCatalogReviewWorkflowEvidence([{
        originalDiscArchiveId: fixture.archive.id,
        evidenceHeader: {
          ...initialHeader,
          currentManifestId: checkpoint.manifestId,
          currentManifestRevision: checkpoint.manifestRevision,
          currentManifestDigest: checkpoint.manifestDigest,
        },
      }]).get(fixture.archive.id);
    expect(readProjection()?.titleIdentity).not.toBeNull();
    const shortHistoryRows = projectedRowCount();
    const shortHistoryQueries = statementAll.mock.calls.length;
    const shortHistoryMaximumBoundParameters = maximumBoundParameterCount();

    let deepAuditReview: ReturnType<
      typeof fixture.access.catalog.recordDvdTitleIdentityObservations
    > | undefined;
    for (let revision = 5; revision <= 24; revision += 1) {
      checkpoint = advanceDvdTitleIdentityCheckpointForTest(
        fixture.databasePath,
        fixture.archive.id,
        revision,
      );
      deepAuditReview = fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint,
        observations: [titleIdentityObservation(revision, {
          cellId: revision,
        })],
      });
    }
    statementAll.mockClear();
    const longProjection = readProjection();
    expect(longProjection?.titleIdentity).not.toBeNull();
    const longHistoryRows = projectedRowCount();
    const longHistoryQueries = statementAll.mock.calls.length;
    const longHistoryMaximumBoundParameters = maximumBoundParameterCount();
    statementAll.mockRestore();

    expect(shortHistoryRows).toBeGreaterThan(0);
    expect(longHistoryRows).toBe(shortHistoryRows);
    expect(longHistoryQueries).toBe(shortHistoryQueries);
    expect(longHistoryMaximumBoundParameters).toBe(
      shortHistoryMaximumBoundParameters,
    );
    expect(longProjection?.titleIdentity?.catalogMappingProjectionId).toBe(
      deepAuditReview === undefined
        ? undefined
        : dvdTitleIdentityCatalogMappingProjectionDigest(
          deepAuditReview.checkpoint,
          deepAuditReview.items,
        ),
    );
    fixture.access.close();
  });

  it("chunks high-cardinality Title Identity workflow projections across archives", () => {
    const databasePath = createTestDatabasePath();
    const workspace = mkdtempSync(join(tmpdir(), "rip-dvd-title-capacity-"));
    temporaryDirectories.push(workspace);
    const originalsLibraryPath = join(workspace, "originals");
    mkdirSync(originalsLibraryPath);
    const access = createLegacySidecarDataAccess({
      databasePath,
      originalsLibraryPath,
    });
    const first = createDvdTitleIdentityArchiveFixture(
      "title-capacity-first",
      { access, databasePath, originalsLibraryPath },
    );
    const second = createDvdTitleIdentityArchiveFixture(
      "title-capacity-second",
      {
        access,
        databasePath,
        fingerprintCharacter: "7",
        originalsLibraryPath,
      },
    );
    const fixtures = [first, second];
    const headers = fixtures.map((fixture) => {
      const header = access.catalog.findDvdArchiveEvidenceHeader(
        fixture.archive.id,
      )!;
      access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint: {
          manifestId: header.currentManifestId,
          manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
        },
        observations: Array.from({ length: 225 }, (_value, index) =>
          titleIdentityObservation(index + 1, { cellId: index + 1 })
        ),
      });
      return {
        originalDiscArchiveId: fixture.archive.id,
        evidenceHeader: header,
      };
    });

    const workflow = access.catalog.readDvdCatalogReviewWorkflowEvidence(
      headers,
    );
    expect(fixtures.map(({ archive }) =>
      workflow.get(archive.id)?.titleIdentity?.currentMappingStates.length
    )).toEqual([225, 225]);
    expect(fixtures.map(({ archive }) =>
      workflow.get(archive.id)?.titleIdentity?.catalogMappingProjectionId
    )).toEqual([expect.any(String), expect.any(String)]);
    access.close();
  });

  it("caps active new-format mappings without changing legacy selection capacity", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const current = createDvdTitleIdentityArchiveFixture(
      "title-active-selection-cap",
      { access, databasePath },
    );
    const legacy = createDvdTitleIdentityArchiveFixture(
      "title-legacy-selection-cap",
      {
        access,
        databasePath,
        fingerprintCharacter: "6",
        markEvidence: false,
      },
    );
    const mediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic selection capacity",
    });
    const currentHeader = access.catalog.findDvdArchiveEvidenceHeader(
      current.archive.id,
    )!;
    expect(() => access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: current.archive.id,
      checkpoint: {
        manifestId: currentHeader.currentManifestId,
        manifestRevision: currentHeader.currentManifestRevision,
        manifestDigest: currentHeader.currentManifestDigest,
      },
      observations: Array.from(
        { length: MAX_DVD_TITLES + 1 },
        (_value, index) =>
          titleIdentityObservation(index + 1, { cellId: index + 1 }),
      ),
    })).toThrow(/limited to 512 titles per checkpoint/i);
    const seedSelections = (
      archiveId: typeof current.archive.id,
      prefix: string,
    ) => {
      const seed = access.catalog.createDiscSelection({
        originalDiscArchiveId: archiveId,
        mediaItemId: mediaItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      });
      const sqlite = new DatabaseSync(databasePath);
      const clone = sqlite.prepare(`
        INSERT INTO disc_selections (
          id, original_disc_archive_id, media_item_id, source_key, kind,
          title_number, chapter_start, chapter_end, label, is_catalog_active,
          created_at, updated_at
        )
        SELECT ?, original_disc_archive_id, media_item_id, source_key, kind,
          title_number, chapter_start, chapter_end, label, is_catalog_active,
          created_at, updated_at
        FROM disc_selections
        WHERE id = ?
      `);
      sqlite.exec("BEGIN IMMEDIATE");
      for (let index = 1; index < MAX_DVD_TITLES; index += 1) {
        clone.run(`${prefix}-${index}`, seed.id);
      }
      sqlite.exec("COMMIT");
      sqlite.close();
    };
    seedSelections(current.archive.id, "synthetic-current-selection");
    seedSelections(legacy.archive.id, "synthetic-legacy-selection");

    expect(() => access.catalog.createDiscSelection({
      originalDiscArchiveId: current.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    })).toThrow(/limited to 512 active Disc Selections/i);
    expect(access.catalog.createDiscSelection({
      originalDiscArchiveId: legacy.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    })).toMatchObject({ originalDiscArchiveId: legacy.archive.id });
    access.close();
  });

  it("keeps vanished unbound identities out of bounded damage currency checks", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-damage-vanished-unbound",
    );
    const firstHeader = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: firstHeader.currentManifestId,
        manifestRevision: firstHeader.currentManifestRevision,
        manifestDigest: firstHeader.currentManifestDigest,
      },
      observations: [
        titleIdentityObservation(1),
        titleIdentityObservation(2, { cellId: 2 }),
      ],
    });
    const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const reviewSet = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(2, { cellId: 2 })],
    });
    expect(reviewSet.items).toEqual([
      expect.objectContaining({
        presentAtCurrentCheckpoint: true,
        mappingState: "unmapped",
      }),
      expect.objectContaining({
        presentAtCurrentCheckpoint: false,
        mappingState: "unmapped",
        discSelectionMappings: [],
      }),
    ]);
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    const findings = ([
      "filesystem_structure",
      "dvd_navigation",
      "title_enumeration",
    ] as const).map((checkKind) => ({
      checkKind,
      policyVersion: "synthetic-structure-v1",
      testedExtent: {
        startLba: 0,
        endLbaExclusive: header.acceptedEndLbaExclusive,
        observedSectorCount: 100,
      },
      outcome: "valid" as const,
      reason: null,
      evidenceReference: `synthetic:${checkKind}`,
    }));
    const structural = createDvdStructuralAssessment({
      checkpoint: {
        originalDiscArchiveId: fixture.archive.id,
        manifestId: checkpoint.manifestId,
        manifestRevision: checkpoint.manifestRevision,
        manifestDigest: checkpoint.manifestDigest,
        acceptedEndLbaExclusive: header.acceptedEndLbaExclusive,
      },
      findings,
    });
    const currentItem = reviewSet.items.find((item) =>
      item.presentAtCurrentCheckpoint
    )!;
    const titleMappings = [{
      titleIdentityObservationId: currentItem.observation.id,
      sourceReferences: [{
        kind: "multiplexed_content" as const,
        startLba: 10,
        sectorCount: 100,
      }],
      mappingCoverage: {
        state: "complete" as const,
        policyVersion: "synthetic-title-map-v1",
        unknownReasons: [],
      },
      timingEvidence: unavailableTitleDamageTimingEvidence(),
    }];
    const catalogMappingProjectionId =
      dvdTitleIdentityCatalogMappingProjectionDigest(
        reviewSet.checkpoint,
        reviewSet.items,
      );
    const sourceContinuity = {
      policyVersion: "dvd-title-source-continuity-v1" as const,
      provenance: [],
    };
    const damage = createDvdTitleDamageAssessment({
      checkpoint: structural.checkpoint,
      titleIdentityReviewSetIdentity: reviewSet.reviewSetIdentity,
      catalogMappingProjectionId,
      structuralAssessmentIdentity: structural.id,
      structuralFindings: {
        dvdNavigation: "valid",
        titleEnumeration: "valid",
      },
      unrecoveredSourceRanges: header.unrecoveredSourceRanges,
      sourceContinuity,
      titles: [{
        titleIdentityId: currentItem.titleIdentityId,
        displayTitleNumber: currentItem.observation.displayTitleNumber,
        selection: {
          selectedPath: currentItem.observation.selectedPath,
          angleNumber: currentItem.observation.angleNumber,
          chapterStart: currentItem.observation.chapterStart,
          chapterEnd: currentItem.observation.chapterEnd,
        },
        ...titleMappings[0]!,
      }],
    });
    const sqlite = new DatabaseSync(fixture.databasePath);
    sqlite.prepare(`
      INSERT INTO dvd_structural_assessments (
        id, original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive, policy_version,
        validity, findings, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
    `).run(
      structural.id,
      fixture.archive.id,
      checkpoint.manifestId,
      checkpoint.manifestRevision,
      checkpoint.manifestDigest,
      header.acceptedEndLbaExclusive,
      structural.policyVersion,
      structural.validity,
      JSON.stringify(structural.findings),
    );
    sqlite.prepare(`
      INSERT INTO dvd_structural_check_attempts (
        original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive, outcome,
        assessment_id, findings, created_at
      ) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, 2)
    `).run(
      fixture.archive.id,
      checkpoint.manifestId,
      checkpoint.manifestRevision,
      checkpoint.manifestDigest,
      header.acceptedEndLbaExclusive,
      structural.id,
      JSON.stringify(structural.findings),
    );
    sqlite.prepare(`
      INSERT INTO dvd_title_damage_assessments (
        id, original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive,
        title_identity_review_set_identity,
        catalog_mapping_projection_id, structural_assessment_identity,
        policy_version, title_mappings, source_continuity, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
    `).run(
      damage.id,
      fixture.archive.id,
      checkpoint.manifestId,
      checkpoint.manifestRevision,
      checkpoint.manifestDigest,
      header.acceptedEndLbaExclusive,
      reviewSet.reviewSetIdentity,
      catalogMappingProjectionId,
      structural.id,
      damage.policyVersion,
      JSON.stringify(titleMappings),
      JSON.stringify(sourceContinuity),
    );
    expect(() => sqlite.prepare(`
      INSERT INTO dvd_title_damage_assessments (
        id, original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive,
        title_identity_review_set_identity,
        catalog_mapping_projection_id, structural_assessment_identity,
        policy_version, title_mappings, created_at
      )
      SELECT ?, original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive,
        title_identity_review_set_identity, 'invalid',
        structural_assessment_identity, policy_version, title_mappings,
        created_at
      FROM dvd_title_damage_assessments
      WHERE id = ?
    `).run(
      `dvd-title-damage-assessment:${"f".repeat(64)}`,
      damage.id,
    )).toThrow(/catalog_mapping_projection/i);
    sqlite.prepare(`
      INSERT INTO dvd_title_damage_assessment_attempts (
        original_disc_archive_id, assessment_id, created_at
      ) VALUES (?, ?, 2)
    `).run(fixture.archive.id, damage.id);
    sqlite.close();

    const workflow = () =>
      fixture.access.catalog.readDvdCatalogReviewWorkflowEvidence([{
        originalDiscArchiveId: fixture.archive.id,
        evidenceHeader: header,
      }]).get(fixture.archive.id)?.titleDamage;
    expect(workflow()).toEqual({
      state: "current",
      currentAssessmentIdentity: damage.id,
      acceptanceRequired: !damage.noTitleMissingSourceProved,
    });
    expect(fixture.access.dvdTitleDamageAssessments.inspect(
      fixture.archive.id,
    )).toMatchObject({
      state: "current",
      currentAssessmentIdentity: damage.id,
    });

    fixture.access.close();
  });

  it("keeps workflow polling linear across distinct predecessor checkpoints", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-workflow-distinct-predecessors",
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic bounded predecessor mappings",
    });
    const revisionCount = 16;
    const titlesPerRevision = 16;
    const scanDatabase = new DatabaseSync(fixture.databasePath);
    scanDatabase.prepare(`
      UPDATE detected_discs
      SET scan_data = ?
      WHERE id = ?
    `).run(
      JSON.stringify({
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId: fixture.archive.fingerprint,
        titles: Array.from(
          { length: revisionCount * titlesPerRevision },
          (_value, index) => ({
            number: index + 1,
            durationSeconds: 4_000,
            chapters: 8,
            audioStreams: [],
            subtitles: [],
          }),
        ),
      }),
      fixture.archive.detectedDiscId,
    );
    scanDatabase.close();
    const initialHeader = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    let checkpoint = {
      manifestId: initialHeader.currentManifestId,
      manifestRevision: initialHeader.currentManifestRevision,
      manifestDigest: initialHeader.currentManifestDigest,
    };
    for (let revision = 1; revision <= revisionCount; revision += 1) {
      if (revision > 1) {
        checkpoint = advanceDvdTitleIdentityCheckpointForTest(
          fixture.databasePath,
          fixture.archive.id,
          revision,
        );
      }
      const firstTitleNumber = (revision - 1) * titlesPerRevision + 1;
      fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint,
        observations: Array.from(
          { length: titlesPerRevision },
          (_value, offset) => {
            const titleNumber = firstTitleNumber + offset;
            return titleIdentityObservation(titleNumber, {
              cellId: titleNumber,
            });
          },
        ),
      });
      fixture.access.catalog.createDiscSelection({
        originalDiscArchiveId: fixture.archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: {
          kind: "dvd_title",
          titleNumber: firstTitleNumber,
        },
      });
    }
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    const statementAll = vi.spyOn(StatementSync.prototype, "all");
    const statementGet = vi.spyOn(StatementSync.prototype, "get");
    try {
      const evidence = fixture.access.catalog
        .readDvdCatalogReviewWorkflowEvidence([{
          originalDiscArchiveId: fixture.archive.id,
          evidenceHeader: header,
        }]).get(fixture.archive.id);
      const projectedTitleCount =
        evidence?.titleIdentity?.currentMappingStates.length ?? 0;
      const projectedRowCount = statementAll.mock.results.reduce(
        (total, result) => total +
          (Array.isArray(result.value) ? result.value.length : 0),
        0,
      );
      expect(projectedTitleCount).toBe(
        titlesPerRevision + revisionCount - 1,
      );
      expect(projectedRowCount).toBeLessThan(projectedTitleCount * 5);
      expect(
        statementAll.mock.calls.length + statementGet.mock.calls.length,
      ).toBeLessThan(20);
    } finally {
      statementAll.mockRestore();
      statementGet.mockRestore();
      fixture.access.close();
    }
  });

  it("batches Title Damage workflow evidence across archives and titles", () => {
    const databasePath = createTestDatabasePath();
    const workspace = mkdtempSync(join(tmpdir(), "rip-dvd-damage-batch-"));
    temporaryDirectories.push(workspace);
    const originalsLibraryPath = join(workspace, "originals");
    mkdirSync(originalsLibraryPath);
    const batchAccess = createLegacySidecarDataAccess({
      databasePath,
      originalsLibraryPath,
    });
    const first = createDvdTitleIdentityArchiveFixture(
      "title-damage-batch-first",
      { access: batchAccess, databasePath, originalsLibraryPath },
    );
    const second = createDvdTitleIdentityArchiveFixture(
      "title-damage-batch-second",
      {
        access: first.access,
        databasePath: first.databasePath,
        fingerprintCharacter: "8",
        originalsLibraryPath,
      },
    );
    const fixtures = [first, second];
    const headers = fixtures.map((fixture) => ({
      originalDiscArchiveId: fixture.archive.id,
      evidenceHeader: first.access.catalog.findDvdArchiveEvidenceHeader(
        fixture.archive.id,
      )!,
    }));
    for (const [index, fixture] of fixtures.entries()) {
      const header = headers[index]!.evidenceHeader;
      const reviewSet = first.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint: {
          manifestId: header.currentManifestId,
          manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
        },
        observations: [
          titleIdentityObservation(1),
          titleIdentityObservation(2, { cellId: 2 }),
          titleIdentityObservation(2, {
            angleNumber: 2,
            angleCount: 2,
            cellId: 3,
          }),
        ],
      });
      const currentItems = reviewSet.items.filter(
        ({ presentAtCurrentCheckpoint }) => presentAtCurrentCheckpoint,
      );
      const findings = ([
        "filesystem_structure",
        "dvd_navigation",
        "title_enumeration",
      ] as const).map((checkKind) => ({
        checkKind,
        policyVersion: "synthetic-structure-v1",
        testedExtent: {
          startLba: 0,
          endLbaExclusive: header.acceptedEndLbaExclusive,
          observedSectorCount: 100,
        },
        outcome: "valid" as const,
        reason: null,
        evidenceReference: `synthetic:${checkKind}`,
      }));
      const structural = createDvdStructuralAssessment({
        checkpoint: {
          originalDiscArchiveId: fixture.archive.id,
          manifestId: header.currentManifestId,
          manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
          acceptedEndLbaExclusive: header.acceptedEndLbaExclusive,
        },
        findings,
      });
      const titleMappings = currentItems.map((item) => ({
          titleIdentityObservationId: item.observation.id,
          sourceReferences: [{
            kind: "multiplexed_content" as const,
            startLba: 10,
            sectorCount: 100,
          }],
          mappingCoverage: {
            state: "complete" as const,
            policyVersion: "synthetic-title-map-v1",
            unknownReasons: [],
          },
          timingEvidence: unavailableTitleDamageTimingEvidence(),
        }));
      const catalogMappingProjectionId =
        dvdTitleIdentityCatalogMappingProjectionDigest(
          reviewSet.checkpoint,
          reviewSet.items,
        );
      const sourceContinuity = {
        policyVersion: "dvd-title-source-continuity-v1" as const,
        provenance: [],
      };
      const damage = createDvdTitleDamageAssessment({
        checkpoint: structural.checkpoint,
        titleIdentityReviewSetIdentity: reviewSet.reviewSetIdentity,
        catalogMappingProjectionId,
        structuralAssessmentIdentity: structural.id,
        structuralFindings: {
          dvdNavigation: "valid",
          titleEnumeration: "valid",
        },
        unrecoveredSourceRanges: header.unrecoveredSourceRanges,
        sourceContinuity,
        titles: currentItems.map((item, index) => ({
          titleIdentityId: item.titleIdentityId,
          displayTitleNumber: item.observation.displayTitleNumber,
          selection: {
            selectedPath: item.observation.selectedPath,
            angleNumber: item.observation.angleNumber,
            chapterStart: item.observation.chapterStart,
            chapterEnd: item.observation.chapterEnd,
          },
          ...titleMappings[index]!,
        })),
      });
      const sqlite = new DatabaseSync(first.databasePath);
      sqlite.prepare(`
        INSERT INTO dvd_structural_assessments (
          id, original_disc_archive_id, manifest_id, manifest_revision,
          manifest_digest, accepted_end_lba_exclusive, policy_version,
          validity, findings, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(
        structural.id,
        fixture.archive.id,
        header.currentManifestId,
        header.currentManifestRevision,
        header.currentManifestDigest,
        header.acceptedEndLbaExclusive,
        structural.policyVersion,
        structural.validity,
        JSON.stringify(structural.findings),
      );
      sqlite.prepare(`
        INSERT INTO dvd_structural_check_attempts (
          original_disc_archive_id, manifest_id, manifest_revision,
          manifest_digest, accepted_end_lba_exclusive, outcome,
          assessment_id, findings, created_at
        ) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, 1)
      `).run(
        fixture.archive.id,
        header.currentManifestId,
        header.currentManifestRevision,
        header.currentManifestDigest,
        header.acceptedEndLbaExclusive,
        structural.id,
        JSON.stringify(structural.findings),
      );
      sqlite.prepare(`
        INSERT INTO dvd_title_damage_assessments (
          id, original_disc_archive_id, manifest_id, manifest_revision,
          manifest_digest, accepted_end_lba_exclusive,
          title_identity_review_set_identity,
          catalog_mapping_projection_id,
          structural_assessment_identity, policy_version, title_mappings,
          source_continuity, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(
        damage.id,
        fixture.archive.id,
        header.currentManifestId,
        header.currentManifestRevision,
        header.currentManifestDigest,
        header.acceptedEndLbaExclusive,
        reviewSet.reviewSetIdentity,
        catalogMappingProjectionId,
        structural.id,
        damage.policyVersion,
        JSON.stringify(titleMappings),
        JSON.stringify(sourceContinuity),
      );
      sqlite.prepare(`
        INSERT INTO dvd_title_damage_assessment_attempts (
          original_disc_archive_id, assessment_id, created_at
        ) VALUES (?, ?, 1)
      `).run(fixture.archive.id, damage.id);
      sqlite.close();
    }
    const legacyDamageManifestId =
      headers[0]!.evidenceHeader.currentManifestId;
    const advanceFirstArchive = (revision: number) => {
      const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
        first.databasePath,
        first.archive.id,
        revision,
      );
      first.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: first.archive.id,
        checkpoint,
        observations: [0, 1, 2].map((offset) => {
          const displayTitleNumber = revision * 3 - 2 + offset;
          return titleIdentityObservation(displayTitleNumber, {
            cellId: displayTitleNumber,
          });
        }),
      });
      headers[0] = {
        originalDiscArchiveId: first.archive.id,
        evidenceHeader: {
          ...headers[0]!.evidenceHeader,
          currentManifestId: checkpoint.manifestId,
          currentManifestRevision: checkpoint.manifestRevision,
          currentManifestDigest: checkpoint.manifestDigest,
        },
      };
    };
    advanceFirstArchive(2);
    const statementAll = vi.spyOn(StatementSync.prototype, "all");
    const statementGet = vi.spyOn(StatementSync.prototype, "get");
    const queryCount = () =>
      statementAll.mock.calls.length + statementGet.mock.calls.length;
    const projectedRowCount = () => statementAll.mock.results.reduce(
      (total, result) => total +
        (Array.isArray(result.value) ? result.value.length : 0),
      0,
    );
    const maximumBoundParameterCount = () => statementAll.mock.calls.reduce(
      (maximum, parameters) => Math.max(maximum, parameters.length),
      0,
    );
    try {
      expect(first.access.catalog.readDvdCatalogReviewWorkflowEvidence([
        headers[0]!,
      ]).get(first.archive.id)?.titleDamage.state).toBe("outdated");
      const singleArchiveQueryCount = queryCount();
      const shortHistoryRows = projectedRowCount();
      const shortHistoryMaximumBoundParameters = maximumBoundParameterCount();

      statementAll.mockClear();
      statementGet.mockClear();
      const sqlite = new DatabaseSync(first.databasePath);
      const repeatStructuralAttempt = sqlite.prepare(`
        INSERT INTO dvd_structural_check_attempts (
          original_disc_archive_id, manifest_id, manifest_revision,
          manifest_digest, accepted_end_lba_exclusive, outcome,
          assessment_id, findings, failure_code, failure_message, created_at
        ) VALUES (?, ?, ?, ?, ?, 'failed', NULL, NULL, ?, ?, ?)
      `);
      const repeatDamageAttempt = sqlite.prepare(`
        INSERT INTO dvd_title_damage_assessment_attempts (
          original_disc_archive_id, assessment_id, created_at
        )
        SELECT original_disc_archive_id, assessment_id, ?
        FROM dvd_title_damage_assessment_attempts
        WHERE original_disc_archive_id = ?
        ORDER BY sequence ASC
        LIMIT 1
      `);
      for (let createdAt = 2; createdAt <= 24; createdAt += 1) {
        repeatStructuralAttempt.run(
          first.archive.id,
          headers[0]!.evidenceHeader.currentManifestId,
          headers[0]!.evidenceHeader.currentManifestRevision,
          headers[0]!.evidenceHeader.currentManifestDigest,
          headers[0]!.evidenceHeader.acceptedEndLbaExclusive,
          "SYNTHETIC_READ_FAILURE",
          "Synthetic structural read failure",
          createdAt,
        );
        repeatDamageAttempt.run(createdAt, first.archive.id);
      }
      sqlite.close();
      for (let revision = 3; revision <= 24; revision += 1) {
        advanceFirstArchive(revision);
      }
      expect(first.access.dvdTitleDamageAssessments.inspect(
        first.archive.id,
      ).state).toBe("outdated");
      const legacySqlite = new DatabaseSync(first.databasePath);
      const insertLegacyIdentity = legacySqlite.prepare(`
        INSERT INTO dvd_title_identities (
          id, original_disc_archive_id, created_at
        ) VALUES (?, ?, 1)
      `);
      const insertLegacyObservation = legacySqlite.prepare(`
        INSERT INTO dvd_title_identity_observations (
          id, manifest_id, title_identity_id, previous_observation_id,
          display_title_number, navigation, selected_path, angle_number,
          angle_count, chapter_start, chapter_end, chapter_count,
          source_extents, content_digest, continuity_result,
          continuity_policy_version, created_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, 1, 1, 1, 1, 1, ?, ?, 'initial', ?, 1)
      `);
      const legacyObservation = normalizeDvdTitleIdentityObservation({
        displayTitleNumber: 1,
        navigation: {
          videoTitleSetNumber: 1,
          titleSetTitleNumber: 1,
          programChainNumber: 1,
        },
        selectedPath: [{
          programNumber: 1,
          cellNumber: 1,
          vobId: 1,
          cellId: 1,
        }],
        angleNumber: 1,
        angleCount: 1,
        chapterStart: 1,
        chapterEnd: 1,
        chapterCount: 1,
        sourceExtents: [{ startLba: 1, sectorCount: 1 }],
      }, headers[0]!.evidenceHeader.acceptedEndLbaExclusive);
      const legacyContentDigest = dvdTitleIdentityContentDigest(
        legacyObservation,
      );
      for (let index = 0; index < 600; index += 1) {
        const titleIdentityId = `synthetic-legacy-title-identity-${index}`;
        insertLegacyIdentity.run(
          titleIdentityId,
          first.archive.id,
        );
        insertLegacyObservation.run(
          `synthetic-legacy-title-observation-${index}`,
          legacyDamageManifestId,
          titleIdentityId,
          1_000 + index,
          JSON.stringify({
            videoTitleSetNumber: 1,
            titleSetTitleNumber: 1,
            programChainNumber: 1,
          }),
          JSON.stringify([{
            programNumber: 1,
            cellNumber: 1,
            vobId: 1,
            cellId: 1,
          }]),
          JSON.stringify([{ startLba: 1, sectorCount: 1 }]),
          legacyContentDigest,
          "dvd-title-identity-continuity-v1",
        );
      }
      const storedLegacyRows = legacySqlite.prepare(`
        SELECT
          display_title_number AS displayTitleNumber,
          navigation,
          selected_path AS selectedPath,
          angle_number AS angleNumber,
          angle_count AS angleCount,
          chapter_start AS chapterStart,
          chapter_end AS chapterEnd,
          chapter_count AS chapterCount,
          source_extents AS sourceExtents,
          content_digest AS contentDigest
        FROM dvd_title_identity_observations
        WHERE manifest_id = ?
      `).all(legacyDamageManifestId) as Array<{
        displayTitleNumber: number;
        navigation: string;
        selectedPath: string;
        angleNumber: number;
        angleCount: number;
        chapterStart: number;
        chapterEnd: number;
        chapterCount: number;
        sourceExtents: string;
        contentDigest: string;
      }>;
      const legacyObservationSetDigest = dvdTitleIdentityObservationSetDigest(
        storedLegacyRows.map((row) => ({
          ...normalizeDvdTitleIdentityObservation({
            displayTitleNumber: row.displayTitleNumber,
            navigation: JSON.parse(row.navigation),
            selectedPath: JSON.parse(row.selectedPath),
            angleNumber: row.angleNumber,
            angleCount: row.angleCount,
            chapterStart: row.chapterStart,
            chapterEnd: row.chapterEnd,
            chapterCount: row.chapterCount,
            sourceExtents: JSON.parse(row.sourceExtents),
          }, headers[0]!.evidenceHeader.acceptedEndLbaExclusive),
          contentDigest: row.contentDigest,
        })),
      );
      // Simulate a checkpoint created before the current title cap while
      // restoring the immutable-set guard before exercising application code.
      legacySqlite.exec(
        "DROP TRIGGER dvd_title_identity_set_update_guard",
      );
      legacySqlite.prepare(`
        UPDATE dvd_title_identity_sets
        SET observation_set_digest = ?
        WHERE manifest_id = ?
      `).run(legacyObservationSetDigest, legacyDamageManifestId);
      legacySqlite.exec(`
        CREATE TRIGGER dvd_title_identity_set_update_guard
        BEFORE UPDATE ON dvd_title_identity_sets
        BEGIN
          SELECT RAISE(
            ABORT,
            'DVD Title Identity checkpoint set is immutable'
          );
        END
      `);
      legacySqlite.close();

      statementAll.mockClear();
      statementGet.mockClear();
      expect(first.access.catalog.readDvdCatalogReviewWorkflowEvidence([
        headers[0]!,
      ]).get(first.archive.id)?.titleDamage.state).toBe("outdated");
      expect(projectedRowCount()).toBe(shortHistoryRows);
      expect(maximumBoundParameterCount()).toBe(
        shortHistoryMaximumBoundParameters,
      );
      expect(queryCount()).toBe(singleArchiveQueryCount);

      statementAll.mockClear();
      statementGet.mockClear();
      expect(first.access.catalog.readDvdCatalogReviewWorkflowEvidence([
        headers[1]!,
      ]).get(second.archive.id)?.titleDamage.state).toBe("current");
      const currentArchiveQueryCount = queryCount();

      statementAll.mockClear();
      statementGet.mockClear();
      const batch = first.access.catalog.readDvdCatalogReviewWorkflowEvidence(
        headers,
      );
      expect(fixtures.map(({ archive }) =>
        batch.get(archive.id)?.titleDamage.state
      )).toEqual(["outdated", "current"]);
      expect(queryCount()).toBe(currentArchiveQueryCount);
      expect(first.access.dvdTitleDamageAssessments.inspect(
        second.archive.id,
      ).state).toBe("current");

      const mappedMediaItem = first.access.catalog.createMediaItem({
        kind: "movie",
        title: "Synthetic post-assessment mapping",
      });
      first.access.catalog.createDiscSelection({
        originalDiscArchiveId: second.archive.id,
        mediaItemId: mappedMediaItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      });
      expect(first.access.catalog.readDvdCatalogReviewWorkflowEvidence([
        headers[1]!,
      ]).get(second.archive.id)?.titleDamage.state).toBe("outdated");
      expect(
        first.access.dvdTitleDamageAssessments.inspect(second.archive.id).state,
      ).toBe("outdated");
    } finally {
      statementAll.mockRestore();
      statementGet.mockRestore();
      first.access.close();
    }
  });

  it("recovers proved Title Identity after a missing checkpoint", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-gap-rediscovery",
    );
    const mediaItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic gap rediscovery",
    });
    const selection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    const first = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const stableTitleIdentityId = first.items[0]!.titleIdentityId;
    const missingCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const missing = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: missingCheckpoint,
      observations: [],
    });
    expect(missing.items).toEqual([
      expect.objectContaining({
        titleIdentityId: stableTitleIdentityId,
        presentAtCurrentCheckpoint: false,
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "needs_mapping_review",
        })],
      }),
    ]);
    const missingHeader = {
      ...header,
      currentManifestId: missingCheckpoint.manifestId,
      currentManifestRevision: missingCheckpoint.manifestRevision,
      currentManifestDigest: missingCheckpoint.manifestDigest,
    };
    expect(
      fixture.access.catalog.readDvdCatalogReviewWorkflowEvidence([{
        originalDiscArchiveId: fixture.archive.id,
        evidenceHeader: missingHeader,
      }]).get(fixture.archive.id)?.titleIdentity,
    ).toMatchObject({
      catalogMappingProjectionId:
        dvdTitleIdentityCatalogMappingProjectionDigest(
          missing.checkpoint,
          missing.items,
        ),
      currentMappingStates: ["needs_mapping_review"],
      currentDefaultAngleTitleCount: 0,
    });

    const rediscoveredCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      3,
    );
    const rediscovered = fixture.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint: rediscoveredCheckpoint,
        observations: [titleIdentityObservation(1)],
      });

    expect(rediscovered.items).toEqual([
      expect.objectContaining({
        titleIdentityId: stableTitleIdentityId,
        presentAtCurrentCheckpoint: true,
        reviewContinuity: expect.objectContaining({ result: "proved" }),
        discSelectionMappings: [expect.objectContaining({
          discSelectionId: selection.id,
          mappingState: "needs_mapping_review",
        })],
      }),
    ]);
    fixture.access.close();
  });

  it("rejects corrupted predecessor evidence and continuity links", () => {
    const corruptedPredecessor = createDvdTitleIdentityArchiveFixture(
      "title-corrupt-predecessor",
    );
    const predecessorHeader = corruptedPredecessor.access.catalog
      .findDvdArchiveEvidenceHeader(corruptedPredecessor.archive.id)!;
    const initial = corruptedPredecessor.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: corruptedPredecessor.archive.id,
        checkpoint: {
          manifestId: predecessorHeader.currentManifestId,
          manifestRevision: predecessorHeader.currentManifestRevision,
          manifestDigest: predecessorHeader.currentManifestDigest,
        },
        observations: [titleIdentityObservation(1)],
      });
    const predecessorDatabase = new DatabaseSync(
      corruptedPredecessor.databasePath,
    );
    predecessorDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    predecessorDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET navigation = ?
      WHERE id = ?
    `).run(JSON.stringify({
      videoTitleSetNumber: 2,
      titleSetTitleNumber: 1,
      programChainNumber: 1,
    }), initial.items[0]!.observation.id);
    predecessorDatabase.close();
    expect(() =>
      corruptedPredecessor.access.catalog
        .readDvdCatalogReviewWorkflowEvidence([{
          originalDiscArchiveId: corruptedPredecessor.archive.id,
          evidenceHeader: predecessorHeader,
        }])
    ).toThrow(/content digest does not match/i);
    const predecessorCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      corruptedPredecessor.databasePath,
      corruptedPredecessor.archive.id,
      2,
    );
    expect(() =>
      corruptedPredecessor.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: corruptedPredecessor.archive.id,
        checkpoint: predecessorCheckpoint,
        observations: [titleIdentityObservation(1)],
      })
    ).toThrow(/content digest does not match/i);
    corruptedPredecessor.access.close();

    const corruptedLink = createDvdTitleIdentityArchiveFixture(
      "title-corrupt-link",
    );
    const linkHeader = corruptedLink.access.catalog
      .findDvdArchiveEvidenceHeader(corruptedLink.archive.id)!;
    const linkInitial = corruptedLink.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: corruptedLink.archive.id,
        checkpoint: {
          manifestId: linkHeader.currentManifestId,
          manifestRevision: linkHeader.currentManifestRevision,
          manifestDigest: linkHeader.currentManifestDigest,
        },
        observations: [
          titleIdentityObservation(1),
          titleIdentityObservation(2, { cellId: 2 }),
        ],
      });
    const linkCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      corruptedLink.databasePath,
      corruptedLink.archive.id,
      2,
    );
    const linkCurrent = corruptedLink.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: corruptedLink.archive.id,
        checkpoint: linkCheckpoint,
        observations: [titleIdentityObservation(1)],
      });
    const linkDatabase = new DatabaseSync(corruptedLink.databasePath);
    linkDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    linkDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET previous_observation_id = ?
      WHERE id = ?
    `).run(
      linkInitial.items[1]!.observation.id,
      linkCurrent.items[0]!.observation.id,
    );
    linkDatabase.close();
    expect(() =>
      corruptedLink.access.catalog.readDvdTitleIdentityReviewSet(
        corruptedLink.archive.id,
      )
    ).toThrow(/predecessor does not belong to the same identity/i);
    corruptedLink.access.close();
  });

  it("rejects persisted continuity claims that do not match the evidence", () => {
    const wrongPredecessor = createDvdTitleIdentityArchiveFixture(
      "title-wrong-same-identity-predecessor",
    );
    const predecessorHeader = wrongPredecessor.access.catalog
      .findDvdArchiveEvidenceHeader(wrongPredecessor.archive.id)!;
    const first = wrongPredecessor.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: wrongPredecessor.archive.id,
        checkpoint: {
          manifestId: predecessorHeader.currentManifestId,
          manifestRevision: predecessorHeader.currentManifestRevision,
          manifestDigest: predecessorHeader.currentManifestDigest,
        },
        observations: [titleIdentityObservation(1)],
      });
    const secondCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      wrongPredecessor.databasePath,
      wrongPredecessor.archive.id,
      2,
    );
    wrongPredecessor.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: wrongPredecessor.archive.id,
      checkpoint: secondCheckpoint,
      observations: [titleIdentityObservation(1)],
    });
    const thirdCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      wrongPredecessor.databasePath,
      wrongPredecessor.archive.id,
      3,
    );
    const third = wrongPredecessor.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: wrongPredecessor.archive.id,
        checkpoint: thirdCheckpoint,
        observations: [titleIdentityObservation(1)],
      });
    const predecessorDatabase = new DatabaseSync(
      wrongPredecessor.databasePath,
    );
    predecessorDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    predecessorDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET previous_observation_id = ?
      WHERE id = ?
    `).run(first.items[0]!.observation.id, third.items[0]!.observation.id);
    predecessorDatabase.close();
    expect(() =>
      wrongPredecessor.access.catalog.readDvdTitleIdentityReviewSet(
        wrongPredecessor.archive.id,
      )
    ).toThrow(/continuity claim does not match/i);
    const wrongPredecessorHeader = {
      ...predecessorHeader,
      currentManifestId: thirdCheckpoint.manifestId,
      currentManifestRevision: thirdCheckpoint.manifestRevision,
      currentManifestDigest: thirdCheckpoint.manifestDigest,
    };
    expect(
      wrongPredecessor.access.catalog
        .readDvdCatalogReviewWorkflowEvidence([{
          originalDiscArchiveId: wrongPredecessor.archive.id,
          evidenceHeader: wrongPredecessorHeader,
        }]).get(wrongPredecessor.archive.id)?.titleIdentity,
    ).not.toBeNull();
    wrongPredecessor.access.close();

    const corruptedChain = createDvdTitleIdentityArchiveFixture(
      "title-corrupt-continuity-chain",
    );
    const chainHeader = corruptedChain.access.catalog
      .findDvdArchiveEvidenceHeader(corruptedChain.archive.id)!;
    corruptedChain.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: corruptedChain.archive.id,
      checkpoint: {
        manifestId: chainHeader.currentManifestId,
        manifestRevision: chainHeader.currentManifestRevision,
        manifestDigest: chainHeader.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const chainSecondCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      corruptedChain.databasePath,
      corruptedChain.archive.id,
      2,
    );
    const chainSecond = corruptedChain.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: corruptedChain.archive.id,
        checkpoint: chainSecondCheckpoint,
        observations: [titleIdentityObservation(1)],
      });
    const chainThirdCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      corruptedChain.databasePath,
      corruptedChain.archive.id,
      3,
    );
    corruptedChain.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: corruptedChain.archive.id,
      checkpoint: chainThirdCheckpoint,
      observations: [titleIdentityObservation(1)],
    });
    const chainDatabase = new DatabaseSync(corruptedChain.databasePath);
    chainDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    chainDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET continuity_result = 'uncertain'
      WHERE id = ?
    `).run(chainSecond.items[0]!.observation.id);
    chainDatabase.close();
    expect(() =>
      corruptedChain.access.catalog.readDvdTitleIdentityReviewSet(
        corruptedChain.archive.id,
      )
    ).toThrow(/continuity claim does not match/i);
    expect(
      corruptedChain.access.catalog
        .readDvdCatalogReviewWorkflowEvidence([{
          originalDiscArchiveId: corruptedChain.archive.id,
          evidenceHeader: {
            ...chainHeader,
            currentManifestId: chainThirdCheckpoint.manifestId,
            currentManifestRevision: chainThirdCheckpoint.manifestRevision,
            currentManifestDigest: chainThirdCheckpoint.manifestDigest,
          },
        }]).get(corruptedChain.archive.id)?.titleIdentity,
    ).not.toBeNull();
    corruptedChain.access.close();

    const falseProof = createDvdTitleIdentityArchiveFixture(
      "title-false-proof",
    );
    const proofHeader = falseProof.access.catalog
      .findDvdArchiveEvidenceHeader(falseProof.archive.id)!;
    falseProof.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: falseProof.archive.id,
      checkpoint: {
        manifestId: proofHeader.currentManifestId,
        manifestRevision: proofHeader.currentManifestRevision,
        manifestDigest: proofHeader.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const changedCheckpoint = advanceDvdTitleIdentityCheckpointForTest(
      falseProof.databasePath,
      falseProof.archive.id,
      2,
    );
    const changed = falseProof.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: falseProof.archive.id,
        checkpoint: changedCheckpoint,
        observations: [titleIdentityObservation(1, { cellId: 2 })],
      });
    expect(changed.items[0]!.reviewContinuity.result).toBe("uncertain");
    const proofDatabase = new DatabaseSync(falseProof.databasePath);
    proofDatabase.exec(
      "DROP TRIGGER dvd_title_identity_observation_update_guard",
    );
    proofDatabase.prepare(`
      UPDATE dvd_title_identity_observations
      SET continuity_result = 'proved'
      WHERE id = ?
    `).run(changed.items[0]!.observation.id);
    proofDatabase.close();
    expect(() =>
      falseProof.access.catalog.readDvdTitleIdentityReviewSet(
        falseProof.archive.id,
      )
    ).toThrow(/continuity claim does not match/i);
    falseProof.access.close();
  });

  it("rejects Title Identity bindings outside their archive evidence", () => {
    const crossArchive = createDvdTitleIdentityArchiveFixture(
      "title-cross-archive-binding",
    );
    const crossMediaItem = crossArchive.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic cross archive binding",
    });
    const boundSelection = crossArchive.access.catalog.createDiscSelection({
      originalDiscArchiveId: crossArchive.archive.id,
      mediaItemId: crossMediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const crossHeader = crossArchive.access.catalog
      .findDvdArchiveEvidenceHeader(crossArchive.archive.id)!;
    crossArchive.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: crossArchive.archive.id,
      checkpoint: {
        manifestId: crossHeader.currentManifestId,
        manifestRevision: crossHeader.currentManifestRevision,
        manifestDigest: crossHeader.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const otherDrive = crossArchive.access.catalog.upsertOpticalDrive({
      devicePath: "/dev/title-binding-other-archive",
      isPresent: true,
    });
    const otherContentId = `sha256:${"8".repeat(64)}`;
    const otherDisc = crossArchive.access.catalog.registerDetectedDisc({
      opticalDriveId: otherDrive.id,
      discKind: "dvd",
      fingerprint: otherContentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId: otherContentId,
        titles: [{
          number: 1,
          durationSeconds: 4_000,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    crossArchive.access.catalog.updateDetectedDiscStatus(
      otherDisc.id,
      "scanned",
    );
    crossArchive.access.catalog.updateDetectedDiscStatus(
      otherDisc.id,
      "approved",
    );
    const otherArchive = crossArchive.access.catalog.createOriginalDiscArchive({
      detectedDiscId: otherDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/title-binding-other-archive.iso",
      fingerprint: otherContentId,
      sizeBytes: 2_048_000,
    });
    const otherMediaItem = crossArchive.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic other archive selection",
    });
    const otherSelection = crossArchive.access.catalog.createDiscSelection({
      originalDiscArchiveId: otherArchive.id,
      mediaItemId: otherMediaItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const crossDatabase = new DatabaseSync(crossArchive.databasePath);
    const corruptCrossArchiveBinding = crossDatabase.prepare(`
      UPDATE dvd_title_identity_selection_bindings
      SET disc_selection_id = ?
      WHERE disc_selection_id = ?
    `);
    expect(() =>
      corruptCrossArchiveBinding.run(otherSelection.id, boundSelection.id)
    ).toThrow(/binding does not match its archive evidence/i);
    crossDatabase.exec(
      "DROP TRIGGER dvd_title_identity_binding_update_guard",
    );
    corruptCrossArchiveBinding.run(otherSelection.id, boundSelection.id);
    crossDatabase.close();
    expect(() =>
      crossArchive.access.catalog.readDvdTitleIdentityReviewSet(
        crossArchive.archive.id,
      )
    ).toThrow(/binding does not match its archive evidence/i);
    crossArchive.access.close();

    const wrongObservation = createDvdTitleIdentityArchiveFixture(
      "title-wrong-binding-observation",
    );
    const wrongMediaItem = wrongObservation.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic wrong observation binding",
    });
    const wrongSelection = wrongObservation.access.catalog
      .createDiscSelection({
        originalDiscArchiveId: wrongObservation.archive.id,
        mediaItemId: wrongMediaItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      });
    const wrongHeader = wrongObservation.access.catalog
      .findDvdArchiveEvidenceHeader(wrongObservation.archive.id)!;
    const wrongReview = wrongObservation.access.catalog
      .recordDvdTitleIdentityObservations({
        originalDiscArchiveId: wrongObservation.archive.id,
        checkpoint: {
          manifestId: wrongHeader.currentManifestId,
          manifestRevision: wrongHeader.currentManifestRevision,
          manifestDigest: wrongHeader.currentManifestDigest,
        },
        observations: [
          titleIdentityObservation(1),
          titleIdentityObservation(2, { cellId: 2 }),
        ],
      });
    const wrongDatabase = new DatabaseSync(wrongObservation.databasePath);
    const corruptObservationBinding = wrongDatabase.prepare(`
      UPDATE dvd_title_identity_selection_bindings
      SET last_observation_id = ?
      WHERE disc_selection_id = ?
    `);
    expect(() =>
      corruptObservationBinding.run(
        wrongReview.items[1]!.observation.id,
        wrongSelection.id,
      )
    ).toThrow(/binding does not match its archive evidence/i);
    wrongDatabase.exec(
      "DROP TRIGGER dvd_title_identity_binding_update_guard",
    );
    corruptObservationBinding.run(
      wrongReview.items[1]!.observation.id,
      wrongSelection.id,
    );
    wrongDatabase.close();
    expect(() =>
      wrongObservation.access.catalog.readDvdTitleIdentityReviewSet(
        wrongObservation.archive.id,
      )
    ).toThrow(/binding does not match its archive evidence/i);
    expect(() =>
      wrongObservation.access.catalog
        .readDvdCatalogReviewWorkflowEvidence([{
          originalDiscArchiveId: wrongObservation.archive.id,
          evidenceHeader: wrongHeader,
        }])
    ).toThrow(/binding does not match its archive evidence/i);
    wrongObservation.access.close();
  });

  it("keeps full-title selections away from partial and non-default-angle observations", () => {
    const mappingFor = (
      fixtureId: string,
      observation: ReturnType<typeof titleIdentityObservation>,
    ) => {
      const fixture = createDvdTitleIdentityArchiveFixture(fixtureId);
      const mediaItem = fixture.access.catalog.createMediaItem({
        kind: "movie",
        title: `Synthetic ${fixtureId}`,
      });
      fixture.access.catalog.createDiscSelection({
        originalDiscArchiveId: fixture.archive.id,
        mediaItemId: mediaItem.id,
        sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
      });
      const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
        fixture.archive.id,
      )!;
      const review = fixture.access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: fixture.archive.id,
        checkpoint: {
          manifestId: header.currentManifestId,
          manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
        },
        observations: [observation],
      });
      fixture.access.close();
      return review.items[0]!;
    };

    expect(mappingFor(
      "title-partial-evidence",
      titleIdentityObservation(1, { chapterStart: 2, chapterEnd: 5 }),
    )).toMatchObject({
      mappingState: "unmapped",
      discSelectionMappings: [],
    });
    expect(mappingFor(
      "title-angle-evidence",
      titleIdentityObservation(1, { angleNumber: 2, angleCount: 2 }),
    )).toMatchObject({
      mappingState: "unmapped",
      discSelectionMappings: [],
    });
  });

  it("preserves mapping state for each retained Disc Selection", () => {
    const fixture = createDvdTitleIdentityArchiveFixture(
      "title-selection-state",
    );
    const firstItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic first mapping",
    });
    const secondItem = fixture.access.catalog.createMediaItem({
      kind: "movie",
      title: "Synthetic second mapping",
    });
    const firstSelection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: firstItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const secondSelection = fixture.access.catalog.createDiscSelection({
      originalDiscArchiveId: fixture.archive.id,
      mediaItemId: secondItem.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const header = fixture.access.catalog.findDvdArchiveEvidenceHeader(
      fixture.archive.id,
    )!;
    fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint: {
        manifestId: header.currentManifestId,
        manifestRevision: header.currentManifestRevision,
        manifestDigest: header.currentManifestDigest,
      },
      observations: [titleIdentityObservation(1)],
    });
    const preview = fixture.access.catalog.previewDiscSelectionMutation(
      fixture.archive.id,
      firstSelection.id,
    );
    const expectedCatalogRevision = new Date(preview.catalogRevision);
    const previewMutation = {
      action: "update" as const,
      discSelectionId: firstSelection.id,
      changes: {
        originalDiscArchiveId: fixture.archive.id,
        sourceIdentity: { kind: "dvd_title" as const, titleNumber: 1 },
      },
    };
    fixture.access.catalog.previewDiscSelectionChange({
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision,
      mutation: previewMutation,
    });
    const previewToken =
      "disc-selection-preview:00000000-0000-4000-8000-000000000399";
    fixture.access.catalog.recordDiscSelectionPreviewDecision({
      previewToken,
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision,
      expectedPreviewEvidenceHash: preview.evidenceHash,
      mutation: previewMutation,
    });
    const checkpoint = advanceDvdTitleIdentityCheckpointForTest(
      fixture.databasePath,
      fixture.archive.id,
      2,
    );
    const uncertain = fixture.access.catalog.recordDvdTitleIdentityObservations({
      originalDiscArchiveId: fixture.archive.id,
      checkpoint,
      observations: [titleIdentityObservation(1, { cellId: 2 })],
    });
    expect(() => fixture.access.catalog.mutateDiscSelection({
      mutationKey: "00000000-0000-4000-8000-000000000399",
      originalDiscArchiveId: fixture.archive.id,
      expectedCatalogRevision,
      previewToken,
      mutation: previewMutation,
    })).toThrow(/Catalog review revision is stale/i);
    fixture.access.catalog.updateDiscSelection(firstSelection.id, {
      originalDiscArchiveId: fixture.archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const reviewed = fixture.access.catalog.readDvdTitleIdentityReviewSet(
      fixture.archive.id,
    )!;

    expect(reviewed.reviewSetIdentity).not.toBe(uncertain.reviewSetIdentity);
    expect(reviewed.items[0]).toMatchObject({
      mappingState: "needs_mapping_review",
      discSelectionMappings: expect.arrayContaining([
        expect.objectContaining({
          discSelectionId: firstSelection.id,
          mappingState: "mapped",
        }),
        expect.objectContaining({
          discSelectionId: secondSelection.id,
          mappingState: "needs_mapping_review",
        }),
      ]),
    });
    fixture.access.close();
  });

  it("keeps marked DVD evidence work closed at scheduling and worker mutation boundaries", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const scheduledDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/evidence-scheduling",
      isEnabled: true,
      isPresent: true,
    });
    const scheduled = completeDiscInspection(access, {
      opticalDriveId: scheduledDrive.id,
      mediaGeneration: "evidence-scheduling",
      fingerprint: "evidence-scheduling",
      sizeBytes: 2_048,
    });
    const scheduledRequest = access.archiveRequests.create({
      detectedDiscId: scheduled.disc.id,
    });

    const runningDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/evidence-worker",
      isEnabled: true,
      isPresent: true,
    });
    const running = completeDiscInspection(access, {
      opticalDriveId: runningDrive.id,
      mediaGeneration: "evidence-worker",
      fingerprint: "evidence-worker",
      sizeBytes: 2_048,
    });
    const runningRequest = access.archiveRequests.create({
      detectedDiscId: running.disc.id,
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare(`
      UPDATE archive_requests
      SET evidence_format = ?
      WHERE id = ?
    `).run(DVD_RECOVERY_EVIDENCE_FORMAT, scheduledRequest.id);
    sqlite.prepare(`
      UPDATE archive_requests
      SET evidence_format = ?, status = 'running'
      WHERE id = ?
    `).run(DVD_RECOVERY_EVIDENCE_FORMAT, runningRequest.id);
    const insertArchiveJob = sqlite.prepare(`
      INSERT INTO archive_jobs (
        id, archive_request_id, disc_inspection_id, detected_disc_id,
        evidence_format, attempt_ordinal, status, priority, progress_phase,
        progress_percent, progress_bytes, last_progress_at, claimed_by,
        claim_token, claimed_at, started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, 'running', 0, 'preparing', 0, 0, ?,
        'legacy-evidence-worker', 'legacy-evidence-token', ?, ?, ?, ?)
    `);
    const activeTimestamp = Date.now();
    expect(() => insertArchiveJob.run(
      "evidence-scheduling-old-worker-job",
      scheduledRequest.id,
      scheduled.inspection.id,
      scheduled.disc.id,
      null,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
    )).toThrow(/evidence format must match/i);

    const markedJobId = "evidence-worker-marked-job";
    insertArchiveJob.run(
      markedJobId,
      runningRequest.id,
      running.inspection.id,
      running.disc.id,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
      activeTimestamp,
    );
    expect(() => sqlite.prepare(`
      UPDATE archive_jobs
      SET progress_percent = 50
      WHERE id = ?
    `).run(markedJobId)).toThrow(/admission is closed/i);
    expect(() => sqlite.prepare(`
      UPDATE archive_requests
      SET priority = 1
      WHERE id = ?
    `).run(runningRequest.id)).toThrow(/admission is closed/i);
    sqlite.close();

    const gatedAccess = openTestDatabase(databasePath);
    gatedAccess.notifications.register({ mutationKey: "synthetic-closed-admission-notification", enable: true,
      subscription: { endpoint: "https://web.push.apple.com/synthetic-closed-admission", expirationTime: null,
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" } } });
    expect(gatedAccess.archiveRequests.waitingStatus(scheduledRequest.id))
      .toEqual({ code: "dvd_recovery_evidence_admission_closed" });
    expect(gatedAccess.archiveJobs.startForInspection(
      scheduled.inspection.id,
      "closed-evidence-worker",
    )).toBeNull();
    const reservedId = "synthetic-reserved-closed-admission" as ArchiveJobId;
    expect(() => gatedAccess.archiveJobs.startForInspection(scheduled.inspection.id, "closed-evidence-worker", {
      jobId: reservedId, archiveRequestId: scheduledRequest.id,
    })).toThrow(DvdRecoveryEvidenceAdmissionClosedError);
    expect(gatedAccess.archiveJobs.find(reservedId)).toBeNull();

    const markedClaim = gatedAccess.archiveJobs.find(
      markedJobId as ArchiveJobId,
    );
    if (markedClaim?.status !== "running") {
      throw new Error("Expected a marked running Archive Job");
    }
    const runningMarkedClaim = markedClaim as RunningArchiveJob;
    for (const mutate of [
      () => gatedAccess.archiveJobs.renewClaim(runningMarkedClaim),
      () => gatedAccess.archiveJobs.updateProgress(runningMarkedClaim, 50),
      () => gatedAccess.archiveJobs.fail(runningMarkedClaim, "must remain closed"),
      () => gatedAccess.archiveJobs.abort(
        runningMarkedClaim,
        "must remain closed before cancellation",
      ),
    ]) {
      expect(mutate).toThrow(DvdRecoveryEvidenceAdmissionClosedError);
    }
    expect(gatedAccess.notifications.deliveries({ limit: 10 })).toEqual([]);
    expect(gatedAccess.archiveJobs.find(markedClaim.id)).toMatchObject({
      status: "running",
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      progressPercent: 0,
    });
    const cancellationInput = {
      mutationKey: "00000000-0000-4000-8000-000000000407",
      id: runningRequest.id,
    };
    const cancellation = gatedAccess.archiveRequests.cancelWithReplay(
      cancellationInput,
    );
    expect(cancellation).toEqual({
      id: runningRequest.id,
      status: "cancellation_requested",
    });
    expect(gatedAccess.archiveRequests.cancelWithReplay(cancellationInput))
      .toEqual(cancellation);
    expect(gatedAccess.archiveJobs.find(markedClaim.id)).toMatchObject({
      status: "running",
      progressPercent: 0,
    });
    expect(gatedAccess.archiveJobs.abort(
      runningMarkedClaim,
      "Archive cancelled after evidence admission closed",
    )).toMatchObject({
      id: markedClaim.id,
      status: "aborted",
      progressPercent: 0,
      originalDiscArchiveId: null,
    });
    expect(gatedAccess.archiveRequests.find(runningRequest.id)).toMatchObject({
      status: "cancelled",
    });
    const futureRequest = gatedAccess.archiveRequests.create({
      detectedDiscId: running.disc.id,
    });
    expect(futureRequest).toMatchObject({
      detectedDiscId: running.disc.id,
      evidenceFormat: null,
      status: "pending",
    });
    gatedAccess.close();

    const expiredJobId = "evidence-worker-expired-cancellation-job";
    const expiredAt = Date.now() - ARCHIVE_JOB_LEASE_DURATION_MS - 1;
    const recoveryFixture = new DatabaseSync(databasePath);
    recoveryFixture.prepare(`
      UPDATE archive_requests
      SET evidence_format = ?, status = 'running', updated_at = ?
      WHERE id = ?
    `).run(DVD_RECOVERY_EVIDENCE_FORMAT, expiredAt, futureRequest.id);
    recoveryFixture.prepare(`
      INSERT INTO archive_jobs (
        id, archive_request_id, disc_inspection_id, detected_disc_id,
        evidence_format, attempt_ordinal, status, priority, progress_phase,
        progress_percent, progress_bytes, last_progress_at, claimed_by,
        claim_token, claimed_at, started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, 'running', 0, 'preparing', 0, 0, ?,
        'expired-evidence-worker', 'expired-evidence-token', ?, ?, ?, ?)
    `).run(
      expiredJobId,
      futureRequest.id,
      running.inspection.id,
      running.disc.id,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      expiredAt,
      expiredAt,
      expiredAt,
      expiredAt,
      expiredAt,
    );
    recoveryFixture.close();

    const recoveryAccess = openTestDatabase(databasePath);
    recoveryAccess.archiveRequests.cancelWithReplay({
      mutationKey: "00000000-0000-4000-8000-000000000414",
      id: futureRequest.id,
    });
    const expiredCancellation = recoveryAccess.archiveJobs
      .listExpiredCancellations()
      .find(({ id }) => id === expiredJobId);
    if (expiredCancellation === undefined) {
      throw new Error("Expected marked expired cancellation");
    }
    expect(recoveryAccess.archiveJobs.finalizeExpiredCancellation(
      expiredCancellation,
    )).toMatchObject({ id: expiredJobId, status: "aborted" });
    expect(recoveryAccess.archiveRequests.find(futureRequest.id))
      .toMatchObject({ status: "cancelled" });
    recoveryAccess.close();
  });

  it("publishes a corrected DVD at its actual size with separate clean-read evidence", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/corrected-boundary",
      isEnabled: true,
      isPresent: true,
    });
    const reportedSizeBytes = 8 * 2_048;
    const publishedSizeBytes = 6 * 2_048;
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "corrected-boundary",
      fingerprint: "corrected-boundary",
      sizeBytes: reportedSizeBytes,
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "corrected-boundary-publisher",
    )!;
    const boundaryEvidence = createCorrectedDvdArchiveBoundaryEvidence({
      reportedSizeBytes,
      publishedSizeBytes,
      firstExcludedLba: 6,
      maximumReferencedLba: 5,
      outOfRangeEvidence: {
        classifierVersion: "scsi-read-classifier-v2",
        scsiStatus: 3,
        hostStatus: 0,
        driverStatus: 0x28,
        senseResponseCode: 0x70,
        senseKey: 0x05,
        asc: 0x21,
        ascq: 0,
      },
    });

    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/corrected-boundary.iso",
      boundaryEvidence,
      sizeBytes: publishedSizeBytes,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });

    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        sizeBytes: publishedSizeBytes,
        boundaryPolicyVersion: "dvd-archive-boundary-v1",
        boundaryReportedSizeBytes: reportedSizeBytes,
        boundaryPublishedSizeBytes: publishedSizeBytes,
        boundaryExcludedSectorCount: 2,
        boundaryFirstExcludedLba: 6,
        boundaryMaximumReferencedLba: 5,
        boundaryReadFailureClassifierVersion: "scsi-read-classifier-v2",
        boundaryReadFailureScsiStatus: 3,
        boundaryReadFailureHostStatus: 0,
        boundaryReadFailureDriverStatus: 0x28,
        boundaryReadFailureSenseResponseCode: 0x70,
        boundaryReadFailureSenseKey: 0x05,
        boundaryReadFailureAsc: 0x21,
        boundaryReadFailureAscq: 0,
        integrity: "clean_read",
        badSectorCount: 0,
        badAreaCount: 0,
        badSectorRanges: [],
      }),
    ]);
    expect(access.archiveRequests.list(["fulfilled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    access.close();
  });

  it("publishes recovered archives with explicit unknown integrity evidence", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/recovered-archive",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "recovered-archive",
      fingerprint: "recovered-archive",
      sizeBytes: 2_048,
    });
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "recovery-publisher",
    )!;

    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/recovered.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
      sizeBytes: 2_048,
      integrityEvidence: createUnknownArchiveIntegrityEvidence(),
    });

    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        integrity: "unknown",
        integrityPolicyVersion: null,
        badSectorCount: null,
        badAreaCount: null,
        badSectorRanges: null,
      }),
    ]);
    access.close();
  });

  it("publishes complete watchable-salvage evidence atomically", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/watchable-salvage",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "watchable-salvage",
      fingerprint: "watchable-salvage",
      sizeBytes: 204_800,
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "watchable-salvage-publisher",
    )!;

    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/watchable-salvage.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(204_800),
      sizeBytes: 204_800,
      integrityEvidence: createWatchableSalvageArchiveIntegrityEvidence(
        "dvd-watchable-salvage-v2",
        [
          { startLba: 10, sectorCount: 1 },
          { startLba: 20, sectorCount: 1 },
          { startLba: 30, sectorCount: 1 },
        ],
        [
          { titleNumber: 1, badSectorCount: 2 },
          { titleNumber: 2, badSectorCount: 2 },
        ],
      ),
    });

    expect(access.catalog.listOriginalDiscArchives()).toEqual([
      expect.objectContaining({
        integrity: "watchable_salvage",
        integrityPolicyVersion: "dvd-watchable-salvage-v2",
        badSectorCount: 3,
        badAreaCount: 3,
        badSectorRanges: [
          { startLba: 10, sectorCount: 1 },
          { startLba: 20, sectorCount: 1 },
          { startLba: 30, sectorCount: 1 },
        ],
        badSectorCountsByTitle: [
          { titleNumber: 1, badSectorCount: 2 },
          { titleNumber: 2, badSectorCount: 2 },
        ],
      }),
    ]);
    expect(access.archiveRequests.list(["fulfilled"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    access.close();
  });

  it("constrains archive-boundary and Archive Integrity evidence independently at the SQLite boundary", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/integrity-constraint",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "integrity-constraint",
      fingerprint: "integrity-constraint",
      sizeBytes: 2_048,
    });
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "constraint-publisher",
    )!;
    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/integrity-constraint.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
      sizeBytes: 2_048,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "constraint-policy-v1",
      ),
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    const boundaryColumns = [
      "boundary_policy_version",
      "boundary_reported_size_bytes",
      "boundary_published_size_bytes",
      "boundary_excluded_sector_count",
      "boundary_first_excluded_lba",
      "boundary_read_failure_classifier_version",
      "boundary_read_failure_scsi_status",
      "boundary_read_failure_host_status",
      "boundary_read_failure_driver_status",
      "boundary_read_failure_sense_response_code",
      "boundary_read_failure_sense_key",
      "boundary_read_failure_asc",
      "boundary_read_failure_ascq",
    ] as const;
    for (const column of boundaryColumns) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${column} = null`),
      ).toThrow(/constraint/i);
    }
    for (const mutation of [
      "boundary_policy_version = ''",
      `boundary_policy_version = '${"x".repeat(129)}'`,
      "boundary_reported_size_bytes = 9000000001",
      "boundary_published_size_bytes = 999",
      "boundary_excluded_sector_count = 1",
      "size_bytes = 999",
      "boundary_first_excluded_lba = 2",
      "boundary_maximum_referenced_lba = 0",
      "boundary_read_failure_classifier_version = ''",
      "boundary_read_failure_scsi_status = 0",
      "boundary_read_failure_host_status = 1",
      "boundary_read_failure_driver_status = 2",
      "boundary_read_failure_sense_response_code = 113",
      "boundary_read_failure_sense_key = 4",
      "boundary_read_failure_asc = 32",
      "boundary_read_failure_ascq = 1",
    ]) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${mutation}`),
      ).toThrow(/constraint/i);
    }
    const evidenceColumns = [
      "integrity_policy_version",
      "bad_sector_count",
      "bad_area_count",
      "bad_sector_ranges",
    ] as const;
    for (const column of evidenceColumns) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${column} = null`),
      ).toThrow(/constraint/i);
    }
    sqlite.exec(`
      update original_disc_archives
      set integrity = 'watchable_salvage',
          integrity_policy_version = 'salvage-policy-v1',
          bad_sector_count = 1,
          bad_area_count = 1,
          bad_sector_ranges = '[{"startLba":1,"sectorCount":1}]',
          bad_sector_counts_by_title = '[{"titleNumber":1,"badSectorCount":1}]'
    `);
    for (const column of [
      ...evidenceColumns,
      "bad_sector_counts_by_title",
    ] as const) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${column} = null`),
      ).toThrow(/constraint/i);
    }
    sqlite.close();
  });

  it("constrains corrected archive-boundary evidence at the SQLite boundary", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/corrected-boundary-constraint",
      isEnabled: true,
      isPresent: true,
    });
    const reportedSizeBytes = 8 * 2_048;
    const publishedSizeBytes = 6 * 2_048;
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "corrected-boundary-constraint",
      fingerprint: "corrected-boundary-constraint",
      sizeBytes: reportedSizeBytes,
    });
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "corrected-boundary-constraint-publisher",
    )!;
    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/corrected-boundary-constraint.iso",
      boundaryEvidence: createCorrectedDvdArchiveBoundaryEvidence({
        reportedSizeBytes,
        publishedSizeBytes,
        firstExcludedLba: 6,
        maximumReferencedLba: 5,
        outOfRangeEvidence: {
          classifierVersion: "scsi-read-classifier-v1",
          scsiStatus: 2,
          hostStatus: 0,
          driverStatus: 8,
          senseResponseCode: 0x70,
          senseKey: 0x05,
          asc: 0x21,
          ascq: 0,
        },
      }),
      sizeBytes: publishedSizeBytes,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "dvd-recovery-v1",
      ),
    });
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    for (const column of [
      "boundary_reported_size_bytes",
      "boundary_published_size_bytes",
      "boundary_excluded_sector_count",
      "boundary_first_excluded_lba",
      "boundary_maximum_referenced_lba",
      "boundary_read_failure_classifier_version",
      "boundary_read_failure_scsi_status",
      "boundary_read_failure_host_status",
      "boundary_read_failure_driver_status",
      "boundary_read_failure_sense_response_code",
      "boundary_read_failure_sense_key",
      "boundary_read_failure_asc",
      "boundary_read_failure_ascq",
    ] as const) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${column} = null`),
      ).toThrow(/constraint/i);
    }
    for (const mutation of [
      "size_bytes = null",
      "size_bytes = 16384",
      "boundary_reported_size_bytes = 16383",
      "boundary_published_size_bytes = 12287",
      "boundary_excluded_sector_count = 3",
      "boundary_first_excluded_lba = 5",
      "boundary_maximum_referenced_lba = 6",
      "boundary_read_failure_classifier_version = ''",
      "boundary_read_failure_scsi_status = 0",
      "boundary_read_failure_scsi_status = 259",
      "boundary_read_failure_host_status = 1",
      "boundary_read_failure_driver_status = 2",
      "boundary_read_failure_driver_status = 65576",
      "boundary_read_failure_sense_response_code = 113",
      "boundary_read_failure_sense_key = 4",
      "boundary_read_failure_asc = 32",
      "boundary_read_failure_ascq = 1",
    ]) {
      expect(() =>
        sqlite.exec(`update original_disc_archives set ${mutation}`)
      ).toThrow(/constraint/i);
    }
    sqlite.close();
  });

  it("fences stale publication before legacy provenance reconciliation", () => {
    const databasePath = createTestDatabasePath();
    const archiveDirectory = mkdtempSync(
      join(tmpdir(), "rip-dvd-stale-publication-"),
    );
    temporaryDirectories.push(archiveDirectory);
    const legacyArchivePath = join(archiveDirectory, "legacy.iso");
    const archiveBytes = Buffer.from("legacy archive requiring reconciliation");
    writeFileSync(legacyArchivePath, archiveBytes);
    const hasher = createRawDvdContentIdHasher(archiveBytes.byteLength);
    hasher.update(archiveBytes);
    const contentId = hasher.digest();
    const access = openTestDatabase(databasePath);

    const currentDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/current-publication",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: currentDrive.id,
      mediaGeneration: "stale-publication",
      fingerprint: contentId,
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "stale-publisher",
    )!;

    const legacyDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/legacy-provenance",
      isEnabled: true,
      isPresent: true,
    });
    const legacyDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: legacyDrive.id,
      discKind: "dvd",
      fingerprint: "legacy-provenance-fingerprint",
    });
    access.catalog.updateDetectedDiscStatus(legacyDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(legacyDisc.id, "approved");
    const legacyArchive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: legacyDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: legacyArchivePath,
      fingerprint: legacyDisc.fingerprint,
    });
    expect(legacyArchive).toMatchObject({
      sizeBytes: null,
      integrity: "unknown",
      integrityPolicyVersion: null,
      badSectorCount: null,
      badAreaCount: null,
      badSectorRanges: null,
    });

    access.archiveRequests.cancel(request.id);

    expect(() =>
      access.archiveJobs.publish(claim, {
        archivePath: join(archiveDirectory, "current.iso"),
        boundaryEvidence:
          createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
        integrityEvidence: createCleanReadArchiveIntegrityEvidence(
          "test-clean-v1",
        ),
        sizeBytes: 2_048,
      }),
    ).toThrow(StaleJobAttemptError);
    expect(access.catalog.listOriginalDiscArchives({ ids: [legacyArchive.id] }))
      .toEqual([
        expect.objectContaining({ id: legacyArchive.id, sizeBytes: null }),
      ]);
    const sqlite = new DatabaseSync(databasePath);
    expect(
      sqlite.prepare(
        "select count(*) as count from original_disc_archive_content_ids",
      ).get(),
    ).toEqual({ count: 0 });
    sqlite.close();
    access.close();
  });

  it("recovers expired Archive Job attempts into request attention state", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T02:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const { disc, inspection } = completeDiscInspection(access, {
      opticalDriveId: drive.id,
      mediaGeneration: "601",
      fingerprint: "expired-attempt-disc",
    });
    const request = access.archiveRequests.create({
      detectedDiscId: disc.id,
    });
    const claim = access.archiveJobs.startForInspection(
      inspection.id,
      "lost-worker",
    )!;

    vi.advanceTimersByTime(ARCHIVE_JOB_LEASE_DURATION_MS + 1);
    expect(access.archiveJobs.recoverExpiredClaims()).toEqual([
      expect.objectContaining({ id: claim.id, status: "failed" }),
    ]);
    expect(access.archiveRequests.list(["needs_attention"])).toEqual([
      expect.objectContaining({ id: request.id }),
    ]);
    expect(() => access.archiveJobs.renewClaim(claim)).toThrow(
      StaleJobAttemptError,
    );
    access.close();
  });

  it("lets request cancellation win without treating an expired lease as helper closure", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T02:15:00.000Z"));
    const access = openTestDatabase();
    const createAttempt = (index: number) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/cancellation-race-${index}`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `cancellation-race-${index}`,
        fingerprint: `cancellation-race-${index}`,
      });
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const claim = access.archiveJobs.startForInspection(
        inspection.id,
        `cancellation-worker-${index}`,
      )!;
      return { claim, request };
    };

    const failureRace = createAttempt(1);
    const cancellation = access.archiveRequests.cancel(failureRace.request.id);
    expect(cancellation.status).toBe("cancellation_requested");
    expect(access.archiveRequests.cancel(failureRace.request.id)).toEqual(
      cancellation,
    );
    expect(
      access.archiveJobs.fail(failureRace.claim, "copy failed concurrently"),
    ).toMatchObject({ status: "aborted" });
    expect(access.archiveRequests.list(["cancelled"])).toEqual([
      expect.objectContaining({ id: failureRace.request.id }),
    ]);

    const recoveryRace = createAttempt(2);
    access.archiveRequests.cancel(recoveryRace.request.id);
    vi.advanceTimersByTime(ARCHIVE_JOB_LEASE_DURATION_MS + 1);
    expect(access.archiveJobs.recoverExpiredClaims()).toEqual([]);
    expect(access.archiveJobs.listExpiredCancellations()).toEqual([
      expect.objectContaining({ id: recoveryRace.claim.id }),
    ]);
    expect(access.archiveJobs.list(["running"])).toEqual([
      expect.objectContaining({ id: recoveryRace.claim.id }),
    ]);
    expect(access.archiveRequests.list(["cancellation_requested"])).toEqual([
      expect.objectContaining({ id: recoveryRace.request.id }),
    ]);
    expect(access.archiveRequests.list(["cancelled"])).toEqual([
      expect.objectContaining({ id: failureRace.request.id }),
    ]);
    expect(
      access.archiveJobs.finalizeExpiredCancellation(recoveryRace.claim),
    ).toMatchObject({ id: recoveryRace.claim.id, status: "aborted" });
    expect(access.archiveRequests.list(["cancelled"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: failureRace.request.id }),
        expect.objectContaining({ id: recoveryRace.request.id }),
      ]),
    );

    const publicationRace = createAttempt(3);
    access.archiveRequests.cancel(publicationRace.request.id);
    expect(() =>
      access.archiveJobs.publish(publicationRace.claim, {
        archivePath: "/media/originals/cancelled-race.iso",
        boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
        integrityEvidence: createCleanReadArchiveIntegrityEvidence(
          "test-clean-v1",
        ),
        sizeBytes: 2_048,
      }),
    ).toThrow(StaleJobAttemptError);
    expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
    expect(
      access.archiveJobs.fail(publicationRace.claim, "publication cancelled"),
    ).toMatchObject({ status: "aborted" });
    access.close();
  });

  it("bounds each expired Archive Job recovery transaction", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T02:30:00.000Z"));
    const access = openTestDatabase();
    for (let index = 0; index < 101; index += 1) {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/bounded-recovery-${index}`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `bounded-${index}`,
        fingerprint: `bounded-recovery-${index}`,
      });
      access.archiveRequests.create({ detectedDiscId: disc.id });
      expect(
        access.archiveJobs.startForInspection(
          inspection.id,
          `bounded-worker-${index}`,
        ),
      ).not.toBeNull();
    }

    vi.advanceTimersByTime(ARCHIVE_JOB_LEASE_DURATION_MS + 1);
    expect(access.archiveJobs.recoverExpiredClaims()).toHaveLength(100);
    expect(access.archiveJobs.list(["running"])).toHaveLength(1);
    expect(access.archiveJobs.recoverExpiredClaims()).toHaveLength(1);
    expect(access.archiveJobs.list(["running"])).toEqual([]);
    access.close();
  });

  it("rotates bounded expired-cancellation recovery so later rows are not starved", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T08:00:00.000Z"));
    const access = openTestDatabase();
    const claimIds: string[] = [];
    for (let index = 0; index < 101; index += 1) {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/bounded-cancellation-${index}`,
        isEnabled: true,
        isPresent: true,
      });
      const { disc, inspection } = completeDiscInspection(access, {
        opticalDriveId: drive.id,
        mediaGeneration: `bounded-cancellation-${index}`,
        fingerprint: `bounded-cancellation-${index}`,
      });
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const claim = access.archiveJobs.startForInspection(
        inspection.id,
        `bounded-cancellation-worker-${index}`,
      )!;
      claimIds.push(claim.id);
      access.archiveRequests.cancel(request.id);
      vi.advanceTimersByTime(1);
    }

    vi.advanceTimersByTime(ARCHIVE_JOB_LEASE_DURATION_MS + 1);
    const firstPage = access.archiveJobs.listExpiredCancellations();
    const secondPage = access.archiveJobs.listExpiredCancellations();
    expect(firstPage).toHaveLength(100);
    expect(secondPage).toHaveLength(1);
    expect(new Set([...firstPage, ...secondPage].map(({ id }) => id))).toEqual(
      new Set(claimIds),
    );
    expect(access.archiveJobs.listExpiredCancellations()).toHaveLength(100);
    access.close();
  });

  it("excludes simultaneous multi-process starts through an alternate drive", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      isEnabled: true,
      isPresent: true,
    });
    const fingerprint = `dvdmeta-sha256:${"8".repeat(64)}`;
    const scanData = {
      schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const first = completeDiscInspection(access, {
      opticalDriveId: firstDrive.id,
      mediaGeneration: "701",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
      volumeLabel: "CONCURRENT_ALTERNATE",
    });
    const second = completeDiscInspection(access, {
      opticalDriveId: secondDrive.id,
      mediaGeneration: "702",
      fingerprint,
      scanData,
      sizeBytes: 4 * 2_048,
      volumeLabel: "CONCURRENT_ALTERNATE",
    });
    access.archiveRequests.create({ detectedDiscId: first.disc.id });

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        { operation: "start-archive", discInspectionId: second.inspection.id },
        { operation: "start-archive", discInspectionId: second.inspection.id },
        { operation: "start-archive", discInspectionId: second.inspection.id },
        { operation: "start-archive", discInspectionId: second.inspection.id },
      ],
    });

    const outcomes = results.map((result) =>
      typeof result === "object" && result !== null
        ? result.outcome
        : result,
    );
    expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "skipped")).toHaveLength(3);
    expect(access.archiveJobs.list(["running"])).toEqual([
      expect.objectContaining({ detectedDiscId: second.disc.id }),
    ]);
    access.close();
  });

  it("queues only active DVD video Encoding Profile versions", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "active-encode-profile-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Active Encode Profile.iso",
      fingerprint: "active-encode-profile-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Active Encode Profile",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const activeDvdProfile = access.encodingProfiles.create({
      key: "active-dvd",
      displayName: "Active DVD",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const inactiveDvdProfile = access.encodingProfiles.createVersion({
      sourceProfileId: activeDvdProfile.id,
      mediaDomain: "dvd_video",
      settings: { preset: "HQ 480p30" },
    });
    const activeAudioProfile = access.encodingProfiles.create({
      key: "active-audio",
      displayName: "Active audio",
      mediaDomain: "audio",
      settings: {},
    });
    const unsupportedPresetProfile = access.encodingProfiles.create({
      key: "unsupported-preset",
      displayName: "Unsupported preset",
      mediaDomain: "dvd_video",
      settings: { preset: "Removed preset", container: "mkv" },
    });
    const unsupportedContainerProfile = access.encodingProfiles.create({
      key: "unsupported-container",
      displayName: "Unsupported container",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mp4" },
    });

    for (const encodingProfileId of [
      inactiveDvdProfile.id,
      activeAudioProfile.id,
      unsupportedPresetProfile.id,
      unsupportedContainerProfile.id,
    ]) {
      expect(() =>
        access.encodeJobs.enqueue({
          discSelectionId: selection.id,
          encodingProfileId,
          outputPath: `/media/movies/${encodingProfileId}.mkv`,
        })
      ).toThrow(/active DVD video Encoding Profile/);
    }
    expect(access.encodeJobs.list()).toEqual([]);

    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: activeDvdProfile.id,
      outputPath: "/media/movies/Active Encode Profile.mkv",
    });
    expect(job).toMatchObject({
      encodingProfileId: activeDvdProfile.id,
      status: "queued",
    });
    const claim = access.encodeJobs.claimNext("inactive-profile-retry");
    if (!claim) {
      throw new Error("Expected Encode Job claim");
    }
    access.encodingProfiles.setActive({
      id: activeDvdProfile.id,
      mediaDomain: "dvd_video",
      isActive: false,
    });
    expect(access.encodeJobs.fail(claim, "Encode failed")).toMatchObject({
      id: job.id,
      status: "failed",
    });
    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      encodingProfileId: activeDvdProfile.id,
      status: "queued",
    });
    access.close();
  });

  it("cancels queued Encode Jobs as retained history and releases their output reservation", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-queued",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cancel-queued-encode-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cancel Queued.iso",
      fingerprint: "cancel-queued-encode-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Cancel Queued",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const firstProfile = access.encodingProfiles.create({
      key: "cancel-queued-first",
      displayName: "Cancel queued first",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const secondProfile = access.encodingProfiles.create({
      key: "cancel-queued-second",
      displayName: "Cancel queued second",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const outputPath = "/media/movies/Cancel Queued.mkv";
    const queued = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: firstProfile.id,
      outputPath,
    });

    expect(access.encodeJobs.requestCancellation(queued.id)).toMatchObject({
      id: queued.id,
      status: "cancelled",
      progressPercent: 0,
    });
    expect(access.encodeJobs.list(["cancelled"])).toEqual([
      expect.objectContaining({ id: queued.id, status: "cancelled" }),
    ]);
    expect(access.encodeJobs.claimNext("cancelled-job-worker")).toBeNull();
    expect(() => access.encodeJobs.requestCancellation(queued.id)).toThrow(
      InvalidStatusTransitionError,
    );
    expect(
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: secondProfile.id,
        outputPath,
      }),
    ).toMatchObject({ status: "queued", outputPath });
    expect(() => access.encodeJobs.requeue(queued.id)).toThrow(
      `Encode Job output is already assigned: ${outputPath}`,
    );
    access.close();
  });

  it("requeues a cancelled Encode Job only while its Disc Selection remains reviewed", () => {
    const access = openTestDatabase();
    const contentId = `sha256:${"d".repeat(64)}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/requeue-cancelled",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 2_400,
          chapters: 8,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Requeue Cancelled.iso",
      fingerprint: contentId,
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Requeue Cancelled",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const profile = access.encodingProfiles.create({
      key: "requeue-cancelled",
      displayName: "Requeue cancelled",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    completeCatalogReview(access, archive.id);
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Requeue Cancelled.mkv",
    });

    access.encodeJobs.requestCancellation(job.id);
    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      status: "queued",
    });
    access.encodeJobs.requestCancellation(job.id);

    const extraItem = access.catalog.createMediaItem({
      kind: "bonus_feature",
      title: "Requeue Cancelled Extra",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: extraItem.id,
      sourceIdentity: {
        kind: "dvd_chapters",
        titleNumber: 1,
        chapterStart: 1,
        chapterEnd: 1,
      },
    });
    expect(() => access.encodeJobs.requeue(job.id)).toThrow(
      InvalidStatusTransitionError,
    );
    expect(access.encodeJobs.list(["cancelled"])).toEqual([
      expect.objectContaining({ id: job.id, status: "cancelled" }),
    ]);

    completeCatalogReview(access, archive.id);
    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      status: "queued",
    });
    access.close();
  });

  it("keeps a retained final reserved when its queued re-encode is cancelled", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-reencode",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cancel-reencode-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cancel Reencode.iso",
      fingerprint: "cancel-reencode-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Cancel Reencode",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const originalProfile = access.encodingProfiles.create({
      key: "cancel-reencode-original",
      displayName: "Cancel reencode original",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const competingProfile = access.encodingProfiles.create({
      key: "cancel-reencode-competing",
      displayName: "Cancel reencode competing",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const outputPath = "/media/movies/Cancel Reencode.mkv";
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: originalProfile.id,
      outputPath,
    });
    const claim = access.encodeJobs.claimNext("completed-before-cancel");
    if (!claim) {
      throw new Error("Expected Encode Job claim");
    }
    access.encodeJobs.complete(claim);
    access.encodeJobs.requeue(job.id);

    expect(access.encodeJobs.requestCancellation(job.id)).toMatchObject({
      id: job.id,
      status: "cancelled",
      replaceExistingOutput: true,
    });
    expect(() =>
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: competingProfile.id,
        outputPath,
      })
    ).toThrow(`Encode Job output is already assigned: ${outputPath}`);
    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      status: "queued",
      replaceExistingOutput: true,
      outputPath,
    });
    access.close();
  });

  it("durably requests running cancellation and lets exactly one terminal outcome win", () => {
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-running",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cancel-running-encode-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cancel Running.iso",
      fingerprint: "cancel-running-encode-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Cancel Running",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const cancellationProfile = access.encodingProfiles.create({
      key: "cancel-running-wins",
      displayName: "Cancel running wins",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const completionProfile = access.encodingProfiles.create({
      key: "complete-running-wins",
      displayName: "Complete running wins",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const cancellationJob = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: cancellationProfile.id,
      outputPath: "/media/movies/Cancel Running.mkv",
    });
    const cancellationClaim = access.encodeJobs.claimNext(
      "cancellation-winner",
    );
    if (!cancellationClaim) {
      throw new Error("Expected running cancellation claim");
    }
    access.encodeJobs.updateProgress(cancellationClaim, {
      phase: "encoding",
      progressPercent: 47,
      etaSeconds: 120,
    });

    expect(
      access.encodeJobs.requestCancellation(cancellationJob.id),
    ).toMatchObject({
      id: cancellationJob.id,
      status: "cancellation_requested",
      progressPhase: "encoding",
      progressPercent: 47,
      progressEtaSeconds: null,
      claimToken: cancellationClaim.claimToken,
    });
    expect(access.encodeJobs.renewClaim(cancellationClaim)).toMatchObject({
      status: "cancellation_requested",
    });
    expect(() => access.encodeJobs.complete(cancellationClaim)).toThrow(
      StaleJobAttemptError,
    );
    expect(() =>
      access.encodeJobs.updateProgress(cancellationClaim, 48)
    ).toThrow(StaleJobAttemptError);
    expect(
      access.encodeJobs.completeCancellation(cancellationClaim),
    ).toMatchObject({
      status: "cancelled",
      claimedBy: null,
      claimToken: null,
      claimedAt: null,
      progressPhase: "encoding",
      progressPercent: 47,
      progressEtaSeconds: null,
    });
    expect(() =>
      access.encodeJobs.fail(cancellationClaim, "stale failure")
    ).toThrow(StaleJobAttemptError);

    const completionJob = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: completionProfile.id,
      outputPath: "/media/movies/Complete Running.mkv",
    });
    const completionClaim = access.encodeJobs.claimNext("completion-winner");
    if (!completionClaim) {
      throw new Error("Expected running completion claim");
    }
    expect(access.encodeJobs.complete(completionClaim)).toMatchObject({
      id: completionJob.id,
      status: "completed",
    });
    expect(() =>
      access.encodeJobs.requestCancellation(completionJob.id)
    ).toThrow(InvalidStatusTransitionError);
    expect(access.encodeJobs.list(["completed"])).toEqual([
      expect.objectContaining({ id: completionJob.id, status: "completed" }),
    ]);
    access.close();
  });

  it("requires worker-confirmed closure before recovering an abandoned cancellation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T15:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/abandoned-cancellation",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "abandoned-cancellation-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Abandoned Cancellation.iso",
      fingerprint: "abandoned-cancellation-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Abandoned Cancellation",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "abandoned-cancellation",
      displayName: "Abandoned cancellation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Abandoned Cancellation.mkv",
    });
    const claim = access.encodeJobs.claimNext("abandoned-cancellation-worker");
    if (!claim) {
      throw new Error("Expected abandoned cancellation claim");
    }
    access.encodeJobs.registerPartialCleanup(claim, {
      publicationPending: true,
    });
    access.encodeJobs.requestCancellation(job.id);
    vi.advanceTimersByTime(ENCODE_JOB_LEASE_DURATION_MS + 1);

    expect(access.encodeJobs.recoverExpiredClaims()).toEqual([]);
    expect(access.encodeJobs.list(["cancellation_requested"])).toEqual([
      expect.objectContaining({
        id: job.id,
        status: "cancellation_requested",
        claimedBy: "abandoned-cancellation-worker",
        claimToken: claim.claimToken,
      }),
    ]);
    const expiredCancellation =
      access.encodeJobs.listExpiredCancellationClaims()[0];
    if (!expiredCancellation) {
      throw new Error("Expected expired cancellation claim");
    }
    expect(() =>
      access.encodeJobs.completeExpiredCancellation(
        expiredCancellation,
        () => {
          throw new Error("HandBrake output is still active");
        },
      )
    ).toThrow("HandBrake output is still active");
    expect(access.encodeJobs.list(["cancellation_requested"])).toHaveLength(1);
    expect(
      access.encodeJobs.completeExpiredCancellation(
        expiredCancellation,
        () => undefined,
      ),
    ).toMatchObject({
      id: job.id,
      status: "cancelled",
      claimedBy: null,
      claimToken: null,
      errorMessage: null,
      partialCleanupOutputPath: job.outputPath,
      partialCleanupClaimToken: claim.claimToken,
      publicationPending: false,
    });
    expect(() => access.encodeJobs.requeue(job.id)).toThrow(
      InvalidStatusTransitionError,
    );
    const cleanup = access.encodeJobs.listPendingPartialCleanups()[0];
    if (!cleanup) {
      throw new Error("Expected abandoned cancellation cleanup");
    }
    access.encodeJobs.completePartialCleanup(cleanup);
    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      status: "queued",
    });
    access.close();
    vi.useRealTimers();
  });

  it("atomically resolves queued Encode Job cancellation against claiming", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-claim-race",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cancel-claim-race-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cancel Claim Race.iso",
      fingerprint: "cancel-claim-race-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Cancel Claim Race",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "cancel-claim-race",
      displayName: "Cancel claim race",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Cancel Claim Race.mkv",
    });

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        { operation: "cancel-encode", encodeJobId: job.id },
        { operation: "claim-encode" },
      ],
    });
    const jobs = access.encodeJobs.list();
    expect(jobs).toHaveLength(1);
    const cancellation = results[0];
    if (typeof cancellation === "object" && cancellation?.outcome === "cancelled") {
      expect(results).toEqual([
        { outcome: "cancelled", id: job.id },
        { outcome: "rejected" },
      ]);
      expect(jobs[0]).toMatchObject({
        id: job.id, status: "cancelled", claimedBy: null, claimToken: null,
        reservesOutputPath: false,
      });
    } else {
      // Claiming first does not discard the cancellation that commits next.
      expect(results).toEqual([
        { outcome: "cancellation_requested", id: job.id },
        { outcome: "claimed", id: job.id },
      ]);
      expect(jobs[0]).toMatchObject({
        id: job.id, status: "cancellation_requested",
        claimedBy: "operation-worker-1", claimToken: expect.any(String),
        reservesOutputPath: true,
      });
    }
    access.close();
  });

  it("atomically resolves running cancellation against completion by claim token", async () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/cancel-completion-race",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cancel-completion-race-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cancel Completion Race.iso",
      fingerprint: "cancel-completion-race-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Cancel Completion Race",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    completeCatalogReview(access, archive.id);
    const profile = access.encodingProfiles.create({
      key: "cancel-completion-race",
      displayName: "Cancel completion race",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Cancel Completion Race.mkv",
    });
    const claim = access.encodeJobs.claimNext("completion-race-worker");
    if (!claim) {
      throw new Error("Expected completion-race claim");
    }

    const results = await runBarrierWorkers({
      databasePath,
      mode: "operation",
      operations: [
        { operation: "cancel-encode", encodeJobId: job.id },
        { operation: "complete-encode", claim },
      ],
    });
    const winners = results.filter(
      (result): result is {
        outcome: "cancellation_requested" | "completed";
        id: string;
      } =>
        typeof result === "object" &&
        result !== null &&
        "outcome" in result &&
        (result.outcome === "cancellation_requested" ||
          result.outcome === "completed"),
    );
    expect(winners).toHaveLength(1);
    expect(winners[0]?.id).toBe(job.id);
    if (winners[0]?.outcome === "cancellation_requested") {
      expect(access.encodeJobs.completeCancellation(claim)).toMatchObject({
        id: job.id,
        status: "cancelled",
      });
    }
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: job.id,
        status: winners[0]?.outcome === "completed"
          ? "completed"
          : "cancelled",
      }),
    ]);
    access.close();
  });

  it.each([
    ["cancellation", 0, 150, "cancelled", false],
    ["completion", 150, 0, "completed", true],
  ] as const)(
    "adapts a corrected same-path replacement when %s wins the predecessor race",
    async (
      outcome,
      correctionDelayMs,
      completionDelayMs,
      predecessorStatus,
      replaceExistingOutput,
    ) => {
      const databasePath = createTestDatabasePath();
      const key = `corrected-predecessor-${outcome}-race`;
      const {
        access,
        archive,
        correctedItems: [correctedItem],
        mistakenSelection,
      } = createDiscSelectionCorrectionFixture({ key, databasePath });
      if (!correctedItem) throw new Error("Expected race correction target");
      const profile = access.encodingProfiles.create({
        key,
        displayName: key,
        mediaDomain: "dvd_video",
        settings: { preset: "Fast 480p30" },
      });
      const predecessor = access.encodeJobs.enqueue({
        discSelectionId: mistakenSelection.id,
        encodingProfileId: profile.id,
        outputPath: `/media/movies/${key}.mkv`,
      });
      const claim = access.encodeJobs.claimNext(`${key}-worker`);
      if (!claim) throw new Error("Expected corrected predecessor claim");
      const catalogRevision = access.catalog.listOriginalDiscArchives({
        ids: [archive.id],
      })[0]!.updatedAt;

      const results = await runBarrierWorkers({
        databasePath,
        mode: "operation",
        operations: [
          {
            operation: "correct-disc-selection",
            discSelectionId: mistakenSelection.id,
            originalDiscArchiveId: archive.id,
            catalogRevision,
            mediaItemId: correctedItem.id,
            reason: `The ${outcome} race corrected the source mapping.`,
            delayMs: correctionDelayMs,
          },
          {
            operation: "complete-encode",
            claim,
            delayMs: completionDelayMs,
          },
        ],
      });

      expect(results[0]).toMatchObject({ outcome: "corrected" });
      expect(results[1]).toMatchObject({
        outcome: outcome === "completion" ? "completed" : "rejected",
      });
      if (outcome === "cancellation") {
        expect(access.encodeJobs.completeCancellation(claim)).toMatchObject({
          id: predecessor.id,
          status: "cancelled",
        });
      }
      expect(access.encodeJobs.list()).toContainEqual(expect.objectContaining({
        id: predecessor.id,
        status: predecessorStatus,
      }));

      const replacement = access.catalog.completeCatalogReviewWithReplacements(
        archive.id,
        access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
          .updatedAt,
        "reviewed_with_selections",
        [{
          predecessorEncodeJobId: predecessor.id,
          encodingProfileId: profile.id,
          outputPath: predecessor.outputPath,
        }],
      ).replacementEncodeJobs[0]!;

      const replacementClaim = access.encodeJobs.claimNext(
        `${key}-successor`,
      );
      expect(replacementClaim).toMatchObject({
        id: replacement.id,
        predecessorEncodeJobId: predecessor.id,
        replaceExistingOutput,
      });
      access.close();
    },
    20_000,
  );

  it("keeps encode submission idempotent and requeues only on explicit intent", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const access = openTestDatabase();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "encode-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Encode Disc.iso",
      fingerprint: "encode-disc",
    });
    const item = access.catalog.createMediaItem({ kind: "movie", title: "Movie" });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const profile = access.encodingProfiles.create({
      key: "dvd-library",
      displayName: "DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });

    expect(() =>
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Movie/Movie.mkv",
      }),
    ).toThrow(DomainInvariantError);
    expect(access.encodeJobs.list()).toEqual([]);

    completeCatalogReview(access, archive.id);
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/Movie/Movie.mkv",
    });
    expect(
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Movie/Movie.mkv",
      }).id,
    ).toBe(job.id);

    const firstClaim = access.encodeJobs.claimNext("encode-worker-1");
    expect(firstClaim?.id).toBe(job.id);
    expect(firstClaim?.claimToken).toBeTruthy();
    expect(access.encodeJobs.claimNext("encode-worker-2")).toBeNull();
    if (!firstClaim) {
      throw new Error("Expected the encode job to be claimed");
    }
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 10,
      etaSeconds: 100,
    });
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 11,
      etaSeconds: 95,
    });
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 12,
      etaSeconds: 90,
    });
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: job.id,
        progressPhase: "encoding",
        progressPercent: 10,
        progressEtaSeconds: 100,
      }),
    ]);
    vi.advanceTimersByTime(1_000);
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 12,
      etaSeconds: 90,
    });
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: job.id,
        progressPercent: 12,
        progressEtaSeconds: 90,
      }),
    ]);
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 17,
      etaSeconds: 80,
    });
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: job.id,
        progressPercent: 17,
        progressEtaSeconds: 80,
      }),
    ]);
    access.encodeJobs.updateProgress(firstClaim, {
      phase: "encoding",
      progressPercent: 18,
      etaSeconds: 70,
    });
    expect(access.encodeJobs.complete(firstClaim)).toMatchObject({
      status: "completed",
      progressPhase: "encoding",
      progressPercent: 100,
      progressEtaSeconds: null,
    });
    expect(
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: profile.id,
        outputPath: "/media/movies/Movie/Movie-remastered.mkv",
        priority: 20,
      }),
    ).toMatchObject({
      id: job.id,
      status: "completed",
      progressPhase: "encoding",
      progressPercent: 100,
      progressEtaSeconds: null,
      replaceExistingOutput: false,
      outputPath: "/media/movies/Movie/Movie.mkv",
      priority: 0,
    });
    expect(access.encodeJobs.claimNext("late-submit-retry")).toBeNull();
    expect(access.encodeJobs.requeue(job.id, {
      outputPath: "/media/movies/Movie/Movie-remastered.mkv",
      priority: 20,
    })).toMatchObject({
      id: job.id,
      status: "queued",
      progressPhase: null,
      progressPercent: 0,
      progressEtaSeconds: null,
      replaceExistingOutput: true,
      claimedBy: null,
      outputPath: "/media/movies/Movie/Movie.mkv",
      priority: 20,
    });
    const secondClaim = access.encodeJobs.claimNext("encode-worker-2");
    if (!secondClaim) {
      throw new Error("Expected the requeued encode job to be claimed");
    }
    expect(secondClaim.claimToken).not.toBe(firstClaim.claimToken);
    expect(() => access.encodeJobs.updateProgress(firstClaim, 50)).toThrow();
    expect(() => access.encodeJobs.complete(firstClaim)).toThrow();
    expect(() => access.encodeJobs.fail(firstClaim, "stale failure")).toThrow();
    access.encodeJobs.updateProgress(secondClaim, {
      phase: "scanning",
      progressPercent: 16,
      etaSeconds: null,
    });
    access.encodeJobs.updateProgress(secondClaim, {
      phase: "previewing",
      progressPercent: 17,
      etaSeconds: null,
    });
    expect(access.encodeJobs.list()).toEqual([
      expect.objectContaining({
        id: job.id,
        progressPhase: "previewing",
        progressPercent: 17,
      }),
    ]);
    access.encodeJobs.updateProgress(secondClaim, {
      phase: "previewing",
      progressPercent: 18,
      etaSeconds: null,
    });
    expect(access.encodeJobs.fail(secondClaim, "encode failed")).toMatchObject({
      status: "failed",
      progressPhase: "previewing",
      progressPercent: 18,
      progressEtaSeconds: null,
      replaceExistingOutput: false,
      errorMessage: "encode failed",
    });
    expect(access.encodeJobs.list()).toHaveLength(1);

    expect(access.encodeJobs.requeue(job.id)).toMatchObject({
      id: job.id,
      status: "queued",
    });
    const abandoned = access.encodeJobs.claimNext("encode-worker-crashed");
    if (!abandoned) {
      throw new Error("Expected the abandoned Encode Job to be claimed");
    }
    vi.advanceTimersByTime(ENCODE_JOB_LEASE_DURATION_MS + 1);
    expect(access.encodeJobs.recoverExpiredClaims()).toEqual([
      expect.objectContaining({
        id: job.id,
        partialCleanupClaimToken: abandoned.claimToken,
        partialCleanupOutputPath: abandoned.outputPath,
        status: "failed",
        errorMessage: "Encode worker lease expired",
      }),
    ]);
    expect(() => access.encodeJobs.updateProgress(abandoned, 50)).toThrow();

    const recoveredOutputPath = "/media/movies/Movie/Movie-recovered.mkv";
    expect(
      access.encodeJobs.enqueue({
        discSelectionId: job.discSelectionId,
        encodingProfileId: job.encodingProfileId,
        outputPath: recoveredOutputPath,
      }),
    ).toMatchObject({
      id: job.id,
      status: "failed",
      outputPath: abandoned.outputPath,
    });
    expect(access.encodeJobs.claimNext("cleanup-not-finished")).toBeNull();
    const [cleanup] = access.encodeJobs.listPendingPartialCleanups();
    expect(cleanup).toEqual({
      claimToken: abandoned.claimToken,
      jobId: job.id,
      leaseToken: null,
      outputPath: abandoned.outputPath,
      publicationPending: false,
    });
    if (!cleanup) {
      throw new Error("Expected pending Encode Job partial cleanup");
    }
    access.encodeJobs.completePartialCleanup(cleanup);
    access.encodeJobs.requeue(job.id, { outputPath: recoveredOutputPath });
    const renewed = access.encodeJobs.claimNext("encode-worker-renewed");
    if (!renewed) {
      throw new Error("Expected the renewed Encode Job to be claimed");
    }
    expect(renewed.outputPath).toBe(recoveredOutputPath);
    vi.advanceTimersByTime(ENCODE_JOB_LEASE_DURATION_MS - 1);
    expect(access.encodeJobs.renewClaim(renewed)).toMatchObject({
      id: job.id,
      status: "running",
    });
    vi.advanceTimersByTime(2);
    expect(access.encodeJobs.recoverExpiredClaims()).toEqual([]);
    access.close();
  });
});

describe("DVD Archive Recovery storage preflight persistence", () => {
  it("retains and replaces the current path-free storage result", () => {
    const databasePath = createTestDatabasePath();
    const access = openTestDatabase(databasePath);
    const supported = access.dvdRecoveryStorage.record({
      contractVersion: "dvd-recovery-storage-preflight-v1",
      status: "supported",
      reasonCode: null,
      facts: {
        filesystemType: "synthetic-local",
        storageClass: "local",
        mutationProtection: {
          status: "verified", contract: "linux-rwf-atomic-v1",
          unitBytes: 4_096, memoryAlignmentBytes: 512,
        },
        journalReservationBytes: 1_048_576,
        journalPayloadBytes: 983_040,
        journalReservation: "verified",
        journalSynchronization: "verified",
        imageSynchronization: "verified",
        checkpointSynchronization: "verified",
        checkpointReplacement: "verified",
        directorySynchronization: "verified",
        crossProcessWriterExclusion: "verified",
        crossHostWriterExclusion: "not_applicable",
        disconnectionBehavior: "not_applicable",
      },
    });
    expect(supported).toMatchObject({
      status: "supported",
      checkedAt: expect.any(Date),
    });
    expect(() => access.dvdRecoveryStorage.record({
      ...supported,
      facts: {
        ...supported.facts,
        mutationProtection: {
          status: "verified", contract: "linux-rwf-atomic-v1",
          unitBytes: 1_048_576, memoryAlignmentBytes: 512,
        },
      },
    })).toThrow("Supported DVD recovery storage preflight is incomplete");
    expect(() => access.dvdRecoveryStorage.record({
      ...supported,
      facts: {
        ...supported.facts,
        mutationProtection: {
          status: "unproven", contract: null, unitBytes: null,
          memoryAlignmentBytes: null,
        },
      },
    })).toThrow("Supported DVD recovery storage preflight is incomplete");
    access.close();

    const sqlite = new DatabaseSync(databasePath);
    expect(() => sqlite.exec(`
      update dvd_recovery_storage_preflights set scope = null
    `)).toThrow();
    expect(() => sqlite.exec(`
      update dvd_recovery_storage_preflights
      set status = 'failed_prerequisite', reason_code = null
    `)).toThrow();
    sqlite.close();

    const reopened = openTestDatabase(databasePath);
    expect(reopened.dvdRecoveryStorage.readCurrent()).toEqual(supported);
    expect(reopened.dvdRecoveryStorage.record({
      ...supported,
      status: "failed_prerequisite",
      reasonCode: "JOURNAL_SYNC_FAILED",
      facts: {
        ...supported.facts,
        journalSynchronization: "failed",
      },
    })).toMatchObject({
      status: "failed_prerequisite",
      reasonCode: "JOURNAL_SYNC_FAILED",
      facts: { journalSynchronization: "failed" },
    });
    reopened.close();
  });
});
