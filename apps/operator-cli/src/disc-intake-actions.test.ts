import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("requires a running cancellation review when an Archive Job starts and replays acceptance after settlement", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName: "synthetic-cancellation" });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const cancel = (key: string, status: string, attemptId: string | null) => fixture.run([
      "cancel-archive-request", "--archive-request-id", request.id, "--key", key,
      "--json", JSON.stringify({ status, attemptId }),
    ]);

    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    expect(await cancel("waiting-review", "pending", null)).toMatchObject({
      exitCode: 2,
      result: { error: { code: "STALE_ARCHIVING_REVIEW", current: {
        id: request.id, status: "running", attemptId: job.id,
      } } },
    });
    const accepted = await cancel("running-review", "running", job.id);
    expect(accepted).toMatchObject({
      exitCode: 0,
      result: { archiveRequest: { id: request.id, status: "cancellation_requested" } },
    });
    access.archiveJobs.abort(job, "Synthetic worker closed its source");
    expect(await cancel("running-review", "running", job.id)).toEqual(accepted);
    expect(await cancel("running-review", "pending", null)).toMatchObject({
      exitCode: 2,
      result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the saved archive when publication wins the cancellation race", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName: "synthetic-publish-race" });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const saved = access.archiveJobs.publish(job, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-published.iso"),
      sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy"),
    });
    const cancel = await fixture.run(["cancel-archive-request", "--archive-request-id", request.id, "--key", "saved-review",
      "--json", JSON.stringify({ status: "running", attemptId: job.id })]);
    expect(cancel).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: {
        id: request.id, status: "fulfilled", attemptId: job.id, savedArchiveId: saved.originalDiscArchiveId,
      } } },
    });
    expect(await fixture.run(["inspect", "archive-requests", request.id, "--view", "summary"])).toMatchObject({
      exitCode: 0, result: { item: { status: "fulfilled", savedArchiveId: saved.originalDiscArchiveId } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects a replaced source, requests the reviewed disc and replays a distinct request-again in another process", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const original = inspectSyntheticDvd(access, { driveName: "synthetic-request-original" });
    const args = (targetId: string, review: object, key: string) => [
      "submit-archive-request", "--detected-disc-id", targetId, "--key", key, "--json", JSON.stringify(review),
    ];
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      result: { drives: [{ insertion: { actions: [{
        operation: "request_archive", target: { kind: "detected-discs", id: original.disc.id },
        review: { inspectionId: original.inspection.id, previousRequestId: null }, blockingReason: null,
      }] } }] },
    });
    access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
    const reinserted = inspectSyntheticDvd(access, { driveName: "synthetic-request-original" });
    expect(reinserted.disc.id).toBe(original.disc.id);
    expect(reinserted.inspection.id).not.toBe(original.inspection.id);
    expect(await fixture.run(["inspect", "disc-inspections", original.inspection.id, "--view", "summary"])).toMatchObject({
      exitCode: 0, result: { item: { isCurrent: false, intakeActions: [] } },
    });
    expect(await fixture.run(args(original.disc.id, { inspectionId: original.inspection.id, previousRequestId: null }, "reinserted-source"))).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { inspectionId: reinserted.inspection.id } } },
    });
    access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
    const inserted = inspectSyntheticDvd(access, { driveName: "synthetic-request-current" });
    expect(await fixture.run(args(original.disc.id, { inspectionId: original.inspection.id, previousRequestId: null }, "replaced-source"))).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { id: original.disc.id, inspectionId: null } } },
    });
    const mutation = args(inserted.disc.id, { previousRequestId: null, inspectionId: inserted.inspection.id }, "manual-request");
    expect(await fixture.run(mutation)).toMatchObject({ exitCode: 0, result: { archiveRequest: { detectedDiscId: inserted.disc.id, status: "pending" } } });
    const request = access.archiveRequests.listForDetectedDisc(inserted.disc.id)[0]!;
    const cancelled = await fixture.run(["cancel-archive-request", "--archive-request-id", request.id, "--key", "waiting-cancel",
      "--json", JSON.stringify({ status: "pending", attemptId: null })]);
    expect(cancelled).toMatchObject({ exitCode: 0, result: { archiveRequest: { id: request.id, status: "cancelled" } } });

    // Request again is reviewed against the new insertion, including when the matching DVD moved.
    access.discInspections.clearCurrent({ opticalDriveId: inserted.drive.id });
    const moved = inspectSyntheticDvd(access, { driveName: "synthetic-request-moved" });
    expect(await fixture.run(["inspect", "archive-requests", request.id, "--view", "summary"])).toMatchObject({
      result: { item: { intakeActions: [{
        operation: "request_archive_again", target: { id: moved.disc.id },
        review: { inspectionId: moved.inspection.id, previousRequestId: request.id }, confirmation: "new_request",
      }] } },
    });
    const againArgs = args(moved.disc.id, { inspectionId: moved.inspection.id, previousRequestId: request.id }, "request-again");
    const again = await fixture.run(againArgs);
    expect(again).toMatchObject({ exitCode: 0, result: { archiveRequest: { detectedDiscId: moved.disc.id, status: "pending" } } });
    expect(access.archiveRequests.listForDetectedDisc(moved.disc.id).map(({ id }) => id)).toEqual([
      expect.not.stringMatching(request.id),
    ]);
    access.discInspections.clearCurrent({ opticalDriveId: moved.drive.id });
    const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
    const replay = JSON.parse(execFileSync(process.execPath, [entry, ...againArgs], {
      env: { ...process.env, RIP_DVD_DATABASE_PATH: fixture.databasePath, RIP_DVD_ORIGINALS_LIBRARY_PATH: fixture.originalsLibraryPath,
        RIP_DVD_MEDIA_LIBRARY_PATH: fixture.mediaLibraryPath },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }));
    expect(replay).toEqual(again.result);
    expect(await fixture.run(args(moved.disc.id, { inspectionId: moved.inspection.id, previousRequestId: null }, "request-again"))).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
    expect(access.archiveRequests.listForDetectedDisc(original.disc.id)).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("retries the reviewed Archive Job and waits for the original matching disc", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { disc, drive, inspection } = inspectSyntheticDvd(access, { driveName: "synthetic-retry-job" });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const attempt = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    access.archiveJobs.fail(attempt, "Synthetic read failure");
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const retry = (key: string, attemptId: string | null) => fixture.run([
      "retry-archive-request", "--archive-request-id", request.id, "--key", key,
      "--json", JSON.stringify({ status: "needs_attention", attemptId }),
    ]);
    expect(await retry("retry-wrong-job", null)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { id: request.id, attemptId: attempt.id } } },
    });
    expect(await retry("retry-reviewed-job", attempt.id)).toMatchObject({
      exitCode: 0, result: { archiveRequest: { id: request.id, status: "pending" } },
    });
    expect(await fixture.run(["inspect", "archive-requests", request.id, "--view", "summary"])).toMatchObject({
      result: { item: { waiting: { code: "matching_disc_required" }, currentAttemptId: attempt.id } },
    });
    const matching = inspectSyntheticDvd(access, { driveName: "synthetic-retry-matching" });
    expect(access.archiveJobs.startForInspection(matching.inspection.id, "synthetic-worker")).toMatchObject({
      archiveRequestId: request.id, discInspectionId: matching.inspection.id,
    });
    expect(await retry("stale-failed-job", attempt.id)).toMatchObject({
      exitCode: 2, result: { error: {
        code: "STALE_ARCHIVING_REVIEW",
        message: "The Archive Request changed. Review its current state before trying again.",
        current: { id: request.id, status: "running" },
      } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("retries only the reviewed failed Disc Inspection and retains its report", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-failed-inspection", isEnabled: true, isPresent: true });
    const insertion = { opticalDriveId: drive.id, mediaGeneration: "synthetic-failed", mediaCapacityBytes: 4096 };
    const { claim, restoreSystemTime } = beginSettledDiscInspectionForTest(access, insertion);
    let failed;
    try {
      failed = access.discInspections.record(claim, { type: "fail", reasonCode: "metadata_read_failed" });
    } finally {
      restoreSystemTime();
    }
    const [attempt] = access.discInspections.listAttempts(failed.id);
    const retry = (key: string, attemptId: string) => fixture.run([
      "retry-disc-inspection", "--disc-inspection-id", failed.id, "--key", key, "--json", JSON.stringify({ attemptId }),
    ]);
    expect(await retry("wrong-inspection-attempt", "synthetic-wrong-attempt")).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { id: failed.id, attemptId: attempt!.id } } },
    });
    const accepted = await retry("verified-inspection-attempt", attempt!.id);
    expect(accepted).toMatchObject({ exitCode: 0, result: { inspection: { id: failed.id } } });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await retry("verified-inspection-attempt", attempt!.id)).toEqual(accepted);
    expect(await retry("stale-inspection-attempt", attempt!.id)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { id: failed.id, isCurrent: false } } },
    });
    expect(await fixture.run(["disc-intake", "report", "disc-inspections", failed.id, attempt!.id]))
      .toMatchObject({ exitCode: 0 });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps an automatic Archive Request when it wins a manual admission race", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { drive, disc, inspection } = inspectSyntheticDvd(access, { driveName: "synthetic-automatic-race" });
    expect(await fixture.run(["archiving-settings", "set", "--key", "synthetic-automatic-on", "--enabled", "true"]))
      .toMatchObject({ exitCode: 0 });
    access.archiveRequests.admitAutomatically({ inspectionId: inspection.id, mediaGeneration: inspection.mediaGeneration });
    const [automatic] = access.archiveRequests.listForDetectedDisc(disc.id);
    expect(await fixture.run([
      "submit-archive-request", "--detected-disc-id", disc.id, "--key", "synthetic-late-manual",
      "--json", JSON.stringify({ inspectionId: inspection.id, previousRequestId: null }),
    ])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", current: { requestId: automatic!.id, requestStatus: "pending" } } },
    });
    expect(await fixture.run(["inspect", "archive-requests", automatic!.id, "--view", "summary"])).toMatchObject({
      result: { item: { origin: "automatic", status: "pending" } },
    });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const matching = inspectSyntheticDvd(access, { driveName: "synthetic-automatic-matching" });
    access.archiveRequests.admitAutomatically({
      inspectionId: matching.inspection.id, mediaGeneration: matching.inspection.mediaGeneration,
    });
    expect(access.archiveRequests.listForDetectedDisc(matching.disc.id)).toHaveLength(0);
    expect(access.archiveJobs.startForInspection(matching.inspection.id, "synthetic-worker")).toMatchObject({
      archiveRequestId: automatic!.id,
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns a recognized saved archive when the waiting request had no Archive Job", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = createLegacySidecarDataAccess({ databasePath: fixture.databasePath });
  try {
    const { disc } = inspectSyntheticDvd(access, { driveName: "synthetic-recognized-archive" });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const saved = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id, discKind: "dvd", archiveFormat: "iso", fingerprint: disc.fingerprint,
      archivePath: join(fixture.originalsLibraryPath, "synthetic-recognized.iso"), sizeBytes: 4096,
    });
    expect(await fixture.run(["cancel-archive-request", "--archive-request-id", request.id, "--key", "synthetic-recognized-race",
      "--json", '{"status":"pending","attemptId":null}'])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVING_REVIEW", message: "Archive already saved.",
        current: { id: request.id, status: "fulfilled", attemptId: null, savedArchiveId: saved.id },
      } },
    });
    expect(await fixture.run(["inspect", "archive-requests", request.id, "--view", "summary"])).toMatchObject({
      exitCode: 0, result: { item: { status: "fulfilled", currentAttemptId: null, savedArchiveId: saved.id } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});
