import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { DiscIdentificationSearch } from "@rip-dvd/application";
import { createCleanReadArchiveIntegrityEvidence, type DataAccess, type DiscRecordId } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

function seedRetainedMediaHierarchy(databasePath: string, mutate: (legacy: DatabaseSync) => void) {
  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec("BEGIN");
    const guards = ["media_items_tv_update", "media_items_keep_tv_parents"].map((trigger) => {
      const definition = legacy.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(trigger)?.sql;
      if (typeof definition !== "string") throw new Error(`Expected the ${trigger} guard`);
      legacy.exec(`DROP TRIGGER ${trigger}`);
      return definition;
    });
    mutate(legacy);
    for (const guard of guards) legacy.exec(guard);
    legacy.exec("COMMIT");
  } finally {
    legacy.close();
  }
}

function identifyShow(access: DataAccess, id: DiscRecordId, title: string, tmdbId: number) {
  const subject = { source: "tmdb", kind: "tv_show", id: tmdbId } as const;
  const candidate = { discRecordId: id, expectedDecisionRevision: 0, queryId: "synthetic-query", subject, title };
  access.discIdentification.save({
    discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
    identity: { subject, kind: "tv_show", title, seasonNumber: 1 },
    candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
  });
}

it("opens an unarchived Disc Record with its inspected titles and an unresolved new TV Show", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { drive, inspection } = inspectSyntheticDvd(access, {
      driveName: "season-workspace", volumeLabel: "SYNTHETIC_LIGHTHOUSE",
    });
    const id = inspection.discRecordId!;
    access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Lighthouse" });
    expect((await fixture.run(["disc-identification", "save", id, "--key", "synthetic-identification", "--json",
      JSON.stringify({ expectedDecisionRevision: 0, kind: "tv_show", title: "Synthetic Lighthouse", seasonNumber: 0 }),
    ])).exitCode).toBe(0);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });

    expect(await fixture.run(["disc-catalog", "show", id, "--collection", "titles"], null)).toMatchObject({
      exitCode: 0,
      result: {
        schemaVersion: 1,
        discRecordId: id,
        identification: { kind: "tv_show", title: "Synthetic Lighthouse", seasonNumber: 0 },
        identificationRevision: expect.any(String),
        resolvedSubjectId: null,
        state: "not_started",
        actions: { start: true, resume: false, view: false, reviewMappings: false, reopen: false },
        layoutRevision: expect.any(String),
        draftRevision: null,
        completedRevisionId: null,
        savedArchives: [],
        season: { number: 0, id: null },
        page: {
          collection: "titles",
          count: 1,
          items: [{ titleNumber: 1, name: "Title 1", durationSeconds: 2700, chapterCount: 2 }],
        },
      },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shows exact cross-disc coverage and gaps before and after a correction completes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const first = inspectSyntheticDvd(access, { driveName: "workspace-disc-one", durationSeconds: 1500 });
    const later = inspectSyntheticDvd(access, { driveName: "workspace-disc-two", durationSeconds: 1501 });
    const firstId = first.inspection.discRecordId!;
    const laterId = later.inspection.discRecordId!;
    const title = "Synthetic Lighthouse";
    const tmdbId = 203;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    identifyShow(access, firstId, title, tmdbId);
    identifyShow(access, laterId, title, tmdbId);

    const before = access.discCatalog.read(firstId);
    const source = { kind: "whole_title", layoutTitleId: before.layout!.titles[0]!.layoutTitleId } as const;
    const snapshotRef = access.discCatalog.recordTmdbRosterSnapshot({
      tvShowTmdbId: tmdbId, seasonNumber: 1, locale: "en-US",
      fetchedAt: "2025-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z",
      entries: [{ entryId: "lighthouse-arrival", tmdbEpisodeId: 106, episodeNumber: 1, title: "Arrival", order: 0 }],
    });
    const saved = access.discCatalog.save({
      discRecordId: firstId, mutationKey: "synthetic-first-pass", kind: "tv_show", intent: "complete",
      expected: before.expected, season: { seasonNumber: 1, create: true },
      rosterChanges: {
        snapshot: { snapshotRef, acceptedEntryIds: ["lighthouse-arrival"] },
        manual: [{ clientRef: "lighthouse-gap", episodeNumber: 4, acceptNumberedPlaceholder: true }],
      },
      edits: [{
        action: "map", role: "episode", source, target: { clientRef: "lighthouse-arrival" }, label: "First episode",
      }],
    });
    const seasonId = saved.seasonId!;
    const [{ id: arrival }, { id: gap }] = access.discCatalog.readRoster(seasonId).episodes;
    access.catalog.updateMediaItem(arrival, { title: "At the Lighthouse" });

    const run = (id: DiscRecordId, ...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags], {
      async search() { throw new Error("Synthetic provider outage"); },
      async getTvDetails() { throw new Error("Synthetic provider outage"); },
      async getTvSeason() { throw new Error("Synthetic provider outage"); },
    });
    const firstPage = await run(laterId, "--limit", "1");
    expect(firstPage).toMatchObject({ exitCode: 0, result: {
      proposedSubjectId: show.id,
      season: { id: seasonId, number: 1, state: "selected" },
      savedArchives: [],
      roster: { episodeCount: 2, coveredByOtherDiscs: 1 },
      page: { count: 2, items: [{
        id: arrival, code: "S01E01", name: "At the Lighthouse", missingName: false,
        metadata: {
          source: "tmdb", confidence: "locally_approved", localOverrides: { name: true, number: false },
          provider: { snapshotRef, locale: "en-US", entry: { title: "Arrival", tmdbEpisodeId: 106 } },
        },
        coverage: {
          status: "cataloged_elsewhere", otherDiscCount: 1,
          alternateSources: [{ discRecordId: firstId, completedRevisionId: saved.completed!.id, savedArchiveIds: [] }],
        },
      }] },
    } });
    const { page: { nextCursor } } = firstPage.result as { page: { nextCursor: string } };
    expect(await run(laterId, "--limit", "1", "--cursor", nextCursor)).toMatchObject({ exitCode: 0, result: {
      page: { items: [{ id: gap, code: "S01E04", missingName: true, coverage: { status: "missing" } }], nextCursor: null },
    } });

    expect((await fixture.run(["submit-archive-request", "--key", "synthetic-archive-request",
      "--detected-disc-id", first.disc.id])).exitCode).toBe(0);
    const claim = access.archiveJobs.startForInspection(first.inspection.id, "synthetic-worker")!;
    const archived = access.archiveJobs.publish(claim, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-catalog-disc.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const archiveId = archived.originalDiscArchiveId!;
    // Older persisted archives can retain the Disc Record on the inspection alone.
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare("UPDATE detected_discs SET disc_record_id = NULL WHERE id = ?").run(first.disc.id);
    } finally {
      sqlite.close();
    }
    expect(await run(laterId, "--limit", "1", "--cursor", nextCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { seasonId } } },
    });
    const archivedPage = await run(laterId, "--limit", "1");
    expect(archivedPage).toMatchObject({ exitCode: 0, result: { page: { items: [{
      id: arrival, coverage: { alternateSources: [{ savedArchiveIds: [archiveId] }] },
    }] } } });
    const { page: { nextCursor: archivedCursor } } = archivedPage.result as { page: { nextCursor: string } };
    const archiveTitle = { kind: "dvd_title", titleNumber: 1 } as const;
    const priorSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: archiveId, mediaItemId: arrival, sourceIdentity: archiveTitle });
    const archiveRevision = () => access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!.updatedAt;
    access.catalog.completeCatalogReview(archiveId, archiveRevision(), "reviewed_with_selections");
    const profile = access.encodingProfiles.create({
      key: "synthetic-legacy-profile", displayName: "Synthetic legacy profile", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    access.encodeJobs.enqueue({
      discSelectionId: priorSelection.id, encodingProfileId: profile.id,
      outputPath: join(fixture.mediaLibraryPath, "synthetic-legacy-episode.mkv"),
    });
    access.encodeJobs.complete(access.encodeJobs.claimNext("synthetic-legacy-worker")!);
    const initialMigration = new DatabaseSync(fixture.databasePath);
    try {
      initialMigration.prepare("INSERT INTO legacy_catalog_associations (archive_id, disc_record_id) VALUES (?, ?)")
        .run(archiveId, firstId);
      initialMigration.prepare("INSERT INTO legacy_catalog_selection_links (selection_id, archive_id, outcome) VALUES (?, ?, ?)")
        .run(priorSelection.id, archiveId, JSON.stringify({
          selectionId: priorSelection.id, mediaItemId: arrival, archiveId, status: "unresolved", reason: "unproved_playback",
        }));
    } finally {
      initialMigration.close();
    }
    expect(await run(firstId, "--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      unresolvedLegacySelectionCount: 1,
      page: { items: [{ kind: "title" }, { kind: "legacy_issue", selectionId: priorSelection.id }] },
    } });
    const correctedLegacy = access.catalog.correctDiscSelection(priorSelection.id, {
      originalDiscArchiveId: archiveId, mediaItemId: gap,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 1 },
      catalogRevision: archiveRevision(),
    }).discSelection;
    expect(await run(firstId, "--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      unresolvedLegacySelectionCount: 0, page: { items: [{ kind: "title" }] },
    } });
    const reopened = access.discCatalog.reopen({
      discRecordId: firstId, mutationKey: "synthetic-reopen",
      expected: saved.expected, completedRevisionId: saved.completed!.id,
    });
    const { rosterRevision } = access.discCatalog.readRoster(seasonId);
    const corrected = access.discCatalog.save({
      discRecordId: firstId, mutationKey: "synthetic-correction-draft", kind: "tv_show", intent: "save_draft",
      expected: reopened.expected, season: { seasonId, expectedRosterRevision: rosterRevision },
      edits: [{ action: "map", role: "episode", source, target: { episodeId: gap } }],
    });
    expect(await run(firstId)).toMatchObject({ exitCode: 0, result: {
      draftRevision: corrected.draft!.id, completedRevisionId: saved.completed!.id,
      savedArchives: [{ id: archiveId }],
      page: { items: [
        { id: arrival, coverage: { status: "cataloged_here", currentDisc: { draft: [] } } },
        { id: gap, coverage: { status: "proposed", currentDisc: { completed: [], draft: [{ mediaItemId: gap }] } } },
      ] },
    } });
    expect(await run(laterId, "--limit", "1", "--cursor", archivedCursor)).toMatchObject({ exitCode: 0 });

    const legacyReadback = new DatabaseSync(fixture.databasePath);
    try {
      legacyReadback.prepare("INSERT INTO legacy_catalog_selection_links (selection_id, archive_id, outcome) VALUES (?, ?, ?)")
        .run(correctedLegacy.id, archiveId, JSON.stringify({
          selectionId: correctedLegacy.id, mediaItemId: gap, archiveId, status: "unresolved", reason: "unsupported_tv_chapters",
        }));
    } finally {
      legacyReadback.close();
    }
    expect(await run(laterId, "--limit", "1", "--cursor", archivedCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { seasonId } } },
    });
    const legacyPage = await run(laterId, "--limit", "1");
    expect(legacyPage).toMatchObject({ exitCode: 0, result: {
      roster: { episodeCount: 2, coveredByOtherDiscs: 1 },
      page: { items: [
        { id: arrival, coverage: { status: "cataloged_elsewhere", uncertainSources: [] } },
      ] },
    } });
    const { page: { nextCursor: legacyCursor } } = legacyPage.result as { page: { nextCursor: string } };
    expect(await run(laterId, "--limit", "1", "--cursor", legacyCursor)).toMatchObject({ exitCode: 0, result: {
      page: { items: [
        { id: gap, coverage: { status: "missing", uncertainSources: [{
          discRecordId: firstId, archiveId, selectionId: correctedLegacy.id, reason: "unsupported_tv_chapters",
        }] } },
      ] },
    } });

    const completion = {
      discRecordId: firstId, kind: "tv_show", intent: "complete",
      expected: corrected.expected, season: { seasonId, expectedRosterRevision: rosterRevision },
      edits: [],
    } as const;
    const preview = await fixture.run(["disc-catalog", "preview", firstId, "--json", JSON.stringify(completion)]);
    expect(preview).toMatchObject({ exitCode: 0, result: { futureOutputs: expect.any(Array), previewToken: expect.any(String) } });
    const { previewToken } = preview.result as { previewToken: string };
    const result = await fixture.run(["disc-catalog", "save-tv", firstId, "--key", "synthetic-correction-complete",
      "--json", JSON.stringify({ ...completion, previewToken, acknowledge: true })]);
    expect(result.exitCode).toBe(0);
    const completed = access.discCatalog.read(firstId);
    expect(await run(laterId, "--limit", "1", "--cursor", legacyCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { seasonId } } },
    });
    expect(await run(laterId)).toMatchObject({ exitCode: 0, result: {
      page: { items: [
        { id: arrival, coverage: { status: "missing", alternateSources: [] } },
        { id: gap, coverage: { status: "cataloged_elsewhere", alternateSources: [{
          completedRevisionId: completed.completed!.id, savedArchiveIds: [archiveId],
        }] } },
      ] },
    } });
    expect(await run(firstId, "--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      state: "completed",
      page: { items: [{ kind: "title" }, { kind: "legacy_issue", reason: "unsupported_tv_chapters" }] },
    } });

    const identified = access.discIdentification.find(firstId)!;
    const found = await fixture.run(["disc-identification", "search", firstId, "--query", title, "--source", "local"]);
    expect(found.exitCode).toBe(0);
    const [candidate] = (found.result as DiscIdentificationSearch).local.candidates;
    const correctedSeason = await fixture.run(["disc-identification", "save", firstId, "--key",
      "synthetic-season-correction", "--json", JSON.stringify({
        expectedDecisionRevision: identified.decisionRevision, candidate: candidate!.selection, seasonNumber: 2,
      })]);
    expect(correctedSeason).toMatchObject({ exitCode: 0, result: {
      discRecordId: firstId, subjectRevision: identified.subjectRevision + 1,
      identity: { seasonNumber: 2, subject: { source: "catalog", id: show.id } },
    } });
    expect(await fixture.run(["disc-identification", "show", firstId])).toMatchObject({ exitCode: 0, result: {
      cataloging: { discRecordId: firstId, state: "needs_mapping_review", mappingReviewReason: "season_changed",
        completedRevisionId: completed.completed!.id, actions: { reviewMappings: true, reopen: true } },
    } });
    expect(await run(firstId, "--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      discRecordId: firstId, identificationRevision: String(identified.subjectRevision + 1), resolvedSubjectId: show.id,
      season: { number: 2 }, savedArchives: [{ id: archiveId }],
      page: { items: [{ titleNumber: 1, reviewRequiredDispositions: [{ action: "map", mediaItemId: gap }] }] },
    } });
    access.discIdentification.save({
      discRecordId: firstId, mutationKey: "synthetic-subject-correction", expectedDecisionRevision: identified.decisionRevision + 1,
      identity: { kind: "tv_show", title: "Synthetic Ridge", seasonNumber: 1 },
    });
    expect(await run(firstId, "--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      state: "needs_mapping_review", completedRevisionId: completed.completed!.id,
      season: { state: "subject_unresolved" },
      page: { items: [
        { titleNumber: 1, state: "needs_mapping_review", completedDispositions: [{ action: "map", mediaItemId: gap }] },
        { kind: "legacy_issue", reason: "unsupported_tv_chapters" },
      ] },
    } });
    expect(await fixture.run(["disc-identification", "save", firstId, "--key", "synthetic-correct-to-movie", "--json",
      JSON.stringify({ expectedDecisionRevision: identified.decisionRevision + 2, kind: "movie", title: "Synthetic Ridge Film" }),
    ])).toMatchObject({ exitCode: 0, result: { discRecordId: firstId, identity: { kind: "movie" } } });
    expect(await fixture.run(["disc-identification", "show", firstId])).toMatchObject({ exitCode: 0, result: {
      cataloging: { mappingReviewReason: "identification_changed", completedRevisionId: completed.completed!.id },
    } });
    const otherShowTitle = "Synthetic Signal Station";
    const provider = await fixture.run(["disc-identification", "search", firstId, "--query", otherShowTitle, "--source", "provider"], {
      search: async () => [{ id: 255, kind: "tv_show", title: otherShowTitle, year: null }],
      getTvDetails: vi.fn(), getTvSeason: vi.fn(),
    });
    expect(provider.exitCode).toBe(0);
    const [otherShow] = (provider.result as DiscIdentificationSearch).provider.candidates;
    expect(await fixture.run(["disc-identification", "save", firstId, "--key", "synthetic-correct-to-provider-show", "--json",
      JSON.stringify({ expectedDecisionRevision: identified.decisionRevision + 3, candidate: otherShow!.selection, seasonNumber: 3 }),
    ])).toMatchObject({ exitCode: 0, result: {
      discRecordId: firstId, identity: { subject: { source: "tmdb", id: 255 }, seasonNumber: 3 },
    } });
    expect(await fixture.run(["disc-identification", "show", firstId])).toMatchObject({ exitCode: 0, result: {
      cataloging: { mappingReviewReason: "identification_changed", completedRevisionId: completed.completed!.id },
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("pages a large Season in Episode number order and keeps the exact count", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "large-season" });
    const id = inspection.discRecordId!;
    const title = "Synthetic Observatory";
    const tmdbId = 204;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const season = access.catalog.createMediaItem({
      kind: "season", parentId: show.id, title: "Season 1", seasonNumber: 1,
    });
    for (let episodeNumber = 103; episodeNumber >= 1; episodeNumber--) {
      access.catalog.createMediaItem({ kind: "episode", parentId: season.id, episodeNumber, title: `Episode ${episodeNumber}` });
    }
    identifyShow(access, id, title, tmdbId);
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags], null);
    type Result = { page: { items: { episodeNumber: number }[]; nextCursor: string; previousCursor: string } };
    const first = await run("--limit", "100");
    expect(first).toMatchObject({ exitCode: 0, result: {
      roster: { episodeCount: 103, coveredByOtherDiscs: 0 },
      page: { count: 103, previousCursor: null, nextCursor: expect.any(String) },
    } });
    const { page } = first.result as Result;
    expect(page.items.map(({ episodeNumber }) => episodeNumber)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    const next = await run("--season-id", season.id, "--limit", "100", "--cursor", page.nextCursor);
    expect(next).toMatchObject({ exitCode: 0, result: { page: { count: 103, nextCursor: null } } });
    const tail = (next.result as Result).page;
    expect(tail.items.map(({ episodeNumber }) => episodeNumber)).toEqual([101, 102, 103]);
    expect(await run("--limit", "100", "--cursor", tail.previousCursor)).toEqual(first);
    expect(await run("--collection", "titles", "--cursor", page.nextCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { collection: "titles" } } },
    });
    expect(await run("--season-id", season.id, "--season-number", "1")).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    seedRetainedMediaHierarchy(fixture.databasePath, (legacy) => {
      legacy.prepare("UPDATE media_items SET season_number = NULL WHERE id = ?").run(season.id);
    });
    expect(await run("--season-id", season.id, "--limit", "1")).toMatchObject({ exitCode: 0, result: {
      season: { id: season.id, number: null, name: "Season 1", state: "conflicting", conflictingSeasonIds: [season.id] },
      availability: { mapping: "unavailable" },
      roster: { episodeCount: 103 },
      page: { count: 103, items: [{
        episodeNumber: 1, code: null, coverage: {
          status: "conflicting", conflicts: [{ code: "EPISODE_SEASON_CONFLICT", affectedIds: [expect.any(String), season.id] }],
        },
      }] },
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("projects reviewed proposals and keeps metadata confidence when a draft's sources change", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection: earlier } = inspectSyntheticDvd(access, { driveName: "proposal-earlier" });
    const { inspection: later } = inspectSyntheticDvd(access, { driveName: "proposal-later", titleDurationsSeconds: [2700, 2700] });
    const { inspection: pending } = inspectSyntheticDvd(access, { driveName: "proposal-pending", durationSeconds: 2300 });
    const earlierId = earlier.discRecordId!;
    const id = later.discRecordId!;
    const pendingId = pending.discRecordId!;
    const title = "Synthetic Signal";
    const tmdbId = 251;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, title: "Season 1", seasonNumber: 1 });
    const episode = access.catalog.createMediaItem({
      kind: "episode", parentId: season.id, title: "The Signal", episodeNumber: 1,
    });
    identifyShow(access, earlierId, title, tmdbId);
    identifyShow(access, id, title, tmdbId);
    identifyShow(access, pendingId, title, tmdbId);
    const observed = access.discCatalog.read(id);
    const [feature, menu] = observed.layout!.titles;
    const { rosterRevision } = access.discCatalog.readRoster(season.id);
    const selectedSeason = { seasonId: season.id, expectedRosterRevision: rosterRevision };
    const candidate = {
      discRecordId: id, expected: observed.expected, kind: "tv_show", intent: "save_draft", season: selectedSeason,
      edits: [{
        action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
        target: { episodeId: episode.id },
      }, { action: "dismiss", layoutTitleId: menu!.layoutTitleId, reason: "DVD menu" }],
    } as const;
    const proposalRef = access.discCatalog.recordProposal(candidate);
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags], null);
    expect(await run("--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      draftRevision: null, proposal: { proposalRef }, unresolvedCandidateCount: 2,
      page: { items: [
        { titleNumber: 1, state: "proposed", proposedDispositions: [{ action: "map", target: { episodeId: episode.id } }] },
        { titleNumber: 2, state: "proposed", proposedDispositions: [{ action: "dismiss", reason: "DVD menu" }] },
      ] },
    } });
    expect(await run()).toMatchObject({ exitCode: 0, result: { page: { items: [{
      id: episode.id, coverage: { status: "proposed", currentDisc: { completed: [], draft: null, proposed: [{ action: "map" }] } },
    }] } } });
    access.discCatalog.save({ ...candidate, proposalRef, mutationKey: "synthetic-save-proposal", edits: [] });
    const pendingCatalog = access.discCatalog.read(pendingId);
    const pendingRef = access.discCatalog.recordProposal({
      ...candidate, discRecordId: pendingId, expected: pendingCatalog.expected,
      edits: [{
        ...candidate.edits[0], source: { kind: "whole_title", layoutTitleId: pendingCatalog.layout!.titles[0]!.layoutTitleId },
      }],
    });

    const older = access.discCatalog.read(earlierId);
    access.discCatalog.save({
      discRecordId: earlierId, mutationKey: "synthetic-other-disc-complete", kind: "tv_show", intent: "complete",
      expected: older.expected, season: selectedSeason,
      edits: [{
        action: "map", role: "episode", target: { episodeId: episode.id },
        source: { kind: "whole_title", layoutTitleId: older.layout!.titles[0]!.layoutTitleId },
      }],
    });
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposal: null,
      page: { items: [{
        id: episode.id, metadata: { confidence: "locally_approved", ambiguity: [] },
        coverage: {
          status: "conflicting", otherDiscCount: 1, conflicts: [{ code: "ALTERNATE_SOURCES_CHANGED" }],
          currentDisc: { proposed: [], draft: [{ evidence: { kind: "proposal", proposalRef } }] },
        },
      }] },
    } });
    expect(await fixture.run(["disc-catalog", "show", pendingId], null)).toMatchObject({ exitCode: 0, result: {
      draftRevision: null,
      proposal: { proposalRef: pendingRef, status: "needs_review" },
      page: { items: [{
        id: episode.id, metadata: { confidence: "locally_approved" },
        coverage: { status: "conflicting", conflicts: [{ code: "ALTERNATE_SOURCES_CHANGED" }] },
      }] },
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("names proposed roster entries and matches adopted Episodes by provider identity", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "proposed-roster" });
    const id = inspection.discRecordId!;
    const title = "Synthetic Weather Station";
    const tmdbId = 252;
    identifyShow(access, id, title, tmdbId);
    const observed = access.discCatalog.read(id);
    const layoutTitleId = observed.layout!.titles[0]!.layoutTitleId;
    const snapshot = {
      tvShowTmdbId: tmdbId, seasonNumber: 1, locale: "en-US",
      fetchedAt: "2025-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z",
      entries: [{ entryId: "synthetic-storm", tmdbEpisodeId: 713, episodeNumber: 2, title: "Storm Warning", order: 0 }],
    };
    const snapshotRef = access.discCatalog.recordTmdbRosterSnapshot(snapshot);
    const input = {
      discRecordId: id, expected: observed.expected, kind: "tv_show", intent: "save_draft",
      season: { seasonNumber: 1, create: true }, subject: { create: { title } },
      rosterChanges: { snapshot: { snapshotRef, acceptedEntryIds: ["synthetic-storm"] } },
      edits: [{
        action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId }, target: { clientRef: "synthetic-storm" },
      }],
    } as const;
    const ref = access.discCatalog.recordProposal(input);
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags], null);
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      roster: null,
      proposal: { proposalRef: ref, status: "proposed", episodeCount: 1 },
      page: { availability: "available", count: 1, items: [{
        kind: "proposed_episode", id: null, clientRef: "synthetic-storm", name: "Storm Warning", code: "S01E02",
        provider: { snapshotRef, entry: { tmdbEpisodeId: 713 } },
      }] },
    } });
    expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      page: { items: [{ titleNumber: 1, proposedDispositions: [{
        targetEpisode: { id: null, name: "Storm Warning", episodeNumber: 2, provider: { snapshotRef } },
      }] }] },
    } });
    const adopted = access.discCatalog.save({ ...input, mutationKey: "synthetic-adopt-storm", edits: [] });
    const { episodes: [episode], rosterRevision } = access.discCatalog.readRoster(adopted.seasonId!);
    const continuing = {
      ...input, expected: adopted.expected, subject: undefined,
      season: { seasonId: adopted.seasonId!, expectedRosterRevision: rosterRevision },
    };
    const existingRef = access.discCatalog.recordProposal(continuing);
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      roster: { episodeCount: 1 },
      proposal: { proposalRef: existingRef, episodeCount: 0 },
      page: { count: 1, items: [{
        id: episode!.id, coverage: { status: "proposed", currentDisc: { proposed: [{
          targetEpisode: { id: episode!.id, name: "Storm Warning" },
        }] } },
      }] },
    } });

    const expiredRef = access.discCatalog.recordTmdbRosterSnapshot({ ...snapshot, expiresAt: "2025-02-01T00:00:00.000Z" });
    access.discCatalog.recordProposal({
      ...continuing, rosterChanges: { snapshot: { snapshotRef: expiredRef, acceptedEntryIds: ["synthetic-storm"] } },
    });
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposal: { status: "needs_review", snapshotState: "expired" },
      page: { items: [{
        id: episode!.id, name: "Storm Warning", metadata: { confidence: "locally_approved", provider: { snapshotRef } },
        coverage: { status: "conflicting", conflicts: [{ code: "PROPOSAL_ROSTER_EVIDENCE_UNAVAILABLE" }] },
      }] },
    } });

    const duplicatedNumber = access.discCatalog.recordTmdbRosterSnapshot({
      ...snapshot,
      entries: [{ entryId: "incoming", tmdbEpisodeId: 714, episodeNumber: 2, title: "Incoming", order: 0 }],
    });
    access.discCatalog.recordProposal({
      ...continuing,
      rosterChanges: { snapshot: { snapshotRef: duplicatedNumber, acceptedEntryIds: ["incoming"] } },
      edits: [{ ...input.edits[0], target: { clientRef: "incoming" } }],
    });
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposal: { status: "needs_review", episodeCount: 1 },
      page: { count: 2, items: [
        { kind: "episode", id: episode!.id, name: "Storm Warning", metadata: { confidence: "locally_approved" } },
        { kind: "proposed_episode", name: "Incoming",
          conflicts: [{ code: "EPISODE_NUMBER_CONFLICT", affectedIds: [episode!.id] }], coverage: { status: "conflicting" } },
      ] },
    } });

    const elsewhere = access.discCatalog.recordTmdbRosterSnapshot({ ...snapshot, seasonNumber: 2 });
    access.discCatalog.recordProposal({
      ...continuing, season: { seasonNumber: 2, create: true },
      rosterChanges: { snapshot: { snapshotRef: elsewhere, acceptedEntryIds: ["synthetic-storm"] } },
    });
    expect(await run("--season-number", "2")).toMatchObject({ exitCode: 0, result: {
      proposal: { status: "needs_review", episodeCount: 1 },
      page: { items: [{
        kind: "proposed_episode", name: "Storm Warning",
        conflicts: [{ code: "EPISODE_PROVIDER_IDENTITY_CONFLICT", affectedIds: [episode!.id] }],
      }] },
    } });

    // A retained Episode can predate the requirement for an approved number.
    seedRetainedMediaHierarchy(fixture.databasePath, (legacy) => {
      legacy.prepare("UPDATE media_items SET episode_number = NULL WHERE id = ?").run(episode!.id);
    });
    const malformedRoster = access.discCatalog.readRoster(adopted.seasonId!);
    const malformed = { ...continuing, season: { seasonId: adopted.seasonId!, expectedRosterRevision: malformedRoster.rosterRevision } };
    const direct = { ...malformed, rosterChanges: undefined, edits: [{
      ...input.edits[0], target: { episodeId: episode!.id },
    }] };
    const conflict = { code: "EPISODE_NUMBER_MISSING", affectedIds: [episode!.id] };
    for (const proposal of [direct, malformed]) {
      const proposalRef = access.discCatalog.recordProposal(proposal);
      expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
        proposal: { proposalRef, status: "needs_review" },
        page: { items: [{ state: "needs_mapping_review", proposedDispositions: [{
          targetNeedsReview: true, targetEpisode: { id: episode!.id, episodeNumber: null, conflicts: [conflict] },
        }] }] },
      } });
      expect(await run()).toMatchObject({ exitCode: 0, result: {
        page: { items: [{ id: episode!.id, metadata: { ambiguity: [conflict] }, coverage: { status: "conflicting" } }] },
      } });
      expect(() => access.discCatalog.save({
        ...proposal, mutationKey: "synthetic-reject-legacy-episode",
      })).toThrow(expect.objectContaining({ code: "TV_HIERARCHY_INVALID" }));
    }
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps conflicting proposal references and invalid dismissals visible in the workspace", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "proposal-reference-review" });
    const discRecordId = inspection.discRecordId!;
    const title = "Synthetic Signal Cabin";
    const tmdbId = 301;
    identifyShow(access, discRecordId, title, tmdbId);
    const { expected, layout } = access.discCatalog.read(discRecordId);
    const { layoutTitleId } = layout!.titles[0]!;
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", discRecordId, ...flags], null);
    const proposal = {
      discRecordId, expected, kind: "tv_show", intent: "save_draft",
      season: { seasonNumber: 1, create: true }, subject: { create: { title } },
      edits: [{ action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId },
        target: { clientRef: "signal" } }],
    } as const;
    const manual = { clientRef: " signal ", episodeNumber: 2, title: "Signal received" };
    const snapshotRef = access.discCatalog.recordTmdbRosterSnapshot({
      tvShowTmdbId: tmdbId, seasonNumber: 1, locale: "en-US",
      fetchedAt: "2025-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z",
      entries: [{ entryId: "signal", tmdbEpisodeId: 701, episodeNumber: 3, title: "Synthetic weather", order: 0 }],
    });
    const firstRef = access.discCatalog.recordProposal({ ...proposal, rosterChanges: { manual: [manual] } });
    expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: firstRef, status: "proposed" },
      page: { items: [{ proposedDispositions: [{
        targetEpisode: { clientRef: "signal", name: "Signal received" }, targetNeedsReview: false,
      }] }] },
    } });
    for (const entry of [
      { manual: [manual, { clientRef: "signal", episodeNumber: 3, title: "Synthetic weather" }] },
      { manual: [manual], snapshot: { snapshotRef, acceptedEntryIds: ["signal"] } },
    ]) {
      const proposalRef = access.discCatalog.recordProposal({ ...proposal, rosterChanges: entry });
      const conflict = { code: "EPISODE_REFERENCE_CONFLICT" };
      expect(await run()).toMatchObject({ exitCode: 0, result: {
        proposal: { proposalRef, status: "needs_review", episodeCount: 2 },
        page: { items: [
          { name: "Signal received", conflicts: [conflict] }, { name: "Synthetic weather", conflicts: [conflict] },
        ] },
      } });
      expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
        page: { items: [{ state: "needs_mapping_review",
          proposedDispositions: [{ targetEpisode: null, targetNeedsReview: true }] }] },
      } });
      expect(() => access.discCatalog.save({
        ...proposal, proposalRef, edits: [], mutationKey: "synthetic-ambiguous-reference",
      })).toThrow(expect.objectContaining({ code: "CATALOG_IDENTITY_CONFLICT" }));
    }

    const dismissal = access.discCatalog.recordProposal({
      ...proposal, edits: [{ action: "dismiss", layoutTitleId, reason: " " }],
    });
    expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: dismissal, status: "needs_review", sourceIssue: { code: "CATALOG_SOURCE_INVALID" } },
      page: { items: [{ layoutTitleId, state: "needs_mapping_review", proposedDispositions: [{ action: "dismiss" }] }] },
    } });
    const extra = access.discCatalog.recordProposal({
      ...proposal, edits: [{ action: "map", role: "bonus_feature", source: { kind: "whole_title", layoutTitleId },
        target: { createExtra: { title: " " } } }],
    });
    expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: extra, status: "needs_review" },
      page: { items: [{ state: "needs_mapping_review", proposedDispositions: [{ targetName: null, targetNeedsReview: true }] }] },
    } });

    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, seasonNumber: 1, title: "Season 1" });
    const episodes = [1, 2].map((episodeNumber) => access.catalog.createMediaItem({
      kind: "episode", parentId: season.id, episodeNumber, title: `Synthetic Episode ${episodeNumber}`,
    }));
    const { rosterRevision } = access.discCatalog.readRoster(season.id);
    const selected = { ...proposal, subject: undefined, season: { seasonId: season.id, expectedRosterRevision: rosterRevision } };
    const overlap = access.discCatalog.recordProposal({
      ...selected, edits: episodes.map(({ id }) => ({ ...proposal.edits[0], target: { episodeId: id } })),
    });
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: overlap, status: "needs_review", sourceIssue: { code: "CATALOG_SOURCE_OVERLAP" } },
      page: { items: episodes.map(({ id }) => ({
        id, coverage: { status: "conflicting", conflicts: [{ code: "PROPOSAL_SOURCE_OVERLAP" }] },
      })) },
    } });

    // This exact provider identity could have been attached to a nested TV Show before migration.
    const parent = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Container" });
    seedRetainedMediaHierarchy(fixture.databasePath, (legacy) => {
      legacy.prepare("UPDATE media_items SET parent_id = ? WHERE id = ?").run(parent.id, show.id);
    });
    const nested = { ...selected, edits: [{ ...proposal.edits[0], target: { episodeId: episodes[0]!.id } }] };
    const nestedRef = access.discCatalog.recordProposal(nested);
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposedSubjectId: show.id, subjectConflict: { code: "CATALOG_SUBJECT_UNAVAILABLE", mediaItemId: show.id },
      availability: { mapping: "unavailable" },
      proposal: { proposalRef: nestedRef, subjectState: "unavailable", status: "needs_review" },
      page: { items: episodes.map(({ id }) => ({
        id, metadata: { ambiguity: [{ code: "EPISODE_SUBJECT_CONFLICT", affectedIds: [id, show.id] }] },
        coverage: { status: "conflicting" },
      })) },
    } });
    expect(() => access.discCatalog.save({
      ...nested, proposalRef: nestedRef, edits: [], mutationKey: "synthetic-unavailable-subject",
    })).toThrow(expect.objectContaining({ code: "CATALOG_IDENTITY_CONFLICT" }));
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses an explicitly proposed local Show and stops offering a consumed proposal", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const original = inspectSyntheticDvd(access, { driveName: "text-identification" }).inspection;
    const localChoice = inspectSyntheticDvd(access, { driveName: "signed-identification", durationSeconds: 2370 }).inspection;
    const originalId = original.discRecordId!;
    const localId = localChoice.discRecordId!;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic North Line" });
    const season = access.catalog.createMediaItem({
      kind: "season", parentId: show.id, seasonNumber: 1, title: "Season 1",
    });
    const episode = access.catalog.createMediaItem({
      kind: "episode", parentId: season.id, episodeNumber: 1, title: "Station One",
    });
    access.catalog.createMediaItem({ kind: "episode", parentId: season.id, episodeNumber: 2, title: "Station Two" });
    access.discIdentification.save({
      discRecordId: originalId, mutationKey: "synthetic-text-identification", expectedDecisionRevision: 0,
      identity: { kind: "tv_show", title: "Unresolved synthetic label", seasonNumber: null },
    });
    const first = access.discCatalog.read(originalId);
    const selectedSeason = { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision };
    const ref = access.discCatalog.recordProposal({
      discRecordId: originalId, expected: first.expected, kind: "tv_show", intent: "save_draft", season: selectedSeason,
      subject: { mediaItemId: show.id },
      edits: [{
        action: "map", role: "episode", target: { episodeId: episode.id },
        source: { kind: "whole_title", layoutTitleId: first.layout!.titles[0]!.layoutTitleId },
      }],
    });
    for (const flags of [[], ["--season-id", season.id]]) {
      expect(await fixture.run(["disc-catalog", "show", originalId, "--limit", "1", ...flags], null)).toMatchObject({ exitCode: 0, result: {
        resolvedSubjectId: null, proposedSubjectId: show.id, season: { id: season.id },
        proposal: { proposalRef: ref }, page: { items: [{ id: episode.id, coverage: { status: "proposed" } }] },
      } });
    }
    const page = await fixture.run(["disc-catalog", "show", originalId, "--season-id", season.id, "--limit", "1"], null);
    const { page: { nextCursor } } = page.result as { page: { nextCursor: string } };
    access.catalog.createMediaItem({ kind: "episode", parentId: season.id, episodeNumber: 3, title: "Station Three" });
    expect(await fixture.run(["disc-catalog", "show", originalId, "--season-id", season.id, "--cursor", nextCursor], null))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { seasonId: season.id } } } });

    const subject = { source: "catalog", id: show.id, kind: "tv_show" } as const;
    const candidate = { discRecordId: localId, expectedDecisionRevision: 0, queryId: "synthetic-query", subject, title: show.title };
    access.discIdentification.save({
      discRecordId: localId, mutationKey: "synthetic-local-identification", expectedDecisionRevision: 0,
      identity: { kind: "tv_show", title: show.title, seasonNumber: 1, subject },
      candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
    });
    const local = access.discCatalog.read(localId);
    const completion = {
      discRecordId: localId, expected: local.expected, kind: "tv_show", intent: "complete",
      season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
      edits: [{ action: "dismiss", layoutTitleId: local.layout!.titles[0]!.layoutTitleId, reason: "Synthetic menu" }],
    } as const;
    const consumed = access.discCatalog.recordProposal(completion);
    access.discCatalog.save({ ...completion, proposalRef: consumed, mutationKey: "synthetic-complete-proposal", edits: [] });
    expect(await fixture.run(["disc-catalog", "show", localId, "--collection", "dispositions"], null)).toMatchObject({
      exitCode: 0, result: {
        state: "completed", proposal: null, availability: { mapping: "open_correction" },
        page: { items: [{
          proposedDispositions: [],
          completedDispositions: [{ evidence: { kind: "proposal", proposalRef: consumed } }],
        }] },
      },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("checks pending edits against the current draft and names proposed extras", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "proposed-title-edit", titleDurationsSeconds: [2700, 2700] });
    const id = inspection.discRecordId!;
    const title = "Synthetic Clifftop";
    const tmdbId = 254;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, title: "Season 1", seasonNumber: 1 });
    const episode = access.catalog.createMediaItem({ kind: "episode", parentId: season.id, title: "A Clear Day", episodeNumber: 1 });
    const extra = access.catalog.createMediaItem({ kind: "bonus_feature", parentId: season.id, title: "Behind the Synthetic Storm" });
    identifyShow(access, id, title, tmdbId);
    const initial = access.discCatalog.read(id);
    const [first, second] = initial.layout!.titles;
    const input = {
      discRecordId: id, expected: initial.expected, kind: "tv_show", intent: "save_draft",
      season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
      edits: [{
        action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId: first!.layoutTitleId },
        target: { episodeId: episode.id },
      }],
    } as const;
    const saved = access.discCatalog.save({ ...input, mutationKey: "synthetic-save-clifftop" });
    const secondMapping = { ...input.edits[0], source: { kind: "whole_title", layoutTitleId: second!.layoutTitleId } } as const;
    access.discCatalog.recordProposal({ ...input, expected: saved.expected, edits: [secondMapping] });
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, ...flags], null);
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposal: { status: "needs_review", sourceIssue: { code: "CATALOG_SOURCE_OVERLAP" } },
      page: { items: [{
        id: episode.id, coverage: { status: "conflicting", conflicts: [{ code: "PROPOSAL_SOURCE_OVERLAP" }] },
      }] },
    } });

    const move = {
      ...input, expected: saved.expected,
      edits: [{ action: "remove_disposition", layoutTitleId: first!.layoutTitleId }, secondMapping, {
        action: "map", role: "bonus_feature", source: { kind: "whole_title", layoutTitleId: first!.layoutTitleId },
        target: { mediaItemId: extra.id },
      }],
    } as const;
    const proposalRef = access.discCatalog.recordProposal(move);
    expect(await run("--collection", "titles")).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef, status: "proposed", sourceIssue: null },
      page: { items: [{ titleNumber: 1, proposedDispositions: [
        { action: "remove_disposition" },
        { action: "map", role: "bonus_feature", targetName: "Behind the Synthetic Storm" },
      ] }, { titleNumber: 2 }] },
    } });
    const withdrawn = access.catalog.createMediaItem({
      kind: "bonus_feature", parentId: season.id, title: "Withdrawn Synthetic Extra",
    });
    const withdrawnRef = access.discCatalog.recordProposal({
      ...move, edits: [move.edits[0], move.edits[1], { ...move.edits[2], target: { mediaItemId: withdrawn.id } }],
    });
    access.catalog.deleteMediaItem(withdrawn.id);
    expect(await run("--collection", "dispositions")).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: withdrawnRef, status: "needs_review" },
      page: { items: [{ titleNumber: 1, state: "needs_mapping_review", proposedDispositions: [
        { action: "remove_disposition" },
        { action: "map", targetName: null, targetNeedsReview: true },
      ] }, { titleNumber: 2 }] },
    } });
    expect(access.discCatalog.save({ ...move, proposalRef, mutationKey: "synthetic-move-episode", edits: [] }))
      .toMatchObject({ draft: { dispositions: [
        { role: "bonus_feature", mediaItemId: extra.id }, { role: "episode", mediaItemId: episode.id },
      ] } });

    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-revise-clifftop-as-text",
      expectedDecisionRevision: access.discIdentification.find(id)!.decisionRevision,
      identity: { kind: "tv_show", title, seasonNumber: 1 },
    });
    const corrected = access.discCatalog.read(id);
    const reselect = {
      ...input, expected: corrected.expected, subject: { mediaItemId: show.id },
    };
    const competingRef = access.discCatalog.recordProposal(reselect);
    expect(await run()).toMatchObject({ exitCode: 0, result: {
      proposedSubjectId: show.id, proposal: { proposalRef: competingRef, status: "needs_review",
        sourceIssue: { code: "CATALOG_SOURCE_OVERLAP", episodeId: episode.id } },
      page: { items: [{ id: episode.id, coverage: { status: "conflicting" } }] },
    } });
    expect(() => access.discCatalog.save({
      ...reselect, proposalRef: competingRef, mutationKey: "synthetic-attempt-duplicate", edits: [],
    })).toThrow(expect.objectContaining({ code: "CATALOG_SOURCE_OVERLAP" }));
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("marks a proposal for a displaced local Show as needing review", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "proposal-show-changed" });
    const id = inspection.discRecordId!;
    const title = "Synthetic Station";
    const tmdbId = 253;
    const proposed = access.catalog.createMediaItem({ kind: "tv_show", title });
    identifyShow(access, id, title, tmdbId);
    const initial = access.discCatalog.read(id);
    const ref = access.discCatalog.recordProposal({
      discRecordId: id, expected: initial.expected, kind: "tv_show", intent: "save_draft",
      season: { seasonNumber: 1, create: true }, subject: { mediaItemId: proposed.id },
      rosterChanges: { manual: [{ clientRef: "synthetic-arrival", episodeNumber: 1, title: "Arrival" }] },
      edits: [{
        action: "map", role: "episode", target: { clientRef: "synthetic-arrival" },
        source: { kind: "whole_title", layoutTitleId: initial.layout!.titles[0]!.layoutTitleId },
      }],
    });
    const canonical = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    expect(await fixture.run(["disc-catalog", "show", id], null)).toMatchObject({ exitCode: 0, result: {
      proposedSubjectId: canonical.id, resolvedSubjectId: null,
      proposal: { proposalRef: ref, status: "needs_review", subjectState: "changed" },
      page: { items: [{ name: "Arrival", coverage: { status: "conflicting" } }] },
    } });

    const first = inspectSyntheticDvd(access, { driveName: "provider-unlinked-proposal", durationSeconds: 1700 }).inspection.discRecordId!;
    const other = inspectSyntheticDvd(access, { driveName: "different-provider-choice", durationSeconds: 1750 }).inspection.discRecordId!;
    const local = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Harbour" });
    identifyShow(access, first, local.title, 256);
    identifyShow(access, other, local.title, 257);
    const pending = access.discCatalog.read(first);
    const saveProposal = {
      discRecordId: first, expected: pending.expected, kind: "tv_show", intent: "save_draft",
      season: { seasonNumber: 1, create: true }, subject: { mediaItemId: local.id },
      rosterChanges: { manual: [{ clientRef: "synthetic-station", episodeNumber: 1, title: "Station" }] },
      edits: [{
        action: "map", role: "episode", target: { clientRef: "synthetic-station" },
        source: { kind: "whole_title", layoutTitleId: pending.layout!.titles[0]!.layoutTitleId },
      }],
    } as const;
    const pendingRef = access.discCatalog.recordProposal(saveProposal);
    access.discCatalog.save({
      discRecordId: other, expected: access.discCatalog.read(other).expected, kind: "tv_show", intent: "save_draft",
      season: { seasonNumber: 2, create: true }, subject: { mediaItemId: local.id },
      mutationKey: "synthetic-other-provider-binding", edits: [],
    });
    expect(await fixture.run(["disc-catalog", "show", first], null)).toMatchObject({ exitCode: 0, result: {
      proposal: { proposalRef: pendingRef, status: "needs_review", subjectState: "changed" },
      page: { items: [{ name: "Station", coverage: { status: "conflicting" } }] },
    } });
    expect(() => access.discCatalog.save({
      ...saveProposal, proposalRef: pendingRef, mutationKey: "synthetic-attempt-provider-conflict", edits: [],
    })).toThrow(/different TMDB identity/);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("checks an earlier Season pass when a recorded proposal would complete the Disc Catalog", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const first = inspectSyntheticDvd(access, {
      driveName: "multi-season-source", titleDurationsSeconds: [2700, 2700],
    }).inspection.discRecordId!;
    const alternate = inspectSyntheticDvd(access, { driveName: "multi-season-alternate" }).inspection.discRecordId!;
    const title = "Synthetic Island";
    const tmdbId = 255;
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const seasons = [1, 2].map((seasonNumber) => access.catalog.createMediaItem({
      kind: "season", parentId: show.id, seasonNumber, title: `Season ${seasonNumber}`,
    }));
    const [firstEpisode, secondEpisode] = seasons.map(({ id }) => access.catalog.createMediaItem({
      kind: "episode", parentId: id, episodeNumber: 1, title: "Arrival",
    }));
    identifyShow(access, first, title, tmdbId);
    identifyShow(access, alternate, title, tmdbId);
    const readPass = (discRecordId: DiscRecordId, seasonIndex: number, titleIndex: number) => {
      const catalog = access.discCatalog.read(discRecordId);
      const seasonId = seasons[seasonIndex]!.id;
      return {
        discRecordId, kind: "tv_show",
        expected: catalog.expected,
        season: { seasonId, expectedRosterRevision: access.discCatalog.readRoster(seasonId).rosterRevision },
        source: { kind: "whole_title", layoutTitleId: catalog.layout!.titles[titleIndex]!.layoutTitleId },
      } as const;
    };
    const { source: firstSource, ...firstPass } = readPass(first, 0, 0);
    access.discCatalog.save({
      ...firstPass, mutationKey: "synthetic-first-season", intent: "save_draft",
      edits: [{ action: "map", role: "episode", source: firstSource, target: { episodeId: firstEpisode!.id } }],
    });
    const titlePages = await Promise.all(["titles", "dispositions"].map(async (collection) => {
      const flags = ["disc-catalog", "show", first, "--limit", "1", "--collection", collection];
      const front = await fixture.run(flags, null);
      const { page: { nextCursor } } = front.result as { page: { nextCursor: string } };
      return { flags, nextCursor };
    }));
    access.catalog.updateMediaItem(firstEpisode!.id, { title: "The Arrival" });
    for (const { flags, nextCursor } of titlePages) {
      expect(await fixture.run([...flags, "--cursor", nextCursor], null)).toMatchObject({
        exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
      });
    }
    const { source: alternateSource, ...alternatePass } = readPass(alternate, 0, 0);
    access.discCatalog.save({
      ...alternatePass, mutationKey: "synthetic-alternate-source", intent: "complete",
      edits: [{ action: "map", role: "episode", source: alternateSource, target: { episodeId: firstEpisode!.id } }],
    });
    const { source: secondSource, ...secondPass } = readPass(first, 1, 1);
    const completion = {
      ...secondPass, intent: "complete",
      edits: [{ action: "map", role: "episode", source: secondSource, target: { episodeId: secondEpisode!.id } }],
    } as const;
    const proposalRef = access.discCatalog.recordProposal(completion);
    expect(await fixture.run(["disc-catalog", "show", first, "--season-number", "2", "--collection", "titles"], null))
      .toMatchObject({ exitCode: 0, result: {
        proposal: { proposalRef, status: "needs_review", overlapConflictCount: 1 },
        page: { items: [
          { titleNumber: 1, state: "needs_mapping_review" },
          { titleNumber: 2, state: "proposed" },
        ] },
      } });
    expect(() => access.discCatalog.save({ ...completion, mutationKey: "synthetic-multi-season-complete", proposalRef, edits: [] }))
      .toThrow(expect.objectContaining({ code: "CATALOG_SOURCE_OVERLAP", details: expect.objectContaining({ episodeId: firstEpisode!.id }) }));
  } finally {
    access.close();
    fixture.dispose();
  }
});
