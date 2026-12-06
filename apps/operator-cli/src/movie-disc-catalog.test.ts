import { runDiscIdentificationLookup } from "@rip-dvd/application";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import type { DataAccess, DiscCatalogExpected, PreviewDiscCatalogInput } from "@rip-dvd/data-access";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

function identifiedDisc(access: DataAccess, label: string, durations: readonly number[]) {
  const disc = inspectSyntheticDvd(access, {
    driveName: label.toLowerCase().replaceAll(" ", "-"), volumeLabel: label,
    titleDurationsSeconds: durations, titleChapters: durations.map((duration) => duration <= 3 ? 1 : 5),
  });
  const id = disc.inspection.discRecordId!;
  access.discIdentification.save({ discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
    identity: { kind: "movie", title: "Synthetic Winter Crossing", seasonNumber: null } });
  return { ...disc, id };
}

it("completes a clear Movie proposal with visible dismissals and replays the write after removal", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id, drive, disc, inspection } = identifiedDisc(access, "SYNTHETIC_WINTER_CROSSING", [5400, 2]);
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: "synthetic-auto-archive" });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const result = await fixture.run(["disc-catalog", "suggest", id]);
    expect(result).toMatchObject({ exitCode: 0, result: {
      kind: "movie", schemaVersion: 1, status: "proposed",
      titles: [{ action: "map", titleNumber: 1 }, { action: "dismiss", titleNumber: 2 }],
      acceptance: { kind: "movie", intent: "complete", proposalRef: expect.any(String), edits: [] },
    } });
    const { acceptance } = result.result as { acceptance: PreviewDiscCatalogInput };
    const write = ["disc-catalog", "save-movie", id, "--key", "synthetic-auto-movie", "--json", JSON.stringify(acceptance)];
    const completed = await fixture.run(write);
    expect(completed).toMatchObject({ exitCode: 0, result: {
      schemaVersion: 1, discRecordId: id, unresolvedLayoutTitleIds: [], draft: null,
      state: "completed", actions: { resume: false, view: true, reopen: true },
      completed: { dispositions: [
        { action: "map", role: "main_feature", source: { kind: "whole_title" }, evidence: { kind: "proposal", proposalRef: acceptance.proposalRef } },
        { action: "dismiss", evidence: { kind: "proposal", proposalRef: acceptance.proposalRef }, reason: expect.any(String) },
      ] },
    } });
    const archived = access.archiveJobs.publish(claim, {
      archivePath: "/synthetic/originals/feature.iso", sizeBytes: 4096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-feature-source"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await fixture.run(["disc-catalog", "show", id])).toMatchObject({ exitCode: 0, result: {
      state: "completed", savedArchives: [{ id: archived.originalDiscArchiveId }],
    } });
    expect(await fixture.run(write)).toEqual(completed);
    const { expected } = completed.result as { expected: DiscCatalogExpected };
    expect(await fixture.run(["disc-catalog", "save-movie", id, "--key", "synthetic-no-correction", "--json",
      JSON.stringify({ kind: "movie", intent: "save_draft", expected, edits: [] }),
    ])).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("saves an extras-only draft during Archiving and completes after publication and removal", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id, drive, disc, inspection } = identifiedDisc(access, "SYNTHETIC_WINTER_CROSSING_BONUS_DISC", [5100, 40]);
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Winter Crossing" });
    const existingExtra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic Interview", parentId: movie.id });
    const suggestion = await fixture.run(["disc-catalog", "suggest", id]);
    expect(suggestion).toMatchObject({ exitCode: 0, result: {
      status: "needs_review", acceptance: null, titles: [{ action: "review" }, { action: "review" }],
      extras: [{ id: existingExtra.id }], questions: [{ code: "EXTRAS_DISC_LABEL" }],
    } });
    const initial = access.discCatalog.read(id);
    const [first, second] = initial.layout!.titles;
    const source = { kind: "chapter_range", layoutTitleId: first!.layoutTitleId, chapterStart: 2, chapterEnd: 4 } as const;
    const reuse = { action: "map", role: "bonus_feature", source, target: { mediaItemId: existingExtra.id }, label: "Interview excerpt" } as const;
    const overlap = { action: "map", role: "trailer", source: { ...source, chapterStart: 4, chapterEnd: 5 },
      target: { createExtra: { title: "Synthetic Preview" } } } as const;
    const write = (action: "save-movie" | "reopen" | "preview", writeInput: object, key?: string) => fixture.run([
      "disc-catalog", action, id, ...(key ? ["--key", key] : []), "--json", JSON.stringify(writeInput),
    ]);
    const changes = { kind: "movie", intent: "save_draft", expected: initial.expected, edits: [reuse, overlap] };
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: "synthetic-manual-archive" });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    expect(await write("save-movie", changes, "synthetic-manual-draft")).toMatchObject({ exitCode: 2, result: {
      error: { code: "CATALOG_SOURCE_OVERLAP", layoutTitleId: first!.layoutTitleId },
    } });
    expect(await write("save-movie", { ...changes, edits: [{ ...reuse, source: { ...source, chapterEnd: 6 } }] }, "synthetic-bad-range"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "CATALOG_SOURCE_INVALID", chapterCount: 5 } } });
    const reviewed = {
      ...changes, reviewedMovieOverlaps: [{ source, target: reuse.target },
        { source: overlap.source, target: { ...overlap.target, role: overlap.role } }],
    };
    const draft = await write("save-movie", reviewed, "synthetic-manual-draft");
    expect(draft).toMatchObject({ exitCode: 0, result: {
      archiveIds: [], unresolvedLayoutTitleIds: [second!.layoutTitleId],
      state: "draft", actions: { resume: true, view: false },
      draft: { subjectId: movie.id, dispositions: [
        { role: "bonus_feature", source, label: "Interview excerpt", mediaItemId: existingExtra.id },
        { role: "trailer", source: overlap.source, mediaItemId: expect.any(String) },
      ] },
    } });
    expect(await write("save-movie", { ...reviewed, reviewedMovieOverlaps: [] }, "synthetic-manual-draft"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    const { expected } = draft.result as { expected: DiscCatalogExpected };
    const completion = { kind: "movie", intent: "complete", expected, edits: [] };
    expect(await write("save-movie", { ...completion, expected: initial.expected }, "synthetic-stale-movie"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION", current: expected } } });
    expect(await write("save-movie", completion, "synthetic-incomplete-movie"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "CATALOGING_INCOMPLETE", layoutTitleIds: [second!.layoutTitleId] } } });

    const archive = access.archiveJobs.publish(claim, {
      archivePath: "/synthetic/originals/extras.iso", sizeBytes: 4096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-extras-source"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await fixture.run(["disc-catalog", "show", id, "--collection", "dispositions"])).toMatchObject({ exitCode: 0, result: {
      state: "draft", actions: { resume: true }, draftRevision: expected.draftRevision, savedArchives: [{ id: archive.originalDiscArchiveId }],
    } });
    const completed = await write("save-movie", { ...completion, edits: [{
      action: "dismiss", layoutTitleId: second!.layoutTitleId, reason: "Navigation title",
    }] }, "synthetic-extras-complete");
    expect(completed).toMatchObject({ exitCode: 0, result: {
      completed: { dispositions: [{ role: "bonus_feature" }, { role: "trailer" }, { action: "dismiss" }] },
    } });
    const original = completed.result as { completed: { id: string }; expected: DiscCatalogExpected };
    const reopened = await write("reopen", { completedRevisionId: original.completed.id, expected: original.expected }, "synthetic-extras-correction");
    expect(reopened).toMatchObject({ exitCode: 0, result: { completed: original.completed, draft: { previousRevisionId: original.completed.id } } });
    const undo = await write("save-movie", {
      kind: "movie", intent: "save_draft", expected: (reopened.result as { expected: DiscCatalogExpected }).expected,
      edits: [{ action: "remove_disposition", layoutTitleId: second!.layoutTitleId }],
    }, "synthetic-undo-dismissal");
    expect(undo).toMatchObject({ exitCode: 0, result: {
      completed: original.completed, unresolvedLayoutTitleIds: [second!.layoutTitleId], draft: { dispositions: [{ action: "map" }, { action: "map" }] },
    } });
    const incomplete = { kind: "movie", intent: "complete",
      expected: (undo.result as { expected: DiscCatalogExpected }).expected, edits: [] };
    expect(await write("preview", incomplete)).toMatchObject({ exitCode: 2, result: {
      error: { code: "CATALOGING_INCOMPLETE", layoutTitleIds: [second!.layoutTitleId] },
    } });
    const correction = {
      ...incomplete,
      edits: [{ action: "dismiss", layoutTitleId: second!.layoutTitleId, reason: "Verified navigation title" }],
    };
    expect(await write("save-movie", correction, "synthetic-ack-correction"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    const preview = await write("preview", correction);
    expect(preview).toMatchObject({ exitCode: 0, result: {
      completedRevisionId: original.completed.id, archiveIds: [archive.originalDiscArchiveId], previewToken: expect.any(String),
      affectedBindings: [{ archiveId: archive.originalDiscArchiveId, after: [
        { role: "bonus_feature", source, mediaTitle: "Synthetic Interview", inspectedTitleNumber: 1 },
        { role: "trailer", source: overlap.source, mediaTitle: "Synthetic Preview", inspectedTitleNumber: 1 },
      ] }],
      titles: [
        { action: "map", source, suggestedOutputName: "Synthetic Winter Crossing/extras/Synthetic Interview.mkv" },
        { action: "map", source: overlap.source, suggestedOutputName: "Synthetic Winter Crossing/extras/Synthetic Preview.mkv" },
        { action: "dismiss", reason: "Verified navigation title" },
      ],
    } });
    expect(await write("save-movie", { ...correction, acknowledge: true, previewToken: (preview.result as { previewToken: string }).previewToken },
      "synthetic-ack-correction")).toMatchObject({ exitCode: 0, result: {
      completed: { dispositions: [{ role: "bonus_feature" }, { role: "trailer" }, { action: "dismiss", reason: "Verified navigation title" }] },
    } });
    expect(await fixture.run(["disc-catalog", "history", id, "--revision-id", original.completed.id]))
      .toMatchObject({ exitCode: 0, result: { items: [original.completed] } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps two plausible features and unidentified short content open for review", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id } = identifiedDisc(access, "SYNTHETIC_WINTER_CROSSING_DOUBLE", [5470, 6540, 60]);
    expect(await fixture.run(["disc-catalog", "suggest", id])).toMatchObject({ exitCode: 0, result: {
      kind: "movie", status: "needs_review", proposalRef: null, acceptance: null,
      questions: [{ code: "AMBIGUOUS_FEATURES" }],
      titles: [{ action: "review", evidence: ["FEATURE_LENGTH_TITLE"] },
        { action: "review", evidence: ["FEATURE_LENGTH_TITLE"] }, { action: "review", evidence: [] }],
    } });
    expect(await fixture.run(["disc-catalog", "suggest", id, "--season-number", "1"])).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects a Movie proposal when the local title match changes without an identification edit", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id } = identifiedDisc(access, "SYNTHETIC_WINTER_CROSSING_SUBJECT", [5000, 2]);
    const original = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Winter Crossing" });
    const suggest = () => fixture.run(["disc-catalog", "suggest", id]);
    const result = await suggest();
    const { acceptance } = result.result as { acceptance: PreviewDiscCatalogInput };
    expect(acceptance.subject).toEqual({ mediaItemId: original.id });
    access.catalog.updateMediaItem(original.id, { title: "Synthetic Winter Passage" });
    const replacement = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Winter Crossing" });
    const save = (input: PreviewDiscCatalogInput) => fixture.run([
      "disc-catalog", "save-movie", id, "--key", "synthetic-subject-drift", "--json", JSON.stringify(input),
    ]);
    expect(await save(acceptance)).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    expect(await fixture.run(["disc-catalog", "show", id])).toMatchObject({ exitCode: 0, result: { state: "not_started" } });
    const refreshed = (await suggest()).result as { acceptance: PreviewDiscCatalogInput };
    expect(await save(refreshed.acceptance)).toMatchObject({ exitCode: 0, result: { completed: { subjectId: replacement.id } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("binds the inferred Movie to a correction preview when identification changed", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id } = identifiedDisc(access, "SYNTHETIC_WINTER_CROSSING_CORRECTION", [5000, 2]);
    const run = (action: string, input: object, key?: string) => fixture.run([
      "disc-catalog", action, id, ...(key ? ["--key", key] : []), "--json", JSON.stringify(input),
    ]);
    const proposal = await fixture.run(["disc-catalog", "suggest", id]);
    const saved = await run("save-movie", (proposal.result as { acceptance: object }).acceptance, "synthetic-original-movie");
    expect(saved.exitCode).toBe(0);
    const state = access.discCatalog.read(id);
    const correctedTitle = "Synthetic Winter Passage";
    const originalMatch = access.catalog.createMediaItem({ kind: "movie", title: correctedTitle });
    access.discIdentification.save({ discRecordId: id, mutationKey: "synthetic-identify-other-movie",
      expectedDecisionRevision: state.identification.decisionRevision, identity: { kind: "movie", title: correctedTitle, seasonNumber: null } });
    const reopened = await run("reopen", {
      completedRevisionId: state.completed!.id, expected: access.discCatalog.read(id).expected,
    }, "synthetic-open-other-movie");
    expect(reopened.exitCode).toBe(0);

    const [feature, menu] = state.layout!.titles;
    const input = {
      kind: "movie", intent: "complete", expected: (reopened.result as { expected: DiscCatalogExpected }).expected,
      edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "dismiss", layoutTitleId: menu!.layoutTitleId, reason: "Verified silent clip" },
      ],
    };
    const preview = await run("preview", input);
    expect(preview).toMatchObject({ exitCode: 0, result: { catalogChanges: { subject: { mediaItemId: originalMatch.id } } } });
    access.catalog.updateMediaItem(originalMatch.id, { title: "Synthetic Winter Reprise" });
    access.catalog.createMediaItem({ kind: "movie", title: correctedTitle });
    expect(await run("save-movie", { ...input, previewToken: (preview.result as { previewToken: string }).previewToken, acknowledge: true },
      "synthetic-stale-preview-movie")).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    expect(await fixture.run(["disc-catalog", "show", id])).toMatchObject({
      exitCode: 0, result: { completedRevisionId: state.completed!.id },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("proposes the runtime-matched feature and preserves the identified release year", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const title = "Synthetic Alpine Passage";
    const { inspection } = inspectSyntheticDvd(access, {
      driveName: "synthetic-automatic-movie", volumeLabel: "SYNTHETIC_ALPINE_PASSAGE",
      titleDurationsSeconds: [4080, 2], titleChapters: [5, 1],
    });
    const id = inspection.discRecordId!;
    vi.setSystemTime(Date.now() + 5_001);
    expect(await runDiscIdentificationLookup(access, {
      searchIdentification: async () => [{ id: 345, kind: "movie", title, year: 2004 }],
      getIdentificationDetails: async () => ({ aliases: [], runtimeMinutes: 68, seasonNumbers: null }),
    })).toBe(true);
    const suggested = await fixture.run(["disc-catalog", "suggest", id]);
    expect(suggested).toMatchObject({ exitCode: 0, result: {
      status: "proposed", acceptance: { subject: { create: { title, year: 2004 } } },
      titles: [{ action: "map", evidence: ["IDENTIFIED_MOVIE_RUNTIME"] }, { action: "dismiss" }],
    } });
    const { acceptance } = suggested.result as { acceptance: PreviewDiscCatalogInput };
    const saved = await fixture.run(["disc-catalog", "save-movie", id, "--key", "synthetic-year", "--json", JSON.stringify(acceptance)]);
    expect(saved).toMatchObject({ exitCode: 0, result: { completed: { subjectId: expect.any(String) } } });
    const { completed } = saved.result as { completed: { subjectId: string } };
    expect(await fixture.run(["media-item", "show", completed.subjectId])).toMatchObject({
      exitCode: 0, result: { mediaItem: { title, year: 2004 } },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("requires manual review when the only feature-length title contradicts the identified runtime", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const title = "Synthetic Coastal Crossing";
    const { inspection } = inspectSyntheticDvd(access, {
      driveName: "synthetic-runtime-mismatch", volumeLabel: "SYNTHETIC_COASTAL_CROSSING",
      titleDurationsSeconds: [7200, 2], titleChapters: [5, 1],
    });
    const id = inspection.discRecordId!;
    vi.setSystemTime(Date.now() + 5_001);
    expect(await runDiscIdentificationLookup(access, {
      searchIdentification: async () => [{ id: 346, kind: "movie", title, year: 2004 }],
      getIdentificationDetails: async () => ({ aliases: [], runtimeMinutes: 75, seasonNumbers: null }),
    })).toBe(true);
    expect(await fixture.run(["disc-catalog", "suggest", id])).toMatchObject({ exitCode: 0, result: {
      kind: "movie", status: "needs_review", acceptance: null,
      questions: [{ code: "FEATURE_RUNTIME_MISMATCH" }],
      titles: [{ action: "review", evidence: ["FEATURE_LENGTH_TITLE"] }, { action: "dismiss" }],
    } });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
