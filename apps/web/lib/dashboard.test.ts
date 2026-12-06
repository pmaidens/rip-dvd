import {
  createCleanReadArchiveIntegrityEvidence,
  createCorrectedDvdArchiveBoundaryEvidence,
  createDataAccess,
  type ArchiveRecoveryAttemptId,
  type ArchiveRecoveryId,
  type DataAccess,
  type DiscSelectionId,
  type EncodeJobId,
  type EncodeOutputFilesystemIdentity,
  type MediaItemId,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import {
  createNormalDvdArchiveBoundaryEvidenceForTest,
} from "@rip-dvd/data-access/test-support";
import { MAX_DVD_TITLES } from "@rip-dvd/data-access/dvd-scan";
import {
  createLegacySidecarDataAccess,
  type LegacySidecarDataAccess,
} from "@rip-dvd/data-access/legacy-sidecars";
import {
  retainedEncodeOutputArtifactIdentity,
  type CatalogReviewWorkflow,
} from "@rip-dvd/application";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createNodeDvdCopyRunner } from "../../archive-worker/src/dvd-archiver";
import { DVD_READ_FAILURE_RESULT_PREFIX } from "../../archive-worker/src/dvd-recovery-contracts";
import { seedReviewedMovieEncoding } from "../../operator-cli/src/archive-playback.test-support";
import { createOperatorWorkflowFixture, markArchiveWithDvdRecoveryEvidence } from "../../operator-cli/src/operator-workflow.test-support";

import {
  catalogReviewActivityRevision,
  readDashboardSnapshot,
} from "./dashboard";
import { DASHBOARD_ACTIVE_DISC_LIMIT } from "./dashboard-bounds";
import { investigationReport } from "./investigation";
import {
  completeDiscInspection,
  pollArchiveWorkerForTest,
  seedFailedArchiveJobAndQueuedDuplicate,
  startArchiveJob,
} from "../test/archive-job-fixture";
import {
  completeCatalogReview,
  executeFilesystemVerificationForTest,
  useDataAccessFixture,
  withSnapshotOverrides,
} from "../test/data-access-fixture";

const dataAccessFixture = useDataAccessFixture();

afterEach(() => {
  vi.useRealTimers();
});

it("changes Catalog Review activity when Recovery identities change", () => {
  const archive = { updatedAt: new Date("2026-10-23T12:00:00.000Z") };
  const originalDiscArchiveId = "archive-1" as OriginalDiscArchiveId;
  const recoveryId = "recovery-1" as ArchiveRecoveryId;
  const recoveryAttemptId = "attempt-1" as ArchiveRecoveryAttemptId;
  const workflow = {
    schemaVersion: 1,
    evidenceFormat: "dvd-recovery-evidence-v1",
    facts: {
      saved: true,
      recovering: true,
      mapped: false,
      mappingState: "unmapped",
      readyForDamageDecision: false,
      readyForEncoding: false,
      archiveOnly: false,
    },
    current: {
      originalDiscArchiveId,
      catalogRevision: "2026-10-23T12:00:00.000Z",
      catalogReviewOutcome: "needs_review",
      archiveJob: { id: "archive-job-1", status: "completed" },
      checkpoint: { revision: 1, manifestDigest: "a".repeat(64) },
      recovery: {
        id: recoveryId,
        attemptId: recoveryAttemptId,
        state: "running",
        work: {
          archiveRecoveryId: recoveryId,
          originalDiscArchiveId,
          attemptId: recoveryAttemptId,
          status: "claimed",
        },
      },
      catalogMappingProjectionId: null,
      titleDamageAssessmentId: null,
    },
    choiceHistory: [],
    choiceHistoryPage: { limit: 100, truncated: false },
    actions: [],
  } satisfies CatalogReviewWorkflow;
  const replacementRecoveryId = "recovery-2" as ArchiveRecoveryId;
  const replacementAttemptId = "attempt-2" as ArchiveRecoveryAttemptId;
  const replacement = {
    ...workflow,
    current: {
      ...workflow.current,
      recovery: {
        ...workflow.current.recovery,
        id: replacementRecoveryId,
        attemptId: replacementAttemptId,
        work: {
          ...workflow.current.recovery.work,
          archiveRecoveryId: replacementRecoveryId,
          attemptId: replacementAttemptId,
        },
      },
    },
  } satisfies CatalogReviewWorkflow;

  expect(catalogReviewActivityRevision(archive, replacement)).not.toBe(
    catalogReviewActivityRevision(archive, workflow),
  );

  const affectedWork = [{
    id: "encode-job-1" as EncodeJobId,
    discSelectionId: "disc-selection-1" as DiscSelectionId,
    status: "queued" as const,
  }];
  expect(
    catalogReviewActivityRevision(archive, workflow, [{
      ...affectedWork[0]!,
      status: "running",
    }]),
  ).not.toBe(catalogReviewActivityRevision(archive, workflow, affectedWork));

  const boundMediaItem = {
    id: "media-item-1" as MediaItemId,
    parentId: null,
    kind: "movie" as const,
    title: "Synthetic Film",
    year: 2026,
    seasonNumber: null,
    episodeNumber: null,
  };
  expect(
    catalogReviewActivityRevision(archive, workflow, affectedWork, [{
      ...boundMediaItem,
      title: "Renamed Synthetic Film",
    }]),
  ).not.toBe(
    catalogReviewActivityRevision(
      archive,
      workflow,
      affectedWork,
      [boundMediaItem],
    ),
  );
});

function seedEncodeJob(
  access: LegacySidecarDataAccess,
  outputPath = "/media/movies/enrichment.mkv",
) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/sr0",
    isEnabled: true,
    isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: "encode-enrichment-disc",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const archive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: "/media/originals/encode-enrichment.iso",
    fingerprint: "encode-enrichment-disc",
  });
  const mediaItem = access.catalog.createMediaItem({
    kind: "movie",
    title: "Enriched title",
  });
  const selection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id,
    mediaItemId: mediaItem.id,
    sourceIdentity: { kind: "main_feature" },
    label: "Main feature",
  });
  completeCatalogReview(access, archive.id);
  const profile = access.encodingProfiles.create({
    key: "enrichment-profile",
    displayName: "Enriched profile",
    mediaDomain: "dvd_video",
    settings: { preset: "Fast 480p30" },
  });
  const job = access.encodeJobs.enqueue({
    discSelectionId: selection.id,
    encodingProfileId: profile.id,
    outputPath,
  });
  return { archive, job, mediaItem, selection };
}

describe("readDashboardSnapshot", () => {
  it("marks Archive Jobs unavailable when Archive Recovery inventory fails", () => {
    const access = dataAccessFixture.create();
    const snapshot = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listArchiveRecoveries() {
          throw new Error("Synthetic Archive Recovery inventory failure");
        },
      },
    }));

    expect(snapshot.archiveJobs).toEqual({ status: "error" });
  });

  it("uses one bounded workflow-evidence read as Catalog Review rows grow", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { access, databasePath } = dataAccessFixture.createWithDatabasePath();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-dashboard-batch",
      isEnabled: true,
      isPresent: true,
    });
    const archiveIds = Array.from({ length: 3 }, (_, index) => {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, index)));
      const fingerprint = `synthetic-dashboard-batch-${index}`;
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        volumeLabel: `SYNTHETIC_BATCH_${index}`,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      access.catalog.updateDetectedDiscStatus(disc.id, "approved");
      return access.catalog.createOriginalDiscArchive({
        detectedDiscId: disc.id,
        discKind: "dvd",
        archiveFormat: "iso",
        archivePath: `/media/originals/synthetic-batch-${index}.iso`,
        fingerprint,
      }).id;
    });
    vi.useRealTimers();
    archiveIds.forEach((id, index) =>
      markArchiveWithDvdRecoveryEvidence(
        databasePath,
        id,
        `synthetic-dashboard-batch-${index}`,
      )
    );
    const show = access.catalog.createMediaItem({
      kind: "tv_show",
      title: "Synthetic batched series",
    });
    const season = access.catalog.createMediaItem({
      kind: "season",
      title: "Synthetic batched season",
      parentId: show.id,
      seasonNumber: 1,
    });
    archiveIds.forEach((originalDiscArchiveId, index) => {
      const episode = access.catalog.createMediaItem({
        kind: "episode",
        title: `Synthetic batched episode ${index + 1}`,
        parentId: season.id,
        episodeNumber: index + 1,
      });
      access.catalog.createDiscSelection({
        originalDiscArchiveId,
        mediaItemId: episode.id,
        sourceIdentity: { kind: "main_feature" },
      });
    });
    const evidenceHeaders = access.catalog.findDvdArchiveEvidenceHeaders(
      archiveIds,
    );
    const newestFirstArchiveIds = [...archiveIds].reverse();
    const workflowEvidenceInputs = newestFirstArchiveIds.map((id) => ({
      originalDiscArchiveId: id,
      evidenceHeader: evidenceHeaders.get(id) ?? null,
    }));
    const workflowEvidenceReads = vi.fn();
    const boundSelectionReads = vi.fn();
    const boundActiveWorkReads = vi.fn();
    const boundMediaItemReads = vi.fn();
    const batchedAccess: DataAccess = {
      ...access,
      readConsistentSnapshot(read) {
        return access.readConsistentSnapshot((snapshot) =>
          read({
            ...snapshot,
            catalog: {
              ...snapshot.catalog,
              readDvdCatalogReviewWorkflowEvidence(ids) {
                workflowEvidenceReads(ids);
                return snapshot.catalog
                  .readDvdCatalogReviewWorkflowEvidence(ids);
              },
              findDvdArchiveEvidenceHeader() {
                throw new Error("Dashboard workflow read fanned out by row");
              },
              readDvdTitleIdentityReviewSet() {
                throw new Error("Dashboard workflow read fanned out by row");
              },
              findArchiveRecovery() {
                throw new Error("Dashboard workflow read fanned out by row");
              },
              listDiscSelections(options) {
                if (options?.originalDiscArchiveIds !== undefined) {
                  boundSelectionReads(options);
                }
                return snapshot.catalog.listDiscSelections(options);
              },
              listMediaItems(options) {
                if ((options?.ids?.length ?? 0) > 0) {
                  boundMediaItemReads(options);
                }
                return snapshot.catalog.listMediaItems(options);
              },
            },
            encodeJobs: {
              ...snapshot.encodeJobs,
              listActiveForOriginalDiscArchives(options) {
                boundActiveWorkReads(options);
                return snapshot.encodeJobs
                  .listActiveForOriginalDiscArchives(options);
              },
            },
          })
        );
      },
    };

    const dashboard = readDashboardSnapshot(batchedAccess, {
      activityLimit: 20,
    });

    expect(dashboard.catalogReview).toMatchObject({
      status: "loaded",
      items: newestFirstArchiveIds.map((id) => ({ id })),
    });
    expect(workflowEvidenceReads).toHaveBeenCalledOnce();
    expect(workflowEvidenceReads).toHaveBeenCalledWith(
      workflowEvidenceInputs,
    );
    expect(boundSelectionReads).toHaveBeenCalledOnce();
    expect(boundSelectionReads).toHaveBeenCalledWith({
      originalDiscArchiveIds: newestFirstArchiveIds,
      limit: archiveIds.length * MAX_DVD_TITLES,
    });
    expect(boundActiveWorkReads).toHaveBeenCalledOnce();
    expect(boundActiveWorkReads).toHaveBeenCalledWith({
      originalDiscArchiveIds: newestFirstArchiveIds,
      limit: MAX_DVD_TITLES * 8,
    });
    expect(boundMediaItemReads).toHaveBeenCalledTimes(3);

    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    access.readConsistentSnapshot((snapshot) =>
      snapshot.catalog.readDvdCatalogReviewWorkflowEvidence([
        workflowEvidenceInputs[0]!,
      ])
    );
    const singleArchiveQueryCount = prepare.mock.calls.length;
    prepare.mockClear();
    access.readConsistentSnapshot((snapshot) =>
      snapshot.catalog.readDvdCatalogReviewWorkflowEvidence(
        workflowEvidenceInputs,
      )
    );
    const multipleArchiveQueryCount = prepare.mock.calls.length;
    prepare.mockRestore();

    expect(singleArchiveQueryCount).toBeGreaterThan(0);
    expect(multipleArchiveQueryCount).toBe(singleArchiveQueryCount);

    const dashboardPrepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    readDashboardSnapshot(access, { activityLimit: 1 });
    const singleRowDashboardQueryCount = dashboardPrepare.mock.calls.length;
    dashboardPrepare.mockClear();
    readDashboardSnapshot(access, { activityLimit: 20 });
    const multipleRowDashboardQueryCount = dashboardPrepare.mock.calls.length;
    dashboardPrepare.mockRestore();

    expect(singleRowDashboardQueryCount).toBeGreaterThan(0);
    expect(multipleRowDashboardQueryCount - singleRowDashboardQueryCount)
      .toBeLessThan(8);
  });

  it("revises Catalog Review evidence for ordinary active work and bound Media Items", () => {
    const access = dataAccessFixture.create();
    const { archive, job, mediaItem } = seedEncodeJob(access);
    const revision = () => {
      const snapshot = readDashboardSnapshot(access, {
        catalogReviewView: "reviewed",
      });
      if (snapshot.catalogReview.status !== "loaded") {
        throw new Error("Expected loaded Catalog Review activity");
      }
      return snapshot.catalogReview.items.find((item) => item.id === archive.id)
        ?.activityRevision;
    };

    const queuedRevision = revision();
    const claim = access.encodeJobs.claimNext("synthetic-dashboard-worker");
    expect(claim?.id).toBe(job.id);
    const runningRevision = revision();
    expect(runningRevision).not.toBe(queuedRevision);

    access.catalog.updateMediaItem(mediaItem.id, {
      title: "Renamed enriched title",
    });
    expect(revision()).not.toBe(runningRevision);
  });

  it("maps every structured Encode failure reason without exposing diagnostics", async ({ onTestFinished }) => {
    const fixture = createOperatorWorkflowFixture();
    onTestFinished(() => fixture.dispose());
    const { access, selection, profile } = await seedReviewedMovieEncoding(fixture);
    onTestFinished(() => access.close());
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(fixture.mediaLibraryPath, "synthetic-failure-details.mkv") });
    const reports = [
      {
        reasonCode: "input_unavailable",
        phase: "preparation",
        evidence: { kind: "none" },
      },
      {
        reasonCode: "invalid_configuration",
        phase: "preparation",
        evidence: { kind: "none" },
      },
      {
        reasonCode: "output_conflict",
        phase: "preparation",
        evidence: { kind: "none" },
      },
      {
        reasonCode: "unsafe_output_state",
        phase: "preparation",
        evidence: { kind: "none" },
      },
      {
        reasonCode: "output_validation_failed",
        phase: "validation",
        evidence: {
          kind: "duration",
          expectedSeconds: 8_078,
          observedSeconds: 97.205,
        },
      },
      {
        reasonCode: "output_validation_failed",
        phase: "validation",
        evidence: { kind: "validation_check", check: "video_decode" },
      },
      {
        reasonCode: "unknown_failure",
        phase: "publication",
        evidence: { kind: "none" },
      },
    ] as const;
    for (const [index, report] of reports.entries()) {
      const claim = access.encodeJobs.claimNext(`dashboard-report-${index}`);
      if (!claim) throw new Error("Expected Encode Job claim");
      access.encodeJobs.failWithReport(claim, {
        schemaVersion: 1,
        retryability: "after_action",
        diagnostic:
          "/private/source.iso /media/output.mkv --preset SECRET ENV=value claim-token",
        ...report,
      });
      if (index < reports.length - 1) {
        access.encodeJobs.requeue(job.id);
      }
    }

    const snapshot = readDashboardSnapshot(access);
    const encodeJobs = snapshot.encodeJobs.status === "loaded"
      ? snapshot.encodeJobs.items
      : [];
    const investigations = encodeJobs[0]!.investigations!;
    const byReason = new Map(
      investigations.map((investigation) => [
        `${investigation.reasonCode}:${investigation.technicalEvidence[0]?.label ?? "none"}`,
        investigation,
      ]),
    );

    expect(byReason.get("encode.input_unavailable:none")).toMatchObject({
      failedPhase: "Preparation",
      retryability: "after_action",
      explanation:
        "The Encode Worker could not read the selected Original Disc Archive or its catalog input.",
      suggestedAction:
        "Verify the Original Disc Archive and Catalog Review, then retry the Encode Job.",
    });
    expect(byReason.get("encode.invalid_configuration:none")).toMatchObject({
      retryability: "after_action",
      explanation:
        "The Encoding Profile is missing or has settings the Encode Worker cannot use.",
      suggestedAction:
        "Correct or reactivate the Encoding Profile, then retry the Encode Job.",
    });
    expect(byReason.get("encode.output_conflict:none")).toMatchObject({
      retryability: "after_action",
      explanation:
        "The requested output is already owned or changed while the Encode Job was running.",
      suggestedAction:
        "Resolve the competing output or choose a different output path, then retry the Encode Job.",
    });
    expect(byReason.get("encode.unsafe_output_state:none")).toMatchObject({
      retryability: "after_action",
      explanation:
        "The output path or file state did not pass the worker's safety checks.",
      suggestedAction:
        "Check output permissions and free space, and remove symlinks or ambiguous files from the output location before retrying the Encode Job.",
    });
    expect(
      byReason.get("encode.output_validation_failed:Expected duration"),
    ).toMatchObject({
      failedPhase: "Validation",
      retryability: "after_action",
      explanation:
        "The encoded file is materially shorter than the selected DVD title.",
      suggestedAction:
        "Verify the selected DVD title and source metadata, then retry the Encode Job.",
      technicalEvidence: [
        { label: "Expected duration", value: "8078 seconds" },
        { label: "Observed duration", value: "97.205 seconds" },
      ],
    });
    expect(
      byReason.get("encode.output_validation_failed:Validation check"),
    ).toMatchObject({
      explanation: "The encoded file failed the bounded video decode check.",
      suggestedAction:
        "Retry the Encode Job. If the bounded video decode fails again, copy this report when asking for support.",
      technicalEvidence: [
        { label: "Validation check", value: "Bounded video decode" },
      ],
    });
    expect(byReason.get("encode.unknown_failure:none")).toMatchObject({
      failedPhase: "Publication",
      retryability: "after_action",
      explanation: "The Encode Worker could not classify this failure.",
      suggestedAction:
        "Review the output location for an obvious conflict, then retry once. Copy this report if the failure repeats.",
    });
    expect(JSON.stringify(snapshot)).not.toMatch(
      /private|output\.mkv|--preset|ENV=value|claim-token/,
    );
  });

  it("keeps an unclassified primary failure beside its cleanup report", () => {
    const access = dataAccessFixture.create();
    const { job } = seedEncodeJob(access);
    const claim = access.encodeJobs.claimNext("dashboard-cleanup-worker");
    if (!claim) {
      throw new Error("Expected dashboard cleanup Encode Job claim");
    }
    access.encodeJobs.failWithReports(
      claim,
      "Output validation could not read the encoded file",
      [{
        schemaVersion: 1,
        reasonCode: "cleanup_failed",
        phase: "cleanup",
        retryability: "after_action",
        diagnostic: "/private/output.mkv could not be quarantined",
        evidence: { kind: "cleanup", operation: "partial_output" },
      }],
    );

    const snapshot = readDashboardSnapshot(access);
    const failedJob = snapshot.encodeJobs.status === "loaded"
      ? snapshot.encodeJobs.items.find(({ id }) => id === job.id)
      : undefined;

    expect(failedJob?.investigations).toEqual([
      expect.objectContaining({
        reasonCode: "encode.cleanup_failed",
        failedPhase: "Cleanup",
      }),
      expect.objectContaining({
        reasonCode: "encode_failure.legacy",
        explanation:
          "The worker reported an unclassified failure. Check the worker logs for the full diagnostic.",
      }),
    ]);
    expect(JSON.stringify(failedJob)).not.toContain("/private/output.mkv");
  });

  it("keeps an older unclassified failure behind a later cleanup recovery report", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T18:00:00.000Z"));
    const access = dataAccessFixture.create();
    const { job } = seedEncodeJob(access);
    const claim = access.encodeJobs.claimNext("dashboard-recovery-worker");
    if (!claim) {
      throw new Error("Expected dashboard recovery Encode Job claim");
    }
    const cleanup = access.encodeJobs.registerPartialCleanup(claim);
    access.encodeJobs.fail(
      claim,
      "The worker reported an unclassified primary failure",
    );

    vi.advanceTimersByTime(1_000);
    access.encodeJobs.recordCleanupFailureReport(cleanup, {
      schemaVersion: 1,
      reasonCode: "publication_recovery_failed",
      phase: "recovery",
      retryability: "after_action",
      diagnostic: "/private/output.mkv could not be reconciled",
      evidence: { kind: "recovery", operation: "cleanup_recovery" },
    });

    const snapshot = readDashboardSnapshot(access);
    const failedJob = snapshot.encodeJobs.status === "loaded"
      ? snapshot.encodeJobs.items.find(({ id }) => id === job.id)
      : undefined;

    expect(failedJob).toMatchObject({
      requeueable: false,
      requeueReason: "Encode Job has pending output cleanup.",
    });
    expect(failedJob?.investigations).toEqual([
      expect.objectContaining({
        reasonCode: "encode.publication_recovery_failed",
        failedPhase: "Recovery",
        occurredAt: "2026-09-01T18:00:01.000Z",
      }),
      expect.objectContaining({
        reasonCode: "encode_failure.legacy",
        occurredAt: "2026-09-01T18:00:00.000Z",
      }),
    ]);
    expect(JSON.stringify(failedJob)).not.toContain("/private/output.mkv");
  });

  it("describes a same-attempt cleanup report on a completed job", () => {
    const access = dataAccessFixture.create();
    const { job } = seedEncodeJob(access);
    const claim = access.encodeJobs.claimNext("completed-cleanup-worker");
    if (!claim) {
      throw new Error("Expected completed cleanup Encode Job claim");
    }
    const cleanup = access.encodeJobs.registerPartialCleanup(claim);
    access.encodeJobs.complete(claim);
    access.encodeJobs.recordCleanupFailureReport(cleanup, {
      schemaVersion: 1,
      reasonCode: "cleanup_failed",
      phase: "cleanup",
      retryability: "after_action",
      diagnostic: "partial cleanup failed after completion",
      evidence: { kind: "cleanup", operation: "partial_output" },
    });

    const snapshot = readDashboardSnapshot(access);
    const completedJob = snapshot.encodeJobs.status === "loaded"
      ? snapshot.encodeJobs.items.find(({ id }) => id === job.id)
      : undefined;

    expect(completedJob?.investigations).toEqual([
      expect.objectContaining({
        reasonCode: "encode.cleanup_failed",
        retryability: "not_appropriate",
        retryabilityDetail:
          "This Encode Job is completed, so this report does not offer a retry.",
        suggestedAction:
          "Keep the Encode Worker running and leave output files in place while cleanup or publication recovery finishes. No operator retry is needed while recovery is pending.",
      }),
    ]);
  });

  it("keeps a terminal Encode Job outcome beside its Disc Selection correction", () => {
    const access = dataAccessFixture.create();
    const { archive, job, selection } = seedEncodeJob(access);
    const claim = access.encodeJobs.claimNext("dashboard-correction-worker");
    if (!claim) {
      throw new Error("Expected dashboard correction Encode Job claim");
    }
    access.encodeJobs.complete(claim);
    const correctedItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Corrected dashboard title",
    });
    const catalogRevision = access.catalog.listOriginalDiscArchives({
      ids: [archive.id],
    })[0]!.updatedAt;
    const correction = access.catalog.correctDiscSelection(selection.id, {
      originalDiscArchiveId: archive.id,
      catalogRevision,
      mediaItemId: correctedItem.id,
      sourceIdentity: { kind: "main_feature" },
      reason: "The dashboard mapping was wrong.",
    });

    expect(readDashboardSnapshot(access).encodeJobs).toEqual({
      status: "loaded",
      items: [expect.objectContaining({
        id: job.id,
        mediaTitle: "Enriched title",
        status: "completed",
        discSelectionCorrection: {
          replacementDiscSelectionId: correction.discSelection.id,
          correctedMediaTitle: "Corrected dashboard title",
          reason: "The dashboard mapping was wrong.",
        },
      })],
    });
  });

  it("loads a displayed replacement's predecessor outside the history window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
    const access = dataAccessFixture.create();
    const { archive, job: predecessor, selection } = seedEncodeJob(
      access,
      join(realpathSync(tmpdir()), "dashboard-retained-output.mkv"),
    );
    const predecessorClaim = access.encodeJobs.claimNext("old-predecessor");
    if (!predecessorClaim) throw new Error("Expected old predecessor claim");
    access.encodeJobs.complete(predecessorClaim);
    const newerProfile = access.encodingProfiles.create({
      key: "newer-history-profile",
      displayName: "Newer history profile",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: newerProfile.id,
      outputPath: "/media/movies/newer-history.mkv",
    });
    const newerClaim = access.encodeJobs.claimNext("newer-history");
    if (!newerClaim) throw new Error("Expected newer history claim");
    access.encodeJobs.complete(newerClaim);
    const correctedItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "Linked outside history",
    });
    const correction = access.catalog.correctDiscSelection(selection.id, {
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
        encodingProfileId: newerProfile.id,
        outputPath: predecessor.outputPath,
      }],
    ).replacementEncodeJobs[0]!;
    const predecessorSnapshotBeforeClaim = readDashboardSnapshot(access, {
      activityLimit: 20,
    }).encodeJobs;
    const predecessorBeforeClaim = predecessorSnapshotBeforeClaim.status === "loaded"
      ? predecessorSnapshotBeforeClaim.items.find(({ id }) => id === predecessor.id)
      : undefined;
    vi.advanceTimersByTime(1_000);
    const successorClaim = access.encodeJobs.claimNext("retained-successor");
    if (!successorClaim) throw new Error("Expected retained successor claim");
    const predecessorSnapshotAfterClaim = readDashboardSnapshot(access, {
      activityLimit: 20,
    }).encodeJobs;
    const predecessorAfterClaim = predecessorSnapshotAfterClaim.status === "loaded"
      ? predecessorSnapshotAfterClaim.items.find(({ id }) => id === predecessor.id)
      : undefined;
    expect(predecessorAfterClaim?.activityRevision).toBe(
      predecessorBeforeClaim?.activityRevision,
    );
    expect(predecessorAfterClaim?.encodeOutputInspectionRevisions?.published)
      .not.toBe(
        predecessorBeforeClaim?.encodeOutputInspectionRevisions?.published,
      );
    expect(predecessorAfterClaim?.encodeOutputInspectionRevisions?.retained)
      .toBe(
        predecessorBeforeClaim?.encodeOutputInspectionRevisions?.retained,
      );
    const retainedIdentity =
      "retained-dashboard-identity" as EncodeOutputFilesystemIdentity;
    const retainedOutputPath =
      `${successorClaim.outputPath}.failed.${successorClaim.claimToken}`;
    access.encodeJobs.recordReplacementOutputIdentity(
      successorClaim,
      retainedIdentity,
    );
    const publication = access.encodeJobs.registerPartialCleanup(
      successorClaim,
      { publicationPending: true },
    );
    const fencedPublication = access.encodeJobs.beginPublicationMutation(
      successorClaim,
      publication,
      retainedOutputPath,
    );
    access.encodeJobs.completePublishedClaim(
      successorClaim,
      fencedPublication,
      () => true,
      {
        retainedOutputPath,
        retainedOutputIdentity: retainedIdentity,
      },
    );
    const retainedOutput = access.encodeJobs.listRetainedOutputs([
      successor.id,
    ])[0]!;

    const snapshot = readDashboardSnapshot(access, { activityLimit: 1 });
    expect(snapshot.encodeJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([expect.objectContaining({
        id: successor.id,
        mediaTitle: correctedItem.title,
        encodeOutputArtifacts: [
          expect.objectContaining({ state: "published" }),
        ],
        correctedReplacement: {
          predecessorId: predecessor.id,
          predecessorStatus: "completed",
          predecessorReady: true,
          priorOutput: {
            state: "retained",
            cleanupEligible: true,
          },
        },
      })]),
    });
    expect(readDashboardSnapshot(access, { activityLimit: 20 }).encodeJobs)
      .toEqual({
        status: "loaded",
        items: expect.arrayContaining([expect.objectContaining({
          id: predecessor.id,
          encodeOutputArtifacts: [{
            identity: retainedEncodeOutputArtifactIdentity(retainedOutput.id),
            state: "retained",
          }],
        })]),
      });
    expect(JSON.stringify(snapshot)).not.toContain("retained-prior-final.mkv");
    expect(correction.discSelection.id).toBe(successor.discSelectionId);
  });

  it("serializes explicit verification results without exposing paths", async () => {
    const access = dataAccessFixture.create();
    const { job } = seedEncodeJob(access);
    const drive = access.catalog.listOpticalDrives()[0]!;
    const reviewDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "verification-review-disc",
      volumeLabel: "VERIFY_REVIEW_DISC",
    });
    access.catalog.updateDetectedDiscStatus(reviewDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(reviewDisc.id, "approved");
    const reviewArchive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: reviewDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/verification-review.iso",
      fingerprint: reviewDisc.fingerprint,
    });

    await executeFilesystemVerificationForTest(access, {
      target: "encode_job_output", targetId: job.id,
    });
    await executeFilesystemVerificationForTest(access, {
      target: "original_disc_archive", targetId: reviewArchive.id,
    });
    const dashboard = readDashboardSnapshot(access, { activityLimit: 20 });

    expect(dashboard.encodeJobs).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          id: job.id,
          verificationStatus: "missing",
          verificationMessage: "File is missing at the recorded path.",
          verifiedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      ],
    });
    expect(dashboard.catalogReview).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          id: reviewArchive.id,
          verificationStatus: "missing",
          verificationMessage: "File is missing at the recorded path.",
          verifiedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      ],
    });
    expect(JSON.stringify(dashboard)).not.toContain("/media/");
  });

  it("keeps a partially mapped archive visible until catalog review completes", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "partial-review-disc",
      volumeLabel: "PARTIAL_REVIEW",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Partial Review.iso",
      fingerprint: "partial-review-disc",
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Partial Review",
    });
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });

    expect(readDashboardSnapshot(access, { activityLimit: 20 }).catalogReview)
      .toEqual({
        status: "loaded",
        items: [expect.objectContaining({ id: archive.id })],
      });

    completeCatalogReview(access, archive.id);
    expect(readDashboardSnapshot(access, { activityLimit: 20 }).catalogReview)
      .toEqual({ status: "loaded", items: [] });
  });

  it("shows imported legacy catalog review and Encode Job state", () => {
    const libraryRoot = mkdtempSync(join(tmpdir(), "rip-dvd-dashboard-import-"));
    const originalsLibraryPath = join(libraryRoot, "originals");
    mkdirSync(originalsLibraryPath, { recursive: true });
    const databasePath = join(libraryRoot, "dashboard.sqlite");
    const access = createDataAccess({ databasePath });
    const importer = createLegacySidecarDataAccess({ databasePath });
    try {
      const queuedArchivePath = join(originalsLibraryPath, "Queued Movie.iso");
      const reviewArchivePath = join(originalsLibraryPath, "Review Movie.iso");
      writeFileSync(queuedArchivePath, "queued archive");
      writeFileSync(reviewArchivePath, "review archive");
      writeFileSync(
        join(originalsLibraryPath, "Queued Movie.rip-dvd.json"),
        JSON.stringify({
          schema_version: 2,
          source: queuedArchivePath,
          title: "Queued Movie",
          year: "2004",
          disc_fingerprint: "queued-movie-import",
          jobs: [
            {
              label: "Movie: Queued Movie",
              source: queuedArchivePath,
              output: join(libraryRoot, "movies", "Queued Movie.mkv"),
              preset: "Fast 480p30",
              selection: "main_feature",
              title_number: null,
            },
          ],
        }),
      );
      writeFileSync(
        join(originalsLibraryPath, "Review Movie.rip-dvd.json"),
        JSON.stringify({
          schema_version: 2,
          source: reviewArchivePath,
          title: "Review Movie",
          disc_fingerprint: "review-movie-import",
          jobs: [],
        }),
      );
      importer.legacySidecars.importLibrary({ originalsLibraryPath });

      const dashboard = readDashboardSnapshot(access);

      expect(dashboard.encodeJobs).toEqual({
        status: "loaded",
        items: [
          expect.objectContaining({
            activityRevision: expect.any(String),
            mediaTitle: "Queued Movie",
            mediaYear: 2004,
            encodingProfileName: "Fast 480p30 · Version 1",
            status: "queued",
          }),
        ],
      });
      expect(dashboard.catalogReview).toEqual({
        status: "loaded",
        items: [expect.objectContaining({ discLabel: "Review Movie" })],
      });
    } finally {
      importer.close();
      access.close();
      rmSync(libraryRoot, { force: true, recursive: true });
    }
  });

  it("returns the five operations sections from facade-backed SQLite state", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Upper drive",
      vendor: "Pioneer",
      product: "BDR-XD08",
      isEnabled: true,
      isPresent: true,
    });

    const waitingDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint:
        "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      volumeLabel: "WAITING_DISC",
      scanData: {
        schemaVersion: 2,
        contentId:
          "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        titles: [
          {
            number: 1,
            durationSeconds: 5_711,
            chapters: 12,
            audioStreams: [
              {
                id: 128,
                languageCode: "en",
                language: "English",
                format: "ac3",
                channels: 6,
              },
              {
                id: 137,
                languageCode: "fr",
                language: "Francais",
                format: "dts",
                channels: 2,
              },
            ],
            subtitles: [
              {
                id: 32,
                languageCode: "en",
                language: "English",
                content: "Normal",
              },
            ],
          },
        ],
      },
    });
    access.catalog.updateDetectedDiscStatus(waitingDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(waitingDisc.id, "approved");
    access.archiveRequests.create({ detectedDiscId: waitingDisc.id, priority: 10 });

    const reviewDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "review-disc",
      volumeLabel: "REVIEW_DISC",
    });
    access.catalog.updateDetectedDiscStatus(reviewDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(reviewDisc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      detectedDiscId: reviewDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Review Disc.iso",
      fingerprint: "review-disc",
      sizeBytes: 4_700_000_000,
    });

    const catalogedDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "cataloged-disc",
      volumeLabel: "CATALOGED_DISC",
    });
    access.catalog.updateDetectedDiscStatus(catalogedDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(catalogedDisc.id, "approved");
    const catalogedArchive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: catalogedDisc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/Cataloged Disc.iso",
      fingerprint: "cataloged-disc",
    });
    const mediaItem = access.catalog.createMediaItem({
      kind: "movie",
      title: "The Example",
      year: 2001,
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: catalogedArchive.id,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "main_feature" },
      label: "Main feature",
    });
    completeCatalogReview(access, catalogedArchive.id);
    const profile = access.encodingProfiles.create({
      key: "dvd-library",
      displayName: "DVD library",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const encodeJob = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: "/media/movies/The Example (2001).mkv",
      priority: 5,
    });
    const encodeClaim = access.encodeJobs.claimNext("encode-worker-test");
    expect(encodeClaim?.id).toBe(encodeJob.id);
    access.encodeJobs.fail(
      encodeClaim!,
      "HandBrake failed while reading '/private/media/secret file.iso': output /media/movies/partial.mkv",
    );

    completeDiscInspection(access, waitingDisc, "dashboard-inspection");
    const dashboard = readDashboardSnapshot(access);

    expect(dashboard.opticalDrives).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          displayName: "Upper drive",
          state: "ready",
        }),
      ],
    });
    expect(dashboard.detectedDiscs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          volumeLabel: "WAITING_DISC",
          status: "approved",
          opticalDriveName: "Upper drive",
          fingerprint:
            "sha256:1111111111111111111111111111111111111111111111111111111111111111",
          titles: [
            {
              number: 1,
              durationSeconds: 5_711,
              chapters: 12,
              audioStreams: [
                {
                  id: 128,
                  languageCode: "en",
                  language: "English",
                  format: "ac3",
                  channels: 6,
                },
                {
                  id: 137,
                  languageCode: "fr",
                  language: "Francais",
                  format: "dts",
                  channels: 2,
                },
              ],
              subtitles: [
                {
                  id: 32,
                  languageCode: "en",
                  language: "English",
                  content: "Normal",
                },
              ],
            },
          ],
        }),
      ]),
    });
    expect(dashboard.archiveJobs).toEqual({ status: "loaded", items: [] });
    expect(dashboard.detectedDiscs.status === "loaded" &&
      dashboard.detectedDiscs.items.find((disc) => disc.volumeLabel === "WAITING_DISC")
        ?.archiveRequest).toMatchObject({ status: "pending", attemptCount: 0 });
    expect(dashboard.encodeJobs).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          mediaTitle: "The Example",
          mediaYear: 2001,
          encodingProfileName: "DVD library · Version 1",
          status: "failed",
          failureDetail: "The worker could not read its input.",
        }),
      ],
    });
    expect(dashboard.catalogReview).toEqual({
      status: "loaded",
      items: [expect.objectContaining({ discLabel: "REVIEW_DISC" })],
    });
    expect(dashboard.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(JSON.stringify(dashboard)).not.toContain("/dev/sr0");
    expect(JSON.stringify(dashboard)).not.toContain("/media/");
    expect(JSON.stringify(dashboard)).not.toContain("secret.iso");
    expect(JSON.stringify(dashboard)).not.toContain("secret file.iso");
  });

  it("returns explicit empty collections when the database has no operations", () => {
    const dashboard = readDashboardSnapshot(dataAccessFixture.create());

    expect(dashboard).toEqual({
      generatedAt: expect.any(String),
      opticalDrives: { status: "loaded", items: [] },
      detectedDiscs: { status: "loaded", items: [] },
      archiveJobs: { status: "loaded", items: [] },
      workerIncidents: { status: "loaded", items: [] },
      encodeJobs: { status: "loaded", items: [] },
      catalogReview: { status: "loaded", items: [] },
    });
  });

  it("only lists discs and Archive Jobs for media still in a drive", () => {
    const access = dataAccessFixture.create();
    const activeDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Active drive",
      isEnabled: true,
      isPresent: true,
    });
    const removedDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1",
      displayName: "Empty drive",
      isEnabled: true,
      isPresent: true,
    });
    const activeDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: activeDrive.id,
      discKind: "dvd",
      fingerprint: "active-dashboard-disc",
      volumeLabel: "ACTIVE_DISC",
    });
    const removedDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: removedDrive.id,
      discKind: "dvd",
      fingerprint: "removed-dashboard-disc",
      volumeLabel: "REMOVED_DISC",
    });
    for (const disc of [activeDisc, removedDisc]) {
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    }
    const activeJob = startArchiveJob(access, activeDisc, "active-worker");
    access.archiveJobs.updateProgress(activeJob, {
      phase: "copying",
      progressBytes: 500,
      progressPercent: 50,
      etaSeconds: 125,
    });
    const removedJob = startArchiveJob(access, removedDisc, "removed-worker");
    access.archiveJobs.fail(removedJob, "removed read failed");

    access.discInspections.clearCurrent({
      opticalDriveId: removedDrive.id,
      reasonCode: "no_medium",
    });

    const dashboard = readDashboardSnapshot(access);

    expect(dashboard.detectedDiscs).toEqual({
      status: "loaded",
      items: [expect.objectContaining({ id: activeDisc.id })],
    });
    expect(dashboard.archiveJobs).toEqual({
      status: "loaded",
      items: [expect.objectContaining({
        id: activeJob.id,
        progressEtaSeconds: 125,
      })],
    });
  });

  it("filters removed-disc Archive Jobs before applying the history bound", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T18:00:00.000Z"));
    const access = dataAccessFixture.create();
    const activeDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/active",
      isEnabled: true,
      isPresent: true,
    });
    const activeDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: activeDrive.id,
      discKind: "dvd",
      fingerprint: "older-active-disc",
    });
    access.catalog.updateDetectedDiscStatus(activeDisc.id, "scanned");
    const activeJob = startArchiveJob(access, activeDisc, "active-worker");
    access.archiveJobs.fail(activeJob, "older active failure");

    vi.setSystemTime(new Date("2026-08-20T18:01:00.000Z"));
    const removedDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/removed",
      isEnabled: true,
      isPresent: true,
    });
    const removedDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: removedDrive.id,
      discKind: "dvd",
      fingerprint: "newer-removed-disc",
    });
    access.catalog.updateDetectedDiscStatus(removedDisc.id, "scanned");
    const removedJob = startArchiveJob(access, removedDisc, "removed-worker");
    access.archiveJobs.fail(removedJob, "newer removed failure");
    access.discInspections.clearCurrent({
      opticalDriveId: removedDrive.id,
      reasonCode: "no_medium",
    });

    expect(readDashboardSnapshot(access, { activityLimit: 1 }).archiveJobs)
      .toEqual({
        status: "loaded",
        items: [expect.objectContaining({ id: activeJob.id })],
      });
  });

  it("shows rescue attempts from multiple Optical Drives without device paths", () => {
    const access = dataAccessFixture.create();
    const fingerprint = `dvdmeta-sha256:${"a".repeat(64)}`;
    const scanData = {
      schemaVersion: 2 as const,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const firstDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/private-first-drive",
      displayName: "First rescue drive",
      isEnabled: true,
      isPresent: true,
    });
    const secondDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/private-second-drive",
      displayName: "Second rescue drive",
      isEnabled: true,
      isPresent: true,
    });
    const registerDisc = (
      opticalDriveId: typeof firstDrive.id,
      volumeLabel: string,
    ) => {
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId,
        discKind: "dvd",
        fingerprint,
        scanData,
        volumeLabel,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      return disc;
    };
    const firstDisc = registerDisc(firstDrive.id, "RESCUE_ATTEMPT_ONE");
    const firstInspection = completeDiscInspection(
      access,
      firstDisc,
      "first-generation",
      4 * 2_048,
    );
    const request = access.archiveRequests.create({
      detectedDiscId: firstDisc.id,
    });
    const firstAttempt = access.archiveJobs.startForInspection(
      firstInspection.id,
      "first-worker",
    )!;
    access.archiveJobs.fail(firstAttempt, "first drive could not read sector");
    access.archiveRequests.retry(request.id);
    access.discInspections.clearCurrent({
      opticalDriveId: firstDrive.id,
      reasonCode: "drive_unavailable",
    });
    const secondDisc = registerDisc(secondDrive.id, "RESCUE_ATTEMPT_TWO");
    const secondInspection = completeDiscInspection(
      access,
      secondDisc,
      "second-generation",
      4 * 2_048,
    );
    const secondAttempt = access.archiveJobs.startForInspection(
      secondInspection.id,
      "second-worker",
    )!;

    const snapshot = readDashboardSnapshot(access, { activityLimit: 20 });

    expect(snapshot.archiveJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: firstAttempt.id,
          archiveRequestId: request.id,
          attemptOrdinal: 1,
          opticalDriveName: "First rescue drive",
        }),
        expect.objectContaining({
          id: secondAttempt.id,
          archiveRequestId: request.id,
          attemptOrdinal: 2,
          opticalDriveName: "Second rescue drive",
        }),
      ]),
    });
    expect(JSON.stringify(snapshot)).not.toContain("/dev/private");
  });

  it("caps current Detected Discs in activity snapshots", () => {
    const access = dataAccessFixture.create();
    for (let index = 0; index <= DASHBOARD_ACTIVE_DISC_LIMIT; index += 1) {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/activity-${index}`,
        isEnabled: true,
        isPresent: true,
      });
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `activity-disc-${index}`,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      completeDiscInspection(access, disc, `activity-generation-${index}`);
    }

    const snapshot = readDashboardSnapshot(access, { activityLimit: 20 });

    expect(snapshot.detectedDiscs.status).toBe("loaded");
    expect(
      snapshot.detectedDiscs.status === "loaded"
        ? snapshot.detectedDiscs.items
        : [],
    ).toHaveLength(DASHBOARD_ACTIVE_DISC_LIMIT);
  });

  it("collapses completed inspection detail only after its Archive Request is fulfilled", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Archive drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "completed-inspection-disc",
      volumeLabel: "COMPLETED_INSPECTION",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const inspection = completeDiscInspection(
      access,
      disc,
      "completed-inspection-generation",
    );
    access.archiveRequests.create({ detectedDiscId: disc.id });

    const beforeArchive = readDashboardSnapshot(access);
    expect(beforeArchive.opticalDrives).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          currentInspection: expect.objectContaining({
            id: inspection.id,
            status: "completed",
            archiveWorkFulfilled: false,
          }),
        }),
      ],
    });

    const job = access.archiveJobs.startForInspection(inspection.id, "worker-1")!;
    access.archiveJobs.publish(job, {
      archivePath: "/media/originals/completed-inspection.iso",
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "test-clean-v1",
      ),
      sizeBytes: 2_048,
    });

    const afterArchive = readDashboardSnapshot(access);
    expect(afterArchive.opticalDrives).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          currentInspection: expect.objectContaining({
            id: inspection.id,
            archiveWorkFulfilled: true,
          }),
        }),
      ],
    });
    expect(afterArchive.catalogReview).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          boundaryEvidence: {
            policyVersion: "dvd-archive-boundary-v2",
            reportedSizeBytes: 2_048,
            publishedSizeBytes: 2_048,
            excludedSectorCount: 0,
            endpointProof: {
              proofVersion: "dvd-normal-endpoint-proof-v1",
              confirmationCount: 2,
              firstExcludedLba: 1,
              outOfRangeEvidence: {
                classifierVersion: "scsi-read-classifier-v2",
                scsiStatus: 2,
                hostStatus: 0,
                driverStatus: 8,
                senseResponseCode: 0x72,
                senseKey: 0x05,
                asc: 0x21,
                ascq: 0,
              },
            },
          },
        }),
      ],
    });
  });

  it("projects a corrected capacity separately from Archive Integrity", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/corrected-dashboard-boundary",
      displayName: "Corrected boundary drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "corrected-dashboard-boundary",
      volumeLabel: "CORRECTED_DASHBOARD_BOUNDARY",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const reportedSizeBytes = 8 * 2_048;
    const publishedSizeBytes = 6 * 2_048;
    const claim = startArchiveJob(
      access,
      disc,
      "corrected-dashboard-worker",
      reportedSizeBytes,
    );
    access.archiveJobs.publish(claim, {
      archivePath: "/media/originals/corrected-dashboard-boundary.iso",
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
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        "test-clean-v1",
      ),
      sizeBytes: publishedSizeBytes,
    });

    expect(readDashboardSnapshot(access).catalogReview).toEqual({
      status: "loaded",
      items: [
        expect.objectContaining({
          boundaryEvidence: expect.objectContaining({
            reportedSizeBytes,
            publishedSizeBytes,
            excludedSectorCount: 2,
            firstExcludedLba: 6,
            maximumReferencedLba: 5,
          }),
          integrity: "clean_read",
          badSectorCount: 0,
          badAreaCount: 0,
        }),
      ],
    });
  });

  it("keeps each displayed request linked to its latest attempt across activity bounds", () => {
    const access = dataAccessFixture.create();
    const seedFailure = (fingerprint: string, message: string) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/${fingerprint.toLowerCase()}`,
        displayName: `${fingerprint} drive`,
        isEnabled: true,
        isPresent: true,
      });
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint,
        volumeLabel: fingerprint,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      const inspection = completeDiscInspection(
        access,
        disc,
        `${fingerprint}-generation`,
      );
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const job = access.archiveJobs.startForInspection(
        inspection.id,
        `${fingerprint}-worker`,
      )!;
      access.archiveJobs.fail(job, message);
      return { disc, request };
    };
    const older = seedFailure("OLDER_FAILURE", "older attempt failed");
    seedFailure("NEWER_FAILURE", "newer attempt failed");

    const snapshot = readDashboardSnapshot(access, { activityLimit: 1 });
    expect(snapshot.detectedDiscs.status).toBe("loaded");
    const olderDisc = snapshot.detectedDiscs.status === "loaded"
      ? snapshot.detectedDiscs.items.find((disc) => disc.id === older.disc.id)
      : undefined;
    expect(olderDisc?.archiveRequest).toMatchObject({
      id: older.request.id,
      attemptCount: 1,
      latestFailureDetail: expect.any(String),
      status: "needs_attention",
    });
  });

  it("keeps a failed duplicate Archive Job visible but projects it as non-retryable", () => {
    const access = dataAccessFixture.create();
    const fixture = seedFailedArchiveJobAndQueuedDuplicate(
      access,
      "dashboard-superseded-archive-job",
    );

    expect(readDashboardSnapshot(access).archiveJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: fixture.failedJob.id,
          status: "failed",
          investigation: expect.objectContaining({
            explanation: "The worker could not read its input.",
            reasonCode: "archive_failure.unclassified",
            retryability: "after_action",
          }),
        }),
      ]),
    });
    const publishedJob = fixture.publishDuplicate();

    expect(access.archiveJobs.list(["failed"])).toEqual([
      expect.objectContaining({
        id: fixture.failedJob.id,
        detectedDiscId: fixture.failedDisc.id,
        errorMessage: "disc read failed",
      }),
    ]);
    expect(readDashboardSnapshot(access).archiveJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: fixture.failedJob.id,
          discLabel: "FAILED_DUPLICATE",
          status: "failed",
          investigation: expect.objectContaining({
            explanation: "The worker could not read its input.",
            retryability: "not_appropriate",
          }),
        }),
        expect.objectContaining({
          id: publishedJob.id,
          status: "completed",
        }),
      ]),
    });
  });

  it("projects structured and historical Archive Job read diagnostics without paths", () => {
    const { access, databasePath } = dataAccessFixture.createWithDatabasePath();
    const createFailure = (name: string) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/${name}`,
        displayName: `${name} drive`,
        isEnabled: true,
        isPresent: true,
      });
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id,
        discKind: "dvd",
        fingerprint: `${name}-fingerprint`,
        volumeLabel: name,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      return { disc, job: startArchiveJob(access, disc, `${name}-worker`) };
    };
    const structured = createFailure("STRUCTURED_READ");
    access.archiveJobs.failWithReadFailure(structured.job, {
      stage: "initial_copy",
      category: "unknown",
      classifierVersion: "scsi-read-classifier-v1",
      failingLba: 1_024,
      requestedBlockCount: 16,
      retryCount: 2,
      scsiStatus: 2,
      hostStatus: 0,
      driverStatus: 8,
      senseKey: 5,
      asc: 32,
      ascq: 0,
    });
    const boundary = createFailure("BOUNDARY_READ");
    access.archiveJobs.failWithReadFailure(boundary.job, {
      stage: "rescue_resume",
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
    });
    const historical = createFailure("HISTORICAL_READ");
    access.archiveJobs.fail(
      historical.job,
      "old read failure at /media/private.iso on /dev/secret-drive",
    );
    const sqlite = new DatabaseSync(databasePath);
    try {
      sqlite.prepare(
        "update archive_jobs set failure_detail_version = null where id = ?",
      ).run(historical.job.id);
    } finally {
      sqlite.close();
    }

    const snapshot = readDashboardSnapshot(access);
    expect(snapshot.archiveJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: structured.job.id,
          investigation: expect.objectContaining({
            incidentId: `archive-job-failure:${structured.job.id}`,
            subjectId: structured.job.id,
            attempt: 1,
            reasonCode: "archive_read.unknown",
            failedPhase: "Copying",
            retryability: "appropriate",
            explanation:
              "The Optical Drive returned an unclassified read failure.",
            technicalEvidence: expect.arrayContaining([
              { label: "Read stage", value: "Initial copy" },
              { label: "Failing LBA", value: "1024" },
              { label: "Requested block count", value: "16" },
              { label: "Retry ordinal", value: "2" },
              { label: "SCSI status", value: "2" },
              { label: "Host status", value: "0" },
              { label: "Driver status", value: "8" },
              { label: "Sense key", value: "5" },
              { label: "ASC", value: "32" },
              { label: "ASCQ", value: "0" },
              {
                label: "Classifier version",
                value: "scsi-read-classifier-v1",
              },
            ]),
          }),
        }),
        expect.objectContaining({
          id: boundary.job.id,
          investigation: expect.objectContaining({
            reasonCode: "archive_read.out_of_range",
            failedPhase: "Copying",
            retryability: "after_action",
            explanation:
              "The Optical Drive reported a capacity or readable-boundary mismatch.",
            technicalEvidence: expect.arrayContaining([
              { label: "Read stage", value: "Rescue resume" },
              { label: "Failing LBA", value: "2048" },
              { label: "Requested block count", value: "31" },
              { label: "ASC", value: "33" },
            ]),
          }),
        }),
        expect.objectContaining({
          id: historical.job.id,
          investigation: expect.objectContaining({
            reasonCode: "archive_failure.legacy",
            explanation:
              "The Archive Job failed with an unknown diagnostic because structured read evidence is unavailable.",
            technicalEvidence: [],
          }),
        }),
      ]),
    });
    expect(snapshot.detectedDiscs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: structured.disc.id,
          archiveRequest: expect.objectContaining({
            latestFailureDetail:
              "The Optical Drive returned an unclassified read failure. Retry the Archive Request; if it fails again, inspect the disc and drive.",
          }),
        }),
      ]),
    });
    expect(JSON.stringify(snapshot)).not.toContain("private.iso");
    expect(JSON.stringify(snapshot)).not.toContain("secret-drive");
  });

  it.each([
    {
      category: "not_ready",
      explanation: "The Optical Drive was not ready to read the disc.",
      suggestedAction:
        "Check that the expected disc is inserted and the Optical Drive is available, then retry the Archive Request.",
      retryability: "after_action",
      status: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 0x02,
        asc: 0x04,
        ascq: 0x01,
      },
    },
    {
      category: "unit_attention",
      explanation: "The Optical Drive reported a media-state change.",
      suggestedAction:
        "Confirm that the expected disc is still inserted, then retry the Archive Request.",
      retryability: "after_action",
      status: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 0x06,
        asc: 0x28,
        ascq: 0x00,
      },
    },
    {
      category: "hardware_error",
      explanation: "The Optical Drive reported a hardware fault.",
      suggestedAction:
        "Retry the Archive Request once. If another disc fails the same way, inspect or replace the Optical Drive.",
      retryability: "appropriate",
      status: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 4,
        asc: 68,
        ascq: 0,
      },
    },
    {
      category: "transport_error",
      explanation: "Communication with the Optical Drive failed.",
      suggestedAction:
        "Check the Optical Drive connection and host passthrough, then retry the Archive Request.",
      retryability: "after_action",
      status: {
        scsiStatus: 2,
        hostStatus: 7,
        driverStatus: 0,
        senseKey: 3,
        asc: 17,
        ascq: 0,
      },
    },
    {
      category: "protection_error",
      explanation: "DVD copy protection or region access failed.",
      suggestedAction:
        "Correct DVD CSS support or the Optical Drive region, then retry the Archive Request.",
      retryability: "after_action",
      status: {
        scsiStatus: 2,
        hostStatus: 0,
        driverStatus: 8,
        senseKey: 5,
        asc: 111,
        ascq: 4,
      },
    },
  ] as const)("projects path-free $category guidance with bounded evidence", ({
    category,
    explanation,
    suggestedAction,
    retryability,
    status,
  }) => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/private-drive",
      displayName: "Archive drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: `${category}-fingerprint`,
      volumeLabel: category,
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const job = startArchiveJob(access, disc, `${category}-worker`);
    access.archiveJobs.failWithReadFailure(job, {
      stage: "rescue_resume",
      category,
      classifierVersion: "scsi-read-classifier-v1",
      failingLba: 2_048,
      requestedBlockCount: 1,
      retryCount: 3,
      ...status,
    });

    const snapshot = readDashboardSnapshot(access);
    expect(snapshot.archiveJobs).toEqual({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: job.id,
          investigation: expect.objectContaining({
            reasonCode: `archive_read.${category}`,
            explanation,
            suggestedAction,
            retryability,
            technicalEvidence: expect.arrayContaining([
              { label: "Read stage", value: "Rescue resume" },
              { label: "Failing LBA", value: "2048" },
              { label: "Requested block count", value: "1" },
              { label: "Retry ordinal", value: "3" },
              { label: "SCSI status", value: String(status.scsiStatus) },
              { label: "Host status", value: String(status.hostStatus) },
              { label: "Driver status", value: String(status.driverStatus) },
              { label: "Sense key", value: String(status.senseKey) },
              { label: "ASC", value: String(status.asc) },
              { label: "ASCQ", value: String(status.ascq) },
              {
                label: "Classifier version",
                value: "scsi-read-classifier-v1",
              },
            ]),
          }),
        }),
      ]),
    });
    expect(JSON.stringify(snapshot)).not.toContain("private-drive");
  });

  it("projects an invalid native terminal outcome without publishing or inferring evidence", async () => {
    const access = dataAccessFixture.create();
    const originalsLibraryPath = mkdtempSync(
      join(tmpdir(), "rip-dvd-dashboard-invalid-terminal-"),
    );
    const discoveredDrive = {
      devicePath: "/dev/zero",
      vendor: "Pioneer",
      product: "DVD-RW",
      serialNumber: "INVALID-TERMINAL-001",
    };
    const drive = access.catalog.reconcileOpticalDrives([
      { ...discoveredDrive, isConfiguredDevice: true },
    ])[0]!;
    const fingerprint = `dvdmeta-sha256:${"4".repeat(64)}`;
    const scanData = {
      schemaVersion: 2 as const,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint,
      scanData,
      volumeLabel: "INVALID_TERMINAL",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const authorizationReady = Object.assign(new EventEmitter(), {
      destroy: vi.fn(),
    });
    const authorizationStart = { destroy: vi.fn(), end: vi.fn() };
    const child = Object.assign(new EventEmitter(), {
      stderr,
      stdio: [
        null,
        null,
        stderr,
        null,
        authorizationReady,
        authorizationStart,
      ] as [
        null,
        null,
        typeof stderr,
        null,
        typeof authorizationReady,
        typeof authorizationStart,
      ],
      kill: vi.fn(() => true),
      unref: vi.fn(),
    });
    const copyRunner = createNodeDvdCopyRunner({
      requireInactive: () => undefined,
      spawnProcess: vi.fn(() => {
        queueMicrotask(() => {
          authorizationReady.emit(
            "data",
            Buffer.from("rip-dvd-copy-authorization-ready\n"),
          );
          stderr.emit(
            "data",
            Buffer.from(
              `${DVD_READ_FAILURE_RESULT_PREFIX}${JSON.stringify({
                protocolVersion: 1,
                classifierVersion: "scsi-read-classifier-v1",
                category: "unknown",
                scsiStatus: 2,
                hostStatus: 0,
                driverStatus: 8,
                senseResponseCode: 112,
                senseKey: 5,
                asc: 33,
                ascq: 0,
                informationLba: 1,
                requestedLba: 0,
                requestedBlockCount: 4,
                retryOrdinal: 0,
                diagnosticPath: "/dev/private-drive",
              })}\n`,
            ),
          );
          child.emit("close", 3, null);
        });
        return child;
      }),
    });
    const salvageValidator = { validate: vi.fn() };
    const log = vi.fn();

    try {
      await pollArchiveWorkerForTest({
        access,
        configuredDevicePath: discoveredDrive.devicePath,
        copyRunner,
        hardware: {
          bindOpticalDrive: vi.fn(async (discovered, signal) => {
            signal.throwIfAborted();
            return {
              deviceInstanceToken: "invalid-terminal-device",
              drive: discovered,
            };
          }),
          confirmOpticalDrive: vi.fn(async (_binding, signal) => {
            signal.throwIfAborted();
          }),
          observeMedia: vi.fn(async (_binding, signal) => {
            signal.throwIfAborted();
            return {
              mediaGeneration: "invalid-terminal-generation",
              capacityBytes: 2_048,
            };
          }),
          observeMediaGeneration: vi.fn(async (_binding, signal) => {
            signal.throwIfAborted();
            return "invalid-terminal-generation";
          }),
          discover: vi.fn().mockResolvedValue([discoveredDrive]),
          scanDvd: vi.fn().mockResolvedValue({
            fingerprint,
            scanData,
            sizeBytes: 9,
          }),
        },
        log,
        originalsLibraryPath,
        salvageValidator,
        signal: new AbortController().signal,
        workerId: "dashboard-invalid-terminal",
      });

      expect(log).toHaveBeenCalledWith(
        "DVD archive failed for /dev/zero: DVD read failure helper result is malformed",
      );

      expect(access.archiveJobs.list(["failed"])).toEqual([
        expect.objectContaining({
          archiveRequestId: request.id,
          originalDiscArchiveId: null,
          readFailureStage: null,
          readFailureCategory: null,
          readFailureClassifierVersion: null,
        }),
      ]);
      expect(access.archiveRequests.list(["needs_attention"])).toEqual([
        expect.objectContaining({ id: request.id }),
      ]);
      expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
      expect(salvageValidator.validate).not.toHaveBeenCalled();
      expect(readdirSync(originalsLibraryPath)).toEqual([]);

      const snapshot = readDashboardSnapshot(access);
      expect(snapshot.archiveJobs).toEqual({
        status: "loaded",
        items: expect.arrayContaining([
          expect.objectContaining({
            id: expect.any(String),
            investigation: expect.objectContaining({
              reasonCode: "archive_failure.unclassified",
              explanation:
                "The worker reported an unclassified failure. Check the worker logs for the full diagnostic.",
              technicalEvidence: [],
            }),
          }),
        ]),
      });
      expect(JSON.stringify(snapshot)).not.toContain("private-drive");
    } finally {
      rmSync(originalsLibraryPath, { force: true, recursive: true });
    }
  });

  it("does not combine dashboard records from opposite sides of a worker commit", () => {
    const [reader, writer] = dataAccessFixture.createPair();
    const drive = writer.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Archive drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = writer.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "interleaved-dashboard-disc",
      volumeLabel: "INTERLEAVED_DISC",
    });
    writer.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    writer.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const request = writer.archiveRequests.create({ detectedDiscId: disc.id });
    let archiveCommitted = false;
    const interleavedReader: DataAccess = {
      ...reader,
      readConsistentSnapshot(read) {
        return reader.readConsistentSnapshot((snapshotAccess) =>
          read({
            ...snapshotAccess,
            catalog: {
              ...snapshotAccess.catalog,
              listDetectedDiscs(statuses) {
                const records =
                  snapshotAccess.catalog.listDetectedDiscs(statuses);
                if (!archiveCommitted) {
                  archiveCommitted = true;
                  writer.catalog.createOriginalDiscArchive({
                    detectedDiscId: disc.id,
                    discKind: "dvd",
                    archiveFormat: "iso",
                    archivePath: "/media/originals/Interleaved Disc.iso",
                    fingerprint: "interleaved-dashboard-disc",
                  });
                }
                return records;
              },
            },
          }),
        );
      },
    };

    const dashboard = readDashboardSnapshot(interleavedReader);

    expect(dashboard.detectedDiscs).toEqual({
      status: "loaded",
      items: [expect.objectContaining({ id: disc.id, status: "approved" })],
    });
    expect(dashboard.archiveJobs).toEqual({ status: "loaded", items: [] });
    expect(dashboard.detectedDiscs).toEqual({
      status: "loaded",
      items: [expect.objectContaining({
        id: disc.id,
        archiveRequest: expect.objectContaining({ id: request.id, status: "pending" }),
      })],
    });
    expect(dashboard.catalogReview).toEqual({ status: "loaded", items: [] });
    expect(writer.catalog.listDetectedDiscs()).toEqual([
      expect.objectContaining({ id: disc.id, status: "archived" }),
    ]);
  });

  it("keeps unrelated sections available when one facade read fails", () => {
    const access = dataAccessFixture.create();
    access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Archive drive",
      isEnabled: true,
      isPresent: true,
    });
    const partiallyUnavailableAccess = withSnapshotOverrides(access, {
      encodeJobs: {
        list() {
          throw new Error("encode queue unavailable");
        },
      },
    });

    const dashboard = readDashboardSnapshot(partiallyUnavailableAccess);

    expect(dashboard.opticalDrives).toEqual({
      status: "loaded",
      items: [expect.objectContaining({ displayName: "Archive drive" })],
    });
    expect(dashboard.detectedDiscs).toEqual({ status: "loaded", items: [] });
    expect(dashboard.archiveJobs).toEqual({ status: "loaded", items: [] });
    expect(dashboard.encodeJobs).toEqual({ status: "error" });
    expect(dashboard.catalogReview).toEqual({ status: "loaded", items: [] });
  });

  it("isolates Catalog Review workflow evidence failures to that section", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-workflow-evidence",
      displayName: "Synthetic workflow drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-workflow-evidence",
      volumeLabel: "SYNTHETIC_WORKFLOW_EVIDENCE",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/synthetic-workflow-evidence.iso",
      fingerprint: "synthetic-workflow-evidence",
    });

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        readDvdCatalogReviewWorkflowEvidence() {
          throw new Error("workflow evidence unavailable");
        },
      },
    }));

    expect(dashboard.catalogReview).toEqual({ status: "error" });
    expect(dashboard.opticalDrives).toMatchObject({ status: "loaded" });
    expect(dashboard.detectedDiscs).toMatchObject({ status: "loaded" });
    expect(dashboard.archiveJobs).toMatchObject({ status: "loaded" });
    expect(dashboard.encodeJobs).toMatchObject({ status: "loaded" });
  });

  it("keeps activity relationship reads bounded when Encode Jobs fail", () => {
    const access = dataAccessFixture.create();
    const listDiscSelections = vi.fn((options) =>
      access.catalog.listDiscSelections(options),
    );
    const listMediaItems = vi.fn((options) =>
      access.catalog.listMediaItems(options),
    );
    const listEncodingProfiles = vi.fn((options) =>
      access.encodingProfiles.list(options),
    );
    const dashboard = readDashboardSnapshot(
      withSnapshotOverrides(access, {
        catalog: { listDiscSelections, listMediaItems },
        encodingProfiles: { list: listEncodingProfiles },
        encodeJobs: {
          list() {
            throw new Error("encode queue unavailable");
          },
        },
      }),
      { activityLimit: 20 },
    );

    expect(listDiscSelections).toHaveBeenCalledWith({ ids: [] });
    expect(listMediaItems).toHaveBeenCalledWith({ ids: [] });
    expect(listEncodingProfiles).toHaveBeenCalledWith({ ids: [] });
    expect(dashboard.encodeJobs).toEqual({ status: "error" });
  });

  it("reuses one evidence-header batch for repeated Encode Jobs", () => {
    const access = dataAccessFixture.create();
    const { archive, job, selection } = seedEncodeJob(access);
    for (let index = 1; index < 100; index += 1) {
      access.encodeJobs.enqueue({
        discSelectionId: selection.id,
        encodingProfileId: job.encodingProfileId,
        outputPath: `/media/movies/evidence-batch-${index}.mkv`,
      });
    }
    const findDvdArchiveEvidenceHeaders = vi.fn((ids) =>
      access.catalog.findDvdArchiveEvidenceHeaders(ids)
    );
    const findDvdArchiveEvidenceHeader = vi.fn(() => {
      throw new Error("single evidence read should not be used");
    });

    const dashboard = readDashboardSnapshot(
      withSnapshotOverrides(access, {
        catalog: {
          findDvdArchiveEvidenceHeader,
          findDvdArchiveEvidenceHeaders,
        },
      }),
      { activityLimit: 100 },
    );

    expect(dashboard.encodeJobs).toEqual(expect.objectContaining({
      status: "loaded",
      items: expect.arrayContaining([
        expect.objectContaining({ id: job.id }),
      ]),
    }));
    expect(findDvdArchiveEvidenceHeaders).toHaveBeenCalledTimes(1);
    expect(findDvdArchiveEvidenceHeaders).toHaveBeenCalledWith([archive.id]);
    expect(findDvdArchiveEvidenceHeader).not.toHaveBeenCalled();
  });

  it("keeps activity media reads bounded when Disc Selections fail", () => {
    const access = dataAccessFixture.create();
    seedEncodeJob(access);
    const listMediaItems = vi.fn((options) =>
      access.catalog.listMediaItems(options),
    );
    const dashboard = readDashboardSnapshot(
      withSnapshotOverrides(access, {
        catalog: {
          listDiscSelections() {
            throw new Error("disc selections unavailable");
          },
          listMediaItems,
        },
      }),
      { activityLimit: 20 },
    );

    expect(listMediaItems).toHaveBeenCalledWith({ ids: [] });
    expect(dashboard.encodeJobs).toEqual({ status: "error" });
    expect(dashboard.catalogReview).toEqual({ status: "loaded", items: [] });
  });

  it("marks drive-dependent sections unavailable when the drive read fails", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Enrichment drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "enrichment-disc",
      volumeLabel: "ENRICHMENT_DISC",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    access.archiveRequests.create({ detectedDiscId: disc.id });

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listOpticalDrives() {
          throw new Error("drive inventory unavailable");
        },
      },
    }));

    expect(dashboard.opticalDrives).toEqual({ status: "error" });
    expect(dashboard.detectedDiscs).toEqual({ status: "error" });
    expect(dashboard.archiveJobs).toEqual({ status: "error" });
    expect(dashboard.encodeJobs).toEqual({ status: "loaded", items: [] });
    expect(dashboard.catalogReview).toEqual({ status: "loaded", items: [] });
  });

  it("marks Archive Jobs unavailable when the Detected Disc read fails", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      displayName: "Archive drive",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "archive-enrichment-disc",
      volumeLabel: "ARCHIVE_DISC",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    access.archiveRequests.create({ detectedDiscId: disc.id });

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listDetectedDiscs() {
          throw new Error("disc inventory unavailable");
        },
      },
    }));

    expect(dashboard.detectedDiscs).toEqual({ status: "error" });
    expect(dashboard.archiveJobs).toEqual({ status: "error" });
    expect(dashboard.opticalDrives.status).toBe("loaded");
    expect(dashboard.encodeJobs).toEqual({ status: "loaded", items: [] });
  });

  it("keeps Catalog Review available when the general Detected Disc read fails", () => {
    const access = dataAccessFixture.create();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "catalog-enrichment-disc",
      volumeLabel: "CATALOG_ENRICHMENT_DISC",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: "/media/originals/catalog-enrichment.iso",
      fingerprint: "catalog-enrichment-disc",
    });

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listDetectedDiscs() {
          throw new Error("disc inventory unavailable");
        },
      },
    }));

    expect(dashboard.catalogReview).toEqual({
      status: "loaded",
      items: [expect.objectContaining({
        discLabel: "CATALOG_ENRICHMENT_DISC",
        catalogReviewOutcome: "needs_review",
      })],
    });
    expect(dashboard.detectedDiscs).toEqual({ status: "error" });
    expect(dashboard.opticalDrives.status).toBe("loaded");
    expect(dashboard.encodeJobs.status).toBe("loaded");
  });

  it("marks Encode Jobs unavailable when media and profile reads fail", () => {
    const access = dataAccessFixture.create();
    seedEncodeJob(access);

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listMediaItems() {
          throw new Error("media catalog unavailable");
        },
      },
      encodingProfiles: {
        ...access.encodingProfiles,
        list() {
          throw new Error("profile catalog unavailable");
        },
      },
    }));

    expect(dashboard.encodeJobs).toEqual({ status: "error" });
    expect(dashboard.opticalDrives.status).toBe("loaded");
    expect(dashboard.detectedDiscs.status).toBe("loaded");
    expect(dashboard.catalogReview.status).toBe("loaded");
  });

  it("keeps Catalog Review available when Encode Job selection enrichment fails", () => {
    const access = dataAccessFixture.create();
    seedEncodeJob(access);

    const dashboard = readDashboardSnapshot(withSnapshotOverrides(access, {
      catalog: {
        listDiscSelections() {
          throw new Error("disc selections unavailable");
        },
      },
    }));

    expect(dashboard.encodeJobs).toEqual({ status: "error" });
    expect(dashboard.catalogReview).toEqual({ status: "loaded", items: [] });
    expect(dashboard.opticalDrives.status).toBe("loaded");
    expect(dashboard.detectedDiscs.status).toBe("loaded");
    expect(dashboard.archiveJobs.status).toBe("loaded");
  });
});
