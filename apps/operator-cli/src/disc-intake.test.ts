import { expect, it, vi } from "vitest";
import { beginSettledDiscInspectionForTest } from "@rip-dvd/data-access/test-support";

import { saveTimingArchive, startTimingAttempt } from "./archive-job-timing.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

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
        originalDiscArchive: { id: archive.id },
        archiveRecovery: { id: "synthetic-timing-recovery", attemptId: "synthetic-timing-recovery:attempt:1" },
        checkpoint: { revision: 1, id: "synthetic-saved-timing-evidence-manifest" },
        archiveJob: { id: sourceJobId, progress: null, timing: { state: "final", elapsedSeconds: 9 } },
      } }] },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
