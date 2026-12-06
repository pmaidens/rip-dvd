import { retainReviewedEncodingPath, seedReviewedMovieEncoding } from "../../../operator-cli/src/archive-playback.test-support";
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  archiveBoundaryEvidenceFromRecord,
  createCleanReadArchiveIntegrityEvidence,
  createDvdArchiveBoundaryEvidenceDigest,
  createDvdArchiveEvidenceManifestDigests,
  createDvdStructuralAssessment,
  DVD_RECOVERY_EVIDENCE_ADMISSION,
  DVD_RECOVERY_EVIDENCE_ENCODING,
  DVD_RECOVERY_EVIDENCE_FORMAT,
} from "@rip-dvd/data-access";
import {
  beginSettledDiscInspectionForTest,
  createNormalDvdArchiveBoundaryEvidenceForTest,
} from "@rip-dvd/data-access/test-support";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import {
  createApplicationOperations,
  encodeOutputArtifactIdentity,
  type EncodeOutputMediaProbe,
} from "@rip-dvd/application";
import type {
  ArchiveRequestId,
  ConsistentReadAccess,
  DataAccess,
  MediaItemId,
} from "@rip-dvd/data-access";
import {
  createArchiveImageOwnership,
  defaultArchiveImageOwnership,
} from "@rip-dvd/worker-runtime";

import { inspectSyntheticDvd } from "../../../operator-cli/src/disc-record.test-support.js";
import {
  createOperatorWorkflowFixture,
  markArchiveWithDvdRecoveryEvidence,
  seedCatalogReviewForReadFixture,
} from "../../../operator-cli/src/operator-workflow.test-support.js";
import {
  advanceCommittedArchiveEvidence,
  seedCommittedArchiveEvidence,
} from "../../../operator-cli/src/archive-evidence.test-support.js";
import { readArchiveReviewRoute } from "./archive-reviews/http";
import { mutateMediaItemRoute } from "./media-items/mutation";
import { createDeploymentReadinessResponse } from "./deployment-readiness/route";
import { createHealthResponse } from "./health/route";
import { createOperationsResponse } from "./operations/route";
import { createArchiveRequestsRoute } from "./archive-requests/route";
import { createRearchiveRequestsRoute } from "./rearchive-requests/route";
import {
  createArchiveRequestCancellationRoute,
} from "./archive-requests/[id]/route";
import {
  createArchiveRequestRetryRoute,
} from "./archive-requests/[id]/retry/route";
import { createMediaItemSearchRoute } from "./media-items/route";
import { createMediaItemPreviewRoute, updateMediaItemRoute } from "./media-items/[id]/route";
import { createEncodeJobsRoute } from "./encode-jobs/route";
import {
  createEncodeOutputInspectionRoute,
} from "./encode-outputs/[artifactIdentity]/route";
import {
  createFilesystemVerificationInventoryRoute,
} from "./filesystem-verification/route";
import { readDashboardSnapshot } from "../../lib/dashboard";

const trustedOrigin = "http://localhost:3000";

afterEach(() => vi.useRealTimers());

it("keeps every structural assessment state identical through web and CLI", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = createOperatorWorkflowFixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [{
    startLba: 10,
    sectorCount: 1,
    classification: "skipped_untested",
  }]);
  const access = fixture.openAccess();
  const inspectBoth = async () => {
    const web = await createOperationsResponse(
      access,
      new Request(
        `${trustedOrigin}/api/operations?kind=original-disc-archives&id=${archive.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    const cli = await fixture.run([
      "inspect",
      "original-disc-archives",
      archive.id,
    ]);
    expect(web.status).toBe(200);
    expect(cli.exitCode, JSON.stringify(cli.result)).toBe(0);
    expect(cli.result).toEqual(await web.json());
    return cli.result as {
      item: { structuralAssessment: Record<string, unknown> };
    };
  };
  try {
    expect((await inspectBoth()).item.structuralAssessment).toMatchObject({
      state: "pending",
      currentAssessmentIdentity: null,
      unavailableReasons: [{ code: "ASSESSMENT_PENDING" }],
    });

    access.dvdStructuralAssessments.recordFailed({
      checkpoint: {
        originalDiscArchiveId: archive.id,
        manifestId: manifest.id,
        manifestRevision: manifest.revision,
        manifestDigest: manifest.manifestDigest,
        acceptedEndLbaExclusive: manifest.acceptedEndLbaExclusive,
      },
      reason: {
        code: "CONSISTENCY_FAULT",
        message: "A consistent image read was unavailable.",
      },
    });
    expect((await inspectBoth()).item.structuralAssessment).toMatchObject({
      state: "pending",
      currentAssessmentIdentity: null,
      latestAttempt: {
        outcome: "failed",
        reason: { code: "CONSISTENCY_FAULT" },
      },
      unavailableReasons: [
        { code: "ASSESSMENT_PENDING" },
        { code: "CONSISTENCY_FAULT" },
      ],
    });

    const completed = await access.assessDvdStructure(
      archive.id,
      createArchiveImageOwnership({
        authorityRootPath: fixture.originalsLibraryPath,
      }),
      async () => ({
        outcome: "completed",
        findings: ([
          "filesystem_structure",
          "dvd_navigation",
          "title_enumeration",
        ] as const).map((checkKind) => ({
          checkKind,
          policyVersion: "synthetic-structural-check-v1",
          testedExtent: {
            startLba: 0,
            endLbaExclusive: 1024,
            observedSectorCount: 32,
          },
          outcome: "valid" as const,
          reason: null,
          evidenceReference: `synthetic-parity-evidence:${checkKind}`,
        })),
      }),
    );
    if (completed === null || completed.outcome !== "completed") {
      throw new Error("Expected structural support");
    }
    expect((await inspectBoth()).item.structuralAssessment).toMatchObject({
      state: "current",
      currentAssessmentIdentity: completed.assessment.id,
      assessment: { validity: "valid" },
      unavailableReasons: [],
    });

    const current = advanceCommittedArchiveEvidence(fixture, manifest);
    expect((await inspectBoth()).item.structuralAssessment).toMatchObject({
      state: "outdated",
      currentAssessmentIdentity: null,
      assessment: { id: completed.assessment.id },
      unavailableReasons: [{ code: "ASSESSMENT_OUTDATED" }],
    });

    access.dvdStructuralAssessments.recordFailed({
      checkpoint: {
        originalDiscArchiveId: archive.id,
        manifestId: current.id,
        manifestRevision: current.revision,
        manifestDigest: current.manifestDigest,
        acceptedEndLbaExclusive: current.acceptedEndLbaExclusive,
      },
      reason: {
        code: "CONSISTENCY_FAULT",
        message: "A consistent image read was unavailable.",
      },
    });
    expect((await inspectBoth()).item.structuralAssessment).toMatchObject({
      state: "outdated",
      latestAttempt: {
        outcome: "failed",
        reason: { code: "CONSISTENCY_FAULT" },
      },
      unavailableReasons: [
        { code: "ASSESSMENT_OUTDATED" },
        { code: "CONSISTENCY_FAULT" },
      ],
    });

  } finally {
    access.close();
    fixture.dispose();
  }
});

it.each(["web", "cli"] as const)(
  "keeps long-running archives cancellable through %s with adapter parity",
  async (firstAdapter) => {
    const fixture = createOperatorWorkflowFixture();
    const access = fixture.openAccess();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: "/dev/synthetic-drive", isEnabled: true, isPresent: true,
      });
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id, discKind: "dvd",
        fingerprint: "synthetic-long-running-disc",
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      const settled = beginSettledDiscInspectionForTest(access, {
        opticalDriveId: drive.id,
        mediaGeneration: "synthetic-long-running-generation",
        mediaCapacityBytes: 2_048,
      });
      access.discInspections.record(settled.claim, {
        type: "metadata", volumeLabel: "SYNTHETIC_DISC",
        titleCount: 0, chapterCount: 0, audioStreamCount: 0,
        subtitleStreamCount: 0, totalBytes: 2_048,
      });
      const inspection = access.discInspections.record(settled.claim, {
        type: "complete", detectedDiscId: disc.id,
      });
      settled.restoreSystemTime();
      const claim = access.archiveJobs.startForInspection(
        inspection.id, "synthetic-long-running-worker",
      )!;
      // Renew the live worker claim without any byte-progress updates.
      for (let elapsed = 0; elapsed < 13 * 60 * 60_000; elapsed += 30_000) {
        vi.setSystemTime(Date.now() + 30_000);
        access.archiveJobs.renewClaim(claim);
      }
      const observed = await fixture.run([
        "wait", "archive-requests", request.id, "--timeout-ms", "0",
      ]);
      expect(observed.result).toMatchObject({
        outcome: "timeout", current: { status: "running" },
      });
      expect(access.archiveJobs.find(claim.id)?.status).toBe("running");
      const inspected = await fixture.run(["inspect", "archive-requests", request.id]);
      expect(inspected.result).toMatchObject({ item: {
        availableActions: expect.arrayContaining([
          expect.objectContaining({ name: "cancel", eligible: true }),
        ]),
      } });
      const key = "synthetic-long-running-cancellation";
      const webCancel = () => createArchiveRequestCancellationRoute(
        new Request(`${trustedOrigin}/api/archive-requests/${request.id}`, {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
            Host: "localhost:3000",
            Origin: trustedOrigin,
          },
          body: JSON.stringify({ mutationKey: key }),
        }),
        request.id,
        () => access,
        () => trustedOrigin,
      );
      const cliCancel = () => fixture.run([
        "cancel-archive-request", "--key", key, "--archive-request-id", request.id,
      ]);
      let web: Response;
      let cli: Awaited<ReturnType<typeof cliCancel>>;
      if (firstAdapter === "web") {
        web = await webCancel();
        cli = await cliCancel();
      } else {
        cli = await cliCancel();
        web = await webCancel();
      }
      expect(web.status).toBe(200);
      expect(cli.exitCode).toBe(0);
      expect(cli.result).toEqual(await web.json());
      expect(cli.result).toMatchObject({
        archiveRequest: { id: request.id, status: "cancellation_requested" },
      });
      access.archiveJobs.abort(claim, "Synthetic operator cancellation");
      expect((await fixture.run([
        "wait", "archive-requests", request.id, "--timeout-ms", "0",
      ])).result).toMatchObject({
        outcome: "settled", current: { status: "cancelled" },
      });
    } finally {
      vi.useRealTimers();
      access.close();
      fixture.dispose();
    }
  },
);

it("shares canonical Encode Output inspection across web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { predecessor } = seedCatalogReviewForReadFixture(fixture, {
    validatedOutputContents: "synthetic parity output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const mediaProbe: EncodeOutputMediaProbe = async () => ({
    durationSeconds: 3_600.5,
    streams: [{
      index: 0,
      kind: "video",
      codecName: "h264",
      language: null,
      title: null,
      default: true,
      forced: false,
    }],
  });
  const access = fixture.openAccess();
  try {
    const web = await createEncodeOutputInspectionRoute(
      new Request(
        `${trustedOrigin}/api/encode-outputs/${encodeURIComponent(artifactIdentity)}`,
      ),
      artifactIdentity,
      () => access,
      mediaProbe,
    );
    const cli = await fixture.run(
      ["encode-output", "inspect", artifactIdentity],
      undefined,
      undefined,
      { encodeOutputMediaProbe: mediaProbe },
    );

    expect(web.status).toBe(200);
    expect(web.headers.get("Cache-Control")).toBe("no-store");
    expect(cli.exitCode).toBe(0);
    expect(cli.result).toEqual(await web.json());
    expect(cli.result).toMatchObject({ artifact: {
      availableActions: [{
        name: "export",
        eligible: true,
        reasonCode: null,
        reason: null,
      }],
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares unknown validation when canonical output probing is unavailable", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { predecessor } = seedCatalogReviewForReadFixture(fixture, {
    validatedOutputContents: "synthetic parity output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const mediaProbe: EncodeOutputMediaProbe = async () => {
    throw new Error("Synthetic unavailable probe");
  };
  const access = fixture.openAccess();
  try {
    const web = await createEncodeOutputInspectionRoute(
      new Request(
        `${trustedOrigin}/api/encode-outputs/${encodeURIComponent(artifactIdentity)}`,
      ),
      artifactIdentity,
      () => access,
      mediaProbe,
    );
    const cli = await fixture.run(
      ["encode-output", "inspect", artifactIdentity],
      undefined,
      undefined,
      { encodeOutputMediaProbe: mediaProbe },
    );

    expect(web.status).toBe(200);
    expect(cli.exitCode).toBe(0);
    expect(cli.result).toEqual(await web.json());
    expect(cli.result).toMatchObject({ artifact: {
      validation: { result: "unknown" },
      inspectability: {
        status: "unknown",
        reasonCode: "OUTPUT_PROBE_FAILED",
      },
      availableActions: [{
        name: "export",
        eligible: true,
        reasonCode: null,
        reason: null,
      }],
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports the same closed DVD evidence admission through web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-closed-admission",
      isEnabled: true,
      isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: `sha256:${"4".repeat(64)}`,
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const mutationKey = "00000000-0000-4000-8000-000000000402";
    const cli = await fixture.run([
      "submit-archive-request",
      "--key",
      mutationKey,
      "--detected-disc-id",
      disc.id,
      "--evidence-format",
      "dvd-recovery-evidence-v1",
    ]);
    expect(cli.exitCode).toBe(2);

    const web = await createArchiveRequestsRoute(
      new Request(`${trustedOrigin}/api/archive-requests`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          mutationKey,
          detectedDiscId: disc.id,
          evidenceFormat: "dvd-recovery-evidence-v1",
        }),
      }),
      () => access,
      () => trustedOrigin,
    );
    expect(web.status).toBe(409);
    expect(await web.json()).toEqual(cli.result);
    expect(cli.result).toEqual({
      error: {
        code: "DVD_RECOVERY_EVIDENCE_ADMISSION_CLOSED",
        message:
          "New-format DVD Archive Job admission is closed until the recovery and encoding workflow is complete.",
        blockingReasons: [{
          code: "DVD_RECOVERY_EVIDENCE_ADMISSION_CLOSED",
          message:
            "New-format DVD Archive Job admission is closed until the recovery and encoding workflow is complete.",
        }],
      },
    });
    expect(access.archiveRequests.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("preserves re-archive replay but blocks fresh reuse of a marked request", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { archive: source } = seedCatalogReviewForReadFixture(fixture);
  const access = fixture.openAccess();
  try {
    const replayKey = "00000000-0000-4000-8000-000000000417";
    const initial = createApplicationOperations(access).submitRearchiveRequest({
      mutationKey: replayKey,
      sourceArchiveId: source.id,
    });
    const requestId = initial.archiveRequest.id;
    const sqlite = new DatabaseSync(fixture.databasePath);
    sqlite.prepare(`
      UPDATE archive_requests
      SET evidence_format = ?
      WHERE id = ?
    `).run(DVD_RECOVERY_EVIDENCE_FORMAT, requestId);
    sqlite.close();

    const request = (mutationKey: string) => new Request(
      `${trustedOrigin}/api/rearchive-requests`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ mutationKey, sourceArchiveId: source.id }),
      },
    );
    const replayedWeb = await createRearchiveRequestsRoute(
      request(replayKey),
      () => access,
      () => trustedOrigin,
    );
    const replayedCli = await fixture.run([
      "request-rearchive",
      "--key",
      replayKey,
      "--source-archive-id",
      source.id,
    ]);
    expect(replayedWeb.status).toBe(201);
    expect(replayedCli.exitCode).toBe(0);
    expect(replayedCli.result).toEqual(await replayedWeb.json());
    expect(replayedCli.result).toMatchObject({
      archiveRequest: {
        id: requestId,
        status: "pending",
      },
    });

    const freshKey = "00000000-0000-4000-8000-000000000418";
    const blockedWeb = await createRearchiveRequestsRoute(
      request(freshKey),
      () => access,
      () => trustedOrigin,
    );
    const blockedCli = await fixture.run([
      "request-rearchive",
      "--key",
      freshKey,
      "--source-archive-id",
      source.id,
    ]);
    expect(blockedWeb.status).toBe(409);
    expect(blockedCli.exitCode).toBe(2);
    expect(blockedCli.result).toEqual(await blockedWeb.json());
    expect(blockedCli.result).toEqual({
      error: {
        code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
        message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        blockingReasons: [{
          code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
          message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        }],
      },
    });
    expect(access.archiveRequests.find(requestId)).toMatchObject({
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      status: "pending",
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports unsupported Archive evidence formats consistently through web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const mutationKey = "00000000-0000-4000-8000-000000000405";
    const cli = await fixture.run([
      "submit-archive-request",
      "--key",
      mutationKey,
      "--detected-disc-id",
      "synthetic-disc",
      "--evidence-format",
      "unsupported-evidence-v2",
    ]);
    const web = await createArchiveRequestsRoute(
      new Request(`${trustedOrigin}/api/archive-requests`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          mutationKey,
          detectedDiscId: "synthetic-disc",
          evidenceFormat: "unsupported-evidence-v2",
        }),
      }),
      () => access,
      () => trustedOrigin,
    );

    expect(web.status).toBe(400);
    expect(cli.exitCode).toBe(2);
    expect(cli.result).toEqual(await web.json());
    expect(cli.result).toEqual({
      error: {
        code: "UNSUPPORTED_ARCHIVE_EVIDENCE_FORMAT",
        message: "Archive evidence format is unsupported.",
      },
    });
    expect(access.archiveRequests.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("presents a clean new-format save as completed without scheduling source reads", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = createOperatorWorkflowFixture();
  const seedAccess = createLegacySidecarDataAccess({
    databasePath: fixture.databasePath,
    mediaLibraryPath: fixture.mediaLibraryPath,
    originalsLibraryPath: fixture.originalsLibraryPath,
  });
  const drive = seedAccess.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-clean-artifact",
    isEnabled: true,
    isPresent: true,
  });
  const disc = seedAccess.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: "synthetic-clean-artifact-fingerprint",
    volumeLabel: "SYNTHETIC_CLEAN_ARTIFACT",
  });
  seedAccess.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  seedAccess.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const settled = beginSettledDiscInspectionForTest(seedAccess, {
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-clean-artifact-generation",
    mediaCapacityBytes: 2_048,
  });
  seedAccess.discInspections.record(settled.claim, {
    type: "metadata",
    volumeLabel: disc.volumeLabel,
    titleCount: 0,
    chapterCount: 0,
    audioStreamCount: 0,
    subtitleStreamCount: 0,
    totalBytes: 2_048,
  });
  const currentInspection = seedAccess.discInspections.record(settled.claim, {
    type: "complete",
    detectedDiscId: disc.id,
  });
  settled.restoreSystemTime();
  const archive = seedAccess.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: join(fixture.originalsLibraryPath, "clean-artifact.iso"),
    fingerprint: disc.fingerprint,
  });
  seedAccess.close();
  markArchiveWithDvdRecoveryEvidence(
    fixture.databasePath,
    archive.id,
    "synthetic-clean-artifact",
  );
  const sqlite = new DatabaseSync(fixture.databasePath);
  sqlite.prepare(`
    INSERT INTO archive_recoveries (
      id, original_disc_archive_id, attempt_id, attempt_ordinal, status,
      created_at, updated_at
    ) VALUES (?, ?, ?, 1, 'completed', 1, 1)
  `).run(
    "synthetic-clean-artifact-recovery",
    archive.id,
    "synthetic-clean-artifact-recovery:attempt:1",
  );
  sqlite.close();

  const access = fixture.openAccess();
  try {
    const response = await createOperationsResponse(
      access,
      new Request(
        `${trustedOrigin}/api/operations?kind=original-disc-archives&id=${archive.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    const cli = await fixture.run([
      "inspect",
      "original-disc-archives",
      archive.id,
    ]);
    expect(cli.result).toEqual(await response.json());
    expect(cli.result).toMatchObject({
      item: {
        archiveArtifact: {
          initialPreservation: { saved: true },
          recovery: {
            state: "completed",
            progress: {
              skippedUntestedSectorCount: 0,
              individuallyFailedSectorCount: 0,
              recoveredSectorCount: 0,
              unresolvedSectorCount: 0,
              currentPass: null,
            },
          },
          readiness: {
            sourceStability: { state: "stable" },
          },
        },
      },
    });
    const readAudit = new DatabaseSync(fixture.databasePath);
    expect(readAudit.prepare(`
      SELECT count(*) AS count FROM dvd_disc_verifications
    `).get()).toEqual({ count: 0 });
    readAudit.close();

    let snapshotReadCount = 0;
    let reconciliationInjected = false;
    const cleanRecovery = access.catalog.findArchiveRecovery(archive.id);
    if (cleanRecovery === null) {
      throw new Error("Expected clean Archive Recovery fixture");
    }
    const racingAccess: DataAccess = {
      ...access,
      readConsistentSnapshot<T>(
        read: (snapshot: ConsistentReadAccess) => T,
      ): T {
        const result = access.readConsistentSnapshot(read);
        snapshotReadCount += 1;
        if (!reconciliationInjected) {
          reconciliationInjected = true;
          access.dvdRecoveryReconciliations.submit({
            mutationKey: "synthetic-artifact-race-reconciliation",
            archiveRecoveryId: cleanRecovery.id,
          });
        }
        return result;
      },
    };
    const racedResponse = await createOperationsResponse(
      racingAccess,
      new Request(
        `${trustedOrigin}/api/operations?kind=original-disc-archives&id=${archive.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    expect(racedResponse.status).toBe(200);
    expect(await racedResponse.json()).toMatchObject({
      item: {
        archiveArtifact: {
          recovery: { reconciliation: { status: "queued" } },
        },
      },
    });
    expect(snapshotReadCount).toBe(4);

    const checkpoint = access.catalog.findDvdArchiveEvidenceHeader(archive.id);
    if (checkpoint === null) {
      throw new Error("Expected clean archive checkpoint fixture");
    }
    let sourceSnapshotReadCount = 0;
    let verificationInjected = false;
    const sourceRacingAccess: DataAccess = {
      ...access,
      readConsistentSnapshot<T>(
        read: (snapshot: ConsistentReadAccess) => T,
      ): T {
        const result = access.readConsistentSnapshot(read);
        sourceSnapshotReadCount += 1;
        if (sourceSnapshotReadCount === 2 && !verificationInjected) {
          verificationInjected = true;
          const raceFixture = new DatabaseSync(fixture.databasePath);
          raceFixture.prepare(`
            INSERT INTO dvd_disc_verifications (
              id, archive_recovery_id, archive_recovery_attempt_id,
              attempt_ordinal, original_disc_archive_id, disc_inspection_id,
              detected_disc_id, media_generation, source_metadata_fingerprint,
              observed_metadata_fingerprint, checkpoint_revision,
              checkpoint_digest, status, outcome, reasons, findings,
              budget_exhausted, worker_execution_id, claim_token, claimed_at,
              started_at, completed_at, failure_code, created_at, updated_at
            ) VALUES (
              ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, '[]', '[]',
              0, NULL, NULL, NULL, NULL, NULL, NULL, 1, 1
            )
          `).run(
            "synthetic-artifact-race-verification",
            cleanRecovery.id,
            cleanRecovery.attemptId,
            archive.id,
            currentInspection.id,
            disc.id,
            currentInspection.mediaGeneration,
            archive.fingerprint,
            archive.fingerprint,
            checkpoint.currentManifestRevision,
            checkpoint.currentManifestDigest,
          );
          raceFixture.close();
        }
        return result;
      },
    };
    const sourceRacedResponse = await createOperationsResponse(
      sourceRacingAccess,
      new Request(
        `${trustedOrigin}/api/operations?kind=original-disc-archives&id=${archive.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    expect(sourceRacedResponse.status).toBe(200);
    expect(await sourceRacedResponse.json()).toMatchObject({
      item: {
        archiveArtifact: {
          sourceIdentity: {
            verification: { id: "synthetic-artifact-race-verification" },
          },
        },
      },
    });
    expect(sourceSnapshotReadCount).toBe(4);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("distinguishes an unknown enqueue target from stale expectations in both adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, archive, pair, profile } = await seedReviewedMovieEncoding(fixture);
  try {
    const config = () => ({ ...fixture, webTrustedOrigin: trustedOrigin });
    const outputPath = join(fixture.mediaLibraryPath, "synthetic-unknown-binding.mkv");
    const unknownBinding = "a".repeat(64);
    const unknownRevision = "synthetic-unknown-revision";
    const cases = [
      { bindingId: unknownBinding, completedRevisionId: unknownRevision, status: 404, code: "NOT_FOUND" },
      { bindingId: unknownBinding, completedRevisionId: pair.completedRevisionId, status: 409, code: "STALE_ENCODE_BINDING" },
      { bindingId: pair.bindingId, completedRevisionId: unknownRevision, status: 409, code: "STALE_ENCODE_BINDING" },
    ];
    for (const [index, { bindingId, completedRevisionId, status, code }] of cases.entries()) {
      const mutationKey = `synthetic-unknown-binding-${index}`;
      const web = await createEncodeJobsRoute(new Request(`${trustedOrigin}/api/encode-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: "localhost:3000", Origin: trustedOrigin },
        body: JSON.stringify({ mutationKey, bindingId, completedRevisionId, encodingProfileId: profile.id, outputPath }),
      }), () => access, config);
      const cli = await fixture.run(["encode-enqueue", "--key", mutationKey, "--binding-id", bindingId,
        "--completed-revision-id", completedRevisionId, "--encoding-profile-id", profile.id, "--output-path", outputPath]);
      expect(web.status).toBe(status);
      expect(cli).toMatchObject({ exitCode: 2, result: { error: { code } } });
      expect(await web.json()).toEqual(cli.result);
      if (bindingId === pair.bindingId) {
        expect(cli.result).toMatchObject({ error: {
          current: { ...pair, originalDiscArchiveId: archive.id, sourceReady: true },
          affectedIds: { bindingId, completedRevisionId },
        } });
      }
    }
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns per-binding Recovery blockers through both adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(fixture);
  const { access, archive, pair, pairArgs, profile } = seeded;
  const recoveryId = "synthetic-encode-resolution-recovery";
  try {
    retainReviewedEncodingPath(seeded);
    markArchiveWithDvdRecoveryEvidence(fixture.databasePath, archive.id, "synthetic-encode-resolution", {
      archiveRecovery: { id: recoveryId, workStatus: "claimed" },
    });
    const config = () => ({ ...fixture, webTrustedOrigin: trustedOrigin });
    const queue = await createEncodeJobsRoute(new Request(`${trustedOrigin}/api/encode-jobs`), () => access, config);
    expect(await queue.json()).toEqual((await fixture.run(["encode-queue"])).result);
    const url = new URL(`${trustedOrigin}/api/encode-jobs`);
    url.searchParams.set("encodingProfileId", profile.id);
    for (let index = 0; index < 2; index += 1) {
      url.searchParams.append("resolveBindingId", pair.bindingId);
      url.searchParams.append("resolveCompletedRevisionId", pair.completedRevisionId);
    }
    const response = await createEncodeJobsRoute(new Request(url), () => access, config);
    const cli = await fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs, ...pairArgs]);
    expect(response.status).toBe(200);
    expect(cli.exitCode).toBe(0);
    expect(await response.json()).toEqual(cli.result);
    const blocked = {
      ...pair, logicalJob: null,
      current: { archiveRecovery: { id: recoveryId, work: { status: "claimed" } } },
      blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "STALE_ENCODE_BINDING" }),
        expect.objectContaining({ code: "ENCODE_WORK_CONFLICT" }),
        expect.objectContaining({ code: DVD_RECOVERY_EVIDENCE_ENCODING.code }),
      ]),
    };
    expect(cli.result).toMatchObject({ resolvedBindings: [blocked, blocked] });
    expect(JSON.stringify(cli.result)).not.toContain("claimToken");
    expect(JSON.stringify(cli.result)).not.toContain("claimedBy");
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares Encode Job validation and keyed outcomes across web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, profile, pair, pairArgs } = await seedReviewedMovieEncoding(fixture);
  try {
    const outputPath = join(fixture.mediaLibraryPath, "synthetic-parity.mkv");
    const key = "synthetic-encode-parity-key";
    const config = () => ({
      mediaLibraryPath: fixture.mediaLibraryPath,
      webTrustedOrigin: "http://localhost:3000",
    });
    const request = (body: object, method = "POST") => new Request("http://localhost:3000/api/encode-jobs", {
      method,
      headers: { "Content-Type": "application/json", Host: "localhost:3000", Origin: "http://localhost:3000" },
      body: JSON.stringify(body),
    });
    const web = await createEncodeJobsRoute(request({
      mutationKey: key,
      ...pair,
      encodingProfileId: profile.id,
      outputPath,
    }), () => access, config);
    expect(web.status).toBe(200);
    const webResult = await web.json();
    const cli = await fixture.run([
      "encode-enqueue", "--key", key,
      ...pairArgs,
      "--encoding-profile-id", profile.id,
      "--output-path", outputPath,
    ]);
    expect(cli.exitCode).toBe(0);
    expect(cli.result).toMatchObject({ job: webResult.job });
    const conflict = await fixture.run([
      "encode-enqueue", "--key", key,
      ...pairArgs,
      "--encoding-profile-id", profile.id,
      "--output-path", join(fixture.mediaLibraryPath, "different.mkv"),
    ]);
    expect(conflict.result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
    const jobId = webResult.job.id as string;
    const cancelled = await fixture.run([
      "encode-cancel", "--key", "synthetic-encode-parity-cancel",
      "--encode-job-id", jobId,
    ]);
    expect(cancelled.exitCode).toBe(0);
    const webCancelled = await createEncodeJobsRoute(request({
      action: "cancel", encodeJobId: jobId,
      mutationKey: "synthetic-encode-parity-cancel",
    }, "PATCH"), () => access, config);
    expect(webCancelled.status).toBe(200);
    expect(await webCancelled.json()).toMatchObject({ job: (cancelled.result as { job: object }).job });
    const selectedPreview = await createEncodeJobsRoute(request({
      action: "preview_requeue", encodeJobId: jobId, ...pair,
    }, "PATCH"), () => access, config);
    const previewed = await fixture.run(["encode-requeue-preview", "--encode-job-id", jobId, ...pairArgs]);
    expect(selectedPreview.status).toBe(200);
    expect(previewed).toMatchObject({ exitCode: 0, result: { available: true, ...pair } });
    expect(await selectedPreview.json()).toEqual({ preview: previewed.result });
    const webRequeued = await createEncodeJobsRoute(request({
      action: "requeue", encodeJobId: jobId, ...pair,
      mutationKey: "synthetic-encode-parity-requeue",
    }, "PATCH"), () => access, config);
    expect(webRequeued.status).toBe(200);
    const requeued = await fixture.run([
      "encode-requeue", "--key", "synthetic-encode-parity-requeue",
      "--encode-job-id", jobId, ...pairArgs,
    ]);
    expect(requeued.exitCode).toBe(0);
    expect(requeued.result).toMatchObject({ job: (await webRequeued.json()).job });
    const claim = access.encodeJobs.claimNext("synthetic-encode-parity-worker")!;
    access.encodeJobs.complete(claim);
    const staleKey = "synthetic-encode-parity-stale-preview";
    const expectedRevision = "synthetic-stale-completion";
    const staleWeb = await createEncodeJobsRoute(request({
      ...pair, action: "requeue", encodeJobId: jobId, mutationKey: staleKey, expectedRevision,
      acknowledgeReplacement: true,
    }, "PATCH"), () => access, config);
    const staleCli = await fixture.run(["encode-requeue", "--key", staleKey, "--encode-job-id", jobId,
      ...pairArgs, "--revision", expectedRevision, "--acknowledge"]);
    expect(staleWeb.status).toBe(409);
    expect(await staleWeb.json()).toEqual(staleCli.result);
    expect(staleCli).toMatchObject({ exitCode: 2, result: { error: {
      code: "STALE_ENCODE_PREVIEW", affectedIds: { encodeJobId: jobId, ...pair },
      current: { revision: expect.any(String), status: "completed" },
    } } });

    const alternate = access.encodingProfiles.create({
      key: "synthetic-encoding-parity-alternate", displayName: "Synthetic alternate",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" },
    });
    const collisionKey = "synthetic-encode-parity-output-collision";
    const collisionWeb = await createEncodeJobsRoute(request({
      ...pair, mutationKey: collisionKey, encodingProfileId: alternate.id, outputPath,
    }), () => access, config);
    const collisionCli = await fixture.run(["encode-enqueue", "--key", collisionKey, ...pairArgs,
      "--encoding-profile-id", alternate.id, "--output-path", outputPath]);
    expect(collisionWeb.status).toBe(409);
    expect(await collisionWeb.json()).toEqual(collisionCli.result);
    expect(collisionCli).toMatchObject({ exitCode: 2, result: { error: {
      code: "ENCODE_JOB_REJECTED", message: expect.stringContaining("already assigned"),
    } } });

    access.encodingProfiles.setActive({ id: profile.id, mediaDomain: "dvd_video", isActive: false });
    const inactiveKey = "synthetic-encode-profile-inactive";
    const httpInactive = await createEncodeJobsRoute(request({
      ...pair, mutationKey: inactiveKey, encodingProfileId: profile.id, outputPath,
    }), () => access, config);
    const cliInactive = await fixture.run(["encode-enqueue", "--key", inactiveKey, ...pairArgs,
      "--encoding-profile-id", profile.id, "--output-path", outputPath]);
    expect(httpInactive.status).toBe(409);
    expect(cliInactive.exitCode).toBe(2);
    expect(await httpInactive.json()).toEqual(cliInactive.result);
    expect(cliInactive.result).toMatchObject({ error: { code: "ENCODING_PROFILE_UNAVAILABLE" } });
    expect(access.encodeJobs.list()).toHaveLength(1);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports Archive Recovery conflicts identically through Encode web and CLI operations", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(fixture);
  const { access, archive, selection, profile, pair, pairArgs } = seeded;
  try {
    const predecessor = access.encodeJobs.enqueue({
      discSelectionId: selection.id, encodingProfileId: profile.id, outputPath: join(fixture.mediaLibraryPath, "synthetic-prior.mkv"),
    });
    access.encodeJobs.requestCancellation(predecessor.id);
    const recoveryId = "synthetic-encode-conflict-recovery";
    retainReviewedEncodingPath(seeded);
    markArchiveWithDvdRecoveryEvidence(
      fixture.databasePath,
      archive.id,
      "encode-conflict-parity",
      {
        archiveRecovery: {
          id: recoveryId,
          workStatus: "claimed",
        },
      },
    );
    const mutationKey = "synthetic-encode-conflict-enqueue";
    const outputPath = join(
      fixture.mediaLibraryPath,
      "encode-conflict-parity.mkv",
    );
    const config = () => ({
      mediaLibraryPath: fixture.mediaLibraryPath,
      originalsLibraryPath: fixture.originalsLibraryPath,
      webTrustedOrigin: trustedOrigin,
    });
    const webPreview = await createEncodeJobsRoute(new Request(
      `${trustedOrigin}/api/encode-jobs`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
        },
        body: JSON.stringify({
          action: "preview_requeue",
          encodeJobId: predecessor.id,
        }),
      },
    ), () => access, config);
    const cliPreview = await fixture.run([
      "encode-requeue-preview",
      "--encode-job-id",
      predecessor.id,
    ]);
    expect(webPreview.status).toBe(200);
    expect(cliPreview.exitCode).toBe(0);
    expect(await webPreview.json()).toEqual({ preview: cliPreview.result });
    expect(cliPreview.result).toMatchObject({ available: false,
      current: { archiveRecovery: { id: recoveryId } },
    });

    const web = await createEncodeJobsRoute(new Request(
      `${trustedOrigin}/api/encode-jobs`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
        },
        body: JSON.stringify({
          mutationKey,
          ...pair,
          encodingProfileId: profile.id,
          outputPath,
        }),
      },
    ), () => access, config);
    const cli = await fixture.run([
      "encode-enqueue",
      "--key",
      mutationKey,
      ...pairArgs,
      "--encoding-profile-id",
      profile.id,
      "--output-path",
      outputPath,
    ]);

    expect(web.status).toBe(409);
    expect(cli.exitCode).toBe(2);
    expect(cli.result).toEqual(await web.json());
    expect(cli.result).toMatchObject({
      error: {
        code: "ENCODE_WORK_CONFLICT",
        blockingReasons: expect.arrayContaining([expect.objectContaining({ code: "ENCODE_WORK_CONFLICT" })]),
        current: {
          archiveRecovery: {
            id: recoveryId,
            originalDiscArchiveId: archive.id,
            work: {
              status: "claimed",
            },
          },
          encodeJobs: [],
        },
      },
    });
    expect(JSON.stringify(cli.result)).not.toContain("claimToken");
    expect(JSON.stringify(cli.result)).not.toContain("claimedBy");
    expect(access.encodeJobs.list()).toHaveLength(1);
    const sqlite = new DatabaseSync(fixture.databasePath);
    expect(sqlite.prepare(`
      SELECT count(*) AS count
      FROM mutation_invocations
      WHERE key = ?
    `).get(mutationKey)).toEqual({ count: 0 });
    sqlite.close();

    const archiveWeb = await createOperationsResponse(
      access,
      new Request(
        `${trustedOrigin}/api/operations?kind=original-disc-archives&id=${archive.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    const archiveCli = await fixture.run([
      "inspect",
      "original-disc-archives",
      archive.id,
    ]);
    expect(archiveCli.result).toEqual(await archiveWeb.json());
    expect(archiveCli.result).toMatchObject({
      item: {
        archiveRecovery: {
          currentWork: {
            recovery: expect.objectContaining({ status: "claimed" }),
            encodeJobs: [],
          },
        },
      },
    });
    expect(JSON.stringify(archiveCli.result)).not.toContain("claimToken");
    expect(JSON.stringify(archiveCli.result)).not.toContain("claimedBy");

    const encodeWeb = await createOperationsResponse(
      access,
      new Request(
        `${trustedOrigin}/api/operations?kind=encode-jobs&id=${predecessor.id}`,
      ),
      fixture.originalsLibraryPath,
    );
    const encodeCli = await fixture.run([
      "inspect",
      "encode-jobs",
      predecessor.id,
    ]);
    expect(encodeCli.result).toEqual(await encodeWeb.json());
    expect(encodeCli.result).toMatchObject({
      item: {
        currentWork: {
          recovery: {
            id: recoveryId,
            work: expect.objectContaining({ status: "claimed" }),
          },
        },
        availableActions: expect.arrayContaining([
          expect.objectContaining({
            name: "requeue",
            eligible: false,
            blockingReasons: [expect.objectContaining({
              code: "ENCODE_WORK_CONFLICT",
            })],
          }),
        ]),
      },
    });
    expect(JSON.stringify(encodeCli.result)).not.toContain("claimToken");
    expect(JSON.stringify(encodeCli.result)).not.toContain("claimedBy");
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("replays persisted Encode enqueue outcomes before DVD evidence blocking", async () => {
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(fixture);
  const { access, archive, profile, pair, pairArgs } = seeded;
  try {
    const outputPath = join(
      fixture.mediaLibraryPath,
      "evidence-enqueue-replay.mkv",
    );
    const mutationKey = "synthetic-evidence-enqueue-replay";
    const blockedMutationKey = "synthetic-evidence-enqueue-blocked";
    const config = () => ({
      mediaLibraryPath: fixture.mediaLibraryPath,
      originalsLibraryPath: fixture.originalsLibraryPath,
      webTrustedOrigin: trustedOrigin,
    });
    const request = (key: string, path = outputPath) => new Request(
      `${trustedOrigin}/api/encode-jobs`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
        },
        body: JSON.stringify({
          mutationKey: key,
          ...pair,
          encodingProfileId: profile.id,
          outputPath: path,
        }),
      },
    );
    const command = (key: string, path = outputPath) => [
      "encode-enqueue", "--key", key,
      ...pairArgs,
      "--encoding-profile-id", profile.id,
      "--output-path", path,
    ];

    const committed = await createEncodeJobsRoute(
      request(mutationKey),
      () => access,
      config,
    );
    expect(committed.status).toBe(200);
    const committedResult = await committed.json() as { job: object };
    retainReviewedEncodingPath(seeded);
    markArchiveWithDvdRecoveryEvidence(
      fixture.databasePath,
      archive.id,
      "encode-enqueue-replay-parity",
    );

    const webReplay = await createEncodeJobsRoute(
      request(mutationKey),
      () => access,
      config,
    );
    const cliReplay = await fixture.run(command(mutationKey));
    expect(webReplay.status).toBe(200);
    expect(cliReplay.exitCode).toBe(0);
    expect(await webReplay.json()).toEqual(committedResult);
    expect(cliReplay.result).toMatchObject(committedResult);

    const changedPath = join(
      fixture.mediaLibraryPath,
      "evidence-enqueue-replay-changed.mkv",
    );
    const webConflict = await createEncodeJobsRoute(
      request(mutationKey, changedPath),
      () => access,
      config,
    );
    const cliConflict = await fixture.run(command(mutationKey, changedPath));
    expect(webConflict.status).toBe(409);
    expect(cliConflict.exitCode).toBe(2);
    expect(cliConflict.result).toEqual(await webConflict.json());
    expect(cliConflict.result).toMatchObject({
      error: { code: "MUTATION_KEY_CONFLICT" },
    });

    const webBlocked = await createEncodeJobsRoute(
      request(blockedMutationKey),
      () => access,
      config,
    );
    const cliBlocked = await fixture.run(command(blockedMutationKey));
    expect(webBlocked.status).toBe(409);
    expect(cliBlocked.exitCode).toBe(2);
    expect(cliBlocked.result).toEqual(await webBlocked.json());
    expect(cliBlocked.result).toMatchObject({ error: {
      code: "STALE_ENCODE_BINDING", blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "STALE_ENCODE_BINDING" }),
        expect.objectContaining({ code: DVD_RECOVERY_EVIDENCE_ENCODING.code }),
      ]),
    } });

    const sqlite = new DatabaseSync(fixture.databasePath);
    expect(sqlite.prepare(`
      SELECT count(*) AS count
      FROM mutation_invocations
      WHERE key = ?
    `).get(blockedMutationKey)).toEqual({ count: 0 });
    sqlite.close();
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("replays persisted Encode requeue outcomes before DVD evidence blocking", async () => {
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(fixture);
  const { access, archive, profile, pair, pairArgs, selection } = seeded;
  try {
    const original = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: join(
        fixture.mediaLibraryPath,
        "evidence-requeue-replay.mkv",
      ),
    });
    access.encodeJobs.requestCancellation(original.id);
    const mutationKey = "synthetic-evidence-requeue-replay";
    const blockedMutationKey = "synthetic-evidence-requeue-blocked";
    const config = () => ({
      mediaLibraryPath: fixture.mediaLibraryPath,
      originalsLibraryPath: fixture.originalsLibraryPath,
      webTrustedOrigin: trustedOrigin,
    });
    const request = (key: string, priority?: number) => new Request(
      `${trustedOrigin}/api/encode-jobs`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:3000",
          Origin: trustedOrigin,
        },
        body: JSON.stringify({
          action: "requeue",
          mutationKey: key,
          encodeJobId: original.id,
          ...pair,
          priority,
        }),
      },
    );
    const command = (key: string, priority?: number) => [
      "encode-requeue", "--key", key,
      "--encode-job-id", original.id, ...pairArgs,
      ...(priority === undefined ? [] : ["--priority", String(priority)]),
    ];

    const committed = await createEncodeJobsRoute(
      request(mutationKey),
      () => access,
      config,
    );
    expect(committed.status).toBe(200);
    const committedResult = await committed.json() as { job: object };
    access.encodeJobs.requestCancellation(original.id);
    retainReviewedEncodingPath(seeded);
    markArchiveWithDvdRecoveryEvidence(
      fixture.databasePath,
      archive.id,
      "encode-requeue-replay-parity",
    );

    const webReplay = await createEncodeJobsRoute(
      request(mutationKey),
      () => access,
      config,
    );
    const cliReplay = await fixture.run(command(mutationKey));
    expect(webReplay.status).toBe(200);
    expect(cliReplay.exitCode).toBe(0);
    expect(await webReplay.json()).toEqual(committedResult);
    expect(cliReplay.result).toMatchObject(committedResult);

    const webConflict = await createEncodeJobsRoute(
      request(mutationKey, 7),
      () => access,
      config,
    );
    const cliConflict = await fixture.run(command(mutationKey, 7));
    expect(webConflict.status).toBe(409);
    expect(cliConflict.exitCode).toBe(2);
    expect(cliConflict.result).toEqual(await webConflict.json());
    expect(cliConflict.result).toMatchObject({
      error: { code: "MUTATION_KEY_CONFLICT" },
    });

    const webBlocked = await createEncodeJobsRoute(
      request(blockedMutationKey),
      () => access,
      config,
    );
    const cliBlocked = await fixture.run(command(blockedMutationKey));
    expect(webBlocked.status).toBe(409);
    expect(cliBlocked.exitCode).toBe(2);
    expect(cliBlocked.result).toEqual(await webBlocked.json());
    expect(cliBlocked.result).toMatchObject({ error: {
      code: "STALE_ENCODE_BINDING", blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "STALE_ENCODE_BINDING" }),
        expect.objectContaining({ code: DVD_RECOVERY_EVIDENCE_ENCODING.code }),
      ]),
    } });

    const sqlite = new DatabaseSync(fixture.databasePath);
    expect(sqlite.prepare(`
      SELECT count(*) AS count
      FROM mutation_invocations
      WHERE key = ?
    `).get(blockedMutationKey)).toEqual({ count: 0 });
    sqlite.close();
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the same health and readiness results through web and CLI adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const healthResponse = createHealthResponse(access);
    const readinessResponse = createDeploymentReadinessResponse(access);

    expect(healthResponse.status).toBe(200);
    expect(readinessResponse.status).toBe(200);
    expect(healthResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(readinessResponse.headers.get("Cache-Control")).toBe("no-store");
    expect((await fixture.run(["health"])).result).toEqual(await healthResponse.json());
    expect((await fixture.run(["readiness"])).result).toEqual(await readinessResponse.json());
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares supported, unsupported, and failed recovery storage preflight through web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const verifiedFacts = {
    filesystemType: "synthetic-local",
    storageClass: "local" as const,
    mutationProtection: {
      status: "verified" as const, contract: "linux-rwf-atomic-v1" as const,
      unitBytes: 4_096, memoryAlignmentBytes: 512,
    },
    journalReservationBytes: 1_048_576,
    journalPayloadBytes: 983_040,
    journalReservation: "verified" as const,
    journalSynchronization: "verified" as const,
    imageSynchronization: "verified" as const,
    checkpointSynchronization: "verified" as const,
    checkpointReplacement: "verified" as const,
    directorySynchronization: "verified" as const,
    crossProcessWriterExclusion: "verified" as const,
    crossHostWriterExclusion: "not_applicable" as const,
    disconnectionBehavior: "not_applicable" as const,
  };
  try {
    const cases = [
      {
        input: {
          contractVersion: "dvd-recovery-storage-preflight-v1" as const,
          status: "supported" as const,
          reasonCode: null,
          facts: verifiedFacts,
        },
        expected: { available: true, blockingReasons: [] },
      },
      {
        input: {
          contractVersion: "dvd-recovery-storage-preflight-v1" as const,
          status: "unsupported" as const,
          reasonCode: "STORAGE_UNSUPPORTED" as const,
          facts: {
            ...verifiedFacts,
            filesystemType: "synthetic-network",
            storageClass: "network" as const,
            journalReservation: "not_tested" as const,
            journalSynchronization: "not_tested" as const,
            imageSynchronization: "not_tested" as const,
            checkpointSynchronization: "not_tested" as const,
            checkpointReplacement: "not_tested" as const,
            directorySynchronization: "not_tested" as const,
            crossProcessWriterExclusion: "not_tested" as const,
            crossHostWriterExclusion: "unproven" as const,
            disconnectionBehavior: "unproven" as const,
          },
        },
        expected: {
          available: false,
          blockingReasons: [expect.objectContaining({
            code: "STORAGE_UNSUPPORTED",
          })],
        },
      },
      {
        input: {
          contractVersion: "dvd-recovery-storage-preflight-v1" as const,
          status: "unsupported" as const,
          reasonCode: "STORAGE_UNSUPPORTED" as const,
          facts: {
            ...verifiedFacts,
            mutationProtection: {
              status: "unproven" as const, contract: null, unitBytes: null,
              memoryAlignmentBytes: null,
            },
            imageSynchronization: "not_tested" as const,
          },
        },
        expected: {
          available: false,
          blockingReasons: [expect.objectContaining({ code: "STORAGE_UNSUPPORTED" })],
        },
      },
      {
        input: {
          contractVersion: "dvd-recovery-storage-preflight-v1" as const,
          status: "failed_prerequisite" as const,
          reasonCode: "JOURNAL_CAPACITY_INSUFFICIENT" as const,
          facts: {
            ...verifiedFacts,
            mutationProtection: {
              ...verifiedFacts.mutationProtection,
              unitBytes: 1_048_576,
            },
            imageSynchronization: "not_tested" as const,
          },
        },
        expected: {
          available: false,
          blockingReasons: [expect.objectContaining({ code: "JOURNAL_CAPACITY_INSUFFICIENT" })],
        },
      },
      {
        input: {
          contractVersion: "dvd-recovery-storage-preflight-v1" as const,
          status: "failed_prerequisite" as const,
          reasonCode: "JOURNAL_SYNC_FAILED" as const,
          facts: {
            ...verifiedFacts,
            journalSynchronization: "failed" as const,
            imageSynchronization: "not_tested" as const,
            checkpointSynchronization: "not_tested" as const,
            checkpointReplacement: "not_tested" as const,
            directorySynchronization: "not_tested" as const,
            crossProcessWriterExclusion: "not_tested" as const,
          },
        },
        expected: {
          available: false,
          blockingReasons: [expect.objectContaining({
            code: "JOURNAL_SYNC_FAILED",
          })],
        },
      },
    ];

    for (const testCase of cases) {
      access.dvdRecoveryStorage.record(testCase.input);
      const web = createDeploymentReadinessResponse(access);
      const cli = await fixture.run(["readiness"]);

      expect(web.status).toBe(200);
      expect(cli.exitCode).toBe(0);
      expect(cli.result).toEqual(await web.json());
      expect(cli.result).toMatchObject({
        dvdRecoveryStorage: testCase.expected,
      });
    }
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the same operational records and evidence through web and CLI", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr0", isEnabled: true, isPresent: true,
    });
    const started = access.discInspections.beginOrResume({
      opticalDriveId: drive.id,
      mediaGeneration: "synthetic-generation",
      mediaCapacityBytes: 2_048,
    });
    access.discInspections.record(started.claim!, {
      type: "fail", reasonCode: "metadata_read_failed", diagnostic: "synthetic read failure",
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-fingerprint",
      volumeLabel: "SYNTHETIC_DISC",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const archiveDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/sr1", isEnabled: true, isPresent: true,
    });
    const archivedDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: archiveDrive.id,
      discKind: "dvd",
      fingerprint: "synthetic-archived-fingerprint",
      volumeLabel: "SYNTHETIC_ARCHIVED_DISC",
    });
    access.catalog.updateDetectedDiscStatus(archivedDisc.id, "scanned");
    const settled = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: archiveDrive.id,
      mediaGeneration: "synthetic-archived-generation",
      mediaCapacityBytes: 2_048,
    });
    access.discInspections.record(settled.claim, {
      type: "metadata", volumeLabel: archivedDisc.volumeLabel,
      titleCount: 0, chapterCount: 0, audioStreamCount: 0,
      subtitleStreamCount: 0, totalBytes: 2_048,
    });
    const completedInspection = access.discInspections.record(settled.claim, {
      type: "complete", detectedDiscId: archivedDisc.id,
    });
    settled.restoreSystemTime();
    access.archiveRequests.create({ detectedDiscId: archivedDisc.id });
    const job = access.archiveJobs.startForInspection(
      completedInspection.id, "synthetic-worker",
    )!;
    const completedJob = access.archiveJobs.publish(job, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic.iso"),
      sizeBytes: 2_048,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("dvd-recovery-v1"),
    });
    const archiveId = completedJob.originalDiscArchiveId!;
    const historicalArchiveResponse = await createOperationsResponse(
      access,
      new Request(
        `http://localhost/api/operations?kind=original-disc-archives&id=${archiveId}`,
      ),
      fixture.originalsLibraryPath,
    );
    const historicalArchiveCli = await fixture.run([
      "inspect",
      "original-disc-archives",
      archiveId,
    ]);
    expect(historicalArchiveCli.result).toEqual(
      await historicalArchiveResponse.json(),
    );
    expect((historicalArchiveCli.result as { item: object }).item)
      .not.toHaveProperty("archiveArtifact");
    const mediaItem = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Film" });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archiveId,
      mediaItemId: mediaItem.id,
      sourceIdentity: { kind: "main_feature" },
    });
    const revisedArchive = access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!;
    access.catalog.completeCatalogReview(
      archiveId, revisedArchive.updatedAt, "reviewed_with_selections",
    );
    const profile = access.encodingProfiles.create({
      key: "synthetic-parity", displayName: "Synthetic parity", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const encodeJob = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: join(fixture.mediaLibraryPath, "synthetic.mkv"),
    });
    const encodeClaim = access.encodeJobs.claimNext("synthetic-encode-worker")!;
    access.encodeJobs.failWithReport(encodeClaim, {
      schemaVersion: 1, reasonCode: "command_failed", phase: "encoding",
      retryability: "appropriate", diagnostic: "Synthetic encode failure",
      evidence: { kind: "exit_status", exitStatus: 17 },
    });
    const evidenceFixture = new DatabaseSync(fixture.databasePath);
    evidenceFixture.prepare(`
      INSERT INTO archive_requests (
        id, detected_disc_id, evidence_format, status, priority,
        fulfilled_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'fulfilled', 0, 1, 1, 1)
    `).run(
      "synthetic-evidence-request",
      archivedDisc.id,
      DVD_RECOVERY_EVIDENCE_FORMAT,
    );
    evidenceFixture.prepare(`
      INSERT INTO archive_jobs (
        id, archive_request_id, disc_inspection_id, detected_disc_id,
        original_disc_archive_id, evidence_format, attempt_ordinal, status,
        priority, progress_phase, progress_percent, progress_bytes,
        last_progress_at, started_at, completed_at, created_at, updated_at
      ) VALUES (?, 'synthetic-evidence-request', ?, ?, ?, ?, 1, 'completed',
        0, 'finalizing', 100, 2048, 1, 1, 1, 1, 1)
    `).run(
      "synthetic-evidence-job",
      completedInspection.id,
      archivedDisc.id,
      archiveId,
      DVD_RECOVERY_EVIDENCE_FORMAT,
    );
    evidenceFixture.prepare(`
      UPDATE original_disc_archives
      SET integrity = 'unknown',
          integrity_policy_version = NULL,
          bad_sector_count = NULL,
          bad_area_count = NULL,
          bad_sector_ranges = NULL,
          bad_sector_counts_by_title = NULL
      WHERE id = ?
    `).run(archiveId);
    const unrecoveredSourceRangeRecords = [{
      startLba: 0,
      sectorCount: 1,
      classification: "skipped_untested",
    }] as const;
    const unrecoveredSourceRanges = JSON.stringify(
      unrecoveredSourceRangeRecords,
    );
    const boundaryEvidence = archiveBoundaryEvidenceFromRecord(revisedArchive);
    if (boundaryEvidence === null) {
      throw new Error("Expected Archive Boundary Evidence");
    }
    const boundaryEvidenceDigest =
      createDvdArchiveBoundaryEvidenceDigest(boundaryEvidence);
    const manifestId = "synthetic-evidence-manifest";
    const {
      unrecoveredSourceRangesDigest: sourceRangesDigest,
      manifestDigest,
    } = createDvdArchiveEvidenceManifestDigests({
      originalDiscArchiveId: archiveId,
      revision: 1,
      previousManifestId: null,
      previousManifestDigest: null,
      recoveryReadId: null,
      recoveryReadEvidenceDigest: null,
      evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
      imageFingerprint: revisedArchive.fingerprint,
      sectorSizeBytes: 2_048,
      acceptedEndLbaExclusive: 1,
      boundaryPolicyVersion: revisedArchive.boundaryPolicyVersion!,
      boundaryReportedSizeBytes: revisedArchive.boundaryReportedSizeBytes!,
      boundaryPublishedSizeBytes:
        revisedArchive.boundaryPublishedSizeBytes!,
      boundaryEvidenceDigest,
      unrecoveredSourceRanges: unrecoveredSourceRangeRecords,
    });
    evidenceFixture.prepare(`
      INSERT INTO dvd_archive_evidence_manifests (
        id, original_disc_archive_id, revision, evidence_format,
        image_fingerprint, sector_size_bytes, accepted_end_lba_exclusive,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        unrecovered_source_ranges, unrecovered_source_ranges_digest,
        manifest_digest, created_at
      )
      SELECT ?, id, 1, ?, fingerprint, 2048, 1,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, ?, ?, ?, ?, 1
      FROM original_disc_archives
      WHERE id = ?
    `).run(
      manifestId,
      DVD_RECOVERY_EVIDENCE_FORMAT,
      boundaryEvidenceDigest,
      unrecoveredSourceRanges,
      sourceRangesDigest,
      manifestDigest,
      archiveId,
    );
    evidenceFixture.prepare(`
      INSERT INTO dvd_archive_evidence_headers (
        original_disc_archive_id, source_archive_job_id, evidence_format,
        boundary_policy_version, boundary_reported_size_bytes,
        boundary_published_size_bytes, boundary_evidence_digest,
        sector_size_bytes, accepted_end_lba_exclusive, current_manifest_id,
        current_manifest_revision, current_manifest_digest, created_at,
        updated_at
      )
      SELECT id, 'synthetic-evidence-job', ?, boundary_policy_version,
        boundary_reported_size_bytes, boundary_published_size_bytes, ?,
        2048, 1, ?, 1, ?, 1, 1
      FROM original_disc_archives
      WHERE id = ?
    `).run(
      DVD_RECOVERY_EVIDENCE_FORMAT,
      boundaryEvidenceDigest,
      manifestId,
      manifestDigest,
      archiveId,
    );
    evidenceFixture.close();
    const laggingProjectionResponse = await createOperationsResponse(
      access,
      new Request(
        `http://localhost/api/operations?kind=original-disc-archives&id=${archiveId}`,
      ),
    );
    expect(await laggingProjectionResponse.json()).toMatchObject({
      item: {
        integrity: "incomplete_read",
        badSectorCount: 1,
        badAreaCount: 1,
        badSectorRanges: null,
        structuralAssessment: {
          state: "pending",
          currentAssessmentIdentity: null,
          unavailableReasons: [{ code: "ASSESSMENT_PENDING" }],
        },
      },
    });
    const structuralAssessment = {
      assessment: createDvdStructuralAssessment({
        checkpoint: {
          originalDiscArchiveId: archiveId,
          manifestId,
          manifestRevision: 1,
          manifestDigest,
          acceptedEndLbaExclusive: 1,
        },
        findings: ([
          "filesystem_structure",
          "dvd_navigation",
          "title_enumeration",
        ] as const).map((checkKind) => ({
          checkKind,
          policyVersion: "synthetic-structural-check-v1",
          testedExtent: {
            startLba: 0,
            endLbaExclusive: 1,
            observedSectorCount: 1,
          },
          outcome: "valid" as const,
          reason: null,
          evidenceReference: `synthetic-evidence:${checkKind}`,
        })),
      }),
    };
    const structuralFixture = new DatabaseSync(fixture.databasePath);
    structuralFixture.prepare(`
      INSERT INTO dvd_structural_assessments (
        id, original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive, policy_version,
        validity, findings, created_at
      ) VALUES (?, ?, ?, 1, ?, 1, ?, ?, ?, 2)
    `).run(
      structuralAssessment.assessment.id,
      archiveId,
      manifestId,
      manifestDigest,
      structuralAssessment.assessment.policyVersion,
      structuralAssessment.assessment.validity,
      JSON.stringify(structuralAssessment.assessment.findings),
    );
    structuralFixture.prepare(`
      INSERT INTO dvd_structural_check_attempts (
        original_disc_archive_id, manifest_id, manifest_revision,
        manifest_digest, accepted_end_lba_exclusive, outcome,
        assessment_id, findings, created_at
      ) VALUES (?, ?, 1, ?, 1, 'completed', ?, ?, 2)
    `).run(
      archiveId,
      manifestId,
      manifestDigest,
      structuralAssessment.assessment.id,
      JSON.stringify(structuralAssessment.assessment.findings),
    );
    structuralFixture.close();
    const archiveReviewResponse = await readArchiveReviewRoute(
      new Request(`http://localhost/api/archive-reviews/${archiveId}`),
      { view: "show", id: archiveId },
      () => access,
    );
    const archiveReviewCli = await fixture.run(["archive-review", "show", archiveId]);
    expect(archiveReviewResponse.status).toBe(200);
    expect(archiveReviewCli.result).toEqual(await archiveReviewResponse.json());
    expect(archiveReviewCli.result).toMatchObject({
      archive: { id: archiveId, integrity: "incomplete_read" },
    });
    const projectionFixture = new DatabaseSync(fixture.databasePath);
    projectionFixture.prepare(`
      UPDATE original_disc_archives
      SET integrity_evidence_revision = 1,
          integrity = 'incomplete_read',
          integrity_policy_version = ?,
          bad_sector_count = 1,
          bad_area_count = 1,
          bad_sector_ranges = '[{"startLba":0,"sectorCount":1}]',
          bad_sector_counts_by_title = NULL
      WHERE id = ?
    `).run(DVD_RECOVERY_EVIDENCE_FORMAT, archiveId);
    projectionFixture.prepare(`
      INSERT INTO archive_recoveries (
        id, original_disc_archive_id, attempt_id, attempt_ordinal, status,
        created_at, updated_at
      ) VALUES (
        'synthetic-evidence-recovery', ?,
        'synthetic-evidence-recovery-attempt', 1, 'eligible', 1, 1
      )
    `).run(archiveId);
    projectionFixture.prepare(`
      INSERT INTO archive_requests (
        id, detected_disc_id, evidence_format, status, priority,
        created_at, updated_at
      ) VALUES (
        'synthetic-evidence-pending-request', ?, ?, 'pending', 0, 1, 1
      )
    `).run(archivedDisc.id, DVD_RECOVERY_EVIDENCE_FORMAT);
    projectionFixture.close();
    const markedRequestResponse = await createOperationsResponse(
      access,
      new Request(
        "http://localhost/api/operations?kind=archive-requests&id=synthetic-evidence-pending-request",
      ),
    );
    const markedRequestCli = await fixture.run([
      "inspect",
      "archive-requests",
      "synthetic-evidence-pending-request",
    ]);
    expect(markedRequestCli.result).toEqual(
      await markedRequestResponse.json(),
    );
    expect(markedRequestCli.result).toMatchObject({
      item: {
        evidenceFormat: DVD_RECOVERY_EVIDENCE_FORMAT,
        waiting: {
          code: "dvd_recovery_evidence_admission_closed",
          message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        },
        availableActions: [
          expect.objectContaining({
            name: "cancel",
            eligible: true,
            blockingReasons: [],
          }),
          expect.objectContaining({
            name: "retry",
            eligible: false,
            blockingReasons: [{
              code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
              message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
            }],
          }),
        ],
      },
    });
    const cancelKey = "00000000-0000-4000-8000-000000000403";
    const cancelRequest = () => new Request(
      "http://localhost/api/archive-requests/synthetic-evidence-pending-request",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ mutationKey: cancelKey }),
      },
    );
    const webCancellation = await createArchiveRequestCancellationRoute(
      cancelRequest(),
      "synthetic-evidence-pending-request",
      () => access,
      () => "http://localhost",
    );
    const cliCancellation = await fixture.run([
      "cancel-archive-request",
      "--key",
      cancelKey,
      "--archive-request-id",
      "synthetic-evidence-pending-request",
    ]);
    expect(webCancellation.status).toBe(200);
    expect(cliCancellation.exitCode).toBe(0);
    expect(cliCancellation.result).toEqual(await webCancellation.json());
    expect(cliCancellation.result).toMatchObject({
      archiveRequest: { status: "cancelled" },
    });
    const replayedCancellation = await createArchiveRequestCancellationRoute(
      cancelRequest(),
      "synthetic-evidence-pending-request",
      () => access,
      () => "http://localhost",
    );
    expect(replayedCancellation.status).toBe(200);
    expect(await replayedCancellation.json()).toEqual(cliCancellation.result);

    const retryKey = "00000000-0000-4000-8000-000000000404";
    const retryRequest = new Request(
      "http://localhost/api/archive-requests/synthetic-evidence-pending-request/retry",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ mutationKey: retryKey }),
      },
    );
    const webRetry = await createArchiveRequestRetryRoute(
      retryRequest,
      "synthetic-evidence-pending-request",
      () => access,
      () => "http://localhost",
    );
    const cliRetry = await fixture.run([
      "retry-archive-request",
      "--key",
      retryKey,
      "--archive-request-id",
      "synthetic-evidence-pending-request",
    ]);
    expect(webRetry.status).toBe(409);
    expect(cliRetry.exitCode).toBe(2);
    expect(cliRetry.result).toEqual(await webRetry.json());
    expect(cliRetry.result).toEqual({
      error: {
        code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
        message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        blockingReasons: [{
          code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
          message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        }],
      },
    });
    expect(access.archiveRequests.find(
      "synthetic-evidence-pending-request" as ArchiveRequestId,
    )).toMatchObject({ status: "cancelled" });
    const replayFixture = new DatabaseSync(fixture.databasePath);
    expect(replayFixture.prepare(`
      SELECT count(*) AS count
      FROM mutation_invocations
      WHERE key IN (?, ?)
    `).get(
      "00000000-0000-4000-8000-000000000403",
      "00000000-0000-4000-8000-000000000404",
    )).toEqual({ count: 1 });
    replayFixture.close();
    expect(access.catalog.listDiscSelections({ encodeEligibleOnly: true }))
      .not.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: selection.id }),
      ]));
    const unreviewedEvidenceFixture = new DatabaseSync(fixture.databasePath);
    unreviewedEvidenceFixture.prepare(`
      UPDATE original_disc_archives
      SET catalog_review_outcome = 'needs_review',
          catalog_reviewed_at = NULL
      WHERE id = ?
    `).run(archiveId);
    unreviewedEvidenceFixture.close();
    const encodeConfig = () => ({
      mediaLibraryPath: fixture.mediaLibraryPath,
      originalsLibraryPath: fixture.originalsLibraryPath,
      webTrustedOrigin: trustedOrigin,
    });
    for (const blockedMutation of [
      {
        command: [
          "encode-requeue-preview", "--encode-job-id", encodeJob.id,
        ],
        method: "PATCH",
        body: {
          action: "preview_requeue",
          encodeJobId: encodeJob.id,
        },
      },
      {
        command: [
          "encode-enqueue", "--key", "synthetic-evidence-encode-enqueue",
          "--disc-selection-id", selection.id,
          "--encoding-profile-id", profile.id,
          "--output-path", join(fixture.mediaLibraryPath, "blocked-evidence.mkv"),
        ],
        method: "POST",
        body: {
          mutationKey: "synthetic-evidence-encode-enqueue",
          discSelectionId: selection.id,
          encodingProfileId: profile.id,
          outputPath: join(fixture.mediaLibraryPath, "blocked-evidence.mkv"),
        },
      },
      {
        command: [
          "encode-requeue", "--key", "synthetic-evidence-encode-requeue",
          "--encode-job-id", encodeJob.id,
        ],
        method: "PATCH",
        body: {
          action: "requeue",
          mutationKey: "synthetic-evidence-encode-requeue",
          encodeJobId: encodeJob.id,
        },
      },
    ] as const) {
      const web = await createEncodeJobsRoute(new Request(
        `${trustedOrigin}/api/encode-jobs`,
        {
          method: blockedMutation.method,
          headers: {
            "Content-Type": "application/json",
            Host: "localhost:3000",
            Origin: trustedOrigin,
          },
          body: JSON.stringify(blockedMutation.body),
        },
      ), () => access, encodeConfig);
      const cli = await fixture.run(blockedMutation.command);
      if ("action" in blockedMutation.body && blockedMutation.body.action === "preview_requeue") {
        expect(web.status).toBe(200);
        expect(cli.exitCode).toBe(0);
        expect(await web.json()).toEqual({ preview: cli.result });
        expect(cli.result).toMatchObject({ available: false, blockingReasons: expect.arrayContaining([
          expect.objectContaining({ code: DVD_RECOVERY_EVIDENCE_ENCODING.code }),
        ]) });
      } else {
        expect(web.status).toBe(400);
        expect(cli.exitCode).toBe(2);
        expect(cli.result).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
      }
    }
    const encodeReplayFixture = new DatabaseSync(fixture.databasePath);
    expect(encodeReplayFixture.prepare(`
      SELECT count(*) AS count
      FROM mutation_invocations
      WHERE key IN (?, ?)
    `).get(
      "synthetic-evidence-encode-enqueue",
      "synthetic-evidence-encode-requeue",
    )).toEqual({ count: 0 });
    encodeReplayFixture.close();
    const incident = access.workerIncidents.record({
      schemaVersion: 1,
      workerKind: "archive",
      reasonCode: "poll_failure",
      phase: "polling",
      retryability: "automatic",
      evidence: {},
    });

    for (const kind of [
      "optical-drives", "detected-discs", "disc-inspections", "archive-requests",
      "archive-jobs", "original-disc-archives", "encode-jobs", "worker-incidents", "activity",
    ]) {
      const response = await createOperationsResponse(access,
        new Request(`http://localhost/api/operations?kind=${kind}`),
        fixture.originalsLibraryPath);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect((await fixture.run(["inspect", kind])).result).toEqual(await response.json());
    }
    for (const [kind, id] of [
      ["optical-drives", drive.id],
      ["detected-discs", disc.id],
      ["disc-inspections", started.inspection.id],
      ["archive-requests", request.id],
      ["archive-jobs", completedJob.id],
      ["original-disc-archives", archiveId],
      ["encode-jobs", encodeJob.id],
      ["worker-incidents", incident.id],
    ]) {
      const response = await createOperationsResponse(access,
        new Request(`http://localhost/api/operations?kind=${kind}&id=${id}`),
        fixture.originalsLibraryPath);
      expect(response.status).toBe(200);
      expect((await fixture.run(["inspect", kind, id])).result).toEqual(await response.json());
    }
    const encodeHistoryResponse = await createOperationsResponse(
      access,
      new Request(
        `http://localhost/api/operations?kind=encode-jobs&id=${encodeJob.id}&limit=1&offset=0`,
      ),
    );
    expect(encodeHistoryResponse.status).toBe(200);
    expect((await fixture.run([
      "inspect",
      "encode-jobs",
      encodeJob.id,
      "--limit",
      "1",
      "--offset",
      "0",
    ])).result).toEqual(await encodeHistoryResponse.json());
    for (const [target, expectedId] of [
      ["original_disc_archive", archiveId],
      ["encode_job_output", encodeJob.id],
    ] as const) {
      const response = createFilesystemVerificationInventoryRoute(
        new Request(
          `http://localhost/api/filesystem-verification?target=${target}&offset=0`,
        ),
        () => access,
      );
      const cli = await fixture.run([
        "filesystem-verification-inventory",
        "--target",
        target,
        "--offset",
        "0",
      ]);
      expect(cli.exitCode).toBe(0);
      expect(cli.result).toEqual(await response.json());
      expect(cli.result).toMatchObject({
        inventory: {
          target,
          items: expect.arrayContaining([
            expect.objectContaining({ id: expectedId, target }),
          ]),
        },
      });
    }
    expect((await fixture.run([
      "filesystem-verification-inventory",
      "--target",
      "unsupported",
    ])).result).toEqual({
      error: {
        code: "INVALID_ARGUMENTS",
        message: "A verification target and nonnegative offset are required.",
      },
    });
    expect((await fixture.run(["inspect", "disc-inspections", started.inspection.id])).result)
      .toMatchObject({ item: {
        attempts: [expect.objectContaining({ reasonCode: "metadata_read_failed" })],
        availableActions: [expect.objectContaining({ eligible: true })],
      } });
    await defaultArchiveImageOwnership.withInitialPublicationWriter({
      archiveId,
      imagePath: join(fixture.originalsLibraryPath, "synthetic.iso"),
      originalsLibraryPath: fixture.originalsLibraryPath,
      signal: new AbortController().signal,
      async task() {},
    });
    const archiveInspection = await fixture.run([
      "inspect", "original-disc-archives", archiveId,
    ]);
    expect(archiveInspection.result).toMatchObject({ item: {
        boundaryReportedSizeBytes: 2_048,
        boundaryPublishedSizeBytes: 2_048,
        integrity: "incomplete_read",
        badSectorCount: 1,
        badAreaCount: 1,
        badSectorRanges: null,
        structuralAssessment: {
          state: "current",
          checkpoint: { manifestId, manifestRevision: 1 },
          currentAssessmentIdentity: structuralAssessment.assessment.id,
          assessment: {
            id: structuralAssessment.assessment.id,
            validity: "valid",
            findings: [
              { checkKind: "filesystem_structure", outcome: "valid" },
              { checkKind: "dvd_navigation", outcome: "valid" },
              { checkKind: "title_enumeration", outcome: "valid" },
            ],
          },
          unavailableReasons: [],
        },
        archiveRecovery: {
          available: false,
          blockingReasons: expect.arrayContaining([
            expect.objectContaining({
              code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
            }),
            expect.objectContaining({ code: "STORAGE_UNSUPPORTED" }),
          ]),
          storage: {
            available: false,
            blockingReasons: [expect.objectContaining({
              code: "STORAGE_UNSUPPORTED",
            })],
          },
          ownership: {
            writer: { state: "inactive" },
            workerClaim: { state: "none" },
            stableRead: { available: true, blockingReasons: [] },
          },
        },
        archiveArtifact: {
          initialPreservation: {
            saved: true,
            archiveRequest: { status: "fulfilled" },
            archiveJob: { status: "completed" },
          },
          recovery: {
            state: "running",
            checkpoint: { revision: 1, manifestDigest },
            progress: {
              skippedUntestedSectorCount: 1,
              individuallyFailedSectorCount: 0,
              recoveredSectorCount: 0,
              unresolvedSectorCount: 1,
            },
          },
          readiness: {
            sourceStability: {
              ready: false,
              state: "recovering",
              reasons: expect.arrayContaining([
                expect.objectContaining({ code: "RECOVERY_ACTIVE" }),
              ]),
            },
            titleAssessment: { ready: false, state: "pending" },
            encodeEligibility: { ready: false },
          },
          actions: expect.arrayContaining([
            expect.objectContaining({ name: "stop" }),
            expect.objectContaining({ name: "resume" }),
            expect.objectContaining({ name: "verify-disc" }),
            expect.objectContaining({ name: "confirm-disc" }),
            expect.objectContaining({ name: "reconcile" }),
          ]),
        },
      } });
    expect((archiveInspection.result as {
      item: { archiveArtifact: { actions: Array<{ name: string }> } };
    }).item.archiveArtifact.actions.map(({ name }) => name)).toEqual([
      "stop",
      "resume",
      "verify-disc",
      "confirm-disc",
      "reconcile",
    ]);
    for (const [status, projectedState, pauseReason, stopOperationId,
      stopRequestedAt, stoppedAt] of [
      ["waiting_for_disc", "waiting", null, null, null, null],
      ["paused", "paused", "no_progress", null, null, null],
      ["stopping", "stopping", null, "synthetic-stop", 10, null],
      ["stopped", "stopped", null, "synthetic-stop", 10, 11],
    ] as const) {
      const stateFixture = new DatabaseSync(fixture.databasePath);
      stateFixture.prepare(`
        UPDATE archive_recoveries
        SET status = ?, pause_reason = ?, stop_operation_id = ?,
            stop_requested_at = ?, stopped_at = ?, fault_code = NULL,
            updated_at = updated_at + 1
        WHERE id = 'synthetic-evidence-recovery'
      `).run(
        status,
        pauseReason,
        stopOperationId,
        stopRequestedAt,
        stoppedAt,
      );
      stateFixture.close();
      const stateResponse = await createOperationsResponse(
        access,
        new Request(
          `http://localhost/api/operations?kind=original-disc-archives&id=${archiveId}`,
        ),
        fixture.originalsLibraryPath,
      );
      const stateCli = await fixture.run([
        "inspect",
        "original-disc-archives",
        archiveId,
      ]);
      expect(stateCli.result).toEqual(await stateResponse.json());
      expect(stateCli.result).toMatchObject({
        item: { archiveArtifact: { recovery: { state: projectedState } } },
      });
    }
    const faultedRecoveryFixture = new DatabaseSync(fixture.databasePath);
    faultedRecoveryFixture.prepare(`
      UPDATE archive_recoveries
      SET status = 'faulted', pause_reason = NULL, stopped_at = NULL,
          fault_code = 'CONSISTENCY_FAULT', updated_at = updated_at + 1
      WHERE id = 'synthetic-evidence-recovery'
    `).run();
    faultedRecoveryFixture.close();
    const faultedArtifactResponse = await createOperationsResponse(
      access,
      new Request(
        `http://localhost/api/operations?kind=original-disc-archives&id=${archiveId}`,
      ),
      fixture.originalsLibraryPath,
    );
    const faultedArtifactCli = await fixture.run([
      "inspect",
      "original-disc-archives",
      archiveId,
    ]);
    expect(faultedArtifactCli.result).toEqual(
      await faultedArtifactResponse.json(),
    );
    expect(faultedArtifactCli.result).toMatchObject({
      item: {
        archiveArtifact: {
          initialPreservation: { saved: true },
          recovery: { state: "faulted" },
          readiness: {
            sourceStability: {
              ready: false,
              state: "faulted",
              reasons: expect.arrayContaining([
                expect.objectContaining({ code: "RECOVERY_FAULTED" }),
              ]),
            },
            encodeEligibility: { ready: false },
          },
        },
      },
    });
    await defaultArchiveImageOwnership.withInitialPublicationWriter({
      archiveId,
      imagePath: join(fixture.originalsLibraryPath, "synthetic.iso"),
      originalsLibraryPath: fixture.originalsLibraryPath,
      signal: new AbortController().signal,
      async task() {
        const response = await createOperationsResponse(
          access,
          new Request(
            `http://localhost/api/operations?kind=original-disc-archives&id=${archiveId}`,
          ),
          fixture.originalsLibraryPath,
        );
        const cli = await fixture.run([
          "inspect",
          "original-disc-archives",
          archiveId,
        ]);
        expect(cli.result).toEqual(await response.json());
        expect(cli.result).toMatchObject({
          item: {
            archiveRecovery: {
              ownership: {
                writer: { state: "active" },
                workerClaim: { state: "active" },
                stableRead: {
                  available: false,
                  blockingReasons: [{ code: "WRITER_NOT_QUIESCENT" }],
                },
              },
            },
          },
        });
        const recoveryResponse = await createOperationsResponse(
          access,
          new Request(
            "http://localhost/api/operations?kind=archive-recoveries&id=synthetic-evidence-recovery",
          ),
          fixture.originalsLibraryPath,
        );
        const recoveryCli = await fixture.run([
          "inspect",
          "archive-recoveries",
          "synthetic-evidence-recovery",
        ]);
        expect(recoveryCli.result).toEqual(await recoveryResponse.json());
        expect(recoveryCli.result).toMatchObject({
          item: {
            availableActions: expect.arrayContaining([
              expect.objectContaining({
                name: "resume",
                available: false,
                blockingReasons: expect.arrayContaining([
                  expect.objectContaining({ code: "WRITER_NOT_QUIESCENT" }),
                ]),
              }),
            ]),
          },
        });
      },
    });
    expect(
      (archiveInspection.result as {
        item: object;
      }).item,
    ).not.toHaveProperty("dvdRecoveryEvidence");
    expect(
      (archiveInspection.result as {
        item: object;
      }).item,
    ).not.toHaveProperty("integrityEvidenceRevision");
    expect((await fixture.run(["inspect", "encode-jobs", encodeJob.id])).result)
      .toMatchObject({ item: {
        status: "failed",
        history: [expect.objectContaining({ id: encodeJob.id })],
        correctionLinks: [expect.objectContaining({ id: encodeJob.id })],
        failureReports: [expect.objectContaining({ reasonCode: "command_failed" })],
        availableActions: expect.arrayContaining([
          expect.objectContaining({
            name: "requeue",
            eligible: false,
            blockingReasons: [expect.objectContaining({
              code: DVD_RECOVERY_EVIDENCE_ENCODING.code,
              message: DVD_RECOVERY_EVIDENCE_ENCODING.message,
            })],
          }),
        ]),
      } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
}, 20_000);

it("shares Encoding Profile validation, replay, preview, and state changes between web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const { createEncodingProfilesRoute } = await import("./encoding-profiles/route");
  const endpoint = "http://localhost/api/encoding-profiles";
  const trustedOrigin = () => "http://localhost";
  const mutate = (method: "POST" | "PATCH", body: unknown) =>
    createEncodingProfilesRoute(new Request(endpoint, {
      method,
      headers: {
        "Content-Type": "application/json", Host: "localhost", Origin: "http://localhost",
      },
      body: JSON.stringify(body),
    }), () => access, trustedOrigin);
  try {
    const invalidBody = {
      mutationKey: "synthetic-profile-parity-invalid-0001",
      key: "synthetic-invalid", displayName: "Synthetic invalid",
      settings: { preset: "Unsupported preset", container: "mkv" },
    };
    const invalidWeb = await mutate("POST", invalidBody);
    const invalidCli = await fixture.run([
      "create-encoding-profile", "--key", invalidBody.mutationKey,
      "--profile-key", invalidBody.key, "--display-name", invalidBody.displayName,
      "--preset", invalidBody.settings.preset,
    ]);
    expect(invalidWeb.status).toBe(400);
    expect(invalidCli.exitCode).toBe(2);
    expect(invalidCli.result).toMatchObject({
      error: { code: "INVALID_ENCODING_PROFILE", message: (await invalidWeb.json()).error },
    });
    const key = "synthetic-profile-parity-key-0001";
    const created = await mutate("POST", {
      mutationKey: key, key: "synthetic-parity", displayName: "Synthetic parity",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { profile: { id: string } };
    expect((await fixture.run([
      "create-encoding-profile", "--key", key, "--profile-key", "synthetic-parity",
      "--display-name", "Synthetic parity", "--preset", "Fast 480p30",
    ])).result).toEqual(createdBody);

    const version = await fixture.run([
      "version-encoding-profile", "--key", "synthetic-profile-parity-key-0002",
      "--source-profile-id", createdBody.profile.id, "--preset", "HQ 480p30 Surround",
    ]);
    expect(version.exitCode).toBe(0);
    const versionBody = version.result as { profile: { id: string } };
    const webReplay = await mutate("POST", {
      mutationKey: "synthetic-profile-parity-key-0002",
      sourceProfileId: createdBody.profile.id,
      settings: { preset: "HQ 480p30 Surround", container: "mkv" },
    });
    expect(webReplay.status).toBe(201);
    expect(await webReplay.json()).toEqual(versionBody);

    const previewUrl = `${endpoint}?preview-profile-id=${encodeURIComponent(versionBody.profile.id)}&is-active=true`;
    const webPreview = await createEncodingProfilesRoute(
      new Request(previewUrl), () => access, trustedOrigin,
    );
    expect(webPreview.status).toBe(200);
    const preview = await webPreview.json() as { revision: string };
    expect((await fixture.run([
      "preview-encoding-profile-state", "--id", versionBody.profile.id, "--active", "true",
    ])).result).toEqual({ ...preview });
    const activated = await mutate("PATCH", {
      mutationKey: "synthetic-profile-parity-key-0003",
      id: versionBody.profile.id, isActive: true,
      expectedRevision: preview.revision, acknowledge: true,
    });
    expect(activated.status).toBe(200);
    expect((await fixture.run([
      "activate-encoding-profile", "--key", "synthetic-profile-parity-key-0003",
      "--id", versionBody.profile.id, "--revision", preview.revision, "--acknowledge",
    ])).result).toEqual(await activated.json());
    const deactivateUrl = `${endpoint}?preview-profile-id=${encodeURIComponent(versionBody.profile.id)}&is-active=false`;
    const webDeactivatePreview = await createEncodingProfilesRoute(
      new Request(deactivateUrl), () => access, trustedOrigin,
    );
    expect(webDeactivatePreview.status).toBe(200);
    const deactivatePreview = await webDeactivatePreview.json() as { revision: string };
    expect((await fixture.run([
      "preview-encoding-profile-state", "--id", versionBody.profile.id, "--active", "false",
    ])).result).toEqual(deactivatePreview);
    const deactivated = await fixture.run([
      "deactivate-encoding-profile", "--key", "synthetic-profile-parity-key-0004",
      "--id", versionBody.profile.id, "--revision", deactivatePreview.revision, "--acknowledge",
    ]);
    expect(deactivated.exitCode).toBe(0);
    const webDeactivationReplay = await mutate("PATCH", {
      mutationKey: "synthetic-profile-parity-key-0004",
      id: versionBody.profile.id, isActive: false,
      expectedRevision: deactivatePreview.revision, acknowledge: true,
    });
    expect(webDeactivationReplay.status).toBe(200);
    expect(await webDeactivationReplay.json()).toEqual(deactivated.result);
    const staleWeb = await mutate("PATCH", {
      mutationKey: "synthetic-profile-parity-key-0005",
      id: versionBody.profile.id, isActive: true,
      expectedRevision: preview.revision, acknowledge: true,
    });
    const staleCli = await fixture.run([
      "activate-encoding-profile", "--key", "synthetic-profile-parity-key-0005",
      "--id", versionBody.profile.id, "--revision", preview.revision, "--acknowledge",
    ]);
    expect(staleWeb.status).toBe(409);
    expect(staleCli.result).toMatchObject({
      error: { code: "STALE_PROFILE_PREVIEW", message: (await staleWeb.json()).error },
    });
    const list = await createEncodingProfilesRoute(
      new Request(endpoint), () => access, trustedOrigin,
    );
    expect((await fixture.run(["list-encoding-profiles"])).result).toEqual(await list.json());
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares Media Item search, revision previews, keyed mutations, and replay between web and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const route = (body: unknown, id?: string) => mutateMediaItemRoute(
    new Request(`${trustedOrigin}/api/media-items${id === undefined ? "" : `/${id}`}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost:3000", Origin: trustedOrigin },
      body: JSON.stringify(body),
    }),
    id, () => access, () => trustedOrigin,
  );
  try {
    const created = await route({
      mutationKey: "media-parity-create",
      mediaItem: { kind: "movie", title: "Synthetic Extra Film", tmdbIdentity: { mediaType: "movie", tmdbId: 123 } },
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    const itemId = createdBody.mediaItem.id as string;
    expect((await fixture.run([
      "media-item", "create", "--key", "media-parity-create", "--kind", "movie",
      "--title", "Synthetic Extra Film", "--tmdb-type", "movie", "--tmdb-id", "123",
    ])).result).toEqual(createdBody);
    const search = await createMediaItemSearchRoute(
      new Request("http://localhost:3000/api/media-items?query=Synthetic%20Extra"),
      () => access,
    );
    expect((await fixture.run(["media-item", "search", "--query", "Synthetic Extra"])).result)
      .toEqual(await search.json());
    const preview = await createMediaItemPreviewRoute(
      new Request(`http://localhost:3000/api/media-items/${itemId}?action=update&changes=${encodeURIComponent(JSON.stringify({ title: "Synthetic Revised Film" }))}`),
      itemId,
      () => access,
    );
    const previewBody = await preview.json();
    expect((await fixture.run(["media-item", "preview", "update", itemId,
      "--title", "Synthetic Revised Film"])).result)
      .toEqual(previewBody);
    const missingKey = await route({
      acknowledgedRevision: previewBody.revision,
      changes: { title: "Unkeyed change" },
    }, itemId);
    expect(missingKey.status).toBe(400);
    const missingRevision = await route({
      mutationKey: "synthetic-unreviewed-media-item-edit",
      changes: { title: "Unreviewed change" },
    }, itemId);
    expect(missingRevision.status).toBe(400);
    expect(access.catalog.listMediaItems({ ids: [itemId as MediaItemId] })[0]?.title)
      .toBe("Synthetic Extra Film");
    const updated = await fixture.run([
      "media-item", "update", itemId, "--key", "media-parity-update",
      "--acknowledge", previewBody.revision, "--title", "Synthetic Revised Film",
    ]);
    expect(updated.exitCode).toBe(0);
    const webReplay = await route({
      mutationKey: "media-parity-update",
      acknowledgedRevision: previewBody.revision,
      changes: { title: "Synthetic Revised Film" },
    }, itemId);
    expect(webReplay.status).toBe(200);
    expect(await webReplay.json()).toEqual(updated.result);
    const stale = await route({
      mutationKey: "media-parity-stale",
      acknowledgedRevision: previewBody.revision,
      changes: { title: "Synthetic Revised Film" },
    }, itemId);
    expect(stale.status).toBe(409);
    expect(access.catalog.listMediaItems({ ids: [itemId as MediaItemId] })[0]?.title)
      .toBe("Synthetic Revised Film");
    const deletePreview = await fixture.run(["media-item", "preview", "delete", itemId]);
    const revision = (deletePreview.result as { revision: string }).revision;
    const deleted = await route({
      action: "delete", mutationKey: "media-parity-delete", acknowledgedRevision: revision,
    }, itemId);
    expect(deleted.status).toBe(200);
    expect((await fixture.run([
      "media-item", "delete", itemId, "--key", "media-parity-delete", "--acknowledge", revision,
    ])).result).toEqual(await deleted.json());
  } finally {
    access.close();
    fixture.dispose();
  }
});

it.each([
  "scsi_capacity_exceeds_cached_size",
  "cached_size_exceeds_scsi_capacity",
] as const)("shares the persistent informational %s notice through web and CLI", async (notice) => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/sr0", isEnabled: true, isPresent: true });
    const started = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-notice-generation", mediaCapacityBytes: 8192,
    });
    access.discInspections.record(started.claim!, { type: "read_path_notice", notice });
    const response = await createOperationsResponse(access, new Request(
      `http://localhost/api/operations?kind=disc-inspections&id=${started.inspection.id}`,
    ));
    const cli = await fixture.run(["inspect", "disc-inspections", started.inspection.id]);
    expect(response.status).toBe(200);
    expect(cli.exitCode).toBe(0);
    expect(cli.result).toEqual(await response.json());
    expect(cli.result).toMatchObject({ item: {
      status: "running", phase: "settling", reasonCode: null, readPathNotice: notice,
    } });
    expect(readDashboardSnapshot(access).opticalDrives).toMatchObject({ items: [
      { currentInspection: { readPathNotice: notice } },
    ] });
  } finally {
    access.close(); fixture.dispose();
  }
});


it("rejects a conflicting TV Episode number through both Media Item adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const existing = access.catalog.createMediaItem({ kind: "episode", title: "Arrival", parentId: season.id, episodeNumber: 1 });
    const mediaItem = { kind: "episode", title: "Conflicting Arrival", parentId: season.id, episodeNumber: 1 };
    const mutationKey = "media-duplicate-episode-parity";
    const response = await mutateMediaItemRoute(new Request(`${trustedOrigin}/api/media-items`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost:3000", Origin: trustedOrigin },
      body: JSON.stringify({ mutationKey, mediaItem }),
    }), undefined, () => access, () => trustedOrigin);
    const cli = await fixture.run(["media-item", "create", "--key", mutationKey, "--json", JSON.stringify(mediaItem)]);
    expect(response.status).toBe(409);
    expect(cli.exitCode).toBe(2);
    const httpBody = await response.json();
    expect(httpBody).toMatchObject({ error: {
      code: "TV_NUMBER_CONFLICT", conflictingMediaItemId: existing.id, parentId: season.id, number: 1,
    } });
    expect(cli.result).toEqual(httpBody);
    expect(access.discCatalog.readRoster(season.id).episodes).toHaveLength(1);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("requires the same reviewed metadata change for an Episode linked to a Disc Catalog", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const episode = access.catalog.createMediaItem({ kind: "episode", title: "Arrival", parentId: season.id, episodeNumber: 1 });
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName: "tv-episode-metadata", volumeLabel: "Synthetic TV Disc" });
    const id = inspection.discRecordId!;
    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-metadata-identification", expectedDecisionRevision: 0,
      identity: { kind: "tv_show", title: show.title, seasonNumber: 1 },
    });
    const state = access.discCatalog.read(id);
    access.discCatalog.save({
      discRecordId: id, kind: "tv_show", intent: "complete", mutationKey: "synthetic-link-episode",
      subject: { mediaItemId: show.id }, expected: state.expected,
      season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
      edits: [{ action: "map", role: "episode", target: { episodeId: episode.id },
        source: { kind: "whole_title", layoutTitleId: state.layout!.titles[0]!.layoutTitleId } }],
    });
    const changes = { title: "Revised Arrival" };
    const url = new URL(`/api/media-items/${episode.id}`, trustedOrigin);
    url.searchParams.set("action", "update");
    url.searchParams.set("changes", JSON.stringify(changes));
    const webPreview = await createMediaItemPreviewRoute(new Request(url), episode.id, () => access);
    const preview = await webPreview.json();
    const cliPreview = await fixture.run(["media-item", "preview", "update", episode.id, "--title", changes.title]);
    expect(webPreview.status).toBe(200);
    expect(cliPreview.result).toEqual(preview);
    expect(preview).toMatchObject({
      requiresAcknowledgement: true,
      impact: { affectedCatalogCount: 1, affectedDiscRecordIds: [id], affectedArchiveCount: 0, affectedArchiveIds: [] },
      outputNames: { proposed: "Lantern Harbour - S01E01 - Revised Arrival.mkv" },
    });
    const key = "synthetic-linked-episode-update";
    const webRejection = await updateMediaItemRoute(new Request(url.origin + url.pathname, {
      method: "POST", headers: { "Content-Type": "application/json", host: url.host, origin: trustedOrigin },
      body: JSON.stringify({ changes, mutationKey: key }),
    }), episode.id, () => access, () => trustedOrigin);
    const updateArgs = ["media-item", "update", episode.id, "--key", key, "--title", changes.title];
    const cliRejection = await fixture.run(updateArgs);
    expect(webRejection.status).toBe(400);
    expect(cliRejection).toMatchObject({ exitCode: 2, result: { error: {
      code: "MEDIA_ITEM_ACTION_REJECTED",
    } } });
    expect(access.catalog.listMediaItems({ ids: [episode.id] })[0]?.title).toBe(episode.title);
    const update = (origin: string, acknowledgedRevision = preview.revision) => updateMediaItemRoute(new Request(url.origin + url.pathname, {
      method: "POST", headers: { "Content-Type": "application/json", host: url.host, origin },
      body: JSON.stringify({ changes, mutationKey: key, acknowledgedRevision }),
    }), episode.id, () => access, () => trustedOrigin);
    expect((await update("http://untrusted.example")).status).toBe(403);

    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const saved = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-tv-episode.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const stalePreview = await update(trustedOrigin);
    expect(stalePreview.status).toBe(409);
    expect(await fixture.run([...updateArgs, "--acknowledge", preview.revision])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_MEDIA_ITEM_REVISION", message: (await stalePreview.json()).error } },
    });
    const archivedPreview = await (await createMediaItemPreviewRoute(new Request(url), episode.id, () => access)).json();
    expect(archivedPreview.impact).toMatchObject({ affectedArchiveCount: 1, affectedArchiveIds: [saved.originalDiscArchiveId] });
    expect((await fixture.run(["media-item", "preview", "update", episode.id, "--title", changes.title])).result).toEqual(archivedPreview);

    access.catalog.updateMediaItem(show.id, { title: "The Lantern Harbour" });
    expect((await update(trustedOrigin, archivedPreview.revision)).status).toBe(409);
    const refreshed = await (await createMediaItemPreviewRoute(new Request(url), episode.id, () => access)).json();
    expect(refreshed.outputNames.proposed).toBe("The Lantern Harbour - S01E01 - Revised Arrival.mkv");
    const updated = await update(trustedOrigin, refreshed.revision);
    const replay = await fixture.run([...updateArgs, "--acknowledge", refreshed.revision]);
    expect(updated.status).toBe(200);
    expect(replay.result).toEqual(await updated.json());
  } finally {
    access.close();
    fixture.dispose();
  }
});
