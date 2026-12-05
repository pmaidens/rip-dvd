import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("searches local and provider titles independently and saves the reviewed typed candidate", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { drive, inspection } = inspectSyntheticDvd(access, {
      driveName: "identification-search", volumeLabel: "TERN_SIGNAL_S01D02",
    });
    const id = inspection.discRecordId!;
    expect(await fixture.run(["disc-identification", "show", id])).toMatchObject({
      exitCode: 0, result: { suggestedQuery: "Tern Signal", identity: null },
    });
    const local = access.catalog.createMediaItem({ kind: "movie", title: "Tern Signal", year: 2020 });
    const lookup = {
      search: vi.fn().mockResolvedValue([
        { id: 17, kind: "movie", title: "Tern Signal", year: 1999 },
        { id: 17, kind: "tv_show", title: "Tern Signal", year: 2022, titleVariant: "Signal of the Terns" },
      ]),
      getTvDetails: vi.fn(),
      getTvSeason: vi.fn(),
    };
    const args = ["disc-identification", "search", id, "--query", "Tern Signal"];
    const found = await fixture.run(args, lookup);
    expect(found).toMatchObject({ exitCode: 0, result: {
      discRecordId: id,
      local: { state: "results", candidates: [
        { subject: { source: "catalog", kind: "movie", id: local.id }, title: "Tern Signal", year: 2020 },
      ] },
      provider: { state: "results", candidates: [
        { subject: { source: "tmdb", kind: "movie", id: 17 }, year: 1999 },
        { subject: { source: "tmdb", kind: "tv_show", id: 17 }, year: 2022, titleVariant: "Signal of the Terns" },
      ] },
    } });
    const { provider: { candidates: [, selected] } } = found.result as {
      provider: { candidates: Array<{ selection: { subject: { source: string; kind: string; id: number } } }> };
    };
    const save = (record: string, candidate: unknown, key = "synthetic-save-candidate", expectedDecisionRevision = 0) =>
      fixture.run(["disc-identification", "save", record, "--key", key, "--json",
        JSON.stringify({ expectedDecisionRevision, candidate })], null);

    expect(await save(id, { ...selected!.selection, subject: { ...selected!.selection.subject, id: 18 } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacement = inspectSyntheticDvd(access, {
      driveName: "identification-search", volumeLabel: "DVD_VIDEO", durationSeconds: 1800,
    });
    const replacementId = replacement.inspection.discRecordId!;
    expect(await fixture.run(["disc-identification", "show", replacementId])).toMatchObject({
      exitCode: 0, result: { suggestedQuery: "", identity: null },
    });
    const unusableLabels = [
      "GENERIC_DISC", "S01D02", "SEASON01", "DISC02", "SPECIAL_EDITION", "VIDEO_TITLE_SET", "DVD_ROM", "DVD_VR", "NO_NAME",
      "SYNTHETIC\u007fTITLE",
    ];
    for (const [index, volumeLabel] of unusableLabels.entries()) {
      const { inspection: unusable } = inspectSyntheticDvd(access, { driveName: `unusable-label-${index}`, volumeLabel });
      expect(await fixture.run(["disc-identification", "show", unusable.discRecordId!])).toMatchObject({
        exitCode: 0, result: { observedLabel: volumeLabel, suggestedQuery: "" },
      });
    }
    expect(await save(replacementId, selected!.selection)).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    const saved = await save(id, selected!.selection);
    expect(saved).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, decisionRevision: 1,
      identity: { kind: "tv_show", title: "Tern Signal", subject: { source: "tmdb", kind: "tv_show", id: 17 } },
    } });
    expect(await save(id, selected!.selection)).toEqual(saved);
    expect(await save(id, selected!.selection, "synthetic-new-key")).toMatchObject({
      exitCode: 2, result: { error: { code: "DISC_IDENTIFICATION_REVISION_CHANGED" } },
    });
    expect(await save(id, selected!.selection, "synthetic-updated-revision", 1)).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    const localOnly = await fixture.run(args, null);
    expect(localOnly).toMatchObject({
      exitCode: 0, result: { local: { state: "results" }, provider: { state: "unconfigured", candidates: [] } },
    });
    const { local: { candidates: [localCandidate] } } = localOnly.result as {
      local: { candidates: Array<{ selection: unknown }> };
    };
    expect(await save(id, localCandidate!.selection, "synthetic-save-local", 1)).toMatchObject({
      exitCode: 0, result: { decisionRevision: 2, identity: { subject: { kind: "movie", source: "catalog", id: local.id } } },
    });
    lookup.search.mockRejectedValueOnce(new Error("Synthetic provider outage"));
    expect(await fixture.run(args, lookup)).toMatchObject({
      exitCode: 0, result: { local: { state: "results" }, provider: { state: "failed", candidates: [] } },
    });
    lookup.search.mockResolvedValueOnce([]);
    expect(await fixture.run([...args.slice(0, -1), "No matching title"], lookup)).toMatchObject({
      exitCode: 0, result: { local: { state: "no_results" }, provider: { state: "no_results" } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps explicit decisions and keyed results on the original record through replacement and restart", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const driveName = "identification";
    const original = inspectSyntheticDvd(access, { driveName, volumeLabel: "Synthetic harbour disc" });
    const id = original.inspection.discRecordId!;
    const show = (record = id) => fixture.run(["disc-identification", "show", record]);
    const write = (action: string, key: string, input: object, record = id) =>
      fixture.run(["disc-identification", action, record, "--key", key, "--json", JSON.stringify(input)]);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, observedLabel: "Synthetic harbour disc", identity: null,
      decisionRevision: 0, subjectRevision: 0, provenance: null,
    } });

    access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
    const replacement = inspectSyntheticDvd(access, {
      driveName, volumeLabel: "Synthetic replacement disc", durationSeconds: 1180,
    });
    const manual = { expectedDecisionRevision: 0, kind: "tv_show", title: "Lantern Harbour", seasonNumber: 0 };
    const saved = await write("save", "synthetic-identify", { ...manual, title: " Lantern Harbour " });
    expect(saved).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, identity: { kind: "tv_show", title: "Lantern Harbour", seasonNumber: 0 },
      decisionRevision: 1, subjectRevision: 1, provenance: { kind: "operator", decidedAt: expect.any(String) },
    } });
    expect(await write("save", "synthetic-stale", manual)).toMatchObject({ exitCode: 2, result: {
      error: { code: "DISC_IDENTIFICATION_REVISION_CHANGED", message: expect.stringMatching(/reopen/i) },
    } });

    const cleared = { expectedDecisionRevision: 1 };
    expect(await write("mark-unidentified", "synthetic-clear", cleared)).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, identity: null, decisionRevision: 2, subjectRevision: 2, provenance: { kind: "operator" },
    } });
    // The public runner opens a new SQLite connection for each replay.
    expect(await write("save", "synthetic-identify", manual)).toEqual(saved);
    expect(await write("save", "synthetic-identify", { ...manual, seasonNumber: 1 })).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
    expect(await write("mark-unidentified", "synthetic-identify", { expectedDecisionRevision: 0 })).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, identity: null, decisionRevision: 2, provenance: { kind: "operator" },
    } });
    expect(await show(replacement.inspection.discRecordId!)).toMatchObject({ exitCode: 0, result: {
      observedLabel: "Synthetic replacement disc", identity: null, decisionRevision: 0, provenance: null,
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("follows Archiving attempts for the original Disc Record across drives", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-02T12:00:00Z"));
    const original = inspectSyntheticDvd(access, { driveName: "identification-archiving" });
    const id = original.inspection.discRecordId!;
    const read = (inspectionId: string) =>
      fixture.run(["disc-identification", "show", id, "--inspection", inspectionId]);
    const request = await fixture.run([
      "submit-archive-request", "--key", "synthetic-identification-archive", "--detected-disc-id", original.disc.id,
    ]);
    expect(request.exitCode).toBe(0);
    const claim = access.archiveJobs.startForInspection(original.inspection.id, "synthetic-identification-worker")!;
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: {
      archive: { state: "archiving", percent: null },
    } });
    access.archiveJobs.updateProgress(claim, {
      phase: "copying", progressPercent: 100, copyExtent: { processedBytes: 4096, requestedBytes: 4096 },
    });
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: {
      archive: { state: "archiving", percent: 99 },
    } });
    access.archiveJobs.fail(claim, "Synthetic copy failure");
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: {
      archive: { state: "failed" },
    } });
    access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
    const moved = inspectSyntheticDvd(access, { driveName: "identification-moved" });
    expect(moved.inspection.discRecordId).toBe(id);
    access.archiveRequests.retry(claim.archiveRequestId);
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: { archive: null } });
    // Creation timestamps can run backwards, but the retry is the current attempt.
    vi.setSystemTime(new Date("2026-01-02T11:59:59Z"));
    const resumed = access.archiveJobs.startForInspection(moved.inspection.id, "synthetic-identification-worker")!;
    access.archiveJobs.updateProgress(resumed, {
      phase: "copying", progressPercent: 50, copyExtent: { processedBytes: 2048, requestedBytes: 4096 },
    });
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: {
      archive: { state: "archiving", percent: 50 },
    } });
    access.archiveJobs.publish(resumed, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-identification.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const replacement = inspectSyntheticDvd(access, { driveName: "identification-archiving", durationSeconds: 1170 });
    expect(await read(original.inspection.id)).toMatchObject({ exitCode: 0, result: {
      archive: { state: "saved" },
    } });
    expect(await read(replacement.inspection.id)).toMatchObject({ exitCode: 2, result: { error: { code: "NOT_FOUND" } } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
