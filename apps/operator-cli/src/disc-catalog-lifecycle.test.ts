import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("shows shared lifecycle actions on an unarchived Movie Disc Record and replays a guarded correction after reopening the database", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id, drive, movie, complete } = seedMovie(access, "Synthetic Orchard");
    const show = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags]);
    expect(await show("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      state: "not_started", actions: { start: true, resume: false, view: false, reviewMappings: false, reopen: false },
      identification: { kind: "movie", title: "Synthetic Orchard" }, savedArchives: [],
      page: { count: 2, items: [{ titleNumber: 1 }, { titleNumber: 2 }] },
    } });
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: {
      drives: expect.arrayContaining([expect.objectContaining({ id: drive.id, insertion: expect.objectContaining({
        cataloging: expect.objectContaining({ discRecordId: id, state: "not_started", actions: expect.objectContaining({ start: true }) }),
      }) })]),
    } });
    complete("save_draft", "synthetic-orchard-draft");
    expect(await show()).toMatchObject({ exitCode: 0, result: { state: "draft", actions: { start: false, resume: true } } });
    const saved = complete("complete", "synthetic-orchard-completed");
    const completed = saved.completed!;
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      state: "completed", actions: { resume: false, view: true, reopen: true }, completedRevisionId: completed.id,
    } });
    const reopen = (key: string, input: unknown) => fixture.run([
      "disc-catalog", "reopen", id, "--key", key, "--json", JSON.stringify(input),
    ]);
    const input = { completedRevisionId: completed.id, expected: saved.expected, reason: "Review the menu" };
    expect(await reopen("synthetic-stale-orchard", { ...input, expected: { ...saved.expected, draftRevision: "earlier-draft" } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION", current: saved.expected } } });
    expect(await reopen("synthetic-stale-orchard", { ...input, completedRevisionId: "earlier-completion" }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION", completedRevisionId: completed.id } } });
    const opened = await reopen("synthetic-orchard-correction", input);
    expect(opened).toMatchObject({ exitCode: 0, result: { schemaVersion: 1, discRecordId: id,
      draft: { previousRevisionId: completed.id }, completed,
    } });
    expect(await reopen("synthetic-orchard-correction", input)).toEqual(opened);
    expect(await reopen("synthetic-orchard-correction", { ...input, reason: "Different reason" }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    expect(await show("--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      state: "draft", actions: { resume: true, view: true, reopen: false }, completedRevisionId: completed.id,
      draftRevision: expect.any(String), page: { items: [
        { draftDispositions: [{ role: "main_feature" }], completedDispositions: [{ mediaItemId: movie.id }] },
        { draftDispositions: [{ action: "dismiss" }], completedDispositions: [{ action: "dismiss", reason: "Menu" }] },
      ] },
    } });
    expect((await fixture.run(["disc-catalog", "history", id, "--revision-id", completed.id]))).toMatchObject({
      exitCode: 0, result: { count: 1, items: [{ ...completed, createdAt: expect.any(String) }] },
    });
    const replacement = inspectSyntheticDvd(access, {
      driveName: "synthetic-orchard", volumeLabel: "Replacement Film Disc",
    });
    const correction = await fixture.run(["disc-identification", "save", id, "--key", "synthetic-orchard-new-film", "--json",
      JSON.stringify({ expectedDecisionRevision: saved.identification.decisionRevision, kind: "movie", title: "Synthetic Island" }),
    ]);
    expect(correction).toMatchObject({ exitCode: 0, result: {
      discRecordId: id, subjectRevision: 3, identity: { kind: "movie", title: "Synthetic Island" },
    } });
    const cataloging = {
      discRecordId: id, state: "needs_mapping_review", mappingReviewReason: "identification_changed",
      identificationRevision: "3", layoutRevision: saved.expected.layoutRevision,
      draftRevision: expect.any(String), completedRevisionId: completed.id,
      actions: { start: false, resume: true, view: true, reviewMappings: true, reopen: false },
    };
    expect(await fixture.run(["disc-identification", "show", id])).toMatchObject({ exitCode: 0, result: {
      archive: null, cataloging,
    } });
    expect(await show("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      ...cataloging, identification: { kind: "movie", title: "Synthetic Island" }, savedArchives: [],
      page: { items: [
        { titleNumber: 1, durationSeconds: 2500, completedDispositions: [{ mediaItemId: movie.id }],
          reviewRequiredDispositions: [{ mediaItemId: movie.id, mappingId: expect.any(String) }] },
        { titleNumber: 2 },
      ] },
    } });
    expect(await fixture.run(["disc-identification", "show", replacement.inspection.discRecordId!]))
      .toMatchObject({ exitCode: 0, result: { identity: null, decisionRevision: 0 } });
    const expectedAfterCorrection = access.discCatalog.read(id).expected;
    const menu = saved.layout!.titles[1]!;
    expect(await fixture.run(["disc-catalog", "save-movie", id, "--key", "synthetic-review-menu", "--json", JSON.stringify({
      kind: "movie", intent: "save_draft", expected: expectedAfterCorrection, subject: { create: { title: "Synthetic Island" } },
      edits: [{ action: "dismiss", layoutTitleId: menu.layoutTitleId, reason: "Reviewed menu" }],
    })])).toMatchObject({ exitCode: 0, result: {
      draft: { reviewRequiredDispositions: [{ action: "map", mediaItemId: movie.id }] }, completed,
    } });
    expect(await fixture.run(["disc-identification", "show", id])).toMatchObject({ exitCode: 0, result: {
      cataloging: { ...cataloging, identificationRevision: "4" },
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("pages completed revisions and filtered catalogs with cursors bound to their membership, order and target", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const first = seedMovie(access, "Synthetic List Orchard");
    const other = seedMovie(access, "Synthetic List Harbour");
    vi.useFakeTimers({ toFake: ["Date"] });
    const firstCompletion = new Date();
    const original = first.complete("complete", "synthetic-list-first");
    vi.setSystemTime(new Date(firstCompletion.getTime() + 1));
    const otherCompleted = other.complete("complete", "synthetic-list-other");
    vi.useRealTimers();
    const originalRevision = original.completed!;
    const list = (...options: string[]) => fixture.run(["disc-catalog", "list", "--state", "completed", ...options]);
    const listOptions = ["--query", "  SYNTHETIC LIST  ", "--limit", "1"];
    const firstPage = await list(...listOptions);
    expect(firstPage).toMatchObject({ exitCode: 0, result: {
      count: 2, items: [{ discRecordId: other.id }], previousCursor: null, nextCursor: expect.any(String),
    } });
    const { nextCursor: listCursor } = firstPage.result as { nextCursor: string };
    expect(await list(...listOptions, "--cursor", listCursor)).toMatchObject({ exitCode: 0, result: {
      count: 2, items: [{ discRecordId: first.id }], previousCursor: expect.any(String), nextCursor: null,
    } });
    const staleCursor = { exitCode: 2, result: { error: { code: "STALE_CURSOR" } } };
    expect(await list("--query", "Orchard", "--cursor", listCursor)).toMatchObject(staleCursor);
    const correction = access.discCatalog.reopen({ discRecordId: first.id, completedRevisionId: originalRevision.id,
      mutationKey: "synthetic-list-correct", expected: original.expected });
    expect(await list(...listOptions, "--cursor", listCursor)).toMatchObject(staleCursor);
    expect(await fixture.run(["disc-catalog", "list", "--state", "draft"])).toMatchObject({ exitCode: 0, result: {
      count: 1, items: [{ discRecordId: first.id }],
    } });
    const edits = [{ action: "dismiss", layoutTitleId: original.layout!.titles[1]!.layoutTitleId, reason: "Revised menu note" }] as const;
    const changes = { discRecordId: first.id, expected: correction.expected, kind: "movie", intent: "complete", edits } as const;
    const { previewToken } = access.discCatalog.previewCompletion(changes);
    const latest = access.discCatalog.save({ ...changes, previewToken, acknowledge: true,
      mutationKey: "synthetic-list-correction" }).completed!;
    const history = (id: string, ...options: string[]) => fixture.run(["disc-catalog", "history", id, "--limit", "1", ...options]);
    const latestPage = await history(first.id);
    expect(latestPage).toMatchObject({ exitCode: 0, result: {
      count: 2, items: [{ id: latest.id, dispositions: latest.dispositions }], nextCursor: expect.any(String),
    } });
    const { nextCursor } = latestPage.result as { nextCursor: string };
    const earlierPage = await history(first.id, "--cursor", nextCursor);
    expect(earlierPage).toMatchObject({ exitCode: 0, result: {
      count: 2, items: [{ id: originalRevision.id, dispositions: originalRevision.dispositions }],
      previousCursor: expect.any(String), nextCursor: null,
    } });
    expect(await history(first.id, "--cursor", (earlierPage.result as { previousCursor: string }).previousCursor)).toEqual(latestPage);
    expect(await history(other.id, "--cursor", nextCursor)).toMatchObject(staleCursor);
    expect(await history(first.id, "--cursor", listCursor)).toMatchObject(staleCursor);
    expect(await history(first.id, "--revision-id", latest.id, "--cursor", nextCursor)).toMatchObject(staleCursor);
    expect(await history(first.id, "--revision-id", correction.draft!.id)).toMatchObject({
      exitCode: 2, result: { error: { code: "NOT_FOUND" } },
    });
    expect(await fixture.run(["disc-catalog", "history", first.id, "--limit", "101"])).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    access.discIdentification.save({ discRecordId: other.id, mutationKey: "synthetic-list-change-identification", expectedDecisionRevision: otherCompleted.identification.decisionRevision,
      identity: { kind: "movie", title: "Synthetic List Different Film", seasonNumber: null } });
    expect(await fixture.run(["disc-catalog", "show", other.id, "--collection", "dispositions"])).toMatchObject({
      exitCode: 0, result: { state: "needs_mapping_review", actions: { reviewMappings: true, view: true, reopen: true },
        page: { items: expect.arrayContaining([expect.objectContaining({ reviewRequiredDispositions: expect.arrayContaining([
          expect.objectContaining({ action: "map" }),
        ]) })]) },
      },
    });
    expect(await fixture.run(["disc-catalog", "list", "--state", "needs_mapping_review"])).toMatchObject({
      exitCode: 0, result: { count: 1, items: [{ discRecordId: other.id }] },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("finds a carried legacy mapping by its original Disc Selection and preserves the migration evidence", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id, disc, inspection, movie } = seedMovie(access, "Synthetic Migrated Orchard");
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: "synthetic-migration-source" });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-migration-worker")!;
    const { originalDiscArchiveId } = access.archiveJobs.publish(claim, {
      archivePath: "/synthetic/originals/migrated-orchard.iso", sizeBytes: 4096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-clean-source"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    });
    const bonus = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic orchard tour", parentId: movie.id });
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: originalDiscArchiveId!,
      mediaItemId: bonus.id, sourceIdentity: { kind: "dvd_title", titleNumber: 2 } });
    const unit = access.legacyCatalogMigration.plan()[0]!;
    const legacy = unit.selections.find(({ selectionId }) => selectionId === selection.id);
    expect(legacy).toMatchObject({ status: "linked", selectionId: selection.id, archiveId: originalDiscArchiveId });
    access.legacyCatalogMigration.apply(unit);
    const draft = access.discCatalog.read(id);
    const saved = access.discCatalog.save({ discRecordId: id, mutationKey: "synthetic-complete-migration", kind: "movie",
      intent: "complete", expected: draft.expected, subject: { mediaItemId: movie.id }, edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: draft.layout!.titles[0]!.layoutTitleId },
          target: { identifiedMovie: true } },
      ] });
    const history = () => fixture.run(["disc-catalog", "history", id, "--legacy-selection-id", selection.id]);
    const original = await history();
    expect(original).toMatchObject({ exitCode: 0, result: { count: 1, items: [{ id: saved.completed!.id,
      migrationProvenance: [legacy], dispositions: expect.arrayContaining([expect.objectContaining({ mediaItemId: bonus.id })]),
    }] } });
    access.catalog.deleteDiscSelection(selection.id);
    expect(await history()).toEqual(original);
    expect(await fixture.run(["disc-catalog", "history", id, "--legacy-selection-id", "other-selection"])).toMatchObject({
      exitCode: 0, result: { count: 0, items: [] },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});
