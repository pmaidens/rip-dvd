import { renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import type { DiscIntakeOverview } from "@rip-dvd/application";
import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { saveTimingArchive, startTimingAttempt } from "./archive-job-timing.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { seedEncodingReadiness } from "./encoding-readiness.test-support.js";
import { createOperatorWorkflowFixture, seedRearchiveCatalogReviewFixture } from "./operator-workflow.test-support.js";

it("reuses the DVD Disc Record across restarts and drives while keeping insertion and archive identities", async () => {
  const fixture = createOperatorWorkflowFixture();
  const overview = () => fixture.run(["disc-intake", "overview"]);
  try {
    const first = await (async () => {
      const access = fixture.openAccess();
      try {
        const inserted = inspectSyntheticDvd(access, { driveName: "disc-record-first" });
        const observation = await overview();
        expect(observation).toMatchObject({ exitCode: 0, result: { drives: [{ insertion: {
          label: "Synthetic feature disc", discRecord: { state: "associated", id: expect.any(String) },
        } }] } });
        const insertion = (observation.result as DiscIntakeOverview).drives[0]?.insertion;
        if (insertion?.state !== "inserted" || insertion.discRecord.state !== "associated") {
          throw new Error("Expected the first insertion to have a Disc Record");
        }
        const discRecordId = insertion.discRecord.id;
        expect(new Set([discRecordId, inserted.disc.id, inserted.inspection.id]).size).toBe(3);
        expect(await fixture.run(["inspect", "disc-inspections", inserted.inspection.id])).toMatchObject({
          exitCode: 0, result: { item: {
            id: inserted.inspection.id, detectedDiscId: inserted.disc.id,
            discRecord: { state: "associated", id: discRecordId },
          } },
        });
        expect(await fixture.run(["inspect", "detected-discs", inserted.disc.id])).toMatchObject({
          exitCode: 0, result: { item: { discRecord: { state: "associated", id: discRecordId } } },
        });

        expect((await fixture.run(["submit-archive-request", "--key", "synthetic-disc-record-archive",
          "--detected-disc-id", inserted.disc.id])).exitCode).toBe(0);
        const claim = access.archiveJobs.startForInspection(inserted.inspection.id, "synthetic-worker")!;
        const job = access.archiveJobs.publish(claim, {
          archivePath: join(fixture.originalsLibraryPath, "synthetic-feature.iso"), sizeBytes: 4096,
          boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
          integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
        });
        access.discInspections.clearCurrent({ opticalDriveId: inserted.drive.id });
        return { ...inserted, discRecordId, archiveId: job.originalDiscArchiveId };
      } finally {
        access.close();
      }
    })();

    const access = fixture.openAccess();
    try {
      const moved = inspectSyntheticDvd(access, { driveName: "disc-record-second" });
      expect(moved.disc.id).not.toBe(first.disc.id);
      expect(moved.inspection.id).not.toBe(first.inspection.id);
      expect(await overview()).toMatchObject({ exitCode: 0, result: { drives: [
        { insertion: { state: "empty" } },
        { id: moved.drive.id, insertion: {
          discRecord: { state: "associated", id: first.discRecordId },
          detectedDisc: { id: moved.disc.id }, inspection: { id: moved.inspection.id },
          originalDiscArchive: { id: first.archiveId },
        } },
      ] } });
    } finally {
      access.close();
    }
  } finally {
    fixture.dispose();
  }
});

it("keeps Disc Record workflows and the exact saved source available through retained intake details", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { drive, disc, inspection } = inspectSyntheticDvd(access, { driveName: "intake-handoff" });
    const discRecordId = inspection.discRecordId!;
    const cataloging = { discRecordId, actions: { start: false, resume: false, view: false } };
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { drives: [{ insertion: {
        identificationAction: { discRecordId, action: "identify" }, cataloging, originalDiscArchive: null,
      } }] },
    });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const job = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-handoff.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const archiveId = job.originalDiscArchiveId!;
    expect(await fixture.run(["archive-review", "show", archiveId])).toMatchObject({
      exitCode: 0, result: { archive: { id: archiveId }, association: { discRecordId }, cataloging: { state: "missing" } },
    });

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await fixture.run(["disc-identification", "save", discRecordId, "--key", "synthetic-intake-identification",
      "--json", JSON.stringify({ expectedDecisionRevision: 0, kind: "movie", title: "Synthetic Harbour" })]))
      .toMatchObject({ exitCode: 0 });
    const expected = {
      identificationAction: { discRecordId, action: "edit" },
      cataloging: { discRecordId, actions: { start: true, resume: false, view: false } },
    };
    expect(await fixture.run(["disc-catalog", "show", discRecordId])).toMatchObject({
      exitCode: 0, result: expected.cataloging,
    });
    for (const [kind, id] of [
      ["disc-inspections", inspection.id], ["archive-requests", request.id], ["original-disc-archives", archiveId],
    ] as const) {
      expect(await fixture.run(["inspect", kind, id, "--view", "summary"])).toMatchObject({
        exitCode: 0, result: { item: { id, ...expected } },
      });
    }
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { drives: [{ insertion: { state: "empty" } }] },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("distinguishes different layouts and leaves incomparable fingerprints unproved when labels match", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const first = inspectSyntheticDvd(access, { driveName: "layout-first" });
    const different = inspectSyntheticDvd(access, { driveName: "layout-different", durationSeconds: 2800 });
    const legacy = inspectSyntheticDvd(access, { driveName: "layout-legacy", fingerprint: `sha256:${"b".repeat(64)}` });
    const mismatch = inspectSyntheticDvd(access, {
      driveName: "layout-mismatch", durationSeconds: 2900, fingerprint: first.disc.fingerprint,
    });
    const response = await fixture.run(["disc-intake", "overview"]);
    expect(response.exitCode).toBe(0);
    const insertions = (response.result as DiscIntakeOverview).drives.map(({ insertion }) => insertion);
    expect(insertions).toMatchObject([
      { label: "Synthetic feature disc", inspection: { id: first.inspection.id }, discRecord: { state: "associated" } },
      { label: "Synthetic feature disc", inspection: { id: different.inspection.id }, discRecord: { state: "associated" } },
      { label: "Synthetic feature disc", inspection: { id: legacy.inspection.id }, discRecord: { state: "unresolved", reason: "incomparable_fingerprint" } },
      { label: "Synthetic feature disc", inspection: { id: mismatch.inspection.id }, discRecord: { state: "unresolved", reason: "incomparable_fingerprint" } },
    ]);
    const [one, two] = insertions;
    if (one?.state !== "inserted" || two?.state !== "inserted") throw new Error("Expected DVD insertions");
    expect(one.discRecord).not.toEqual(two.discRecord);
    expect(await fixture.run(["inspect", "disc-inspections", legacy.inspection.id])).toMatchObject({
      exitCode: 0, result: { item: {
        status: "completed", discRecord: { state: "unresolved", reason: "incomparable_fingerprint" },
        detectedDisc: { id: legacy.disc.id, discRecord: { state: "unresolved", reason: "incomparable_fingerprint" } },
      } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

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
    // Each registration commits separately and keeps its place in the order.
    const historical = Array.from({ length: 130 }, (_, index) => access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-history-${index}`, displayName: "Twin drive",
      isEnabled: index === 0, isPresent: false,
    }));
    const inRegistrationOrder = [laterPath, ...historical];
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
      copyExtent: { processedBytes: 922, requestedBytes: 2048 },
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

it("reports preparing, not advancing and saving as one current copy with overlapping totals", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  try {
    const overview = () => fixture.run(["disc-intake", "overview"]);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 0, needAttention: 0 },
      drives: [{ presentation: {
        status: { label: "Preparing archive", tone: "active" },
        ring: "indeterminate", metric: { kind: "archiving", percent: null },
      } }],
    } });
    access.archiveJobs.updateProgress(claim, {
      phase: "copying", progressPercent: 0, copyExtent: { processedBytes: 0, requestedBytes: 4096 },
    });
    expect(await overview()).toMatchObject({ result: {
      drives: [{ presentation: {
        status: { label: "Archiving" }, ring: "determinate",
        metric: { kind: "archiving", percent: 0 },
      } }],
    } });
    access.archiveJobs.updateProgress(claim, {
      phase: "copying", progressPercent: 10, copyExtent: { processedBytes: 4095, requestedBytes: 4096 },
    });
    vi.setSystemTime(new Date("2026-01-01T00:05:00.250Z"));
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 0, needAttention: 1 },
      drives: [{ presentation: {
        status: { label: "Not advancing", tone: "active" }, ring: "determinate",
        metric: { kind: "archiving", percent: 99, requestedBytes: 4096, processedBytes: 4095 },
      } }],
    } });
    vi.setSystemTime(new Date("2026-01-01T00:00:01.250Z"));
    access.archiveJobs.updateProgress(claim, { phase: "verifying", progressPercent: 100 });
    expect(await overview()).toMatchObject({ result: { drives: [{ presentation: {
      status: { label: "Validating archive" }, metric: { percent: 99 },
    } }] } });
    access.archiveJobs.updateProgress(claim, { phase: "finalizing", progressPercent: 100 });
    expect(await overview()).toMatchObject({ result: { drives: [{ presentation: {
      status: { label: "Saving archive" }, metric: { percent: 99 },
    } }] } });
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
        checkpoint: { revision: 1, id: `${archive.id}:initial` },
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
        state: "inserted", originalDiscArchive: expect.objectContaining({ id: archive.id, initialJob: null }),
        checkpoint: null, unavailable: ["checkpoint"],
      }) }),
    ]) });
    expect(broken.result).toMatchObject({
      counts: { active: 0, saved: 1, needAttention: 1 },
      drives: expect.arrayContaining([expect.objectContaining({ presentation: expect.objectContaining({
        status: expect.objectContaining({ code: "checkpoint_unavailable", tone: "fault" }),
        metric: expect.objectContaining({ kind: "source_recovered", percent: null }),
      }) })]),
    });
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
      }, presentation: { metric: { kind: "source_recovered", percent: null, unavailableReason: "no_recovery_evidence" } } }],
      counts: { active: 0, saved: 1, needAttention: 0 } },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("counts all absent requests, excludes settled history and moves the same work into its current insertion", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-absent", isPresent: true, isEnabled: true });
    const requests = Array.from({ length: 128 }, (_, index) => {
      const disc = access.catalog.registerDetectedDisc({
        opticalDriveId: drive.id, discKind: "dvd", fingerprint: `synthetic-absent-${index}`,
      });
      access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      const request = access.archiveRequests.create({ detectedDiscId: disc.id });
      return { disc, request };
    });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const overview = () => fixture.run(["disc-intake", "overview"]);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 0, needAttention: 128 },
      drives: [{ presentation: { status: { code: "drive_empty" }, metric: null } }],
    } });
    access.archiveRequests.cancel(requests[0]!.request.id);
    const { disc, request } = requests[1]!;
    const settled = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: drive.id, mediaGeneration: "synthetic-returned-disc", mediaCapacityBytes: 2048,
    });
    access.discInspections.record(settled.claim, {
      type: "metadata", volumeLabel: null, titleCount: 0, chapterCount: 0, audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2048,
    });
    const inspection = access.discInspections.record(settled.claim, { type: "complete", detectedDiscId: disc.id });
    settled.restoreSystemTime();
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 0, needAttention: 126 },
      drives: [{ presentation: { status: { code: "archive_queued" }, metric: null } }],
    } });
    const firstJob = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    access.archiveJobs.fail(firstJob, "Synthetic copy failed");
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 0, needAttention: 127 },
      drives: [{ presentation: { status: { code: "archive_failed" }, metric: null } }],
    } });
    access.archiveRequests.retry(request.id);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 0, needAttention: 126 },
      drives: [{ presentation: { status: { code: "archive_retry_requested" }, metric: null } }],
    } });
    const retry = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    access.archiveJobs.updateProgress(retry, {
      phase: "copying", progressPercent: 50, copyExtent: { processedBytes: 1024, requestedBytes: 2048 },
    });
    access.archiveRequests.cancel(request.id);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 0, needAttention: 126 },
      drives: [{ presentation: { status: { code: "archive_cancelling" }, metric: { percent: 50 } } }],
    } });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 0, needAttention: 126 },
      drives: [{ presentation: { status: { code: "drive_empty" }, metric: null } }],
    } });
    access.archiveJobs.abort(retry, "Synthetic cancellation settled");
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 0, needAttention: 126 },
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps Recovery progress checkpoint-scoped while waiting, verifying, running, pausing and stopping", async () => {
  const { fixture, access, archive, evidenceDirectory } = await saveTimingArchive({ correctedExtentSectors: 2000 });
  const sqlite = new DatabaseSync(fixture.databasePath);
  try {
    const { id: recoveryId, attemptId } = access.catalog.findArchiveRecovery(archive.id)!;
    const inspection = access.discInspections.list({ currentOnly: true })[0]!;
    const checkpoint = access.catalog.findDvdArchiveEvidenceHeader(archive.id)!;
    expect(inspection.totalBytes).toBe(8192000);
    const updateRecovery = sqlite.prepare(`
      UPDATE archive_recoveries SET status = ?, pause_reason = ?, fault_code = ?,
        stop_operation_id = ?, stop_requested_at = ?, stopped_at = ? WHERE id = ?
    `);
    const overview = () => fixture.run(["disc-intake", "overview"]);
    const expectRecovery = async (label: string, active: number, needAttention: number) => {
      const output = await overview();
      expect(output).toMatchObject({ exitCode: 0, result: { counts: { active, saved: 1, needAttention } } });
      const result = output.result as { drives: { id: string }[] };
      expect(result.drives.find(({ id }) => id === inspection.opticalDriveId)).toMatchObject({
        presentation: {
          status: { label }, ring: "determinate",
          metric: { kind: "source_recovered", percent: 99.9, acceptedExtentSectorCount: 2000, unresolvedSectorCount: 1 },
        }, insertion: { originalDiscArchive: { id: archive.id, integrity: "incomplete_read",
          encodingEligibility: { state: "blocked" } } },
      });
    };

    await expectRecovery("Archive saved; Recovery queued", 0, 0);
    updateRecovery.run("waiting_for_disc", null, null, null, null, null, recoveryId);
    await expectRecovery("Recovery waiting for disc", 0, 1);
    sqlite.prepare(`
      INSERT INTO dvd_disc_verifications (
        id, archive_recovery_id, archive_recovery_attempt_id, attempt_ordinal, original_disc_archive_id,
        disc_inspection_id, detected_disc_id, media_generation, source_metadata_fingerprint,
        observed_metadata_fingerprint, checkpoint_revision, checkpoint_digest, status, reasons, findings,
        created_at, updated_at
      ) VALUES ('synthetic-verification', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '[]', '[]', 1, 1)
    `).run(recoveryId, attemptId, archive.id, inspection.id, inspection.detectedDiscId, inspection.mediaGeneration,
      archive.fingerprint, archive.fingerprint, checkpoint.currentManifestRevision, checkpoint.currentManifestDigest);
    await expectRecovery("Recovery verification waiting", 0, 0);
    const stop = access.archiveRecoveryWork.requestStop({
      archiveRecoveryId: recoveryId, attemptId, mutationKey: "synthetic-stop-queued-verification",
    });
    await expectRecovery("Recovery stopping", 1, 0);
    updateRecovery.run("stopped", null, null, stop.stopOperationId, stop.stopRequestedAt.getTime(), Date.now(), recoveryId);
    await expectRecovery("Recovery stopped", 0, 1);
    updateRecovery.run("waiting_for_disc", null, null, null, null, null, recoveryId);
    const runVerification = () => sqlite.exec(`
      UPDATE dvd_disc_verifications SET status = 'running', worker_execution_id = 'synthetic-verifier',
        claim_token = 'synthetic-verification-claim', started_at = 1, claimed_at = 1,
        completed_at = NULL, failure_code = NULL, outcome = NULL;
    `);
    runVerification();
    await expectRecovery("Verifying recovery disc", 1, 0);

    const otherDrive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-verification-target", isPresent: true, isEnabled: true });
    const otherDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: otherDrive.id, discKind: "dvd", fingerprint: "synthetic-alternate-source",
    });
    const other = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: otherDrive.id, mediaGeneration: "synthetic-alternate-generation", mediaCapacityBytes: 4096,
    });
    const otherInspection = access.discInspections.record(other.claim, { type: "complete", detectedDiscId: otherDisc.id });
    other.restoreSystemTime();
    const changeVerificationTarget = sqlite.prepare(
      "UPDATE dvd_disc_verifications SET disc_inspection_id = ?, detected_disc_id = ?, media_generation = ?",
    );
    changeVerificationTarget.run(otherInspection.id, otherDisc.id, otherInspection.mediaGeneration);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 1, needAttention: 0 },
      drives: expect.arrayContaining([
        expect.objectContaining({
          id: inspection.opticalDriveId,
          presentation: expect.objectContaining({
            status: expect.objectContaining({ label: "Verifying recovery disc on another drive" }), attention: [],
          }),
          insertion: expect.objectContaining({ archiveRecovery: expect.objectContaining({ verification: null }) }),
        }),
        expect.objectContaining({ id: otherDrive.id, presentation: expect.objectContaining({
          status: expect.objectContaining({ code: "verification_running" }),
          metric: null,
        }), insertion: expect.objectContaining({
          recoveryVerifications: [expect.objectContaining({ discInspectionId: otherInspection.id, originalDiscArchiveId: archive.id })],
        }) }),
      ]),
    } });
    const originalDrive = access.catalog.listOpticalDrives({ ids: [inspection.opticalDriveId] })[0]!;
    access.catalog.upsertOpticalDrive({ devicePath: originalDrive.devicePath, isEnabled: false, isPresent: true });
    expect(await fixture.run(["disc-intake", "previous"])).toMatchObject({
      exitCode: 0, result: { totalCount: 1, items: [{
        target: { kind: "original-disc-archives", id: archive.id },
        reason: { code: "verification_running" },
      }] },
    });
    access.catalog.upsertOpticalDrive({ devicePath: originalDrive.devicePath, isEnabled: true, isPresent: true });
    const recordMismatch = () => sqlite.exec(`
      UPDATE dvd_disc_verifications SET status = 'completed', outcome = 'mismatch',
        completed_at = 2, claim_token = NULL, claimed_at = NULL;
    `);
    recordMismatch();
    const checkpointPointer = join(evidenceDirectory, "checkpoint.json");
    const movedPointer = join(evidenceDirectory, "synthetic-retained-pointer.json");
    renameSync(checkpointPointer, movedPointer);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 },
      drives: expect.arrayContaining([expect.objectContaining({
        id: otherDrive.id,
        insertion: expect.objectContaining({ recoveryVerifications: [] }),
        presentation: expect.objectContaining({ status: expect.objectContaining({ code: "checkpoint_unavailable" }) }),
      })]),
    } });
    renameSync(movedPointer, checkpointPointer);
    runVerification();
    access.discInspections.clearCurrent({ opticalDriveId: otherDrive.id });
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 1, saved: 1, needAttention: 1 },
      drives: expect.arrayContaining([expect.objectContaining({ id: otherDrive.id, insertion: expect.objectContaining({ state: "empty" }) })]),
    } });
    // Continue the remaining cases with the original insertion and fixture drive.
    changeVerificationTarget.run(inspection.id, inspection.detectedDiscId, inspection.mediaGeneration);
    recordMismatch();
    await expectRecovery("Recovery disc does not match", 0, 1);
    sqlite.exec("UPDATE dvd_disc_verifications SET outcome = 'match'");
    updateRecovery.run("running", null, null, null, null, null, recoveryId);
    await expectRecovery("Archive Recovery", 1, 0);
    updateRecovery.run("paused", "no_progress", null, null, null, null, recoveryId);
    await expectRecovery("Recovery paused: no progress", 0, 1);
    updateRecovery.run("paused", "storage_fault", null, null, null, null, recoveryId);
    await expectRecovery("Recovery paused: storage fault", 0, 1);
    updateRecovery.run("stopping", null, null, "synthetic-stop", 3, null, recoveryId);
    await expectRecovery("Recovery stopping", 1, 0);
    updateRecovery.run("stopped", null, null, "synthetic-stop", 3, 4, recoveryId);
    await expectRecovery("Recovery stopped", 0, 1);
    updateRecovery.run("faulted", null, "IMAGE_SYNC_FAILED", null, null, null, recoveryId);
    await expectRecovery("Recovery fault", 0, 1);
    access.discInspections.clearCurrent({ opticalDriveId: inspection.opticalDriveId });
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 },
      drives: expect.arrayContaining([expect.objectContaining({ id: inspection.opticalDriveId,
        presentation: expect.objectContaining({ status: expect.objectContaining({ code: "drive_empty" }), metric: null }),
      })]),
    } });
  } finally {
    sqlite.close();
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("withholds a previously complete checkpoint measurement when reconciliation fails", async () => {
  const { fixture, access, archive } = await saveTimingArchive({ recoveryCompleted: true });
  try {
    const overview = () => fixture.run(["disc-intake", "overview"]);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 0 }, drives: [{ presentation: {
        status: { code: "archive_saved", tone: "saved" },
        metric: { kind: "source_recovered", percent: 100, unresolvedSectorCount: 0 },
      } }],
    } });
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare(`INSERT INTO dvd_recovery_reconciliations (
        id, archive_recovery_id, attempt_ordinal, original_disc_archive_id, status, phase, failure_code,
        completed_at, created_at, updated_at
      ) SELECT 'synthetic-failed-reconciliation', id, 1, original_disc_archive_id, 'failed', 'completed',
        'CONSISTENCY_FAULT', 1, 1, 1 FROM archive_recoveries WHERE original_disc_archive_id = ?`).run(archive.id);
    } finally {
      sqlite.close();
    }
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 }, drives: [{ presentation: {
        status: { code: "reconciliation_failed", tone: "fault" }, ring: "unfilled",
        metric: { kind: "source_recovered", percent: null, unavailableReason: "checkpoint_unavailable" },
      } }],
    } });
    const driveId = access.discInspections.list({ currentOnly: true })[0]!.opticalDriveId;
    access.discInspections.clearCurrent({ opticalDriveId: driveId });
    expect(await overview()).toMatchObject({ result: { counts: { active: 0, saved: 1, needAttention: 1 } } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("withholds Source recovered when the committed pointer is missing before reconciliation", async () => {
  const { fixture, access, evidenceDirectory } = await saveTimingArchive({ recoveryCompleted: true });
  try {
    const overview = () => fixture.run(["disc-intake", "overview"]);
    expect(await overview()).toMatchObject({ result: {
      drives: [{ presentation: { metric: { percent: 100 } } }],
    } });
    renameSync(join(evidenceDirectory, "checkpoint.json"), join(evidenceDirectory, "synthetic-missing-pointer.json"));
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 },
      drives: [{ insertion: { checkpoint: null }, presentation: {
        status: { code: "checkpoint_unavailable", tone: "fault" },
        metric: { kind: "source_recovered", percent: null },
      } }],
    } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("retains a completed archive with committed Source-Continuity Risk when its disc is absent", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { archive } = await seedEncodingReadiness(fixture, { continuityRisk: true });
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare(`UPDATE archive_recoveries SET status = 'completed',
        stop_operation_id = NULL, stop_requested_at = NULL, stopped_at = NULL WHERE original_disc_archive_id = ?`).run(archive.id);
    } finally {
      sqlite.close();
    }
    const overview = () => fixture.run(["disc-intake", "overview"]);
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 }, previousDiscs: { totalCount: 1 },
    } });
    expect(await fixture.run(["disc-intake", "previous"])).toMatchObject({ result: { items: [{
      target: { kind: "original-disc-archives", id: archive.id },
      reason: { code: "source_continuity_risk" }, attention: true,
    }] } });
    const source = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] })[0]!;
    const drive = access.catalog.listOpticalDrives({ ids: [source.opticalDriveId] })[0]!;
    access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: true, isEnabled: true });
    const settled = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: source.opticalDriveId, mediaGeneration: "synthetic-returned-archive", mediaCapacityBytes: 2097152,
    });
    access.discInspections.record(settled.claim, { type: "complete", detectedDiscId: source.id });
    settled.restoreSystemTime();
    expect(await overview()).toMatchObject({ result: {
      counts: { active: 0, saved: 1, needAttention: 1 }, previousDiscs: { totalCount: 0 },
      drives: [{ presentation: {
        status: { label: "Recovery complete: source warning", tone: "active" },
        metric: { kind: "source_recovered", percent: 100, unresolvedSectorCount: 0 },
      }, insertion: { originalDiscArchive: { id: archive.id, sourceContinuityRisk: true } } }],
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("separates a settling insertion, inspection retry wait, failure and an accepted retry", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-inspection-retry", isPresent: true, isEnabled: true });
    const input = { opticalDriveId: drive.id, mediaGeneration: "synthetic-inspection-retry", mediaCapacityBytes: 2048 };
    const expectState = async (label: string, active: number, needAttention: number, ring: string) => {
      expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: {
        counts: { active, saved: 0, needAttention }, drives: [{ presentation: {
          status: { label }, ring, metric: null,
        } }],
      } });
    };
    const beginning = access.discInspections.beginOrResume(input);
    await expectState("Settling disc", 1, 0, "indeterminate");
    access.discInspections.record(beginning.claim!, {
      type: "retry", reasonCode: "drive_not_ready", retryAt: new Date("2026-01-01T00:00:02Z"),
    });
    await expectState("Inspection retry waiting", 0, 0, "unfilled");
    vi.setSystemTime(new Date("2026-01-01T00:00:03Z"));
    const resumed = access.discInspections.beginOrResume(input);
    access.discInspections.record(resumed.claim!, { type: "fail", reasonCode: "metadata_read_failed" });
    await expectState("Disc Inspection failed", 0, 1, "unfilled");
    access.discInspections.requestRetry(resumed.inspection.id);
    await expectState("Retry inspection requested", 0, 0, "unfilled");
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
