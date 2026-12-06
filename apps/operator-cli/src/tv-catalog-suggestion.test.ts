import { createTmdbCatalogLookup } from "@rip-dvd/application";
import type { DataAccess, DiscRecordId, PreviewDiscCatalogInput } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

const showTitle = "Synthetic Railway";
const tmdbId = 120;
const seasonPath = "/3/tv/120/season/1";
const groupListPath = "/3/tv/120/episode_groups";

function provider(episodes: readonly (readonly [name: string, runtime: number])[], responses: Record<string, unknown> = {}) {
  return createTmdbCatalogLookup({ kind: "api_key", apiKey: "synthetic-key" }, async (url) => {
    const { pathname } = new URL(url);
    const data = {
      [seasonPath]: {
        id: 121, season_number: 1, episodes: episodes.map(([name, runtime], index) => ({
          id: 200 + index, name, runtime, episode_number: index + 1, season_number: 1,
        })),
      },
      [groupListPath]: { results: [] },
      ...responses,
    }[pathname];
    return data === undefined ? new Response(null, { status: 503 }) : Response.json(data);
  });
}

function seedDisc(access: DataAccess, label: string, titles: readonly number[], seasonNumber: number | null = 1) {
  const { inspection } = inspectSyntheticDvd(access, {
    driveName: label, volumeLabel: label, titleDurationsSeconds: titles, titleChapters: titles.map((seconds) => seconds <= 3 ? 1 : 2),
  });
  const id = inspection.discRecordId!;
  const subject = { source: "tmdb", kind: "tv_show", id: tmdbId } as const;
  const candidate = { discRecordId: id, expectedDecisionRevision: 0, queryId: "synthetic-query", subject, title: showTitle };
  access.discIdentification.save({
    discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
    identity: { subject, kind: "tv_show", title: showTitle, seasonNumber },
    candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
  });
  return id;
}

type Suggestion = {
  acceptance: PreviewDiscCatalogInput | null;
  status: string;
  proposalRef: string | null;
  titles: unknown[];
  questions: { code: string }[];
  rosterChanges: { kind: string }[];
};

function suggest(fixture: ReturnType<typeof createOperatorWorkflowFixture>, id: DiscRecordId, lookup: ReturnType<typeof provider> | null) {
  return fixture.run(["disc-catalog", "suggest", id], lookup);
}

it("proposes a whole-title mapping and a visible menu dismissal before any archive exists", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E2", [2, 1440, 1500]);
    const result = await suggest(fixture, id, provider([["Arrival", 24], ["Junction", 25], ["Departure", 27]]));
    expect(result.exitCode).toBe(0);
    expect(result.result).toMatchObject({
      status: "proposed",
      titles: [
        { titleNumber: 1, action: "dismiss", evidence: [{ code: "BRIEF_SILENT_CLIP" }] },
        { titleNumber: 2, action: "map", episode: { episodeNumber: 1, title: "Arrival" },
          evidence: expect.arrayContaining([{ code: "DISC_LABEL_EPISODE_RANGE", first: 1, last: 2 }]) },
        { titleNumber: 3, action: "map", episode: { episodeNumber: 2, title: "Junction" } },
      ],
    });
    const { acceptance } = result.result as Suggestion;
    expect(acceptance).not.toBeNull();
    expect(access.discCatalog.read(id)).toMatchObject({ archiveIds: [], completed: null });
    const accept = () => fixture.run(["disc-catalog", "save-tv", id, "--key", "accept-first-disc", "--json", JSON.stringify(acceptance)]);
    const committed = await accept();
    expect(committed.exitCode).toBe(0);
    expect(await accept()).toEqual(committed);
    const saved = access.discCatalog.read(id);
    expect(saved.completed?.dispositions).toHaveLength(3);
    expect(saved.completed?.dispositions[0]).toMatchObject({ action: "dismiss", evidence: { kind: "proposal" } });
    const seasonId = saved.completed?.dispositions.find((item) => item.action === "map")?.seasonId;
    expect(access.discCatalog.readRoster(seasonId!).episodes.map(({ title }) => title))
      .toEqual(["Arrival", "Junction", "Departure"]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses DVD group placement for first, middle and last discs with gaps in catalog coverage", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const lookup = provider([["One", 25], ["Two", 25], ["Three", 25], ["Four", 25], ["Five", 25], ["Six", 25]], {
      [groupListPath]: { results: [{ id: "synthetic-air", type: 1 }, { id: "synthetic-dvd", type: 3 }] },
      "/3/tv/episode_group/synthetic-dvd": {
        id: "synthetic-dvd", type: 3,
        groups: [[202, 200], [204, 201], [203, 205]].map((members, index) => ({
          name: `Disc ${index + 1}`,
          episodes: members.map((id, order) => ({ id, season_number: 1, order })),
        })),
      },
    });
    const run = async (disc: number, expectedNumbers: number[]) => {
      const id = seedDisc(access, `SYNTHETIC_RAILWAY_S1D${disc}_OF_3`, [1500 + disc, 1510 + disc]);
      const result = await suggest(fixture, id, lookup);
      expect(result.exitCode).toBe(0);
      expect(result.result).toMatchObject({
        status: "proposed",
        titles: expectedNumbers.map((episodeNumber, position) => ({
          action: "map", episode: { episodeNumber },
          evidence: expect.arrayContaining([
            { code: "TMDB_DVD_ORDER", groupId: "synthetic-dvd", discNumber: disc, order: position + 1 },
            { code: "OTHER_DISC_COVERAGE", sources: [] },
          ]),
        })),
      });
      return (result.result as Suggestion).acceptance!;
    };
    const first = await run(1, [3, 1]);
    const firstSaved = access.discCatalog.save({ ...first, mutationKey: "accept-disc-one" });
    const last = await run(3, [4, 6]);
    const lastSaved = access.discCatalog.save({ ...last, mutationKey: "accept-disc-three" });
    expect(lastSaved.seasonId).toBe(firstSaved.seasonId);
    const middle = await run(2, [5, 2]);
    const middleSaved = access.discCatalog.save({ ...middle, mutationKey: "accept-disc-two" });
    expect(middleSaved.seasonId).toBe(firstSaved.seasonId);
    const roster = access.discCatalog.readRoster(firstSaved.seasonId!);
    expect(roster.episodes).toHaveLength(6);
    expect(access.discCatalog.readEpisodeCoverage(roster.episodes.map(({ id }) => id))).toHaveLength(6);

    const otherEdition = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_OF_2", [1509, 1519]);
    expect((await suggest(fixture, otherEdition, lookup)).result).toMatchObject({
      acceptance: null, questions: [expect.objectContaining({ code: "DVD_GROUP_DISC_COUNT_CONFLICT" })],
      titles: [{ action: "review" }, { action: "review" }],
    });

    const alternate = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2_ALTERNATE", [1504, 1514]);
    expect((await suggest(fixture, alternate, lookup)).result).toMatchObject({
      status: "unavailable",
      acceptance: null,
      questions: expect.arrayContaining([{ code: "ALTERNATE_EPISODE_SOURCE", message: expect.any(String),
        layoutTitleIds: [expect.any(String)] }]),
      titles: [{ action: "review", episode: { episodeNumber: 5 } }, { action: "review", episode: { episodeNumber: 2 } }],
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps provider drift reviewable and keeps approved local metadata on reused Episodes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const initial = provider([["One", 24], ["Two", 32], ["Three", 43]]);
    const first = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E1", [1440]);
    const proposal = (await suggest(fixture, first, initial)).result as Suggestion;
    const saved = access.discCatalog.save({ ...proposal.acceptance!, mutationKey: "accept-before-refresh" });
    const two = access.discCatalog.readRoster(saved.seasonId!).episodes[1]!;
    access.catalog.updateMediaItem(two.id, { title: "Local Second Episode", episodeNumber: 9 });
    const later = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2", [1921, 2581]);
    const refreshed = provider([], { [seasonPath]: {
      id: 121, season_number: 1, episodes: [
        { id: 201, name: "Revised Provider Title", runtime: 32, episode_number: 1, season_number: 1 },
        { id: 200, name: "One", runtime: 24, episode_number: 2, season_number: 1 },
        { id: 202, name: "Three", runtime: 43, episode_number: 3, season_number: 1 },
      ],
    } });
    const result = (await suggest(fixture, later, refreshed)).result as Suggestion;
    expect(result).toMatchObject({
      status: "proposed",
      rosterChanges: expect.arrayContaining([expect.objectContaining({
        kind: "metadata_changed", provider: expect.objectContaining({ id: 201, number: 1, title: "Revised Provider Title" }),
        previousProvider: expect.objectContaining({ episodeNumber: 2, title: "Two" }),
        local: expect.objectContaining({ id: two.id, episodeNumber: 9, title: "Local Second Episode" }),
      })]),
      titles: [{ action: "map", episode: { title: "Local Second Episode", episodeNumber: 9 } },
        { action: "map", episode: { title: "Three", episodeNumber: 3 } }],
    });
    const accepted = access.discCatalog.save({ ...result.acceptance!, mutationKey: "accept-after-refresh" });
    expect(accepted.completed?.dispositions[0]).toMatchObject({ action: "map", mediaItemId: two.id });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes.find(({ id }) => id === two.id)).toMatchObject({
      id: two.id, title: "Local Second Episode", episodeNumber: 9,
    });

    const labeled = seedDisc(access, "SYNTHETIC_RAILWAY_S1D3_E2-E2", [1915]);
    const reassigned = provider([], { [seasonPath]: {
      id: 121, season_number: 1, episodes: [
        { id: 200, name: "One", runtime: 24, episode_number: 1, season_number: 1 },
        { id: 210, name: "New Identity", runtime: 32, episode_number: 2, season_number: 1 },
        { id: 201, name: "Two", runtime: 32, episode_number: 3, season_number: 1 },
        { id: 202, name: "Three", runtime: 43, episode_number: 4, season_number: 1 },
      ],
    } });
    expect((await suggest(fixture, labeled, reassigned)).result).toMatchObject({
      acceptance: null, questions: expect.arrayContaining([expect.objectContaining({ code: "LABEL_NUMBER_CHANGED" })]),
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("leaves similar runtimes, extras and combined layouts open and falls back during provider failure", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2", [1440, 1460, 2880, 180]);
    const lookup = provider([["One", 24], ["Two", 24], ["Three", 24], ["Four", 24]]);
    expect((await suggest(fixture, id, lookup)).result).toMatchObject({
      status: "needs_review", acceptance: null,
      questions: expect.arrayContaining([expect.objectContaining({ code: "UNCLASSIFIED_TITLES" })]),
      titles: Array.from({ length: 4 }, () => ({ action: "review" })),
    });
    expect((await suggest(fixture, id, provider([], { [seasonPath]: undefined }))).result).toMatchObject({
      status: "unavailable", providerState: "unavailable", acceptance: null,
      questions: [expect.objectContaining({ code: "PROVIDER_UNAVAILABLE" })],
      manualPlacement: { workspace: "titles" },
    });
    expect(access.discCatalog.read(id).unresolvedLayoutTitleIds).toHaveLength(4);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("asks for missing identification details and leaves holes in the provider roster open", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1_E1-E3", [1440, 1800, 2140], null);
    const lookup = provider([], { [seasonPath]: {
      id: 121, season_number: 1, episodes: [
        { id: 200, name: "First", runtime: 24, episode_number: 1, season_number: 1 },
        { id: 203, name: "", runtime: 36, episode_number: 3, season_number: 1 },
      ],
    } });
    expect((await suggest(fixture, id, lookup)).result).toMatchObject({
      status: "unavailable", questions: [expect.objectContaining({ code: "CHOOSE_SEASON" })],
      manualPlacement: { identifyDisc: true, workspace: "titles" },
    });
    const result = await fixture.run(["disc-catalog", "suggest", id, "--season-number", "1"], lookup);
    expect(result.result).toMatchObject({
      status: "needs_review", acceptance: null,
      questions: expect.arrayContaining([
        expect.objectContaining({ code: "PROVIDER_ROSTER_GAPS" }),
        expect.objectContaining({ code: "INCOMPLETE_EPISODE_RANGE" }),
      ]),
      titles: [{ action: "review" }, { action: "review" }, { action: "review" }],
      rosterChanges: [{ kind: "addition" }, { kind: "missing_name" }],
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("keeps a local Episode with an unverified provider match and a suspicious duplicate title layout open", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const show = access.catalog.createMediaItem({
      kind: "tv_show", title: "Locally Named Railway", tmdbIdentity: { mediaType: "tv_show", tmdbId },
    });
    const season = access.catalog.createMediaItem({ kind: "season", title: "First Season", seasonNumber: 1, parentId: show.id });
    const episode = access.catalog.createMediaItem({ kind: "episode", title: "Local Arrival", parentId: season.id, episodeNumber: 1 });
    const lookup = provider([["One", 24], ["Two", 24]]);
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E2", [1440, 1440]);
    expect((await suggest(fixture, id, lookup)).result).toMatchObject({
      acceptance: null,
      questions: expect.arrayContaining([
        expect.objectContaining({ code: "PROVIDER_IDENTITY_CONFLICT" }),
        expect.objectContaining({ code: "DUPLICATE_TITLE_LAYOUT" }),
      ]),
      titles: [{ action: "review" }, { action: "review" }],
      rosterChanges: [{ kind: "identity_conflict", conflictingIds: [episode.id] }, { kind: "addition" }],
    });
    expect(access.discCatalog.readRoster(season.id).episodes).toMatchObject([{ id: episode.id, title: "Local Arrival", provider: null }]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects acceptance after the locally approved Season Roster changes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const lookup = provider([["One", 24], ["Two", 32]]);
    const first = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E1", [1440]);
    const firstProposal = (await suggest(fixture, first, lookup)).result as Suggestion;
    const saved = access.discCatalog.save({ ...firstProposal.acceptance!, mutationKey: "accept-before-later-disc" });
    const later = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2_E2-E2", [1920]);
    const laterProposal = (await suggest(fixture, later, lookup)).result as Suggestion;
    expect(laterProposal.acceptance).not.toBeNull();

    const two = access.discCatalog.readRoster(saved.seasonId!).episodes[1]!;
    access.catalog.updateMediaItem(two.id, { title: "New Local Title" });
    expect(() => access.discCatalog.save({ ...laterProposal.acceptance!, mutationKey: "accept-outdated-proposal" }))
      .toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    expect(access.discCatalog.read(later).completed).toBeNull();
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("refuses a proposal after a successful refresh finds conflicting DVD order", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E2", [1440, 1460]);
    const roster = [["One", 24], ["Two", 24]] as const;
    const first = (await suggest(fixture, id, provider(roster))).result as Suggestion;
    expect(first.acceptance).not.toBeNull();
    const conflicting = provider(roster, {
      [groupListPath]: { results: [{ id: "synthetic-dvd", type: 3 }] },
      "/3/tv/episode_group/synthetic-dvd": {
        id: "synthetic-dvd", type: 3,
        groups: [{ name: "Disc 1", episodes: [
          { id: 201, season_number: 1, order: 0 }, { id: 200, season_number: 1, order: 1 },
        ] }],
      },
    });
    expect((await suggest(fixture, id, conflicting)).result).toMatchObject({
      acceptance: null, questions: [expect.objectContaining({ code: "CONFLICTING_EPISODE_ORDER" })],
      titles: [expect.objectContaining({ action: "review", alternatives: expect.arrayContaining([
        expect.objectContaining({ providerEpisodeId: 201 }),
      ]) }), expect.objectContaining({ action: "review" })],
    });

    const partialOutage = provider(roster, { [groupListPath]: undefined });
    expect((await suggest(fixture, id, partialOutage)).result).toMatchObject({
      acceptance: null, questions: expect.arrayContaining([expect.objectContaining({ code: "PROVIDER_ORDER_UNAVAILABLE" })]),
    });
    const expired = await fixture.run([
      "disc-catalog", "save-tv", id, "--key", "accept-superseded-placement", "--json", JSON.stringify(first.acceptance),
    ]);
    expect(expired).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    expect(access.discCatalog.read(id).completed).toBeNull();
  } finally {
    access.close();
    fixture.dispose();
  }
});

it.each([
  { label: "SYNTHETIC_RAILWAY_S1D1_BONUS", durations: [1500, 2400], roster: [["One", 25], ["Two", 40]] as const, reason: "EXTRAS_DISC_LABEL" },
  { label: "SYNTHETIC_RAILWAY_S1D1_E1-E1", durations: [4], roster: [["One", 1]] as const, reason: "TITLE_LAYOUT_DOES_NOT_MATCH_ORDER" },
  { label: "SYNTHETIC_RAILWAY_S1D1_E1-E2", durations: [1100, 1440, 1450], roster: [["One", 24], ["Two", 24]] as const, reason: "TITLE_LAYOUT_DOES_NOT_MATCH_ORDER" },
  { label: "SYNTHETIC_RAILWAY_S1D1_E1-E2_E2-E3", durations: [1440, 1450], roster: [["One", 24], ["Two", 24], ["Three", 24]] as const, reason: "CONFLICTING_EPISODE_ORDER" },
  { label: "SYNTHETIC_RAILWAY_S1D1_S2D2", durations: [1440, 1450], roster: [["One", 24], ["Two", 24]] as const, reason: "DISC_LABEL_CONTEXT_CONFLICT" },
])("keeps suspicious inspected titles open for $reason", async ({ label, durations, roster, reason }) => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, label, durations);
    expect((await suggest(fixture, id, provider(roster))).result).toMatchObject({
      acceptance: null, questions: [expect.objectContaining({ code: reason })],
      titles: durations.map(() => ({ action: "review" })),
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses reviewed extras to narrow the remaining Episode placement", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const lookup = provider([["One", 24], ["Two", 24], ["Three", 24]]);
    const first = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E1", [1440]);
    const firstProposal = (await suggest(fixture, first, lookup)).result as Suggestion;
    const saved = access.discCatalog.save({ ...firstProposal.acceptance!, mutationKey: "reviewed-extra-first-disc" });
    const roster = access.discCatalog.readRoster(saved.seasonId!);
    const second = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2_E2-E3", [1441, 1450, 1460]);
    expect((await suggest(fixture, second, lookup)).result).toMatchObject({
      acceptance: null, questions: [expect.objectContaining({ code: "TITLE_LAYOUT_DOES_NOT_MATCH_ORDER" })],
    });

    const current = access.discCatalog.read(second);
    access.discCatalog.save({
      discRecordId: second, mutationKey: "reviewed-extra-draft", kind: "tv_show", intent: "save_draft",
      expected: current.expected, season: { seasonId: roster.season.id, expectedRosterRevision: roster.rosterRevision },
      edits: [{
        action: "map", role: "bonus_feature", target: { createExtra: { title: "Behind the Scenes" } },
        source: { kind: "whole_title", layoutTitleId: current.layout!.titles[1]!.layoutTitleId },
      }],
    });
    expect((await suggest(fixture, second, lookup)).result).toMatchObject({
      status: "proposed", acceptance: expect.objectContaining({ intent: "complete" }),
      titles: [{ action: "map", episode: { episodeNumber: 2 } }, { action: "retained" },
        { action: "map", episode: { episodeNumber: 3 } }],
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("saves verified local dispositions through the CLI when the metadata provider is unavailable", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1", [1440, 180]);
    const state = access.discCatalog.read(id);
    const result = await suggest(fixture, id, null);
    expect(result.result).toMatchObject({ status: "unavailable", providerState: "unavailable", acceptance: null });
    const write = {
      kind: "tv_show", intent: "save_draft", expected: state.expected,
      subject: { create: { title: "Verified Local Show" } }, season: { seasonNumber: 1, create: true },
      rosterChanges: { manual: [{ clientRef: "verified-episode", episodeNumber: 1, acceptNumberedPlaceholder: true }] },
      edits: [{
        action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId: state.layout!.titles[0]!.layoutTitleId },
        target: { clientRef: "verified-episode" },
      }],
    };
    const save = (mutationKey: string, input: object) => fixture.run([
      "disc-catalog", "save-tv", id, "--key", mutationKey, "--json", JSON.stringify(input),
    ]);
    const draft = await save("save-local-draft", write);
    expect(draft.exitCode).toBe(0);
    expect(draft.result).toMatchObject({ schemaVersion: 1, archiveIds: [], unresolvedLayoutTitleIds: [state.layout!.titles[1]!.layoutTitleId] });
    const current = access.discCatalog.read(id);
    const mapping = current.draft!.dispositions.find((item) => item.action === "map");
    const season = access.discCatalog.readRoster(mapping!.seasonId!);
    const completed = await save("complete-local-catalog", {
      kind: "tv_show", intent: "complete", expected: current.expected,
      season: { seasonId: season.season.id, expectedRosterRevision: season.rosterRevision },
      edits: [{ action: "dismiss", layoutTitleId: state.layout!.titles[1]!.layoutTitleId, reason: "Verified navigation menu" }],
    });
    expect(completed.exitCode).toBe(0);
    expect(completed.result).toMatchObject({
      schemaVersion: 1, archiveIds: [], completed: { dispositions: [{ action: "map" }, { action: "dismiss" }] },
    });
    expect(season.episodes).toMatchObject([{ title: "Episode 1", missingName: true }]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects explicit adoption of a conflicting provider Season identity", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const id = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E1", [1440]);
    const first = (await suggest(fixture, id, provider([["One", 24]]))).result as Suggestion;
    const saved = access.discCatalog.save({ ...first.acceptance!, mutationKey: "accept-first-season" });
    const second = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2_E2-E2", [1800]);
    const changedSeason = provider([], { [seasonPath]: {
      id: 122, season_number: 1, episodes: [
        { id: 200, name: "One", runtime: 24, episode_number: 1, season_number: 1 },
        { id: 201, name: "New Season Episode", runtime: 30, episode_number: 2, season_number: 1 },
      ],
    } });
    const suggestion = await suggest(fixture, second, changedSeason);
    expect(suggestion.result).toMatchObject({
      acceptance: null, rosterAdoption: null, questions: [expect.objectContaining({ code: "PROVIDER_SEASON_IDENTITY_CHANGED" })],
    });
    const { providerSnapshotRef } = suggestion.result as { providerSnapshotRef: string };
    const roster = access.discCatalog.readRoster(saved.seasonId!);
    const input = {
      kind: "tv_show", intent: "save_draft", expected: access.discCatalog.read(second).expected,
      season: { seasonId: saved.seasonId, expectedRosterRevision: roster.rosterRevision },
      rosterChanges: { snapshot: { snapshotRef: providerSnapshotRef, acceptedEntryIds: ["tmdb-episode-201"] } },
      edits: [],
    };
    expect(await fixture.run([
      "disc-catalog", "save-tv", second, "--key", "try-conflicting-season", "--json", JSON.stringify(input),
    ])).toMatchObject({ exitCode: 2, result: { error: { code: "CATALOG_IDENTITY_CONFLICT", seasonId: saved.seasonId } } });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes).toHaveLength(1);
  } finally {
    access.close();
    fixture.dispose();
  }
});
