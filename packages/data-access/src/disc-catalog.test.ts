import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "./disc-settling-fixture.js";
import { createDvdMetadataFingerprint } from "./dvd-metadata-fingerprint.js";
import { DVD_TITLE_MAP_SCHEMA_VERSION } from "./dvd-scan.js";
import { createCleanReadArchiveIntegrityEvidence, createDataAccess, type DataAccess, type DiscCatalogChanges, type DiscRecordId, type MediaItemId, type OriginalDiscArchiveId } from "./index.js";

function inspectDvd(access: DataAccess, label: string, numbers: number[], insertion = label) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-${insertion.replaceAll(" ", "-")}`, isEnabled: true, isPresent: true,
  });
  const sizeBytes = 4096;
  const titles = numbers.map((number) => ({
    number, durationSeconds: 1500, chapters: 4, audioStreams: [], subtitles: [],
  }));
  const fingerprint = createDvdMetadataFingerprint({ sizeBytes, volumeLabel: label, titles });
  const settled = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id, mediaGeneration: insertion, mediaCapacityBytes: sizeBytes,
  });
  try {
    access.discInspections.record(settled.claim, {
      type: "metadata", volumeLabel: label, titleCount: numbers.length, chapterCount: numbers.length * 4,
      audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: sizeBytes,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: label,
      scanData: { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId: fingerprint, titles },
      sizeBytes,
    });
    const inspection = access.discInspections.record(settled.claim, {
      type: "complete", detectedDiscId: disc.id, publishScanned: true,
    });
    return { disc, inspection };
  } finally {
    settled.restoreSystemTime();
  }
}

function inspect(access: DataAccess, label: string, numbers: number[]) {
  return inspectDvd(access, label, numbers).inspection.discRecordId!;
}

it("completes an unarchived disc atomically and preserves an unmapped roster entry", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const id = inspect(access, "Synthetic television disc", [1, 2]);
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify", expectedDecisionRevision: 0,
      identity: { kind: "tv_show", title: "Lantern Harbour", seasonNumber: 1 },
    });
    const before = access.discCatalog.read(id);
    const input = {
      discRecordId: id, mutationKey: "catalog", kind: "tv_show", intent: "complete",
      expected: before.expected, subject: { create: { title: "Lantern Harbour" } },
      season: { seasonNumber: 1, create: true },
      rosterChanges: { manual: [
        { clientRef: "arrival", episodeNumber: 1, title: "Arrival" },
        { clientRef: "departure", episodeNumber: 2, acceptNumberedPlaceholder: true },
      ] },
      edits: [
        {
          action: "map", role: "episode",
          source: { kind: "whole_title", layoutTitleId: before.layout!.titles[0]!.layoutTitleId },
          target: { clientRef: "arrival" },
        },
        { action: "dismiss", layoutTitleId: before.layout!.titles[1]!.layoutTitleId, reason: "Menu" },
      ],
    } as const;
    expect(() => access.discCatalog.save({ ...input, edits: input.edits.slice(0, 1) }))
      .toThrow(expect.objectContaining({ code: "CATALOGING_INCOMPLETE" }));
    expect(access.discCatalog.read(id)).toEqual(before);

    const saved = access.discCatalog.save(input);
    expect(saved).toMatchObject({
      draft: null, completed: { kind: "tv_show", dispositions: [
        { action: "map", role: "episode" }, { action: "dismiss", reason: "Menu" },
      ] },
      unresolvedLayoutTitleIds: [],
    });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes).toMatchObject([
      { episodeNumber: 1, title: "Arrival", missingName: false },
      { episodeNumber: 2, title: "Episode 2", missingName: true },
    ]);
    expect(access.discCatalog.save(input)).toEqual(saved);
  } finally {
    access.close();
  }
});

function identifyShow(
  access: DataAccess, discRecordId: DiscRecordId, show: { id: MediaItemId; title: string },
) {
  const subject = { source: "catalog", kind: "tv_show", id: show.id } as const;
  const reviewed = { discRecordId, expectedDecisionRevision: 0, queryId: "local-show", subject, title: show.title };
  access.discIdentification.save({
    discRecordId, mutationKey: `identify-${discRecordId}`, expectedDecisionRevision: 0,
    identity: { kind: "tv_show", title: show.title, seasonNumber: 1, subject },
    candidateReview: { queryId: reviewed.queryId, token: access.discIdentification.signCandidate(reviewed) },
  });
}

it("checks alternate Episode sources across connections and keeps successive Season passes on the same draft", () => {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-disc-catalog-"));
  const databasePath = join(directory, "catalog.sqlite");
  const first = createDataAccess({ databasePath });
  const later = createDataAccess({ databasePath });
  try {
    const show = first.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = first.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const episode = first.catalog.createMediaItem({ kind: "episode", title: "Arrival", parentId: season.id, episodeNumber: 1 });
    const discOne = inspect(first, "Synthetic disc one", [1]);
    const discTwo = inspect(later, "Synthetic disc two", [1, 2]);
    identifyShow(first, discOne, show);
    identifyShow(later, discTwo, show);

    function inputFor(access: DataAccess, id: DiscRecordId) {
      const current = access.readConsistentSnapshot((snapshot) => snapshot.discCatalog.read(id));
      return {
        kind: "tv_show", discRecordId: id, mutationKey: `save-${id}`, expected: current.expected,
        season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
        edits: [{
          action: "map", role: "episode", target: { episodeId: episode.id },
          source: { kind: "whole_title", layoutTitleId: current.layout!.titles[0]!.layoutTitleId },
        }],
      } as const;
    }
    const recorded = later.discCatalog.save({ ...inputFor(later, discTwo), intent: "save_draft" });
    const firstInput = { ...inputFor(first, discOne), intent: "complete" } as const;
    const finishedFirst = first.discCatalog.save(firstInput);
    const latest = later.discCatalog.read(discTwo);
    const finishSecond = {
      kind: "tv_show", discRecordId: discTwo, mutationKey: "finish-season-two", expected: latest.expected, intent: "complete",
      season: { seasonNumber: 2, create: true },
      rosterChanges: { manual: [{ clientRef: "second-season", episodeNumber: 1, title: "Return" }] },
      edits: [{
        action: "map", role: "episode", target: { clientRef: "second-season" },
        source: { kind: "whole_title", layoutTitleId: latest.layout!.titles[1]!.layoutTitleId },
      }],
    } as const;
    expect(() => later.discCatalog.save(finishSecond))
      .toThrow(expect.objectContaining({ code: "CATALOG_SOURCE_OVERLAP" }));
    expect(later.discCatalog.read(discTwo).draft?.id).toBe(recorded.draft?.id);
    const overlap = first.discCatalog.readEpisodeCoverage([episode.id]);
    expect(overlap).toMatchObject([{ discRecordId: discOne, completedRevisionId: finishedFirst.completed?.id }]);
    const finished = later.discCatalog.save({ ...finishSecond, reviewedOtherSources: overlap });
    expect(finished.completed?.dispositions).toMatchObject([
      { action: "map", mediaItemId: episode.id }, { action: "map", seasonId: finished.seasonId },
    ]);
    expect(first.discCatalog.readEpisodeCoverage([episode.id])).toHaveLength(2);
    expect(() => first.discCatalog.save({ ...finishSecond, mutationKey: "stale-second-edit", reviewedOtherSources: overlap }))
      .toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const reopened = createDataAccess({ databasePath });
    try {
      expect(reopened.discCatalog.save(firstInput)).toEqual(finishedFirst);
    } finally {
      reopened.close();
    }
  } finally {
    later.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("accepts an exact proposal with a TMDB roster and retains local Episode names across refresh", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour",
      tmdbIdentity: { mediaType: "tv_show", tmdbId: 421 },
    });
    const id = inspect(access, "Synthetic TV proposal disc", [1]);
    identifyShow(access, id, show);
    const before = access.discCatalog.read(id);
    const snapshot = {
      tvShowTmdbId: 421, seasonNumber: 1, locale: "en-CA",
      fetchedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      entries: [{ entryId: "arrival", tmdbEpisodeId: 1031, episodeNumber: 1, title: "Arrival", order: 1 }],
    };
    const snapshotRef = access.discCatalog.recordTmdbRosterSnapshot(snapshot);
    const proposal: DiscCatalogChanges = {
      discRecordId: id, kind: "tv_show", intent: "complete", expected: before.expected,
      season: { seasonNumber: 1, create: true },
      rosterChanges: { snapshot: { snapshotRef, acceptedEntryIds: ["arrival"] } },
      edits: [{
        action: "map", role: "episode", target: { clientRef: "arrival" },
        source: { kind: "whole_title", layoutTitleId: before.layout!.titles[0]!.layoutTitleId },
      }],
    };
    const proposalRef = access.discCatalog.recordProposal(proposal);
    const outcome = access.discCatalog.save({ ...proposal, edits: [], mutationKey: "accept-roster", proposalRef });
    expect(outcome.completed?.dispositions).toMatchObject([{ evidence: { kind: "proposal", proposalRef } }]);

    const first = access.discCatalog.readRoster(outcome.seasonId!).episodes[0]!;
    access.catalog.updateMediaItem(first.id, { title: "First Landing", episodeNumber: 7 });
    const refreshedRef = access.discCatalog.recordTmdbRosterSnapshot({
      ...snapshot, entries: [{ ...snapshot.entries[0]!, episodeNumber: 4, title: "New Provider Name" }],
    });
    const next = inspect(access, "Synthetic optional bonus disc", [1]);
    identifyShow(access, next, show);
    const current = access.discCatalog.read(next);
    const roster = access.discCatalog.readRoster(outcome.seasonId!);
    const refreshed = access.discCatalog.save({
      kind: "tv_show", discRecordId: next, intent: "complete", expected: current.expected, mutationKey: "adopt-refresh",
      season: { seasonId: roster.season.id, expectedRosterRevision: roster.rosterRevision },
      rosterChanges: { snapshot: { snapshotRef: refreshedRef, acceptedEntryIds: ["arrival"] } },
      edits: [{ action: "dismiss", layoutTitleId: current.layout!.titles[0]!.layoutTitleId, reason: "Menu" }],
    });
    expect(access.discCatalog.readRoster(refreshed.seasonId!).episodes).toMatchObject([
      { id: first.id, title: "First Landing", episodeNumber: 7, provider: { snapshotRef, tmdbEpisodeId: 1031 } },
    ]);
  } finally {
    access.close();
  }
});

it("preserves a completed Movie mapping through a correction draft and explicit chapter choices", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const id = inspect(access, "Synthetic feature and extras", [1, 2]);
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify-movie", expectedDecisionRevision: 0,
      identity: { kind: "movie", title: "The Tern Signal", seasonNumber: null },
    });
    const initial = access.discCatalog.read(id);
    const [feature, extra] = initial.layout!.titles;
    const saved = access.discCatalog.save({
      discRecordId: id, mutationKey: "finish-movie", kind: "movie", intent: "complete", expected: initial.expected,
      subject: { create: { title: "The Tern Signal" } },
      edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: {
          kind: "chapter_range", layoutTitleId: extra!.layoutTitleId, chapterStart: 2, chapterEnd: 4,
        }, target: { createExtra: { title: "Behind the Camera" } } },
      ],
    });
    const opened = access.discCatalog.reopen({
      discRecordId: id, expected: saved.expected, completedRevisionId: saved.completed!.id, mutationKey: "open-correction",
    });
    expect(opened.completed).toEqual(saved.completed);
    const originalExtra = opened.draft!.dispositions[1]!;
    if (originalExtra.action !== "map") throw new Error("Expected a mapped extra");
    const correction = access.discCatalog.save({
      discRecordId: id, mutationKey: "finish-correction", kind: "movie", intent: "complete", expected: opened.expected,
      reviewedCompletedRevisionId: saved.completed!.id,
      edits: [
        { action: "remove_disposition", layoutTitleId: extra!.layoutTitleId, mappingId: originalExtra.mappingId },
        { action: "dismiss", layoutTitleId: extra!.layoutTitleId, reason: "Excluded from this release" },
      ],
    });
    expect(correction.completed?.dispositions[1]).toMatchObject({ action: "dismiss" });
    expect(access.discCatalog.readRevision(id, saved.completed!.id)).toEqual(saved.completed);
  } finally {
    access.close();
  }
});

function publishLegacyArchive(
  access: DataAccess, label: string, insertion: string, sourceArchiveId?: OriginalDiscArchiveId,
) {
  if (sourceArchiveId) {
    access.archiveRequests.submitRearchive({ sourceArchiveId, mutationKey: `rearchive-${insertion}` });
  }
  const { disc, inspection } = inspectDvd(access, label, [1, 2], insertion);
  if (!sourceArchiveId) {
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: `archive-${insertion}` });
  }
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-archive-worker");
  if (!claim) throw new Error("Expected synthetic Archive Job to start");
  const published = access.archiveJobs.publish(claim, {
    archivePath: `/synthetic/originals/${insertion}.iso`,
    sizeBytes: 4096,
    integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-clean-copy"),
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
  });
  return { archiveId: published.originalDiscArchiveId!, discRecordId: inspection.discRecordId! };
}

it("stages proved Movie chapters without turning unsupported TV chapters or legacy main-feature guesses into mappings", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "The Tern Signal" });
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const episode = access.catalog.createMediaItem({ kind: "episode", title: "Arrival", parentId: season.id, episodeNumber: 1 });
    const first = publishLegacyArchive(access, "Synthetic movie", "movie-disc");
    const second = publishLegacyArchive(access, "Synthetic TV", "tv-disc");
    const sourceIdentity = { kind: "dvd_chapters", titleNumber: 1, chapterStart: 2, chapterEnd: 3 } as const;
    const movieSlice = access.catalog.createDiscSelection({
      originalDiscArchiveId: first.archiveId, mediaItemId: movie.id, sourceIdentity,
    });
    const oldFeature = access.catalog.createDiscSelection({
      originalDiscArchiveId: first.archiveId, mediaItemId: movie.id, sourceIdentity: { kind: "main_feature" },
    });
    const tvSlice = access.catalog.createDiscSelection({
      originalDiscArchiveId: second.archiveId, mediaItemId: episode.id, sourceIdentity,
    });
    const plan = access.legacyCatalogMigration.plan();
    const movieUnit = plan.find((unit) => unit.archiveIds.includes(first.archiveId))!;
    const tvUnit = plan.find((unit) => unit.archiveIds.includes(second.archiveId))!;
    expect(movieUnit.selections).toEqual(expect.arrayContaining([
      expect.objectContaining({ selectionId: movieSlice.id, status: "linked", playback: {
        titleNumber: 1, chapterStart: 2, chapterEnd: 3, effectiveAngle: 1, proofId: expect.any(String),
      } }),
      expect.objectContaining({ selectionId: oldFeature.id, status: "unresolved", reason: "unproved_main_feature" }),
    ]));
    expect(tvUnit.selections).toMatchObject([
      { selectionId: tvSlice.id, status: "unresolved", reason: "unsupported_tv_chapters" },
    ]);
    expect(access.discCatalog.readLegacySelection(movieSlice.id)).toBeNull();
    expect(access.legacyCatalogMigration.apply(movieUnit.key, movieUnit.revision)).toEqual(movieUnit);
    expect(access.legacyCatalogMigration.apply(movieUnit.key, movieUnit.revision)).toEqual(movieUnit);
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      completed: null, draft: { dispositions: [{ mediaItemId: movie.id, source: {
        kind: "chapter_range", chapterStart: 2, chapterEnd: 3,
      } }] },
    });
    expect(access.legacyCatalogMigration.apply(tvUnit.key, tvUnit.revision)).toEqual(tvUnit);
    expect(access.discCatalog.readLegacySelection(tvSlice.id)).toMatchObject({ reason: "unsupported_tv_chapters" });
    expect(access.catalog.listDiscSelections({ originalDiscArchiveId: second.archiveId })).toContainEqual(tvSlice);
  } finally {
    access.close();
  }
});

it("retains conflicting TV mappings across archive generations for review, with one restartable migration unit", () => {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-legacy-catalog-"));
  const databasePath = join(directory, "catalog.sqlite");
  const access = createDataAccess({ databasePath });
  try {
    const first = publishLegacyArchive(access, "Synthetic multi-generation TV", "generation-one");
    const second = publishLegacyArchive(access, "Synthetic multi-generation TV", "generation-two", first.archiveId);
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const episodes = ["Arrival", "Return"].map((title, index) => access.catalog.createMediaItem({
      kind: "episode", title, parentId: season.id, episodeNumber: index + 1,
    }));
    const firstSource = access.catalog.createDiscSelection({
      originalDiscArchiveId: first.archiveId, mediaItemId: episodes[0]!.id, sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const initialPlan = access.legacyCatalogMigration.plan()[0]!;
    // This retained database predates explicit Re-archive Acceptance.
    const secondSource = { id: "synthetic-second-generation-selection" };
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.prepare(`insert into disc_selections
        (id, original_disc_archive_id, media_item_id, source_key, kind, title_number, created_at, updated_at)
        select ?, ?, ?, source_key, kind, title_number, created_at, updated_at from disc_selections where id = ?
      `).run(secondSource.id, second.archiveId, episodes[1]!.id, firstSource.id);
    } finally {
      fixture.close();
    }
    expect(() => access.legacyCatalogMigration.apply(initialPlan.key, initialPlan.revision))
      .toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const plan = access.legacyCatalogMigration.plan()[0]!;
    expect(plan.discRecordId).toBe(first.discRecordId);
    expect(plan.archiveIds).toHaveLength(2);
    expect(plan.selections).toEqual(expect.arrayContaining([firstSource, secondSource].map(({ id }) =>
      expect.objectContaining({ selectionId: id, status: "unresolved", reason: "conflicting_mapping" }))));
    access.legacyCatalogMigration.apply(plan.key, plan.revision);
    expect(access.discCatalog.read(first.discRecordId).migrationIssues).toEqual(plan.selections);
    expect(access.discCatalog.read(first.discRecordId).completed).toBeNull();
  } finally {
    access.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
