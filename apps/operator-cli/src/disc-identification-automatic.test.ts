import { createTmdbCatalogLookup, runDiscIdentificationLookup, type DiscIdentificationProvider } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

function workflow() {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const inspect = (volumeLabel: string, driveName = "identification", durationSeconds = 6_000) => {
    const original = inspectSyntheticDvd(access, { driveName, volumeLabel, durationSeconds });
    advance(5_001);
    return { ...original, id: original.inspection.discRecordId! };
  };
  return {
    fixture, access, advance, inspect,
    show: (id: string) => fixture.run(["disc-identification", "show", id]),
    choose: (id: string, action: "save" | "mark-unidentified", input = {}) => fixture.run([
      "disc-identification", action, id, "--key", `synthetic-${action}`, "--json",
      JSON.stringify({ expectedDecisionRevision: 0, ...input }),
    ]),
    close() { vi.useRealTimers(); access.close(); fixture.dispose(); },
  };
}

function movie(id: number, title: string, evidence: Partial<Awaited<ReturnType<DiscIdentificationProvider["searchIdentification"]>>[number]> = {}) {
  return { id, title, kind: "movie" as const, year: null, ...evidence };
}

function provider(search: DiscIdentificationProvider["searchIdentification"], details?: DiscIdentificationProvider["getIdentificationDetails"]) {
  return { searchIdentification: vi.fn(search), getIdentificationDetails: vi.fn(details ?? (async () => null)) };
}

it("coalesces reinsertions and resumes an interrupted exact lookup after reopening SQLite", async () => {
  const w = workflow();
  try {
    const original = w.inspect("PAPER_OBSERVATORY");
    expect(await w.show(original.id)).toMatchObject({ exitCode: 0, result: { lookup: { state: "pending", reason: "queued" } } });
    const reinserted = w.inspect("PAPER_OBSERVATORY", "second-drive");
    expect(reinserted.id).toBe(original.id);
    const firstWorker = w.fixture.openAccess();
    expect(firstWorker.discIdentificationLookup.claim()).toBeTruthy();
    firstWorker.close();
    expect(await w.show(original.id)).toMatchObject({ result: { lookup: { state: "searching" } } });
    const tmdb = provider(async () => [movie(7, "The Paper Observatory", { titleVariant: "Paper Observatory" })]);

    const restarted = w.fixture.openAccess();
    try {
      expect(await runDiscIdentificationLookup(restarted, tmdb)).toBe(false);
      w.advance(90_001);
      expect(await runDiscIdentificationLookup(restarted, tmdb)).toBe(true);
      w.inspect("PAPER_OBSERVATORY", "third-drive");
      expect(await runDiscIdentificationLookup(restarted, tmdb)).toBe(false);
    } finally {
      restarted.close();
    }
    expect(tmdb.searchIdentification.mock.calls.map(([query]) => query)).toEqual(["Paper Observatory"]);
    expect(await w.show(original.id)).toMatchObject({
      result: {
        lookup: { state: "selected", reason: "matched" }, decisionRevision: 0, subjectRevision: 1,
        identity: { title: "The Paper Observatory", subject: { source: "tmdb", id: 7 } },
        provenance: { kind: "automatic", evidence: {
          policyVersion: "disc-identification-v1", decisive: "exact_title", observedLabel: "PAPER_OBSERVATORY",
          queries: ["Paper Observatory"], candidate: { matchedTitle: "Paper Observatory", year: null },
        } },
      },
    });
    expect(await w.choose(original.id, "save", { title: "Operator’s Observatory", kind: "movie" }))
      .toMatchObject({ result: { decisionRevision: 1, subjectRevision: 2, provenance: { kind: "operator" } } });
  } finally {
    w.close();
  }
});

it("uses bounded shorter searches, scoring each alias against the full label", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_LIGHTHOUSE_BEACON_SIGNAL");
    const tmdb = provider(async (query) => query === "Paper Observatory Lighthouse Beacon"
      ? [movie(7, "Paper Observatory Lighthouse Beacon"), movie(8, "Paper Observatory")] : []);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(tmdb.searchIdentification.mock.calls.map(([query]) => query)).toEqual([
      "Paper Observatory Lighthouse Beacon Signal", "Paper Observatory Lighthouse Beacon", "Observatory Lighthouse Beacon Signal",
    ]);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { subject: { id: 7 } }, provenance: { evidence: {
        decisive: "partial_title", candidate: { titleMatch: "partial", wordSimilarity: 0.8 },
      } },
    } });
  } finally { w.close(); }
});

it.each([
  { caseName: "runtime", a: {}, b: {}, runtime: [153, 100], expected: "runtime" },
  { caseName: "popularity", a: { popularity: 3, year: 2021 }, b: { popularity: 13, year: 2001 }, expected: "popularity" },
  { caseName: "recency", a: { popularity: 5, year: 2021, originalDate: "2021-01-24" },
    b: { popularity: 9, year: 2021, originalDate: "2021-10-02" }, expected: "recency" },
  { caseName: "stable provider order", a: {}, b: {}, expected: "provider_order" },
])("records the decisive $caseName evidence", async ({ a, b, expected, runtime }) => {
  const w = workflow();
  try {
    const { id } = w.inspect("HARBOR_LANTERN");
    const titles = [movie(21, "Harbor Lantern", a), movie(22, "Harbor Lantern", b)];
    const tmdb = provider(async () => titles, async ({ id }) => ({
      aliases: [], runtimeMinutes: runtime?.[id - 21] ?? null, seasonNumbers: null,
    }));
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { subject: { id: expected === "provider_order" ? 21 : 22 } },
      provenance: { evidence: { decisive: expected } },
    } });
  } finally { w.close(); }
});

it("resolves a supported Season marker and gives generic labels no title evidence", async () => {
  const w = workflow();
  try {
    const season = w.inspect("TERN_SIGNAL_S01D02");
    const generic = w.inspect("DVD_VIDEO", "generic-disc");
    const tmdb = provider(async () => [
      movie(11, "Tern Signal"),
      { id: 14, kind: "tv_show", title: "The Tern Signal", titleVariant: "Tern Signal", year: null },
    ], async ({ kind }) => ({ aliases: [], runtimeMinutes: null, seasonNumbers: kind === "tv_show" ? [1, 2] : null }));
    await runDiscIdentificationLookup(w.access, tmdb);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(season.id)).toMatchObject({ result: {
      identity: { kind: "tv_show", seasonNumber: 1 }, provenance: { evidence: {
        observed: { seasonNumber: 1, discNumber: 2 }, candidate: { markers: "corroborated" },
      } },
    } });
    expect(await w.show(generic.id)).toMatchObject({ result: {
      identity: null, lookup: { state: "no_match", reason: "no_usable_title" },
    } });
    expect(tmdb.searchIdentification.mock.calls.some(([query]) => /dvd/i.test(query))).toBe(false);
  } finally { w.close(); }
});

it("persists a provider retry budget and leaves manual search and identification available", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("SILENT_QUAY");
    const failing = vi.fn(async () => new Response(null, { status: 503 }));
    const tmdb = createTmdbCatalogLookup({ kind: "bearer_token", bearerToken: "synthetic" }, failing);
    for (let attempt = 0; attempt < 3; attempt++) {
      const worker = w.fixture.openAccess();
      try { expect(await runDiscIdentificationLookup(worker, tmdb)).toBe(true); }
      finally { worker.close(); }
      expect(await runDiscIdentificationLookup(w.access, tmdb)).toBe(false);
      w.advance(5_001);
    }
    expect(failing).toHaveBeenCalledTimes(3);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: null, lookup: { state: "unavailable", reason: "provider_unavailable" },
    } });
    expect(await w.choose(id, "save", { kind: "movie", title: "The Silent Quay" }))
      .toMatchObject({ result: { identity: { title: "The Silent Quay" } } });
  } finally { w.close(); }
});

it.each(["save", "mark-unidentified"] as const)("keeps an explicit %s through a late result and reinsertion", async (action) => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY");
    let resolve!: (results: ReturnType<typeof movie>[]) => void;
    const promise = new Promise<ReturnType<typeof movie>[]>((accept) => { resolve = accept; });
    const tmdb = provider(() => promise);
    const work = runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: { lookup: { state: "searching" } } });
    const manual = action === "save" ? { kind: "movie", title: "Reviewed title" } : {};
    expect(await w.choose(id, action, manual)).toMatchObject({ exitCode: 0 });
    resolve([movie(7, "Paper Observatory")]);
    await work;
    w.inspect("PAPER_OBSERVATORY", "different-drive");
    expect(await runDiscIdentificationLookup(w.access, tmdb)).toBe(false);
    expect(await w.show(id)).toMatchObject({ result: {
      decisionRevision: 1, provenance: { kind: "operator" }, lookup: { reason: "operator_decision" },
      identity: action === "save" ? { title: "Reviewed title" } : null,
    } });
  } finally { w.close(); }
});

it("coalesces a local equivalent with its provider alias and ranks using the label year", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_1992");
    const local = w.access.catalog.createMediaItem({
      kind: "movie", title: "The Observatory of Paper", year: 1992,
      tmdbIdentity: { mediaType: "movie", tmdbId: 51 },
    });
    const tmdb = provider(async () => [
      movie(52, "Paper Observatory", { year: 2012, popularity: 500 }),
      movie(51, "Paper Observatory", { year: 1992, popularity: 1 }),
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { title: "The Observatory of Paper", subject: { source: "catalog", id: local.id } },
      provenance: { evidence: { decisive: "year", observed: { year: 1992 }, candidate: { providerId: 51, yearFit: "corroborated" } } },
    } });
  } finally { w.close(); }
});

it("honors the provider Retry-After across lookups and worker restart", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY");
    w.inspect("CLOCKWORK_ISLAND", "a-different-disc");
    const fetcher = vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    const tmdb = createTmdbCatalogLookup({ kind: "bearer_token", bearerToken: "synthetic" }, fetcher);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: { lookup: { state: "pending", reason: "rate_limited" } } });
    const restarted = w.fixture.openAccess();
    try {
      w.advance(29_999);
      expect(await runDiscIdentificationLookup(restarted, tmdb)).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
      w.advance(2);
      expect(await runDiscIdentificationLookup(restarted, tmdb)).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { restarted.close(); }
  } finally { w.close(); }
});

it("uses a short feature’s runtime without assuming a Movie layout or treating an edition as a Season", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_SPECIAL_EDITION", "short-movie", 62 * 60);
    const tmdb = provider(async () => [movie(7, "Paper Observatory"), movie(8, "Paper Observatory")],
      async ({ id }) => ({ aliases: [], runtimeMinutes: id === 7 ? 110 : 62, seasonNumbers: null }));
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { subject: { id: 8 } }, provenance: { evidence: {
        decisive: "runtime", observed: { seasonNumber: null, layout: "unknown", featureRuntimeSeconds: 3720 },
      } },
    } });
  } finally { w.close(); }
});

it("rules out uncorroborated year contradictions before applying any tie-breaker", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_1992", "year-mismatch", 45 * 60);
    const tmdb = provider(async () => [
      movie(7, "Paper Observatory", { year: 2001 }), movie(8, "Paper Observatory", { year: 2012 }),
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: null, lookup: { state: "no_match", reason: "no_plausible_match" },
    } });
  } finally { w.close(); }
});

it.each([
  { clue: "episodic layout", titleDurationsSeconds: [2400, 2520, 2640, 2700], runtimeMinutes: null },
  { clue: "feature runtime", titleDurationsSeconds: [3720], runtimeMinutes: 125 },
])("leaves a sole exact Movie match unresolved when its $clue conflicts", async ({ titleDurationsSeconds, runtimeMinutes }) => {
  const w = workflow();
  try {
    const { inspection } = inspectSyntheticDvd(w.access, {
      driveName: "contradictory-exact", volumeLabel: "PAPER_OBSERVATORY", titleDurationsSeconds,
    });
    w.advance(5_001);
    const tmdb = provider(async () => [movie(7, "Paper Observatory")],
      async () => ({ aliases: [], runtimeMinutes, seasonNumbers: null }));
    expect(await runDiscIdentificationLookup(w.access, tmdb)).toBe(true);
    expect(await w.show(inspection.discRecordId!)).toMatchObject({ result: {
      identity: null, lookup: { state: "no_match", reason: "no_plausible_match" },
    } });
  } finally { w.close(); }
});

it("compares known release years before falling back to provider order for an undated match", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY");
    const tmdb = provider(async () => [
      movie(7, "Paper Observatory", { year: 2001 }), movie(8, "Paper Observatory", { year: 2012 }),
      movie(9, "Paper Observatory"),
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: { identity: { subject: { id: 8 } } } });
  } finally { w.close(); }
});

it("revalidates a Catalog title changed during provider work", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY");
    const local = w.access.catalog.createMediaItem({
      kind: "movie", title: "An Observatory of Paper", tmdbIdentity: { mediaType: "movie", tmdbId: 7 },
    });
    let completeDetails!: (result: null) => void;
    let detailsStarted!: () => void;
    const started = new Promise<void>((resolve) => { detailsStarted = resolve; });
    const details = new Promise<null>((resolve) => { completeDetails = resolve; });
    const tmdb = provider(async () => [movie(7, "Paper Observatory")], () => {
      detailsStarted();
      return details;
    });
    const work = runDiscIdentificationLookup(w.access, tmdb);
    await started;
    w.access.catalog.updateMediaItem(local.id, { title: "The Observatory of Paper" });
    completeDetails(null);
    await work;
    expect(await w.show(id)).toMatchObject({ result: {
      identity: null, lookup: { state: "pending", reason: "catalog_changed" },
    } });
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { title: "The Observatory of Paper", subject: { source: "catalog", id: local.id } },
    } });
  } finally { w.close(); }
});

it("keeps provider cooldown when a 429 arrives after an explicit operator choice", async () => {
  const w = workflow();
  try {
    const first = w.inspect("PAPER_OBSERVATORY");
    const second = w.inspect("CLOCKWORK_ISLAND", "a-different-disc");
    let respond!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { respond = resolve; });
    const tmdb = createTmdbCatalogLookup({ kind: "bearer_token", bearerToken: "synthetic" }, () => response);
    const work = runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.choose(first.id, "mark-unidentified")).toMatchObject({ exitCode: 0 });
    respond(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    await work;
    expect(await runDiscIdentificationLookup(w.access, tmdb)).toBe(false);
    expect(await w.show(second.id)).toMatchObject({ result: { lookup: { state: "pending", reason: "queued" } } });
    expect(await w.show(first.id)).toMatchObject({ result: { lookup: { reason: "operator_decision" }, identity: null } });
  } finally { w.close(); }
});

it("treats Special as a title word and accepts a unique exact match when optional details fail", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("SPECIAL_DELIVERY");
    const tmdb = provider(async () => [movie(41, "Special Delivery")], async () => {
      throw new Error("Synthetic details outage");
    });
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { title: "Special Delivery" }, provenance: { evidence: {
        observed: { seasonNumber: null }, candidate: { titleMatch: "exact", runtimeFit: "unknown" },
      } },
    } });
    expect(tmdb.searchIdentification.mock.calls.map(([query]) => query)).toEqual(["Special Delivery"]);
  } finally { w.close(); }
});

it("rechecks Season support for a Catalog show found through a provider alias", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("TERN_SIGNAL_S02D01");
    const show = w.access.catalog.createMediaItem({
      kind: "tv_show", title: "Signal from the Terns", tmdbIdentity: { mediaType: "tv_show", tmdbId: 7 },
    });
    const addSeason = () => w.access.catalog.createMediaItem({
      kind: "season", title: "Second Season", parentId: show.id, seasonNumber: 2,
    });
    const original = addSeason();
    let completeDetails!: (result: null) => void;
    let detailsStarted!: () => void;
    const started = new Promise<void>((resolve) => { detailsStarted = resolve; });
    const details = new Promise<null>((resolve) => { completeDetails = resolve; });
    const tmdb = provider(async () => [
      { id: 7, kind: "tv_show", title: "Tern Signal", year: null },
    ], () => {
      detailsStarted();
      return details;
    });
    const work = runDiscIdentificationLookup(w.access, tmdb);
    await started;
    w.access.catalog.deleteMediaItem(original.id);
    completeDetails(null);
    await work;
    expect(await w.show(id)).toMatchObject({ result: { identity: null, lookup: { state: "pending", reason: "catalog_changed" } } });
    addSeason();
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { title: "Signal from the Terns", seasonNumber: 2, subject: { id: show.id } },
    } });
  } finally { w.close(); }
});

it("prefers a runtime-compatible partial title over an exact title with a conflicting runtime", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_LIGHTHOUSE_BEACON_SIGNAL");
    const tmdb = provider(async () => [
      movie(7, "Paper Observatory Lighthouse Beacon Signal"), movie(8, "Paper Observatory Lighthouse Beacon"),
    ], async ({ id }) => ({ aliases: [], runtimeMinutes: id === 7 ? 240 : 100, seasonNumbers: null }));
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { subject: { id: 8 } }, provenance: { evidence: {
        decisive: "runtime", candidate: { titleMatch: "partial", runtimeFit: "corroborated" },
      } },
    } });
  } finally { w.close(); }
});

it("applies comparable provider popularity before comparing recency with an unlinked Catalog title", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY");
    w.access.catalog.createMediaItem({ kind: "movie", title: "Paper Observatory", year: 1990 });
    const tmdb = provider(async () => [
      movie(7, "Paper Observatory", { year: 2000, popularity: 500 }),
      movie(8, "Paper Observatory", { year: 2020, popularity: 1 }),
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { subject: { id: 7 } }, provenance: { evidence: { decisive: "recency" } },
    } });
  } finally { w.close(); }
});

it("compares supported Season markers before weaker year evidence within an exact title band", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("TERN_SIGNAL_S02_1992");
    const tmdb = provider(async () => [
      { id: 61, kind: "tv_show", title: "Tern Signal", year: 1993 },
      { id: 62, kind: "tv_show", title: "Tern Signal", year: null },
    ], async ({ id }) => ({ aliases: [], runtimeMinutes: null, seasonNumbers: id === 61 ? [2] : null }));
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { seasonNumber: 2, subject: { id: 61 } },
      provenance: { evidence: { decisive: "markers", candidate: { yearFit: "contradictory" } } },
    } });
  } finally { w.close(); }
});

it("compares explicit disc markers on plausible candidate aliases", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_VOL_2");
    const tmdb = provider(async () => [
      movie(73, "Paper Observatory: Vol. 1"), movie(74, "Paper Observatory: Vol. 2"),
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { title: "Paper Observatory: Vol. 2", subject: { id: 74 } },
      provenance: { evidence: { decisive: "markers", observed: { discNumber: 2 }, candidate: {
        titleMatch: "exact", markerAlias: "Paper Observatory: Vol. 2", discNumber: 2, markers: "corroborated",
      } } },
    } });
  } finally { w.close(); }
});

it("does not let a different explicit part number supply the only title match", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("PAPER_OBSERVATORY_VOL_2");
    const tmdb = provider(async () => [movie(73, "Paper Observatory: Vol. 1")]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: null, lookup: { state: "no_match", reason: "no_plausible_match" },
    } });
  } finally { w.close(); }
});

it("does not let a differently numbered Season supply the only title match", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("TERN_SIGNAL_S02", "season-mismatch", 40 * 60);
    const tmdb = provider(async () => [{ id: 65, kind: "tv_show", title: "Tern Signal Season 1", year: null }],
      async () => ({ aliases: [], runtimeMinutes: null, seasonNumbers: [1] }));
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: null, lookup: { state: "no_match", reason: "no_plausible_match" },
    } });
  } finally { w.close(); }
});

it("does not borrow a corroborating disc number from a conflicting Season alias", async () => {
  const w = workflow();
  try {
    const { id } = w.inspect("TERN_SIGNAL_S02D02_2006", "season-disc-mismatch", 40 * 60);
    const tmdb = provider(async () => [
      { id: 66, kind: "tv_show", title: "Tern Signal", year: 2001, aliases: ["Tern Signal Season 1 Disc 2"] },
      { id: 67, kind: "tv_show", title: "Tern Signal", year: 2006 },
    ]);
    await runDiscIdentificationLookup(w.access, tmdb);
    expect(await w.show(id)).toMatchObject({ result: {
      identity: { seasonNumber: null, subject: { id: 67 } },
      provenance: { evidence: { candidate: { yearFit: "corroborated", markers: "unknown" } } },
    } });
  } finally { w.close(); }
});
