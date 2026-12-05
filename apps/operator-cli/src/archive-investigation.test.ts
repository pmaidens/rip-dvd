import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { advanceCommittedArchiveEvidence, seedCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { startTimingAttempt } from "./archive-job-timing.test-support.js";

it("keeps a report and a paged history on the original Archive Request through retries and removal", async () => {
  const { fixture, access, claim: first } = await startTimingAttempt();
  const id = first.archiveRequestId;
  const inspectionId = first.discInspectionId!;
  const history = (...options: string[]) => fixture.run(["disc-intake", "history", "archive-requests", id, ...options]);
  const report = () => fixture.run(["disc-intake", "report", "archive-requests", id, first.id]);
  try {
    access.archiveJobs.fail(first, "Synthetic I/O error");
    const before = await report();
    expect(before).toMatchObject({
      exitCode: 0, result: {
        parentId: id, attempt: { id: first.id, attemptNumber: 1, outcome: "failed" },
        availability: "available", text: expect.stringContaining(first.id),
      },
    });

    access.archiveRequests.retry(id);
    const second = access.archiveJobs.startForInspection(inspectionId, "synthetic-worker")!;
    access.archiveJobs.fail(second, "Synthetic read failure");
    const page = await history("--limit", "1");
    expect(page).toMatchObject({ exitCode: 0, result: {
      headAttemptId: second.id, currentAttemptId: second.id, items: [{ id: second.id }],
    } });
    const { nextCursor, pageCursor } = page.result as { nextCursor: string; pageCursor: string };

    access.archiveRequests.retry(id);
    const third = access.archiveJobs.startForInspection(inspectionId, "synthetic-worker")!;
    access.archiveRequests.cancel(id);
    const driveId = access.discInspections.list({ ids: [inspectionId] })[0]!.opticalDriveId;
    access.discInspections.clearCurrent({ opticalDriveId: driveId });

    expect(await fixture.run(["inspect", "archive-requests", id, "--view", "summary"]))
      .toMatchObject({ exitCode: 0, result: { item: {
        id, status: "cancellation_requested", currentAttemptId: third.id, savedArchiveId: null,
        availableActions: [{ name: "cancel", eligible: false }, { name: "retry", eligible: false }],
      } } });
    expect(await report()).toEqual(before);
    expect(await fixture.run(["inspect", "archive-jobs", first.id, "--view", "summary"]))
      .toMatchObject({ result: { item: { id: first.id, target: { kind: "archive-requests", id } } } });
    expect(await history("--limit", "1")).toMatchObject({ result: { items: [{ id: third.id }] } });
    expect(await history("--limit", "1", "--cursor", pageCursor)).toMatchObject({
      result: { headAttemptId: second.id, currentAttemptId: third.id, items: [{ id: second.id }] },
    });
    const older = await history("--limit", "1", "--cursor", nextCursor);
    expect(older).toMatchObject({ result: { items: [{ id: first.id }] } });
    expect(await history("--limit", "1", "--cursor", (older.result as { previousCursor: string }).previousCursor))
      .toMatchObject({ result: { items: [{ id: second.id }] } });

    const other = access.catalog.registerDetectedDisc({
      opticalDriveId: driveId, discKind: "dvd", fingerprint: "synthetic-unrelated-request",
    });
    access.catalog.updateDetectedDiscStatus(other.id, "scanned");
    const unrelated = access.archiveRequests.create({ detectedDiscId: other.id });
    expect(await fixture.run(["disc-intake", "report", "archive-requests", unrelated.id, first.id]))
      .toMatchObject({ exitCode: 2, result: { error: { code: "NOT_FOUND" } } });
    expect(await fixture.run(["disc-intake", "history", "archive-requests", unrelated.id, "--cursor", nextCursor]))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CURSOR" } } });
  } finally {
    access.close();
    fixture.dispose();
    vi.useRealTimers();
  }
});

it("links a fulfilled request and its published archive by public IDs", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    const requestId = claim.archiveRequestId;
    const completed = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-investigation.iso"),
      sizeBytes: 2048,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2048),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const archiveId = completed.originalDiscArchiveId!;
    expect(await fixture.run(["inspect", "archive-requests", requestId, "--view", "summary"]))
      .toMatchObject({ result: { item: { id: requestId, status: "fulfilled", savedArchiveId: archiveId } } });
    expect(await fixture.run(["inspect", "archive-jobs", claim.id, "--view", "summary"]))
      .toMatchObject({ result: { item: { target: { kind: "original-disc-archives", id: archiveId } } } });
    expect(await fixture.run(["inspect", "original-disc-archives", archiveId, "--view", "summary"]))
      .toMatchObject({ result: { item: {
        id: archiveId, initialJob: { id: claim.id, archiveRequestId: requestId }, checkpoint: null, recovery: null,
      } } });
    expect(await fixture.run(["disc-intake", "report", "original-disc-archives", archiveId, claim.id]))
      .toMatchObject({ exitCode: 0, result: { parentId: archiveId, attempt: { id: claim.id }, availability: "unavailable" } });
  } finally {
    access.close();
    fixture.dispose();
    vi.useRealTimers();
  }
});

it("retains the exact source job and opens a fresh evidence page when the checkpoint advances", async () => {
  const fixture = createOperatorWorkflowFixture();
  try {
    const recoveryId = "synthetic-committed-recovery";
    const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
      { startLba: 10, sectorCount: 1, classification: "skipped_untested" },
      { startLba: 20, sectorCount: 1, classification: "skipped_untested" },
    ], false, true);
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare("UPDATE archive_recoveries SET pass_history = ? WHERE id = ?").run(JSON.stringify(
        [1, 2].map((passNumber) => ({
          passNumber, direction: "forward", initialUnrecoveredSectorCount: 2,
          recoveredSectorCount: 0, remainingSectorCount: 2, lastCursorLba: 20,
          startedAtMs: passNumber * 1000, completedAtMs: passNumber * 1000 + 100,
          elapsedMs: 100, outcome: "completed",
        })),
      ), recoveryId);
    } finally { sqlite.close(); }
    const history = (...flags: string[]) => fixture.run([
      "disc-intake", "history", "original-disc-archives", archive.id, "--limit", "1", ...flags,
    ]);
    const firstPassPage = await history();
    expect(firstPassPage).toMatchObject({ exitCode: 0, result: {
      checkpointRevision: 1, items: [{ passNumber: 2 }], nextCursor: expect.any(String),
    } });
    const passCursor = (firstPassPage.result as { nextCursor: string }).nextCursor;
    const summary = () => fixture.run(["inspect", "original-disc-archives", archive.id, "--view", "summary"]);
    const ranges = (...flags: string[]) => fixture.run(["archive-recovery", "ranges", recoveryId, "--limit", "1", ...flags]);
    expect(await summary()).toMatchObject({ result: { item: {
      initialJob: { id: manifest.sourceArchiveJobId },
      checkpoint: { revision: 1, sourceArchiveJobId: manifest.sourceArchiveJobId },
      recovery: { id: recoveryId, availableActions: expect.any(Array) },
    } } });
    const first = await ranges();
    const { nextCursor } = first.result as { nextCursor: string };
    expect(first.result).toMatchObject({ available: true, checkpoint: { revision: 1 }, ranges: [{ startLba: 10 }] });
    const second = await ranges("--cursor", nextCursor);
    expect(second.result).toMatchObject({ available: true, ranges: [{ startLba: 20 }], previousCursor: expect.any(String) });
    const { previousCursor } = second.result as { previousCursor: string };
    expect(await ranges("--cursor", previousCursor)).toMatchObject({
      result: { available: true, checkpoint: { revision: 1 }, ranges: [{ startLba: 10 }] },
    });

    const archiveRanges = (...flags: string[]) => fixture.run(["archive-evidence", archive.id, "--limit", "1", ...flags]);
    const archiveFirstPage = (await archiveRanges()).result as { nextCursor: string };
    const archiveSecondPage = (await archiveRanges("--cursor", archiveFirstPage.nextCursor)).result as { previousCursor: string };
    expect(archiveSecondPage.previousCursor).toEqual(expect.any(String));
    expect(await archiveRanges("--cursor", archiveSecondPage.previousCursor)).toMatchObject({
      result: { available: true, revision: { number: 1 }, ranges: [{ startLba: 10 }] },
    });
    advanceCommittedArchiveEvidence(fixture, manifest, { startLba: 10, outcome: "failed", publishFilesystemCheckpoint: true });
    expect(await history("--cursor", passCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    expect(await history()).toMatchObject({ result: { checkpointRevision: 2, items: [{ passNumber: 2 }] } });
    for (const cursor of [nextCursor, previousCursor]) {
      expect(await ranges("--cursor", cursor)).toMatchObject({ result: {
        available: false, unavailableReason: "DVD_RECOVERY_RANGE_CURSOR_STALE", checkpoint: { revision: 2 }, ranges: null,
      } });
    }
    expect(await archiveRanges("--cursor", archiveSecondPage.previousCursor)).toMatchObject({ result: {
      available: false, unavailableReason: "DVD_EVIDENCE_CURSOR_STALE", revision: { number: 2 }, ranges: null,
    } });
    expect(await summary()).toMatchObject({ result: { item: {
      checkpoint: { revision: 2 }, initialJob: { id: manifest.sourceArchiveJobId },
    } } });
    expect(await ranges()).toMatchObject({ result: {
      available: true, checkpoint: { revision: 2 }, ranges: [{ startLba: 10, classification: "individually_failed" }],
    } });
    const currentHistory = await history();
    const currentCursor = (currentHistory.result as { nextCursor: string }).nextCursor;
    withEvidenceGuardsDisabled(fixture.databasePath, (database) => {
      database.prepare("UPDATE dvd_archive_evidence_headers SET current_manifest_digest = ? WHERE original_disc_archive_id = ?")
        .run("d".repeat(64), archive.id);
    });
    expect(await summary()).toMatchObject({ exitCode: 0, result: { item: {
      id: archive.id, checkpoint: null, checkpointAvailability: "unavailable", integrity: "unknown", initialJob: null,
      recovery: { id: recoveryId, availableActions: expect.arrayContaining([expect.objectContaining({
        name: "resume", eligible: false, expectedInputs: null,
      })]) },
    } } });
    expect(await history("--cursor", currentCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    expect(await history()).toMatchObject({ exitCode: 0, result: {
      checkpointRevision: null, checkpointAvailability: "unavailable", items: [{ passNumber: 2 }],
    } });
  } finally {
    fixture.dispose();
  }
});
