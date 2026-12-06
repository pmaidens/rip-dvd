import { createTmdbCatalogLookup } from "@rip-dvd/application";
import type { DataAccess, DiscRecordId, PreviewDiscCatalogInput } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

const showTitle = "Synthetic Railway";
const tmdbId = 120;
const seasonPath = "/3/tv/120/season/1";
const groupListPath = "/3/tv/120/episode_groups";

function provider(episodes: readonly [name: string, runtime: number][], responses: Record<string, unknown> = {}) {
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
      status: "ready",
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
    const saved = access.discCatalog.save({ ...acceptance!, mutationKey: "accept-first-disc" });
    expect(saved.completed?.dispositions).toHaveLength(3);
    expect(saved.completed?.dispositions[0]).toMatchObject({ action: "dismiss", evidence: { kind: "proposal" } });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes.map(({ title }) => title))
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
        status: "ready",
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

    const alternate = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2_ALTERNATE", [1504, 1514]);
    expect((await suggest(fixture, alternate, lookup)).result).toMatchObject({
      status: "manual",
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
    const initial = provider([["One", 24], ["Two", 32]]);
    const first = seedDisc(access, "SYNTHETIC_RAILWAY_S1D1_E1-E1", [1440]);
    const proposal = (await suggest(fixture, first, initial)).result as Suggestion;
    const saved = access.discCatalog.save({ ...proposal.acceptance!, mutationKey: "accept-before-refresh" });
    const two = access.discCatalog.readRoster(saved.seasonId!).episodes[1]!;
    access.catalog.updateMediaItem(two.id, { title: "Local Second Episode", episodeNumber: 9 });
    const later = seedDisc(access, "SYNTHETIC_RAILWAY_S1D2", [1921]);
    const refreshed = provider([], { [seasonPath]: {
      id: 121, season_number: 1, episodes: [
        { id: 201, name: "Revised Provider Title", runtime: 32, episode_number: 1, season_number: 1 },
        { id: 200, name: "One", runtime: 24, episode_number: 2, season_number: 1 },
      ],
    } });
    const result = (await suggest(fixture, later, refreshed)).result as Suggestion;
    expect(result).toMatchObject({
      status: "ready",
      rosterChanges: expect.arrayContaining([expect.objectContaining({
        kind: "metadata_changed", provider: expect.objectContaining({ id: 201, number: 1, title: "Revised Provider Title" }),
        previousProvider: expect.objectContaining({ episodeNumber: 2, title: "Two" }),
        local: { id: two.id, episodeNumber: 9, title: "Local Second Episode" },
      })]),
      titles: [{ action: "map", episode: { title: "Local Second Episode", episodeNumber: 9 } }],
    });
    const accepted = access.discCatalog.save({ ...result.acceptance!, mutationKey: "accept-after-refresh" });
    expect(accepted.completed?.dispositions[0]).toMatchObject({ action: "map", mediaItemId: two.id });
    expect(access.discCatalog.readRoster(saved.seasonId!).episodes[1]).toMatchObject({
      id: two.id, title: "Local Second Episode", episodeNumber: 9,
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
      questions: expect.arrayContaining([expect.objectContaining({ code: "AMBIGUOUS_EPISODE_RUNTIME" })]),
      titles: Array.from({ length: 4 }, () => ({ action: "review" })),
    });
    expect((await suggest(fixture, id, provider([], { [seasonPath]: undefined }))).result).toMatchObject({
      status: "manual", providerState: "unavailable", acceptance: null,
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
      status: "manual", questions: [expect.objectContaining({ code: "CHOOSE_SEASON" })],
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
