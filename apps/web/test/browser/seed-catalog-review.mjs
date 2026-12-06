import { mkdirSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { mock } from "node:test";
import { createRawDvdContentIdHasher } from "@rip-dvd/data-access/dvd-content-id";
import { createDvdMetadataFingerprint } from "@rip-dvd/data-access/dvd-metadata-fingerprint";

import {
  canonicalPublicationJson,
  createCleanReadArchiveIntegrityEvidence,
  createNormalDvdArchiveBoundaryEvidence,
  createDvdInitialPublicationDigest,
  archiveBoundaryEvidenceFromRecord,
  createDvdArchiveBoundaryEvidenceDigest,
  createDvdArchiveEvidenceManifestDigests,
  createDvdStructuralAssessment,
  createDvdTitleDamageAssessment,
  dvdTitleIdentityCatalogMappingProjectionDigest,
  DVD_RECOVERY_EVIDENCE_FORMAT,
} from "@rip-dvd/data-access";
import { createArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { createRawDvdContentIdHasher } from "@rip-dvd/data-access/dvd-content-id";
import { createDvdMetadataFingerprint } from "@rip-dvd/data-access/dvd-metadata-fingerprint";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";

const databasePath = process.env.RIP_DVD_DATABASE_PATH;
const mediaLibraryPath = process.env.RIP_DVD_MEDIA_LIBRARY_PATH;
const originalsLibraryPath = process.env.RIP_DVD_ORIGINALS_LIBRARY_PATH;

if (!databasePath || !mediaLibraryPath || !originalsLibraryPath) {
  throw new Error("Catalog Review browser fixture paths are required");
}

const expectedFixtureRoot = resolve("test-results/catalog-review-browser-data");
if (
  resolve(databasePath) !== join(expectedFixtureRoot, "rip-dvd.sqlite") ||
  resolve(mediaLibraryPath) !== join(expectedFixtureRoot, "media") ||
  resolve(originalsLibraryPath) !== join(expectedFixtureRoot, "originals")
) {
  throw new Error(
    `Refusing to seed outside the Catalog Review browser fixture root: ${expectedFixtureRoot}`,
  );
}

const fixtureRoot = dirname(databasePath);
rmSync(fixtureRoot, { force: true, recursive: true });
mkdirSync(mediaLibraryPath, { recursive: true });
mkdirSync(originalsLibraryPath, { recursive: true });

const access = createLegacySidecarDataAccess({
  databasePath,
  mediaLibraryPath,
  originalsLibraryPath,
});

const previewPublications = [];

const longToken = "UNBROKEN-CATALOG-LABEL-".repeat(8);
const longMediaTitle = "A deliberately long Catalog Review title with edition, language, season, and archival context ";

function createArchive({ key, label, fingerprintFill, titles, metadataCapacity }) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/browser-${key}`,
    displayName: `Browser fixture ${key}`,
    isPresent: true,
  });
  const fingerprint = metadataCapacity ? createDvdMetadataFingerprint({ sizeBytes: metadataCapacity, volumeLabel: label, titles }) : `sha256:${fingerprintFill.repeat(
    Math.ceil(64 / fingerprintFill.length),
  ).slice(0, 64)}`;
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint,
    volumeLabel: label,
    scanData: {
      schemaVersion: 2,
      contentId: fingerprint,
      titles,
    },
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  return access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: join(originalsLibraryPath, `${key}.iso`),
    fingerprint,
  });
}

async function seedArchiveRequest(variant, fingerprintFill, { automatic = false } = {}) {
  const fingerprint = `sha256:${fingerprintFill.repeat(32)}`;
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/browser-intake-${variant}`,
    displayName: `Browser intake ${variant}`,
    isEnabled: true,
    isPresent: true,
  });
  const observation = {
    opticalDriveId: drive.id,
    mediaGeneration: `browser-intake-${variant}`,
    mediaCapacityBytes: 2_048,
  };
  const started = access.discInspections.beginOrResume(observation);
  if (!started.claim) throw new Error("Expected an intake fixture inspection claim");
  let claim = started.claim;
  for (let index = 0; index < 2; index += 1) {
    // Exercise the normal settling contract before completing the inspection.
    await setTimeout(2_500);
    claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
  }
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint,
    volumeLabel: variant === "notification" ? "SYNTHETIC_NOTIFICATION_DISC" : `HTTP archive fixture ${variant}`,
    scanData: { schemaVersion: 2, contentId: fingerprint, titles: [detailedTitle(1, 5_400, 14)] },
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  if (automatic) {
    access.discInspections.record(claim, {
      type: "metadata", volumeLabel: disc.volumeLabel, titleCount: 1, chapterCount: 14,
      audioStreamCount: 8, subtitleStreamCount: 12, totalBytes: observation.mediaCapacityBytes,
    });
  }
  const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id });
  if (automatic) {
    access.archiveRequests.admitAutomatically({
      inspectionId: inspection.id, mediaGeneration: observation.mediaGeneration,
    });
  } else if (variant === "notification") {
    access.archiveRequests.create({ detectedDiscId: disc.id });
  }
  if (automatic || variant === "notification") {
    const job = access.archiveJobs.startForInspection(inspection.id, `synthetic-browser-${variant}-worker`);
    if (!job) throw new Error(`Expected an Archive Job for the ${variant} browser fixture`);
    access.archiveJobs.fail(job, "Synthetic browser fixture copy failure");
  }
}

function completeReview(archiveId) {
  const archive = access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0];
  if (!archive) throw new Error(`Missing browser fixture archive ${archiveId}`);
  access.catalog.completeCatalogReview(
    archive.id,
    archive.updatedAt,
    "reviewed_with_selections",
  );
}

function detailedTitle(number, durationSeconds, chapters) {
  return {
    number,
    durationSeconds,
    chapters,
    audioStreams: Array.from({ length: 8 }, (_, index) => ({
      id: 128 + index,
      language: `Language-${number}-${index}-${"x".repeat(34)}`,
      format: `DTS-HD-Master-Audio-${"y".repeat(24)}`,
      channels: index % 2 === 0 ? 6 : 2,
    })),
    subtitles: Array.from({ length: 12 }, (_, index) => ({
      id: 32 + index,
      language: `Subtitle-${number}-${index}-${"z".repeat(34)}`,
      content: `Closed-captions-and-forced-narrative-${index}`,
    })),
  };
}

function seedTitleDamagePaging(variant, fingerprintFill, fixture = "damage") {
  const key = `${fixture}-${variant}`;
  const acceptedEndLbaExclusive = 4_096;
  const archiveReview = fixture === "review-damage";
  const archive = createArchive({
    key,
    label: archiveReview ? `Synthetic feature review ${variant}` : fixture === "damage"
      ? `CATALOG_BROWSER_DAMAGE_${variant.toUpperCase()}`
      : `ARCHIVE_ARTIFACT_BROWSER_${variant.toUpperCase()}`,
    fingerprintFill,
    metadataCapacity: archiveReview ? acceptedEndLbaExclusive * 2_048 : undefined,
    titles: Array.from({ length: archiveReview ? 2 : 21 }, (_, index) =>
      detailedTitle(index + 1, 3_600, 4)
    ),
  });
  const fixtureId = `browser-${key}`;
  const requestId = `${fixtureId}-request`;
  const jobId = `${fixtureId}-job`;
  const inspectionId = `${fixtureId}-inspection`;
  const durablePreview = archiveReview || (fixture === "damage" && ["desktop", "mobile"].includes(variant));
  const manifestId = durablePreview ? `${archive.id}:initial` : `${fixtureId}-manifest`;
  const recoveryId = `${fixtureId}-recovery`;
  const recoveryAttemptId = `${recoveryId}:attempt:1`;
  const unrecoveredSourceRanges = [{
    startLba: 10,
    sectorCount: 1,
    classification: "skipped_untested",
  }];
  const sqlite = new DatabaseSync(databasePath);
  sqlite.prepare(`
    UPDATE original_disc_archives
    SET size_bytes = ?,
        boundary_policy_version = 'dvd-archive-boundary-v2',
        boundary_reported_size_bytes = ?,
        boundary_published_size_bytes = ?,
        boundary_excluded_sector_count = 0,
        boundary_first_excluded_lba = ?,
        boundary_maximum_referenced_lba = NULL,
        boundary_read_failure_classifier_version = 'scsi-read-classifier-v2',
        boundary_read_failure_scsi_status = 2,
        boundary_read_failure_host_status = 0,
        boundary_read_failure_driver_status = 8,
        boundary_read_failure_sense_response_code = 114,
        boundary_read_failure_sense_key = 5,
        boundary_read_failure_asc = 33,
        boundary_read_failure_ascq = 0,
        integrity = 'unknown',
        integrity_evidence_revision = NULL,
        integrity_policy_version = NULL,
        bad_sector_count = NULL,
        bad_area_count = NULL,
        bad_sector_ranges = NULL,
        bad_sector_counts_by_title = NULL
    WHERE id = ?
  `).run(
    acceptedEndLbaExclusive * 2_048,
    acceptedEndLbaExclusive * 2_048,
    acceptedEndLbaExclusive * 2_048,
    acceptedEndLbaExclusive,
    archive.id,
  );
  if (durablePreview) sqlite.prepare("UPDATE original_disc_archives SET archive_path = ? WHERE id = ?").run(join(originalsLibraryPath, `${archive.id}.iso`), archive.id);
  const updatedArchive = access.catalog.listOriginalDiscArchives({
    ids: [archive.id],
  })[0];
  if (!updatedArchive) throw new Error("Missing Title Damage fixture archive");
  const boundaryEvidence = archiveBoundaryEvidenceFromRecord(updatedArchive);
  if (!boundaryEvidence) {
    throw new Error("Missing Title Damage fixture boundary evidence");
  }
  const boundaryEvidenceDigest =
    createDvdArchiveBoundaryEvidenceDigest(boundaryEvidence);
  const manifestInput = {
    originalDiscArchiveId: archive.id,
    revision: 1,
    previousManifestId: null,
    previousManifestDigest: null,
    recoveryReadId: null,
    recoveryReadEvidenceDigest: null,
    evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
    imageFingerprint: updatedArchive.fingerprint,
    sectorSizeBytes: 2_048,
    acceptedEndLbaExclusive,
    boundaryPolicyVersion: boundaryEvidence.policyVersion,
    boundaryReportedSizeBytes: boundaryEvidence.reportedSizeBytes,
    boundaryPublishedSizeBytes: boundaryEvidence.publishedSizeBytes,
    boundaryEvidenceDigest,
    unrecoveredSourceRanges,
  };
  const manifestDigests = createDvdArchiveEvidenceManifestDigests(
    manifestInput,
  );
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
    `${fixtureId}-generation`,
    boundaryEvidence.reportedSizeBytes,
    archive.detectedDiscId,
  );
  sqlite.prepare(`
    INSERT INTO archive_requests (
      id, detected_disc_id, evidence_format, status, priority,
      fulfilled_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'fulfilled', 0, 1, 1, 1)
  `).run(requestId, archive.detectedDiscId, DVD_RECOVERY_EVIDENCE_FORMAT);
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
    archive.detectedDiscId,
    archive.id,
    DVD_RECOVERY_EVIDENCE_FORMAT,
    boundaryEvidence.publishedSizeBytes,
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
    archive.id,
    DVD_RECOVERY_EVIDENCE_FORMAT,
    updatedArchive.fingerprint,
    acceptedEndLbaExclusive,
    boundaryEvidence.policyVersion,
    boundaryEvidence.reportedSizeBytes,
    boundaryEvidence.publishedSizeBytes,
    boundaryEvidenceDigest,
    JSON.stringify(unrecoveredSourceRanges),
    manifestDigests.unrecoveredSourceRangesDigest,
    manifestDigests.manifestDigest,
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
    archive.id,
    jobId,
    DVD_RECOVERY_EVIDENCE_FORMAT,
    boundaryEvidence.policyVersion,
    boundaryEvidence.reportedSizeBytes,
    boundaryEvidence.publishedSizeBytes,
    boundaryEvidenceDigest,
    acceptedEndLbaExclusive,
    manifestId,
    manifestDigests.manifestDigest,
  );
  sqlite.prepare(`
    INSERT INTO archive_recoveries (
      id, original_disc_archive_id, attempt_id, attempt_ordinal, status,
      created_at, updated_at
    ) VALUES (?, ?, ?, 1, 'eligible', 1, 1)
  `).run(recoveryId, archive.id, recoveryAttemptId);
  sqlite.prepare(`
    INSERT INTO archive_recovery_work (
      archive_recovery_id, original_disc_archive_id, attempt_id, status,
      requested_at, claimed_by, claim_token, claimed_at, created_at,
      updated_at
    ) VALUES (?, ?, ?, 'claimed', NULL, ?, ?, 1, 1, 1)
  `).run(
    recoveryId,
    archive.id,
    recoveryAttemptId,
    "synthetic-browser-recovery-worker",
    "synthetic-browser-recovery-claim",
  );
  sqlite.prepare(`
    UPDATE archive_recoveries
    SET status = 'running', updated_at = 2
    WHERE id = ?
  `).run(recoveryId);
  sqlite.close();

  const checkpoint = {
    originalDiscArchiveId: archive.id,
    manifestId,
    manifestRevision: 1,
    manifestDigest: manifestDigests.manifestDigest,
    acceptedEndLbaExclusive,
  };
  const reviewSet = access.catalog.recordDvdTitleIdentityObservations({
    originalDiscArchiveId: archive.id,
    checkpoint,
    observations: Array.from({ length: archiveReview ? 2 : 21 }, (_, index) => ({
      displayTitleNumber: index + 1,
      navigation: {
        videoTitleSetNumber: index + 1,
        titleSetTitleNumber: 1,
        programChainNumber: 1,
      },
      selectedPath: [{
        programNumber: 1,
        cellNumber: 1,
        vobId: index + 1,
        cellId: 1,
      }],
      angleNumber: 1,
      angleCount: 1,
      chapterStart: 1,
      chapterEnd: 4,
      chapterCount: 4,
      sourceExtents: [{ startLba: index * 100, sectorCount: 50 }],
    })),
  });
  const structuralFindings = [
    "filesystem_structure",
    "dvd_navigation",
    "title_enumeration",
  ].map((checkKind) => ({
    checkKind,
    policyVersion: `synthetic-${checkKind}-v1`,
    testedExtent: {
      startLba: 0,
      endLbaExclusive: acceptedEndLbaExclusive,
      observedSectorCount: 100,
    },
    outcome: "valid",
    reason: null,
    evidenceReference: `synthetic:${checkKind}`,
  }));
  const structural = createDvdStructuralAssessment({
    checkpoint,
    findings: structuralFindings,
  });
  const currentItems = reviewSet.items.filter((item) =>
    item.presentAtCurrentCheckpoint
  );
  const storedMappings = currentItems.map((item, index) => ({
    titleIdentityObservationId: item.observation.id,
    sourceReferences: item.observation.sourceExtents.map((range) => ({
      kind: "multiplexed_content",
      ...range,
    })),
    mappingCoverage: {
      state: "complete",
      policyVersion: "synthetic-title-map-v1",
      unknownReasons: [],
    },
    timingEvidence: {
      policyVersion: "dvd-title-damage-timing-v1",
      occurrences: index === 0
        ? [
          {
            playbackOccurrence: 1,
            spans: [{
              sourceRange: item.observation.sourceExtents[0],
              startMilliseconds: 62_000,
              endMilliseconds: 65_000,
              timingMethod: "synthetic-vobu-timing-v1",
              coverage: "source_span",
            }],
            unknownReasons: [],
          },
          {
            playbackOccurrence: 2,
            spans: [{
              sourceRange: item.observation.sourceExtents[0],
              startMilliseconds: 120_000,
              endMilliseconds: 130_000,
              timingMethod: "synthetic-cell-timing-v1",
              coverage: "whole_cell",
            }],
            unknownReasons: [],
          },
        ]
        : [{
          playbackOccurrence: 1,
          spans: [{
            sourceRange: item.observation.sourceExtents[0],
            startMilliseconds: index * 60_000,
            endMilliseconds: index * 60_000 + 10_000,
            timingMethod: "synthetic-cell-timing-v1",
            coverage: "whole_cell",
          }],
          unknownReasons: [],
        }],
    },
  }));
  const catalogMappingProjectionId =
    dvdTitleIdentityCatalogMappingProjectionDigest(
      reviewSet.checkpoint,
      reviewSet.items,
    );
  const sourceContinuity = {
    policyVersion: "dvd-title-source-continuity-v1",
    provenance: [{
      discConfirmationId: `${fixtureId}-confirmation`,
      archiveRecoveryId: recoveryId,
      archiveRecoveryAttemptId: recoveryAttemptId,
      verificationId: `${fixtureId}-verification`,
      verificationOutcome: "mismatch",
      verificationResultDigest: "d".repeat(64),
      confirmationCheckpoint: {
        manifestRevision: 1,
        manifestDigest: "e".repeat(64),
      },
      recoveredSourceRanges: [
        { startLba: 25, sectorCount: 2 },
        { startLba: 3_500, sectorCount: 2 },
      ],
    }],
  };
  const assessment = createDvdTitleDamageAssessment({
    checkpoint,
    titleIdentityReviewSetIdentity: reviewSet.reviewSetIdentity,
    catalogMappingProjectionId,
    structuralAssessmentIdentity: structural.id,
    structuralFindings: {
      dvdNavigation: "valid",
      titleEnumeration: "valid",
    },
    unrecoveredSourceRanges,
    sourceContinuity,
    titles: currentItems.map((item, index) => ({
      titleIdentityId: item.titleIdentityId,
      titleIdentityObservationId: item.observation.id,
      displayTitleNumber: item.observation.displayTitleNumber,
      selection: {
        selectedPath: item.observation.selectedPath,
        angleNumber: item.observation.angleNumber,
        chapterStart: item.observation.chapterStart,
        chapterEnd: item.observation.chapterEnd,
      },
      ...storedMappings[index],
    })),
  });
  const evidenceSqlite = new DatabaseSync(databasePath);
  evidenceSqlite.prepare(`
    INSERT INTO dvd_structural_assessments (
      id, original_disc_archive_id, manifest_id, manifest_revision,
      manifest_digest, accepted_end_lba_exclusive, policy_version, validity,
      findings, created_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 1)
  `).run(
    structural.id,
    archive.id,
    manifestId,
    manifestDigests.manifestDigest,
    acceptedEndLbaExclusive,
    structural.policyVersion,
    structural.validity,
    JSON.stringify(structural.findings),
  );
  evidenceSqlite.prepare(`
    INSERT INTO dvd_structural_check_attempts (
      original_disc_archive_id, manifest_id, manifest_revision,
      manifest_digest, accepted_end_lba_exclusive, outcome, assessment_id,
      findings, failure_code, failure_message, created_at
    ) VALUES (?, ?, 1, ?, ?, 'completed', ?, ?, NULL, NULL, 1)
  `).run(
    archive.id,
    manifestId,
    manifestDigests.manifestDigest,
    acceptedEndLbaExclusive,
    structural.id,
    JSON.stringify(structural.findings),
  );
  evidenceSqlite.prepare(`
    INSERT INTO dvd_title_damage_assessments (
      id, original_disc_archive_id, manifest_id, manifest_revision,
      manifest_digest, accepted_end_lba_exclusive,
      title_identity_review_set_identity, catalog_mapping_projection_id,
      structural_assessment_identity, policy_version, title_mappings,
      source_continuity, created_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    assessment.id,
    archive.id,
    manifestId,
    manifestDigests.manifestDigest,
    acceptedEndLbaExclusive,
    reviewSet.reviewSetIdentity,
    catalogMappingProjectionId,
    structural.id,
    assessment.policyVersion,
    JSON.stringify(storedMappings),
    JSON.stringify(sourceContinuity),
  );
  evidenceSqlite.prepare(`
    INSERT INTO dvd_title_damage_assessment_attempts (
      original_disc_archive_id, assessment_id, created_at
    ) VALUES (?, ?, 1)
  `).run(archive.id, assessment.id);
  evidenceSqlite.close();
  if (durablePreview) previewPublications.push(async () => {
    const imagePath = updatedArchive.archivePath;
    const bytes = Buffer.alloc(acceptedEndLbaExclusive * 2_048);
    if (archiveReview) bytes.write(`Synthetic saved source ${variant}`);
    writeFileSync(imagePath, bytes);
    if (archiveReview) {
      // The fixture has both the inspected layout fingerprint and a known image identity.
      // A metadata fingerprint alone would leave legacy identity reconciliation pending for other Archives.
      const content = createRawDvdContentIdHasher(bytes.length);
      content.update(bytes);
      const aliases = new DatabaseSync(databasePath);
      try {
        aliases.prepare("INSERT INTO original_disc_archive_content_ids (original_disc_archive_id, content_id) VALUES (?, ?)")
          .run(archive.id, content.digest());
      } finally {
        aliases.close();
      }
    }
    const image = lstatSync(imagePath, { bigint: true });
    const unresolved = unrecoveredSourceRanges.reduce((count, range) => count + range.sectorCount, 0);
    const payload = {
      ...manifestInput, ...manifestDigests, id: manifestId, sourceArchiveJobId: jobId,
      image: { filesystemIdentity: `${image.dev}:${image.ino}`, mtimeNs: image.mtimeNs.toString() },
      boundaryEvidence,
      initialCopy: {
        copyPolicyVersion: "dvd-initial-copy-v1", declaredByteCount: boundaryEvidence.reportedSizeBytes,
        recoveredByteCount: (acceptedEndLbaExclusive - unresolved) * 2_048,
        unrecoveredSourceRanges,
      },
      metadataDecision: { policyVersion: "dvd-full-extent-metadata-v1", decision: "publishable", blockers: [], observations: [] },
      integrity: { integrity: "incomplete_read", policyVersion: "dvd-recovery-evidence-v1", badSectorCount: unresolved, badAreaCount: unrecoveredSourceRanges.length, badSectorRanges: unrecoveredSourceRanges.map(({ startLba, sectorCount }) => ({ startLba, sectorCount })) },
      policies: { publication: "dvd-initial-publication-v1", copy: "dvd-initial-copy-v1", metadata: "dvd-full-extent-metadata-v1" },
    };
    const publicationDigest = createDvdInitialPublicationDigest(payload);
    await createArchiveImageOwnership({ authorityRootPath: dirname(databasePath) }).withInitialPublicationWriter({
      archiveId: archive.id, imagePath, originalsLibraryPath, signal: new AbortController().signal,
      async task() {
        const directory = join(originalsLibraryPath, ".dvd-evidence", archive.id);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, "initial-manifest.json"), canonicalPublicationJson({ ...payload, publicationDigest }));
        writeFileSync(join(directory, "checkpoint.json"), canonicalPublicationJson({ originalDiscArchiveId: archive.id, currentManifestId: manifestId, currentManifestRevision: 1, currentManifestDigest: manifestDigests.manifestDigest, publicationDigest }));
      },
    });
  });
  return { archive, recoveryId, inspectionId, mediaCapacityBytes: acceptedEndLbaExclusive * 2_048 };
}

async function seedArchiveReviewDamage(variant) {
  const { archive, recoveryId, inspectionId, mediaCapacityBytes } = seedTitleDamagePaging(variant, null, "review-damage");
  const [disc] = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] });
  const [drive] = access.catalog.listOpticalDrives({ ids: [disc.opticalDriveId] });
  access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isEnabled: true, isPresent: true });
  const observation = { opticalDriveId: disc.opticalDriveId, mediaGeneration: `synthetic-review-damage-${variant}`, mediaCapacityBytes };
  let { claim } = access.discInspections.beginOrResume(observation);
  for (let index = 0; index < 2; index += 1) {
    await setTimeout(2_500);
    claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
  }
  access.discInspections.record(claim, { type: "metadata", volumeLabel: disc.volumeLabel, titleCount: 2, chapterCount: 8,
    audioStreamCount: 16, subtitleStreamCount: 24, totalBytes: mediaCapacityBytes });
  const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id });
  access.discInspections.clearCurrent({ opticalDriveId: disc.opticalDriveId });
  access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isEnabled: false, isPresent: true });
  const { discRecordId } = inspection;
  if (!discRecordId) throw new Error("Expected a Disc Record for Archive Review");
  const movie = access.catalog.createMediaItem({ kind: "movie", title: disc.volumeLabel });
  access.discIdentification.save({ discRecordId, mutationKey: `synthetic-review-damage-identify-${variant}`, expectedDecisionRevision: 0,
    identity: { kind: "movie", title: movie.title, seasonNumber: null } });
  const { expected, layout } = access.discCatalog.read(discRecordId);
  access.discCatalog.save({ discRecordId, expected, kind: "movie", intent: "complete", mutationKey: `synthetic-review-damage-complete-${variant}`,
    subject: { mediaItemId: movie.id }, edits: [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: layout.titles[0].layoutTitleId }, target: { identifiedMovie: true } },
      { action: "dismiss", layoutTitleId: layout.titles[1].layoutTitleId, reason: "Synthetic additional content" },
    ] });
  const recovery = access.catalog.findArchiveRecoveryById(recoveryId);
  access.archiveRecoveryWork.release(recovery.work);
  const sqlite = new DatabaseSync(databasePath);
  try {
    sqlite.prepare(`UPDATE disc_inspections SET (
      disc_record_id, media_capacity_bytes, volume_label, completed_at, stable_observation_count,
      settling_quiet_window_started_at, settling_started_at, settling_reset_count
    ) = (SELECT disc_record_id, media_capacity_bytes, volume_label, completed_at, stable_observation_count,
      settling_quiet_window_started_at, settling_started_at, settling_reset_count FROM disc_inspections WHERE id = ?)
      WHERE id = ?`).run(inspection.id, inspectionId);
    sqlite.prepare(`INSERT INTO disc_inspection_scans (disc_inspection_id, scan_data)
      SELECT ?, scan_data FROM disc_inspection_scans WHERE disc_inspection_id = ?`).run(inspectionId, inspection.id);
    sqlite.prepare("UPDATE archive_recoveries SET status = 'stopped', stop_operation_id = ?, stop_requested_at = 2, stopped_at = 2 WHERE id = ?")
      .run(`synthetic-review-damage-stop-${variant}`, recoveryId);
  } finally {
    sqlite.close();
  }
}

function seedKeyboardJourney(variant, fingerprintFill) {
  createArchive({
    key: `keyboard-${variant}`,
    label: `CATALOG_BROWSER_KEYBOARD_${variant.toUpperCase()}`,
    fingerprintFill,
    titles: [
      detailedTitle(1, 5_400, 14),
      detailedTitle(2, 2_400, 8),
    ],
  });
}

function seedComplexLayout(variant, fingerprintFill) {
  const key = `layout-${variant}`;
  const archive = createArchive({
    key,
    label: `CATALOG_BROWSER_LAYOUT_${variant.toUpperCase()}_${longToken}`.slice(0, 256),
    fingerprintFill,
    titles: [
      detailedTitle(1, 7_200, 18),
      detailedTitle(2, 5_100, 16),
      detailedTitle(3, 2_400, 10),
      detailedTitle(4, 2_360, 9),
      detailedTitle(5, 2_320, 9),
      detailedTitle(6, 75, 2),
    ],
  });
  const mistakenItem = access.catalog.createMediaItem({
    kind: "movie",
    title: `${longMediaTitle}mistaken ${variant} ${longToken}`.slice(0, 256),
  });
  const correctedItem = access.catalog.createMediaItem({
    kind: "movie",
    title: `${longMediaTitle}corrected ${variant} ${longToken}`.slice(0, 256),
  });
  const lockedItem = access.catalog.createMediaItem({
    kind: "bonus_feature",
    title: `${longMediaTitle}locked provenance ${variant} ${longToken}`.slice(0, 256),
  });
  const partialItem = access.catalog.createMediaItem({
    kind: "other",
    title: `${longMediaTitle}partial chapter selection ${variant}`,
  });
  const correctedSelection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id,
    mediaItemId: mistakenItem.id,
    sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    label: `${longToken} corrected source`.slice(0, 256),
  });
  const lockedSelection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id,
    mediaItemId: lockedItem.id,
    sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
    label: `${longToken} locked source`.slice(0, 256),
  });
  access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id,
    mediaItemId: partialItem.id,
    sourceIdentity: {
      kind: "dvd_chapters",
      titleNumber: 3,
      chapterStart: 1,
      chapterEnd: 4,
    },
    label: `${longToken} partial source`.slice(0, 256),
  });
  completeReview(archive.id);

  const profile = access.encodingProfiles.create({
    key: `browser-${variant}`,
    displayName: `Browser replacement profile with long descriptive context ${variant}`,
    mediaDomain: "dvd_video",
    settings: { preset: "HQ 480p30 Surround" },
  });
  const correctedJob = access.encodeJobs.enqueue({
    discSelectionId: correctedSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(mediaLibraryPath, `${key}-corrected-output.mkv`),
  });
  access.encodeJobs.enqueue({
    discSelectionId: lockedSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(mediaLibraryPath, `${key}-locked-output.mkv`),
  });
  for (let index = 0; index < 2; index += 1) {
    const claim = access.encodeJobs.claimNext(`browser-seed-${variant}-${index}`);
    if (!claim) throw new Error(`Missing browser fixture Encode Job ${index}`);
    access.encodeJobs.complete(claim);
  }
  const currentArchive = access.catalog.listOriginalDiscArchives({
    ids: [archive.id],
  })[0];
  if (!currentArchive) throw new Error(`Missing browser fixture archive ${archive.id}`);
  access.catalog.correctDiscSelection(correctedSelection.id, {
    originalDiscArchiveId: archive.id,
    catalogRevision: currentArchive.updatedAt,
    mediaItemId: correctedItem.id,
    sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    reason: "The completed encode used the mistaken Catalog Review mapping.",
  });

  const plan = access.catalog.listCorrectedEncodeReplacementPlans({
    originalDiscArchiveId: archive.id,
    limit: 10,
  });
  if (plan[0]?.predecessorEncodeJobId !== correctedJob.id) {
    throw new Error("Browser fixture replacement plan was not created");
  }
}

function createEncodeQueueSelection({ key, label, title, titleNumber = 1 }) {
  const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/browser-${key}`, isPresent: true, isEnabled: true });
  const mediaCapacityBytes = 4096;
  const titles = Array.from({ length: titleNumber }, (_, index) => detailedTitle(index + 1, 5400, 14));
  const fingerprint = createDvdMetadataFingerprint({ sizeBytes: mediaCapacityBytes, volumeLabel: label, titles });
  const image = Buffer.alloc(mediaCapacityBytes);
  image.write(key);
  const contentId = createRawDvdContentIdHasher(mediaCapacityBytes);
  contentId.update(image);
  const archivePath = join(originalsLibraryPath, `${key}.iso`);
  const observation = { opticalDriveId: drive.id, mediaGeneration: key, mediaCapacityBytes };
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    let { claim } = access.discInspections.beginOrResume(observation);
    for (let index = 0; index < 2; index += 1) {
      mock.timers.tick(2500);
      ({ claim } = access.discInspections.recordSettlingObservation(claim, observation));
    }
    access.discInspections.record(claim, {
      type: "metadata", volumeLabel: label, titleCount: titles.length, chapterCount: 14 * titles.length,
      audioStreamCount: 8, subtitleStreamCount: 12, totalBytes: mediaCapacityBytes,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: label, sizeBytes: mediaCapacityBytes,
      scanData: { schemaVersion: 2, contentId: fingerprint, titles },
    });
    const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const archiveClaim = access.archiveJobs.startForInspection(inspection.id, `${key}-copy`);
    writeFileSync(archivePath, image);
    const job = access.archiveJobs.publish(archiveClaim, {
      archivePath, sizeBytes: mediaCapacityBytes,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidence({
        reportedSizeBytes: mediaCapacityBytes,
        endpointProof: {
          proofVersion: "dvd-normal-endpoint-proof-v1", confirmationCount: 2, firstExcludedLba: 2,
          outOfRangeEvidence: { classifierVersion: "scsi-read-classifier-v2", scsiStatus: 2,
            hostStatus: 0, driverStatus: 8, senseResponseCode: 0x72, senseKey: 5, asc: 0x21, ascq: 0 },
        },
      }),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-queue-copy"),
    });
    // Keep the inspection fingerprint and supply the archive's reconciled raw identity.
    const fixtureDatabase = new DatabaseSync(databasePath);
    try {
      fixtureDatabase.prepare("INSERT INTO original_disc_archive_content_ids (original_disc_archive_id, content_id) VALUES (?, ?)")
        .run(job.originalDiscArchiveId, contentId.digest());
    } finally {
      fixtureDatabase.close();
    }
    const item = access.catalog.createMediaItem({ kind: "movie", title, year: 2026 });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: job.originalDiscArchiveId, mediaItemId: item.id,
      sourceIdentity: { kind: "dvd_title", titleNumber },
    });
    completeReview(job.originalDiscArchiveId);
    const discRecordId = inspection.discRecordId;
    access.discIdentification.save({ discRecordId, expectedDecisionRevision: 0, mutationKey: `identify-${key}`,
      identity: { kind: "movie", title, seasonNumber: null } });
    const catalog = access.discCatalog.read(discRecordId);
    access.discCatalog.save({
      discRecordId, kind: "movie", intent: "complete", expected: catalog.expected,
      mutationKey: `catalog-${key}`, subject: { mediaItemId: item.id },
      edits: catalog.layout.titles.map(({ number, layoutTitleId }) => number === titleNumber
        ? { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId }, target: { identifiedMovie: true } }
        : { action: "dismiss", layoutTitleId, reason: "Synthetic menu" }),
    });
    return selection;
  } finally {
    mock.timers.reset();
  }
}

function seedEncodeQueue(variant) {
  const profile = access.encodingProfiles.create({
    key: `queue-${variant}`,
    displayName: `Queue browser profile ${variant}`,
    mediaDomain: "dvd_video",
    settings: { preset: "HQ 480p30 Surround", container: "mkv" },
  });
  const alternateProfile = access.encodingProfiles.create({
    key: `queue-alternate-${variant}`,
    displayName: `Queue alternate profile ${variant}`,
    mediaDomain: "dvd_video",
    settings: { preset: "Fast 480p30", container: "mkv" },
  });
  const newSelection = createEncodeQueueSelection({
    key: `queue-new-${variant}`,
    label: `ENCODE_QUEUE_NEW_${variant.toUpperCase()}`,
    title: `Queue new ${variant}`,
  });
  const alternateRetryJob = access.encodeJobs.enqueue({
    discSelectionId: newSelection.id,
    encodingProfileId: alternateProfile.id,
    outputPath: join(
      mediaLibraryPath,
      `Queue new ${variant} alternate authoritative.mkv`,
    ),
    priority: 30,
  });
  const alternateRetryClaim = access.encodeJobs.claimNext(
    `queue-alternate-retry-${variant}`,
  );
  if (alternateRetryClaim?.id !== alternateRetryJob.id) {
    throw new Error(`Missing alternate retry queue fixture for ${variant}`);
  }
  access.encodeJobs.fail(alternateRetryClaim, "Alternate browser fixture failure");
  const completedSelection = createEncodeQueueSelection({
    key: `queue-completed-${variant}`,
    label: `ENCODE_QUEUE_COMPLETED_${variant.toUpperCase()}`,
    title: `Queue completed ${variant}`,
  });
  const completedJob = access.encodeJobs.enqueue({
    discSelectionId: completedSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(
      mediaLibraryPath,
      `Queue completed ${variant} authoritative.mkv`,
    ),
    priority: 10,
  });
  const claim = access.encodeJobs.claimNext(`queue-completed-${variant}`);
  if (claim?.id !== completedJob.id) {
    throw new Error(`Missing completed queue fixture for ${variant}`);
  }
  access.encodeJobs.complete(claim);

  const activeSelection = createEncodeQueueSelection({
    key: `queue-active-${variant}`,
    label: `ENCODE_QUEUE_ACTIVE_${variant.toUpperCase()}`,
    title: `Queue active ${variant}`,
  });
  access.encodeJobs.enqueue({
    discSelectionId: activeSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(mediaLibraryPath, `Queue active ${variant}.mkv`),
  });

  const failedSelection = createEncodeQueueSelection({
    key: `queue-failed-${variant}`,
    label: `ENCODE_QUEUE_FAILED_${variant.toUpperCase()}`,
    title: `Queue failed ${variant}`,
  });
  const failedJob = access.encodeJobs.enqueue({
    discSelectionId: failedSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(mediaLibraryPath, `Queue failed ${variant}.mkv`),
    priority: 20,
  });
  const failedClaim = access.encodeJobs.claimNext(`queue-failed-${variant}`);
  if (failedClaim?.id !== failedJob.id) {
    throw new Error(`Missing failed queue fixture for ${variant}`);
  }
  access.encodeJobs.fail(failedClaim, "Browser fixture failure");

  const secondSelection = createEncodeQueueSelection({
    key: `queue-second-${variant}`, label: `ENCODE_QUEUE_SECOND_${variant}`, title: `Queue second ${variant}`,
  });
  createEncodeQueueSelection({
    key: `queue-conflict-${variant}`, label: `ENCODE_QUEUE_CONFLICT_${variant}`, title: `Queue conflict ${variant}`, titleNumber: 2,
  });
  access.encodeJobs.enqueue({
    discSelectionId: secondSelection.id,
    encodingProfileId: alternateProfile.id,
    outputPath: join(mediaLibraryPath, `Queue second ${variant} active.mkv`),
  });

  for (const suffix of ["000", "001"]) {
    createEncodeQueueSelection({
      key: `queue-filler-${variant}-${suffix}`, label: `ENCODE_QUEUE_FILLER_${variant}_${suffix}`,
      title: `Queue filler ${variant} ${suffix}`,
      titleNumber: suffix === "001" ? 2 : 1,
    });
  }

  const sqlite = new DatabaseSync(databasePath);
  sqlite.prepare(`
    update original_disc_archives
    set catalog_reviewed_at = 1
    where id = ?
  `).run(newSelection.originalDiscArchiveId);
  sqlite.close();
}

try {
  access.archivingSettings.set({
    mutationKey: "synthetic-browser-archive-origin-enable", automaticallyArchiveInsertedDvds: true,
  });
  await Promise.all([
    seedArchiveRequest("desktop", "12"),
    seedArchiveRequest("mobile", "34"),
    seedArchiveRequest("notification", "56"),
    seedArchiveRequest("automatic-desktop", "78", { automatic: true }),
    seedArchiveRequest("automatic-mobile", "90", { automatic: true }),
  ]);
  access.archivingSettings.set({
    mutationKey: "synthetic-browser-archive-origin-disable", automaticallyArchiveInsertedDvds: false,
  });
  seedTitleDamagePaging("desktop", "ab");
  seedTitleDamagePaging("mobile", "cd");
  for (const [variant, fingerprint] of [["desktop", "bd"], ["tablet", "bdfe"], ["mobile", "df"]]) {
    const { archive } = seedTitleDamagePaging(`recovery-${variant}`, fingerprint);
    const disc = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] })[0];
    const drive = access.catalog.listOpticalDrives({ ids: [disc.opticalDriveId] })[0];
    access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isEnabled: true, isPresent: true });
    const database = new DatabaseSync(databasePath);
    database.prepare("UPDATE disc_inspections SET is_current = 1 WHERE detected_disc_id = ?")
      .run(archive.detectedDiscId);
    database.close();
  }
  seedTitleDamagePaging("notification", "ef");
  const recoveryAlert = seedTitleDamagePaging("recovery-alert", "fa");
  const recovery = access.catalog.findArchiveRecoveryById(recoveryAlert.recoveryId);
  access.archiveRecoveryWork.release(recovery.work);
  const reconciliation = access.dvdRecoveryReconciliations.submit({
    mutationKey: "synthetic-browser-notification-reconciliation",
    archiveRecoveryId: recoveryAlert.recoveryId,
  });
  const reconciliationClaim = access.dvdRecoveryReconciliations.claimNext("synthetic-browser-notification-worker");
  if (reconciliationClaim?.id !== reconciliation.id) throw new Error("Expected synthetic notification reconciliation claim");
  access.dvdRecoveryReconciliations.fail(reconciliationClaim, "CONSISTENCY_FAULT");
  seedTitleDamagePaging("desktop", "bc", "artifact");
  seedTitleDamagePaging("mobile", "de", "artifact");
  seedKeyboardJourney("desktop", "1");
  seedComplexLayout("desktop", "2");
  seedKeyboardJourney("mobile", "3");
  seedComplexLayout("mobile", "4");
  seedEncodeQueue("desktop");
  seedEncodeQueue("mobile");
  await Promise.all([seedArchiveReviewDamage("desktop"), seedArchiveReviewDamage("mobile")]);
  for (const publish of previewPublications) await publish();
} finally {
  access.close();
}
