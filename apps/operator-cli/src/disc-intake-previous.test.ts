import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApplicationOperations, type DiscIntakeOverview } from "@rip-dvd/application";
import { createCleanReadArchiveIntegrityEvidence, DVD_RECOVERY_EVIDENCE_FORMAT } from "@rip-dvd/data-access";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { startTimingAttempt } from "./archive-job-timing.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { cacheSyntheticOutcomePoster, identifySyntheticOutcomeDisc } from "./last-outcome-artwork.test-support.js";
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

it("projects only permitted cached artwork for the terminal outcome through the shared overview and public CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const maintenance = new DatabaseSync(fixture.databasePath);
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "false");
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  const fetcher = vi.fn(() => { throw new Error("Last outcome must never contact the provider"); });
  vi.stubGlobal("fetch", fetcher);
  try {
    const { drive, disc, inspection } = inspectSyntheticDvd(access, { driveName: "last-outcome-artwork" });
    const tmdbId = 2094;
    const recordId = inspection.discRecordId!;
    identifySyntheticOutcomeDisc(access, recordId, tmdbId);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(inspection.completedAt!);
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    access.archiveJobs.updateProgress(claim, { phase: "copying", progressPercent: 37, progressBytes: 1480 });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });

    async function expectArtwork(artwork: { versionId: string; url: string } | null) {
      const driveSummary = {
        id: drive.id, insertion: { state: "empty" }, presentation: { ring: "unfilled", metric: null },
        lastOutcome: { artwork },
      };
      expect(await createApplicationOperations(access).readDiscIntakeOverview()).toMatchObject({ drives: [driveSummary] });
      expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: { drives: [driveSummary] } });
    }

    await expectArtwork(null);
    const preview = await cacheSyntheticOutcomePoster(access, tmdbId, { preview: true });
    await expectArtwork({ versionId: preview.versionId, url: `/api/artwork/media/${preview.versionId}` });
    const version = await cacheSyntheticOutcomePoster(access, tmdbId);
    const reference = { versionId: version.versionId, url: `/api/artwork/media/${version.versionId}` };
    maintenance.prepare("DELETE FROM artwork_preview_discoveries WHERE media_type = 'movie' AND tmdb_id = ?").run(tmdbId);
    expect(await fixture.run(["artwork-language", "set", "--key", "synthetic-outcome-language", "--json",
      '{"expectedRevision":0,"language":"fr"}'])).toMatchObject({ exitCode: 0, result: { language: "fr", revision: 1 } });
    await expectArtwork(reference);

    vi.setSystemTime(new Date(inspection.completedAt!.getTime() + 1_000));
    access.archiveJobs.fail(claim, "Synthetic archive failure");
    vi.useRealTimers();
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ result: { drives: [{
      lastOutcome: { status: "Archive failed", target: { kind: "archive-requests", id: claim.archiveRequestId }, artwork: reference },
    }] } });

    vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
    async function change(action: string, revision: number, choice: object = {}) {
      expect(await fixture.run(["artwork", action, recordId, "--key", `synthetic-last-outcome-${action}`, "--json",
        JSON.stringify({ expectedSubjectRevision: 1, expectedArtworkRevision: revision, ...choice })]))
        .toMatchObject({ exitCode: 0, result: { artworkRevision: revision + 1 } });
    }
    await change("use-generic", 0);
    await expectArtwork(null);
    const defaultFile = await access.artworkCache.readFile(version.versionId);
    const pinned = await access.artworkCache.publishVersion({ ...version, providerAssetId: "/synthetic-outcome-alternate.png" },
      defaultFile!.bytes);
    await change("select", 1, { versionId: pinned.versionId });
    await expectArtwork({ versionId: pinned.versionId, url: `/api/artwork/media/${pinned.versionId}` });
    rmSync(join(dirname(fixture.databasePath), "artwork", "v1", pinned.versionId.slice(0, 2), pinned.versionId));
    await expectArtwork(null);
    await change("reset", 2);
    await expectArtwork(reference);

    vi.stubEnv("TMDB_ARTWORK_PERMISSION", "false");
    await expectArtwork(null);
    vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
    rmSync(join(dirname(fixture.databasePath), "artwork", "v1", version.versionId.slice(0, 2), version.versionId));
    await expectArtwork(null);
    await cacheSyntheticOutcomePoster(access, tmdbId);
    await expectArtwork(reference);
    maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(version.providerAssetId);
    await expectArtwork(null);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    maintenance.close();
    access.close();
    fixture.dispose();
  }
});

it("retains a failed inspection on an unavailable drive even when capacity was never measured", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const devicePath = "/dev/synthetic-unmeasured-drive";
    const drive = access.catalog.upsertOpticalDrive({ devicePath, isEnabled: true, isPresent: true });
    const { claim, inspection } = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-unmeasured", mediaCapacityBytes: null,
    });
    access.discInspections.record(claim!, { type: "fail", reasonCode: "drive_not_ready" });
    access.catalog.upsertOpticalDrive({ devicePath, isEnabled: false, isPresent: false });
    expect(await fixture.run(["disc-intake", "previous"])).toMatchObject({
      exitCode: 0, result: { totalCount: 1, items: [{
        reason: { code: "inspection_failed" }, target: { kind: "disc-inspections", id: inspection.id },
      }] },
    });
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({
      exitCode: 0, result: { previousDiscs: { totalCount: 1 }, counts: { active: 0, saved: 0, needAttention: 1 } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports the admission gate when an absent pending request uses historical DVD Recovery evidence", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const sqlite = new DatabaseSync(fixture.databasePath);
  try {
    const { drive, disc } = inspectSyntheticDvd(access, { driveName: "previous-closed-admission" });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    sqlite.prepare("UPDATE archive_requests SET evidence_format = ? WHERE id = ?").run(DVD_RECOVERY_EVIDENCE_FORMAT, request.id);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await fixture.run(["disc-intake", "previous"])).toMatchObject({ exitCode: 0, result: {
      items: [{ reason: { code: "archive_admission_closed" }, target: { kind: "archive-requests", id: request.id } }],
    } });
    expect(await fixture.run(["inspect", "archive-requests", request.id, "--view", "summary"])).toMatchObject({
      exitCode: 0, result: { item: { waiting: { code: "dvd_recovery_evidence_admission_closed" } } },
    });
  } finally {
    sqlite.close();
    access.close();
    fixture.dispose();
  }
});

it("explains why a matching disc cannot resume a retained re-archive request without historical source evidence", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = createLegacySidecarDataAccess({ databasePath: fixture.databasePath });
  try {
    const inserted = inspectSyntheticDvd(access, { driveName: "returned-rearchive-source" });
    const originalDrive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-migrated-drive", isEnabled: false, isPresent: false,
    });
    const oldDisc = access.catalog.registerDetectedDisc({
      opticalDriveId: originalDrive.id, discKind: "dvd", fingerprint: inserted.disc.fingerprint,
      scanData: inserted.disc.scanData, volumeLabel: "Synthetic migrated disc",
    });
    access.catalog.updateDetectedDiscStatus(oldDisc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(oldDisc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: oldDisc.id, discKind: "dvd", archiveFormat: "iso",
      archivePath: join(fixture.originalsLibraryPath, "synthetic-migrated.iso"), fingerprint: oldDisc.fingerprint,
    });
    const request = access.archiveRequests.submitRearchive({
      mutationKey: "synthetic-migrated-rearchive", sourceArchiveId: archive.id,
    });
    const previous = () => fixture.run(["disc-intake", "previous"]);
    expect(await previous()).toMatchObject({ exitCode: 0, result: { items: [{
      target: { kind: "archive-requests", id: request.id }, reason: { code: "archive_source_continuity_unavailable" },
    }] } });
    access.catalog.upsertOpticalDrive({ devicePath: inserted.drive.devicePath, isEnabled: false, isPresent: false });
    expect(await previous()).toMatchObject({ exitCode: 0, result: { items: [{
      target: { kind: "archive-requests", id: request.id }, reason: { code: "archive_waiting_for_disc" },
    }] } });
  } finally {
    access.close();
    fixture.dispose();
  }
});
