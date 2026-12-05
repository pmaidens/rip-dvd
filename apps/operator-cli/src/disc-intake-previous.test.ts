import { join } from "node:path";
import type { DiscIntakeOverview } from "@rip-dvd/application";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { startTimingAttempt } from "./archive-job-timing.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("pages the full retained set and invalidates a cursor when the same disc is represented again", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const run = (cursor?: string) => fixture.run(["disc-intake", "previous", ...(cursor ? ["--cursor", cursor] : [])]);
  try {
    expect(await run()).toMatchObject({ exitCode: 0, result: { items: [], totalCount: 0, nextCursor: null } });
    vi.useFakeTimers({ toFake: ["Date"] });
    const requestIds = [];
    for (let index = 0; index < 7; index++) {
      vi.setSystemTime(new Date(Date.UTC(2010, 0, index + 1)));
      const { drive, disc } = inspectSyntheticDvd(access, {
        driveName: "previous-work", durationSeconds: 2700 + index, volumeLabel: `Synthetic disc ${index + 1}`,
      });
      requestIds.push(access.archiveRequests.create({ detectedDiscId: disc.id }).id);
      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    }
    vi.useRealTimers();
    const overview = await fixture.run(["disc-intake", "overview"]);
    const first = await run();
    expect(first).toMatchObject({
      exitCode: 0, result: {
        schemaVersion: 1, totalCount: 7, listRevision: expect.any(String), previousCursor: null, nextCursor: expect.any(String),
        items: [7, 6, 5, 4, 3].map((number) => ({
          label: `Synthetic disc ${number}`, reason: { code: "archive_waiting_for_disc" },
          target: { kind: "archive-requests", id: expect.any(String) },
        })),
      },
    });
    const head = first.result as { nextCursor: string; listRevision: string };
    expect(overview).toMatchObject({ result: {
      counts: { saved: 0, active: 0, needAttention: 7 }, previousDiscs: { totalCount: 7, listRevision: head.listRevision },
    } });
    const second = await run(head.nextCursor);
    expect(second).toMatchObject({ exitCode: 0, result: {
      totalCount: 7, nextCursor: null, previousCursor: expect.any(String),
      items: [{ label: "Synthetic disc 2" }, { label: "Synthetic disc 1" }],
    } });
    expect(await run((second.result as { previousCursor: string }).previousCursor)).toEqual(first);

    const reinserted = inspectSyntheticDvd(access, {
      driveName: "returned-work", durationSeconds: 2700, volumeLabel: "Synthetic disc 1",
    });
    expect(await run(head.nextCursor)).toMatchObject({ exitCode: 2, result: {
      error: { code: "PREVIOUS_DISCS_LIST_CHANGED", listRevision: expect.not.stringMatching(head.listRevision) },
    } });
    expect(await run()).toMatchObject({ exitCode: 0, result: { totalCount: 6 } });
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ result: {
      counts: { saved: 0, active: 0, needAttention: 6 },
      drives: expect.arrayContaining([expect.objectContaining({ id: reinserted.drive.id, insertion: expect.objectContaining({
        archiveRequest: expect.objectContaining({ id: requestIds[0] }),
      }) })]),
    } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("prioritizes attention and keeps cursors valid through copy progress and heartbeats", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    for (let index = 0; index < 5; index++) {
      vi.setSystemTime(new Date(Date.UTC(2025, 0, index + 1)));
      const { drive, disc } = inspectSyntheticDvd(access, {
        driveName: "attention-work", durationSeconds: 2700 + index, volumeLabel: `Synthetic waiting ${index}`,
      });
      access.archiveRequests.create({ detectedDiscId: disc.id });
      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    }
    vi.setSystemTime(new Date("2026-01-01T00:00:10Z"));
    const { opticalDriveId } = access.discInspections.list({ currentOnly: true })[0]!;
    const [drive] = access.catalog.listOpticalDrives({ ids: [opticalDriveId] });
    access.discInspections.clearCurrent({ opticalDriveId: drive!.id });
    const previous = (cursor?: string) => fixture.run(["disc-intake", "previous", ...(cursor ? ["--cursor", cursor] : [])]);

    const page = await previous();
    expect(page).toMatchObject({ exitCode: 0, result: {
      totalCount: 6, items: Array.from({ length: 5 }, (_, index) => ({
        label: `Synthetic waiting ${4 - index}`, attention: true,
      })),
    } });
    const { nextCursor, listRevision } = page.result as { nextCursor: string; listRevision: string };
    vi.setSystemTime(new Date("2026-01-01T00:00:15Z"));
    access.archiveJobs.updateProgress(claim, { phase: "copying", progressPercent: 30, progressBytes: 614 });
    access.archiveJobs.renewClaim(claim);
    expect(await previous(nextCursor)).toMatchObject({ exitCode: 0, result: {
      listRevision, totalCount: 6, items: [{ attention: false, reason: { code: "archiving" },
        target: { kind: "archive-requests", id: claim.archiveRequestId } }],
    } });

    access.archiveRequests.cancel(claim.archiveRequestId);
    expect(await previous(nextCursor)).toMatchObject({ exitCode: 0, result: {
      items: [{ reason: { code: "archive_cancelling" } }],
    } });
    access.archiveJobs.abort(claim, "Synthetic cancellation settled");
    expect(await previous(nextCursor)).toMatchObject({ exitCode: 2, result: { error: { code: "PREVIOUS_DISCS_LIST_CHANGED" } } });
    expect(await previous()).toMatchObject({ exitCode: 0, result: { totalCount: 5, nextCursor: null } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("shows one terminal Last outcome while empty and clears it at insertion or disconnection", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    const { opticalDriveId } = access.discInspections.list({ currentOnly: true })[0]!;
    const [drive] = access.catalog.listOpticalDrives({ ids: [opticalDriveId] });
    const [inspection] = access.discInspections.list({ currentOnly: true });
    const overview = () => fixture.run(["disc-intake", "overview"]);
    access.discInspections.clearCurrent({ opticalDriveId: drive!.id });
    expect(await overview()).toMatchObject({ result: { drives: [{
      lastOutcome: {
        status: "Disc Inspection complete", attemptId: access.discInspections.listAttempts(inspection!.id)[0]!.id,
        target: { kind: "disc-inspections", id: inspection!.id },
      },
      insertion: { state: "empty" }, presentation: { ring: "unfilled", metric: null },
    }] } });
    vi.setSystemTime(new Date("2026-01-01T00:00:08Z"));
    const job = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-outcome.iso"), sizeBytes: 2048,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2048),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    expect(await overview()).toMatchObject({ result: {
      previousDiscs: { totalCount: 0 }, counts: { active: 0, saved: 0, needAttention: 0 },
      drives: [{ lastOutcome: {
        status: "Archive saved", completedAt: "2026-01-01T00:00:08.000Z", attemptId: claim.id,
        target: { kind: "original-disc-archives", id: job.originalDiscArchiveId },
      }, presentation: { metric: null, ring: "unfilled" } }],
    } });
    access.catalog.upsertOpticalDrive({ devicePath: drive!.devicePath, isPresent: false });
    const disconnected = (await overview()).result as DiscIntakeOverview;
    expect(disconnected.drives[0]?.insertion.state).toBe("unknown");
    expect(disconnected.drives[0]).not.toHaveProperty("lastOutcome");

    access.catalog.upsertOpticalDrive({ devicePath: drive!.devicePath, isPresent: true });
    const replacement = access.discInspections.beginOrResume({
      opticalDriveId: drive!.id, mediaGeneration: "synthetic-replacement", mediaCapacityBytes: 4096,
    });
    expect(replacement.inspection.id).not.toBe(inspection!.id);
    const inserted = (await overview()).result as DiscIntakeOverview;
    expect(inserted.drives[0]?.insertion.state).toBe("inserted");
    expect(inserted.drives[0]).not.toHaveProperty("lastOutcome");
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
