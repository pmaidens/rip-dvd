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
    expect(access.catalog.listMediaItems()).toEqual([]);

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
    const placeholder = access.discCatalog.readRoster(saved.seasonId!).episodes[1]!;
    access.catalog.updateMediaItem(placeholder.id, { episodeNumber: 3 });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes[1]).toMatchObject({
      episodeNumber: 3, title: "Episode 3", missingName: true,
    });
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
    const finished = later.discCatalog.save({ ...finishSecond, reviewedOtherSources: [{ episodeId: episode.id, sources: overlap }] });
    expect(finished.completed?.dispositions).toMatchObject([
      { action: "map", mediaItemId: episode.id }, { action: "map", seasonId: finished.seasonId },
    ]);
    expect(first.discCatalog.readEpisodeCoverage([episode.id])).toHaveLength(2);
    expect(() => first.discCatalog.save({ ...finishSecond, mutationKey: "stale-second-edit", reviewedOtherSources: [{ episodeId: episode.id, sources: overlap }] }))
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
      entries: [
        { entryId: "arrival", tmdbEpisodeId: 1031, episodeNumber: 1, title: "Arrival", order: 1 },
        { entryId: "return", tmdbEpisodeId: 1032, episodeNumber: 2, title: "Return", order: 2 },
      ],
    };
    const snapshotRef = access.discCatalog.recordTmdbRosterSnapshot(snapshot);
    const proposal: DiscCatalogChanges = {
      discRecordId: id, kind: "tv_show", intent: "complete", expected: before.expected,
      season: { seasonNumber: 1, create: true },
      rosterChanges: { snapshot: { snapshotRef, acceptedEntryIds: ["arrival", "return"] } },
      edits: [{
        action: "map", role: "episode", target: { clientRef: "arrival" },
        source: { kind: "whole_title", layoutTitleId: before.layout!.titles[0]!.layoutTitleId },
      }],
    };
    const proposalRef = access.discCatalog.recordProposal(proposal);
    const outcome = access.discCatalog.save({ ...proposal, edits: [], mutationKey: "accept-roster", proposalRef });
    expect(outcome.completed?.dispositions).toMatchObject([{ evidence: { kind: "proposal", proposalRef } }]);

    const [first, unmapped] = access.discCatalog.readRoster(outcome.seasonId!).episodes;
    expect(() => access.catalog.updateMediaItem(unmapped!.id, { kind: "movie", parentId: null }))
      .toThrow(expect.objectContaining({ code: "TV_HIERARCHY_INVALID" }));
    access.catalog.updateMediaItem(first!.id, { title: "First Landing", episodeNumber: 7 });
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
      { id: unmapped!.id, title: "Return", episodeNumber: 2 },
      { id: first!.id, title: "First Landing", episodeNumber: 7, provider: { snapshotRef, tmdbEpisodeId: 1031 } },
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
    expect(access.discCatalog.listCatalogAttention()).toEqual([]);
    const opened = access.discCatalog.reopen({
      discRecordId: id, expected: saved.expected, completedRevisionId: saved.completed!.id, mutationKey: "open-correction",
    });
    expect(access.discCatalog.listCatalogAttention()).toEqual([{ id, title: "The Tern Signal" }]);
    expect(opened.completed).toEqual(saved.completed);
    const originalExtra = opened.draft!.dispositions[1]!;
    if (originalExtra.action !== "map") throw new Error("Expected a mapped extra");
    const correctionInput = {
      discRecordId: id, kind: "movie", intent: "complete", expected: opened.expected,
      edits: [
        { action: "remove_disposition", layoutTitleId: extra!.layoutTitleId, mappingId: originalExtra.mappingId },
        { action: "dismiss", layoutTitleId: extra!.layoutTitleId, reason: "Excluded from this release" },
      ],
    } as const;
    expect(() => access.discCatalog.save({ ...correctionInput, mutationKey: "finish-correction" }))
      .toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const preview = access.discCatalog.previewCompletion(correctionInput);
    expect(() => access.discCatalog.save({
      ...correctionInput, edits: [], previewToken: preview.previewToken, acknowledge: true, mutationKey: "finish-correction",
    })).toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const archived = publishLegacyArchive(access, "Synthetic feature and extras", "preview-source");
    expect(archived.discRecordId).toBe(id);
    const legacy = access.catalog.createDiscSelection({
      originalDiscArchiveId: archived.archiveId, mediaItemId: saved.completed!.subjectId,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    expect(() => access.discCatalog.save({
      ...correctionInput, previewToken: preview.previewToken, acknowledge: true, mutationKey: "finish-correction",
    })).toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const refreshed = access.discCatalog.previewCompletion(correctionInput);
    expect(refreshed.affectedSources).toMatchObject([{
      archiveId: archived.archiveId, selectionId: legacy.id, targetId: saved.completed!.subjectId,
    }]);
    const correction = access.discCatalog.save({
      ...correctionInput, previewToken: refreshed.previewToken, acknowledge: true, mutationKey: "finish-correction",
    });
    expect(correction.completed?.dispositions[1]).toMatchObject({ action: "dismiss" });
    expect(access.discCatalog.readRevision(id, saved.completed!.id)).toEqual(saved.completed);
  } finally {
    access.close();
  }
});

it("reports finished catalogs needing review when the identification or current layout changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-catalog-attention-"));
  const databasePath = join(directory, "catalog.sqlite");
  const access = createDataAccess({ databasePath });
  try {
    const completed = ["Unchanged", "Corrected identification", "Changed layout"].map((title) => {
      const { disc, inspection } = inspectDvd(access, title, [1]);
      const id = inspection.discRecordId!;
      access.discIdentification.save({
        discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
        identity: { kind: "movie", title, seasonNumber: null },
      });
      const state = access.discCatalog.read(id);
      access.discCatalog.save({
        discRecordId: id, mutationKey: `finish-${id}`, kind: "movie", intent: "complete", expected: state.expected,
        subject: { create: { title } }, edits: [
          { action: "map", role: "main_feature", target: { identifiedMovie: true },
            source: { kind: "whole_title", layoutTitleId: state.layout!.titles[0]!.layoutTitleId } },
        ],
      });
      return { id, disc, inspection, title };
    });
    expect(access.discCatalog.listCatalogAttention()).toEqual([]);

    const [, corrected, rescanned] = completed;
    const correctedTitle = "Synthetic revised identification";
    access.discIdentification.save({
      discRecordId: corrected!.id, mutationKey: "revise-identification",
      expectedDecisionRevision: access.discIdentification.find(corrected!.id)!.decisionRevision,
      identity: { kind: "movie", title: correctedTitle, seasonNumber: null },
    });
    const changedScan = { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId: rescanned!.disc.fingerprint,
      titles: [{ number: 1, durationSeconds: 1550, chapters: 4, audioStreams: [], subtitles: [] }] };
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.prepare("insert into disc_inspection_scans (disc_inspection_id, scan_data) values (?, ?) on conflict (disc_inspection_id) do update set scan_data = excluded.scan_data")
        .run(rescanned!.inspection.id, JSON.stringify(changedScan));
    } finally {
      fixture.close();
    }
    expect(access.discCatalog.read(rescanned!.id).reviewRequired).toBe(true);
    expect(access.readConsistentSnapshot((snapshot) => snapshot.discCatalog.listCatalogAttention()))
      .toEqual(expect.arrayContaining([{ id: corrected!.id, title: correctedTitle }, { id: rescanned!.id, title: rescanned!.title }]));
    expect(access.discCatalog.listCatalogAttention()).toHaveLength(2);
  } finally {
    access.close();
    rmSync(directory, { recursive: true, force: true });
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
    const tvExtra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Behind the Camera", parentId: season.id });
    const tvExtraSlice = access.catalog.createDiscSelection({
      originalDiscArchiveId: second.archiveId, mediaItemId: tvExtra.id, sourceIdentity: { ...sourceIdentity, titleNumber: 2 },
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
    expect(tvUnit.selections).toEqual(expect.arrayContaining([tvSlice, tvExtraSlice].map(({ id }) =>
      expect.objectContaining({ selectionId: id, status: "unresolved", reason: "unsupported_tv_chapters" }))));
    expect(access.discCatalog.readLegacySelection(movieSlice.id)).toBeNull();
    expect(access.legacyCatalogMigration.apply(movieUnit)).toEqual(movieUnit);
    expect(access.legacyCatalogMigration.apply(movieUnit)).toEqual(movieUnit);
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      completed: null, draft: { dispositions: [{ mediaItemId: movie.id, source: {
        kind: "chapter_range", chapterStart: 2, chapterEnd: 3,
      } }] },
    });
    expect(access.legacyCatalogMigration.apply(tvUnit)).toEqual(tvUnit);
    expect(access.discCatalog.readLegacySelection(tvSlice.id)).toMatchObject({ reason: "unsupported_tv_chapters" });
    expect(access.catalog.listDiscSelections({ originalDiscArchiveId: second.archiveId })).toContainEqual(tvSlice);

    expect(access.catalog.deleteDiscSelection(movieSlice.id)).toMatchObject({ deletionComplete: true });
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      reviewRequired: true, unresolvedLayoutTitleIds: [expect.any(String), expect.any(String)],
    });
    expect(access.catalog.deleteDiscSelection(oldFeature.id)).toMatchObject({ deletionComplete: true });
    expect(access.catalog.deleteMediaItem(movie.id)).toMatchObject({ id: movie.id });
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      reviewRequired: true,
      reviewRequiredDispositions: [{ mediaItemId: movie.id }],
      unresolvedLayoutTitleIds: [expect.any(String), expect.any(String)],
    });
    const replanned = access.legacyCatalogMigration.plan().find((unit) => unit.key === movieUnit.key)!;
    expect(replanned.selections).toContainEqual(expect.objectContaining({
      selectionId: movieSlice.id, status: "historical", reason: "deleted_during_staging",
    }));
    access.legacyCatalogMigration.apply(replanned);
    expect(access.discCatalog.read(first.discRecordId).draft).toBeNull();
    expect(access.discCatalog.readLegacySelection(movieSlice.id)).toMatchObject({
      status: "historical", reason: "deleted_during_staging",
    });
  } finally {
    access.close();
  }
});

it.each(["new selection", "newly applicable Media Item"] as const)(
  "requires migration review across archive generations when the legacy catalog gains a %s",
  (conflict) => {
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
    const secondSource = { id: "synthetic-second-generation-selection" };
    const detachedExtra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Behind the Camera" });
    function addRetainedSelection(target: MediaItemId) {
      // This database predates explicit Re-archive Acceptance.
      const fixture = new DatabaseSync(databasePath);
      try {
        fixture.prepare(`insert into disc_selections
          (id, original_disc_archive_id, media_item_id, source_key, kind, title_number, created_at, updated_at)
          select ?, ?, ?, source_key, kind, title_number, created_at, updated_at from disc_selections where id = ?
        `).run(secondSource.id, second.archiveId, target, firstSource.id);
      } finally {
        fixture.close();
      }
    }
    if (conflict === "newly applicable Media Item") addRetainedSelection(detachedExtra.id);
    const initialPlan = access.legacyCatalogMigration.plan()[0]!;
    access.legacyCatalogMigration.apply(initialPlan);
    expect(access.discCatalog.read(first.discRecordId).unresolvedLayoutTitleIds).toHaveLength(1);
    if (conflict === "new selection") addRetainedSelection(episodes[1]!.id);
    else access.catalog.updateMediaItem(detachedExtra.id, { parentId: show.id });

    expect(access.legacyCatalogMigration.apply(initialPlan)).toEqual(initialPlan);
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      reviewRequired: true,
      reviewRequiredDispositions: [{ mediaItemId: episodes[0]!.id }],
      unresolvedLayoutTitleIds: [expect.any(String), expect.any(String)],
    });
    const plan = access.legacyCatalogMigration.plan()[0]!;
    expect(plan.discRecordId).toBe(first.discRecordId);
    expect(plan.archiveIds).toHaveLength(2);
    expect(plan.selections).toEqual(expect.arrayContaining([firstSource, secondSource].map(({ id }) =>
      expect.objectContaining({ selectionId: id, status: "unresolved", reason: "conflicting_mapping" }))));
    access.legacyCatalogMigration.apply(plan);
    expect(access.discCatalog.read(first.discRecordId).migrationIssues).toEqual(plan.selections);
    expect(access.discCatalog.read(first.discRecordId).completed).toBeNull();
  } finally {
    access.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("invalidates an imported draft when its only source can no longer be associated", () => {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-legacy-association-"));
  const databasePath = join(directory, "catalog.sqlite");
  const access = createDataAccess({ databasePath });
  try {
    const saved = publishLegacyArchive(access, "Synthetic migration layout", "disc");
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "The Tern Signal" });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: saved.archiveId, mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const original = access.legacyCatalogMigration.plan()[0]!;
    access.legacyCatalogMigration.apply(original);
    expect(access.discCatalog.read(saved.discRecordId).draft?.dispositions).toHaveLength(1);
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.prepare("update original_disc_archives set fingerprint = ? where id = ?")
        .run(`dvdmeta-sha256:${"f".repeat(64)}`, saved.archiveId);
    } finally {
      fixture.close();
    }
    const changed = access.legacyCatalogMigration.plan()[0]!;
    expect(changed.association).toBe("incomparable_fingerprint");
    access.legacyCatalogMigration.apply(changed);
    expect(access.discCatalog.read(saved.discRecordId)).toMatchObject({ draft: null, archiveIds: [] });
    expect(access.discCatalog.readLegacySelection(selection.id)).toMatchObject({
      status: "unresolved", reason: "incomparable_fingerprint",
    });
  } finally {
    access.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("accepts a reviewed empty overlap set after the other disc removes its last Episode source", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const episode = access.catalog.createMediaItem({ kind: "episode", title: "Arrival", parentId: season.id, episodeNumber: 1 });
    const selectedSeason = { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision };
    const original = inspect(access, "Synthetic original Episode disc", [1]);
    const alternate = inspect(access, "Synthetic alternate Episode disc", [1]);
    identifyShow(access, original, show);
    identifyShow(access, alternate, show);
    const originalState = access.discCatalog.read(original);
    const alternateState = access.discCatalog.read(alternate);
    const layoutTitleId = originalState.layout!.titles[0]!.layoutTitleId;
    const map = (title: string) => ({
      action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId: title }, target: { episodeId: episode.id },
    } as const);
    const first = access.discCatalog.save({
      discRecordId: original, mutationKey: "original-source", kind: "tv_show", intent: "complete",
      expected: originalState.expected, season: selectedSeason, edits: [map(layoutTitleId)],
    });
    const draft = access.discCatalog.save({
      discRecordId: alternate, mutationKey: "draft-alternate-source", kind: "tv_show", intent: "save_draft",
      expected: alternateState.expected, season: selectedSeason, edits: [map(alternateState.layout!.titles[0]!.layoutTitleId)],
      reviewedOtherSources: [{ episodeId: episode.id, sources: access.discCatalog.readEpisodeCoverage([episode.id]) }],
    });
    const correction = access.discCatalog.reopen({
      discRecordId: original, expected: first.expected, completedRevisionId: first.completed!.id, mutationKey: "reopen-source",
    });
    const originalMapping = first.completed!.dispositions[0]!;
    if (originalMapping.action !== "map") throw new Error("Expected a mapped Episode");
    const replace = {
      discRecordId: original, kind: "tv_show", intent: "complete",
      expected: correction.expected, season: selectedSeason,
      edits: [
        { action: "remove_disposition", layoutTitleId, mappingId: originalMapping.mappingId },
        { action: "dismiss", layoutTitleId, reason: "Removed after reviewing this alternate pressing" },
      ],
    } as const;
    const preview = access.discCatalog.previewCompletion(replace);
    access.discCatalog.save({ ...replace, mutationKey: "replace-original", previewToken: preview.previewToken, acknowledge: true });
    const finish = {
      discRecordId: alternate, mutationKey: "finish-alternate", kind: "tv_show", intent: "complete",
      expected: draft.expected, season: selectedSeason, edits: [],
    } as const;
    expect(() => access.discCatalog.save(finish)).toThrow(expect.objectContaining({ code: "CATALOG_SOURCE_OVERLAP" }));
    const reviewed = access.discCatalog.save({
      ...finish, intent: "save_draft", mutationKey: "review-empty-overlap",
      edits: [map(alternateState.layout!.titles[0]!.layoutTitleId)], reviewedOtherSources: [{ episodeId: episode.id, sources: [] }],
    });
    expect(reviewed.draft?.dispositions).toMatchObject([{ reviewedOtherSources: [] }]);
    const complete = access.discCatalog.save({ ...finish, expected: reviewed.expected });
    expect(access.discCatalog.readEpisodeCoverage([episode.id])).toMatchObject([
      { discRecordId: alternate, completedRevisionId: complete.completed?.id },
    ]);
  } finally {
    access.close();
  }
});

it("maps intentionally overlapping Movie chapter ranges to named extras in the same pass", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const id = inspect(access, "Synthetic extras disc", [1]);
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify-extras", expectedDecisionRevision: 0,
      identity: { kind: "movie", title: "The Tern Signal", seasonNumber: null },
    });
    const before = access.discCatalog.read(id);
    const layoutTitleId = before.layout!.titles[0]!.layoutTitleId;
    const first = { kind: "chapter_range", layoutTitleId, chapterStart: 1, chapterEnd: 3 } as const;
    const second = { ...first, chapterStart: 2, chapterEnd: 4 };
    const input = {
      discRecordId: id, mutationKey: "overlapping-movie-extras", kind: "movie", intent: "complete",
      expected: before.expected, subject: { create: { title: "The Tern Signal" } },
      edits: [
        { action: "map", role: "bonus_feature", source: first, target: { createExtra: { title: "Sound Design" } } },
        { action: "map", role: "bonus_feature", source: second, target: { createExtra: { title: "Commentary" } } },
        { action: "map", role: "bonus_feature", source: first, target: { createExtra: { title: "Costume Design" } } },
      ],
    } as const;
    expect(() => access.discCatalog.save(input)).toThrow(expect.objectContaining({ code: "CATALOG_SOURCE_OVERLAP" }));
    const outcome = access.discCatalog.save({ ...input, reviewedMovieOverlaps: input.edits.map((edit) => ({
      source: edit.source, target: { ...edit.target, role: edit.role },
    })) });
    expect(outcome.completed?.dispositions).toMatchObject([{ source: first }, { source: second }, { source: first }]);
  } finally {
    access.close();
  }
});

it("keeps a Season with retained TV extras attached to its Show", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour" });
    const different = access.catalog.createMediaItem({ kind: "tv_show", title: "The Northbound Trail" });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Season 1", parentId: show.id, seasonNumber: 1 });
    const id = inspect(access, "Synthetic TV extras", [1]);
    identifyShow(access, id, show);
    const state = access.discCatalog.read(id);
    access.discCatalog.save({
      discRecordId: id, mutationKey: "save-tv-extra", kind: "tv_show", intent: "complete",
      expected: state.expected, season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
      edits: [{
        action: "map", role: "bonus_feature", target: { createExtra: { title: "Behind the Camera" } },
        source: { kind: "whole_title", layoutTitleId: state.layout!.titles[0]!.layoutTitleId },
      }],
    });
    expect(() => access.catalog.updateMediaItem(season.id, { parentId: different.id }, { expectedUpdatedAt: season.updatedAt }))
      .toThrow(expect.objectContaining({ code: "TV_HIERARCHY_INVALID" }));
  } finally {
    access.close();
  }
});

it.each([false, true])("preserves the remaining archive's migration draft in either apply order (moved first: %s)", (movedFirst) => {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-legacy-regroup-"));
  const databasePath = join(directory, "catalog.sqlite");
  const access = createDataAccess({ databasePath });
  try {
    const first = publishLegacyArchive(access, "Synthetic migration group", "first");
    const second = publishLegacyArchive(access, "Synthetic migration group", "second", first.archiveId);
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "The Tern Signal" });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: first.archiveId, mediaItemId: movie.id, sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    access.legacyCatalogMigration.apply(access.legacyCatalogMigration.plan()[0]!);
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.prepare("update original_disc_archives set fingerprint = ? where id = ?")
        .run(`dvdmeta-sha256:${"f".repeat(64)}`, second.archiveId);
    } finally {
      fixture.close();
    }
    const changed = access.legacyCatalogMigration.plan();
    const remaining = changed.find((unit) => unit.archiveIds.includes(first.archiveId))!;
    const moved = changed.find((unit) => unit.archiveIds.includes(second.archiveId))!;
    for (const unit of movedFirst ? [moved, remaining] : [remaining, moved]) {
      access.legacyCatalogMigration.apply(unit);
    }
    access.legacyCatalogMigration.apply(remaining);
    expect(access.discCatalog.read(first.discRecordId)).toMatchObject({
      archiveIds: [first.archiveId], draft: { dispositions: [{ mediaItemId: movie.id }] },
    });
    expect(access.discCatalog.readLegacySelection(selection.id)).toMatchObject({ status: "linked" });
  } finally {
    access.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("can remove an automatic dismissal while accepting the rest of a proposal", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const id = inspect(access, "Synthetic extras proposal", [1, 2]);
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify-proposed-extras", expectedDecisionRevision: 0,
      identity: { kind: "movie", title: "The Tern Signal", seasonNumber: null },
    });
    const before = access.discCatalog.read(id);
    const [first, second] = before.layout!.titles;
    const proposed = {
      discRecordId: id, kind: "movie", intent: "save_draft", expected: before.expected,
      subject: { create: { title: "The Tern Signal" } },
      edits: [
        { action: "dismiss", layoutTitleId: first!.layoutTitleId, reason: "Likely menu" },
        { action: "dismiss", layoutTitleId: second!.layoutTitleId, reason: "Duplicate clip" },
      ],
    } as const;
    const proposalRef = access.discCatalog.recordProposal(proposed);
    const saved = access.discCatalog.save({
      ...proposed, mutationKey: "remove-proposed-dismissal", proposalRef,
      edits: [{ action: "remove_disposition", layoutTitleId: first!.layoutTitleId }],
    });
    expect(saved.unresolvedLayoutTitleIds).toEqual([first!.layoutTitleId]);
    expect(saved.draft?.dispositions).toEqual([{
      action: "dismiss", layoutTitleId: second!.layoutTitleId, reason: "Duplicate clip",
      evidence: { kind: "proposal", proposalRef },
    }]);
  } finally {
    access.close();
  }
});

it("coalesces proved whole-title and equivalent full-range legacy Movie selections", () => {
  const access = createDataAccess({ databasePath: ":memory:" });
  try {
    const archived = publishLegacyArchive(access, "Synthetic equivalent ranges", "equivalent");
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "The Tern Signal" });
    const bonus = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Behind the Camera", parentId: movie.id });
    const whole = access.catalog.createDiscSelection({
      originalDiscArchiveId: archived.archiveId, mediaItemId: bonus.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const range = access.catalog.createDiscSelection({
      originalDiscArchiveId: archived.archiveId, mediaItemId: bonus.id,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 4 },
    });
    const plan = access.legacyCatalogMigration.plan()[0]!;
    const [first, second] = plan.selections;
    if (first?.status !== "linked" || second?.status !== "linked") throw new Error("Expected equivalent selections to link");
    expect(first.mappingId).toBe(second.mappingId);
    expect(new Set([first.selectionId, second.selectionId])).toEqual(new Set([whole.id, range.id]));
    access.legacyCatalogMigration.apply(plan);
    expect(access.discCatalog.read(archived.discRecordId).draft?.dispositions).toMatchObject([
      { mappingId: first.mappingId, source: { kind: "whole_title" }, mediaItemId: bonus.id },
    ]);
  } finally {
    access.close();
  }
});
