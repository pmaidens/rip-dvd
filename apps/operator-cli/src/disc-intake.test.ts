import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { saveTimingArchive, startTimingAttempt } from "./archive-job-timing.test-support.js";
import { createOperatorWorkflowFixture, seedRearchiveCatalogReviewFixture } from "./operator-workflow.test-support.js";

it("reports every registered Optical Drive in registration order through the public JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { schemaVersion: 1, drives: [] },
    });
    const laterPath = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-z", displayName: "Twin drive", isEnabled: true, isPresent: true,
    });
    // Drive IDs break ties when multiple registrations share the same timestamp.
    const historical = Array.from({ length: 130 }, (_, index) => access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-history-${index}`, displayName: "Twin drive",
      isEnabled: index === 0, isPresent: false,
    }));
    const inRegistrationOrder = [laterPath, ...historical].sort((left, right) =>
      left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id));
    const response = await fixture.run(["disc-intake", "overview"]);

    expect(response).toMatchObject({
      exitCode: 0,
      result: { schemaVersion: 1, observedAt: expect.any(String) },
    });
    const { drives } = response.result as { drives: { id: string; name: string }[] };
    expect(drives.map(({ id }) => id)).toEqual(inRegistrationOrder.map(({ id }) => id));
    drives.forEach((drive, index) => {
      const registration = inRegistrationOrder[index]!;
      expect(drive).toMatchObject({
        configuration: { enabled: registration.isEnabled },
        connection: { state: registration.isPresent ? "connected" : "disconnected" },
        insertion: { state: "unknown" },
      });
    });
    expect(new Set(drives.map((drive) => drive.name)).size).toBe(131);
    expect(response.stdout).not.toContain("/dev/synthetic");
    expect(await fixture.run(["disc-intake", "overview", "extra"])).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("binds progress and timing to the actual insertion and clears them after removal and reinsertion", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    const overview = () => fixture.run(["disc-intake", "overview"]);
    const inspection = access.discInspections.list({ currentOnly: true })[0]!;
    const { opticalDriveId } = inspection;
    access.archiveJobs.updateProgress(claim, {
      phase: "copying", progressPercent: 45, progressBytes: 920, etaSeconds: 12,
    });
    expect(await overview()).toMatchObject({ result: { drives: [{
      id: opticalDriveId,
      insertion: {
        state: "inserted", inspection: { id: inspection.id },
        detectedDisc: { id: claim.detectedDiscId },
        archiveRequest: { id: claim.archiveRequestId },
        archiveJob: { id: claim.id, progress: { percent: 45, etaSeconds: 12 }, timing: { state: "running" } },
      },
    }] } });

    access.discInspections.clearCurrent({ opticalDriveId });
    expect(await overview()).toMatchObject({ result: { drives: [{
      id: opticalDriveId, insertion: { state: "empty", observedAt: expect.any(String) },
    }] } });

    const interrupted = access.discInspections.beginOrResume({
      opticalDriveId, mediaGeneration: "synthetic-identity-check", mediaCapacityBytes: null,
    });
    access.discInspections.record(interrupted.claim!, { type: "abort", reasonCode: "drive_identity_changed" });
    expect(await overview()).toMatchObject({ result: { drives: [{ id: opticalDriveId, insertion: { state: "unknown" } }] } });
    access.discInspections.clearCurrent({ opticalDriveId });

    const probe = access.discInspections.beginOrResume({
      opticalDriveId, mediaGeneration: "synthetic-unproven-insertion", mediaCapacityBytes: null,
    });
    expect(await overview()).toMatchObject({ result: { drives: [{ id: opticalDriveId, insertion: { state: "empty" } }] } });
    access.discInspections.recordSettlingObservation(probe.claim!, {
      mediaGeneration: probe.inspection.mediaGeneration, mediaCapacityBytes: 2048,
    });
    expect(await overview()).toMatchObject({ result: { drives: [{ id: opticalDriveId, insertion: {
      state: "inserted", inspection: { id: probe.inspection.id, phase: "settling" }, archiveJob: null,
    } }] } });
    access.discInspections.clearCurrent({ opticalDriveId });

    const settled = beginSettledDiscInspectionForTest(access, {
      opticalDriveId, mediaGeneration: "synthetic-reinsertion", mediaCapacityBytes: 2048,
    });
    const replacement = access.discInspections.record(settled.claim, {
      type: "complete", detectedDiscId: claim.detectedDiscId,
    });
    settled.restoreSystemTime();
    expect(await overview()).toMatchObject({ result: { drives: [{
      id: opticalDriveId,
      insertion: {
        state: "inserted", inspection: { id: replacement.id },
        detectedDisc: { id: claim.detectedDiscId }, archiveJob: null,
      },
    }] } });

    access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-timing", isPresent: false });
    expect(await overview()).toMatchObject({ result: { drives: [{
      id: opticalDriveId, connection: { state: "disconnected" }, insertion: { state: "unknown" },
    }] } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("reports the saved archive and the recorded duration of its exact source attempt", async () => {
  const { fixture, access, archive, sourceJobId } = await saveTimingArchive();
  try {
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { drives: [{ insertion: {
        state: "inserted",
        originalDiscArchive: { id: archive.id, initialJob: {
          id: sourceJobId, progress: null, timing: { state: "final", elapsedSeconds: 9 },
        } },
        archiveRecovery: { id: "synthetic-timing-recovery", attemptId: "synthetic-timing-recovery:attempt:1" },
        checkpoint: { revision: 1, id: "synthetic-saved-timing-evidence-manifest" },
      } }] },
    });

    const second = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-second", displayName: "Synthetic second drive", isEnabled: false, isPresent: false,
    });
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      // Simulate an externally damaged checkpoint in this isolated database.
      sqlite.exec("DROP TRIGGER dvd_evidence_manifest_update_guard");
      sqlite.prepare("UPDATE dvd_archive_evidence_manifests SET manifest_digest = ? WHERE original_disc_archive_id = ?")
        .run("0".repeat(64), archive.id);
    } finally {
      sqlite.close();
    }
    const broken = await fixture.run(["disc-intake", "overview"]);
    expect(broken).toMatchObject({ exitCode: 0 });
    expect(broken.result).toMatchObject({ drives: expect.arrayContaining([
      expect.objectContaining({ id: second.id }),
      expect.objectContaining({ insertion: expect.objectContaining({
        state: "inserted", originalDiscArchive: { id: archive.id, initialJob: null },
        checkpoint: null, unavailable: ["checkpoint"],
      }) }),
    ]) });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("keeps a pending Re-archive Request separate from the saved archive's source job", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:10.250Z"));
    const saved = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-source.iso"), sizeBytes: 2048,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2048),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const rearchive = access.archiveRequests.submitRearchive({
      sourceArchiveId: saved.originalDiscArchiveId!, mutationKey: "synthetic-rearchive-key",
    });
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { drives: [{ insertion: {
        state: "inserted", archiveRequest: { id: rearchive.id, status: "pending" }, archiveJob: null,
        originalDiscArchive: { id: saved.originalDiscArchiveId, initialJob: {
          id: claim.id, archiveRequestId: claim.archiveRequestId, timing: { state: "final", elapsedSeconds: 10 },
        } },
      } }] },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("associates a new Re-archive Request with its selected replacement generation across drives", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { targetArchive } = seedRearchiveCatalogReviewFixture(fixture);
  const access = fixture.openAccess();
  try {
    const initialJob = access.archiveJobs.listForArchive(targetArchive.id)[0]!;
    const request = access.archiveRequests.submitRearchive({
      sourceArchiveId: targetArchive.id, mutationKey: "synthetic-rearchive-replacement-key",
    });
    const targetDisc = access.catalog.listDetectedDiscs(undefined, { ids: [targetArchive.detectedDiscId] })[0]!;
    const expected = {
      archiveRequest: { id: request.id, status: "pending", rearchiveSourceArchiveId: targetArchive.id },
      archiveJob: null,
      originalDiscArchive: { id: targetArchive.id, initialJob: { id: initialJob.id } },
    };
    const observeDrive = async (id: string) => {
      const overview = await fixture.run(["disc-intake", "overview"]);
      expect(overview).toMatchObject({ exitCode: 0 });
      return (overview.result as { drives: { id: string }[] }).drives.find((drive) => drive.id === id);
    };
    expect(await observeDrive(targetDisc.opticalDriveId)).toMatchObject({ insertion: expected });

    access.discInspections.clearCurrent({ opticalDriveId: targetDisc.opticalDriveId });
    const otherDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-moved-rearchive", isPresent: true, isEnabled: true,
    });
    const moved = access.catalog.registerDetectedDisc({
      opticalDriveId: otherDrive.id, discKind: "dvd", fingerprint: targetDisc.fingerprint,
      scanData: targetDisc.scanData, sizeBytes: 4096,
    });
    const settled = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: otherDrive.id, mediaGeneration: "synthetic-moved-rearchive", mediaCapacityBytes: 4096,
    });
    try {
      access.discInspections.record(settled.claim, {
        type: "metadata", volumeLabel: null, titleCount: 2, chapterCount: 15,
        audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 4096,
      });
      access.discInspections.record(settled.claim, { type: "complete", detectedDiscId: moved.id });
    } finally {
      settled.restoreSystemTime();
    }
    expect(access.archiveRequests.waitingStatus(request.id)).toEqual({ code: "ready_for_archive_worker" });
    expect(await observeDrive(otherDrive.id)).toMatchObject({ insertion: expected });
  } finally {
    access.close();
    fixture.dispose();
  }
});
