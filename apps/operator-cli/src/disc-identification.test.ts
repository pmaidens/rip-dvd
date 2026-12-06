import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

const syntheticPoster = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC", "base64",
);

it("resolves signed search previews through a shared persistent cache under affirmative permission", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-read-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "");
  const fetcher = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w500", "w92", "original", "w154"],
    } });
    if (url.pathname === "/3/movie/17") return Response.json({ poster_path: "/synthetic.png", images: {
      posters: [{ file_path: "/synthetic-other.png", iso_639_1: "es" }, { file_path: "/synthetic.png", iso_639_1: "en" }],
    } });
    if (url.href === "https://image.tmdb.org/t/p/w154/synthetic.png") {
      return new Response(new Uint8Array(syntheticPoster), { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected provider URL");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const first = inspectSyntheticDvd(access, { driveName: "preview-first", volumeLabel: "TERN SIGNAL" });
    const second = inspectSyntheticDvd(access, { driveName: "preview-second", volumeLabel: "PAPER OBSERVATORY" });
    const lookup = { search: async () => [{ id: 17, kind: "movie" as const, title: "Tern Signal", year: 2020 }],
      getTvDetails: vi.fn(), getTvSeason: vi.fn() };
    async function search(id: string, query: string) {
      return (await fixture.run(["disc-identification", "search", id, "--query", query], lookup)).result as {
        queryId: string;
        local: { candidates: { previewHandle: string }[] };
        provider: { candidates: { previewHandle: string }[] };
      };
    }
    const firstId = first.inspection.discRecordId!;
    const secondId = second.inspection.discRecordId!;
    access.catalog.createMediaItem({ kind: "movie", title: "Tern Signal", tmdbIdentity: { mediaType: "movie", tmdbId: 17 } });
    const result = await search(firstId, "Tern Signal");
    const other = await search(secondId, "Tern");
    expect(result.local.candidates[0]?.previewHandle).toBe(result.provider.candidates[0]?.previewHandle);
    const preview = (id: string, searchResult = result, queryId = searchResult.queryId) => fixture.run([
      "disc-identification", "preview", id, "--query-id", queryId,
      "--handle", searchResult.provider.candidates[0]!.previewHandle,
    ]);
    expect(await preview(firstId)).toMatchObject({ exitCode: 0, result: { state: "permission_unavailable" } });
    expect(fetcher).not.toHaveBeenCalled();

    vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
    expect(await preview(secondId)).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    expect(await preview(firstId, result, other.queryId)).toMatchObject({ exitCode: 2 });
    const downloaded = await preview(firstId);
    expect(downloaded).toMatchObject({ exitCode: 0, result: {
      state: "available", discRecordId: firstId, queryId: result.queryId,
      provenance: { provider: "tmdb", subject: { mediaType: "movie", tmdbId: 17 }, kind: "poster", rendition: "w154", language: "en" },
      media: { versionId: expect.stringMatching(/^[0-9a-f]{64}$/), contentType: "image/png", width: 1, height: 1 },
    } });
    const { media } = downloaded.result as { media: { versionId: string; url: string } };
    expect(media.url).toBe(`/api/artwork/media/${media.versionId}`);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await preview(secondId, other)).toMatchObject({ exitCode: 0, result: { state: "available", media } });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(downloaded.stdout).not.toMatch(/synthetic-read-token|synthetic\.png|image\.tmdb\.org|catalog\.sqlite/u);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    access.close();
    fixture.dispose();
  }
});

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
      cataloging: { discRecordId: id, identificationRevision: "0", actions: { start: false } },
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
    const cataloging = {
      discRecordId: id, identificationRevision: "1", layoutRevision: expect.any(String),
      draftRevision: null, completedRevisionId: null, state: "not_started",
      actions: { start: true, resume: false, view: false, reviewMappings: false },
    };
    expect(await show()).toMatchObject({ exitCode: 0, result: { archive: null, cataloging } });
    expect(await fixture.run(["disc-catalog", "show", id, "--collection", "titles"])).toMatchObject({
      exitCode: 0, result: {
        ...cataloging, identification: { kind: "tv_show", title: "Lantern Harbour", seasonNumber: 0 },
        savedArchives: [], season: { number: 0 }, page: { items: [{ titleNumber: 1, durationSeconds: 2700 }] },
      },
    });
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
