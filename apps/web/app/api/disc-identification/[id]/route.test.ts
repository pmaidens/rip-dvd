import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runDiscIdentificationLookup } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../operator-cli/src/operator-workflow.test-support";
import { createArtworkMediaResponse } from "../../artwork/media/[versionId]/route";
import { readDiscCatalogRoute } from "../../disc-catalogs/[id]/route";
import { createDiscIdentificationRoute } from "./route";

it("shares poster versions with the CLI and serves the immutable provider bytes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const firstBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC", "base64");
  const newerBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR42mO4MzODAYgBD9gDu/N6RXEAAAAASUVORK5CYII=", "base64");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  let providerDown = false;
  let currentBytes = firstBytes.subarray(0, 48);
  let asset = "/synthetic.png";
  const fetcher = vi.fn(async (input: string | URL) => {
    if (providerDown) return new Response(null, { status: 503 });
    const url = new URL(input);
    if (url.pathname === "/3/tv/62") return Response.json({ poster_path: asset });
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["original", "w154"],
    } });
    if (url.pathname === `/t/p/w154${asset}`) {
      return new Response(new Uint8Array(currentBytes), { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected provider URL");
  });
  vi.stubGlobal("fetch", fetcher);

  try {
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-poster-preview" });
    const id = inspection.discRecordId!;
    const lookup = { search: async () => [{ kind: "tv_show" as const, id: 62, title: "Sparrow Harbour", year: 2021 }],
      getTvDetails: vi.fn(), getTvSeason: vi.fn() };
    const search = (await fixture.run(["disc-identification", "search", id, "--query", "Sparrow Harbour"], lookup)).result as {
      queryId: string; provider: { candidates: { previewHandle: string }[] };
    };
    const { queryId } = search;
    const { previewHandle } = search.provider.candidates[0]!;
    const runPreview = () => fixture.run(["disc-identification", "preview", id, "--query-id", queryId, "--handle", previewHandle]);
    const params = new URLSearchParams({ queryId, preview: previewHandle });
    const httpPreview = () => createDiscIdentificationRoute(
      new Request(`http://operator.example/api/disc-identification/${id}?${params}`), id, () => access,
    );
    const media = (versionId: string) => createArtworkMediaResponse(versionId, () => access);

    expect(await runPreview()).toMatchObject({ exitCode: 0, result: { state: "fetch_failed" } });
    currentBytes = firstBytes;
    const original = (await runPreview()).result as { media: { versionId: string } };
    const originalId = original.media.versionId;
    providerDown = true;
    fetcher.mockClear();
    const response = await httpPreview();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(original);
    expect(fetcher).not.toHaveBeenCalled();

    const image = await media(originalId);
    expect(image.status).toBe(200);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Cache-Control")).toBe("no-store");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(firstBytes);
    expect((await media("../synthetic.png")).status).toBe(404);
    expect((await media("a".repeat(64))).status).toBe(404);

    vi.setSystemTime(new Date("2026-02-01T12:00:00Z"));
    expect(await (await httpPreview()).json()).toEqual(original);
    expect(fetcher).toHaveBeenCalledTimes(1);
    providerDown = false;
    expect(await (await httpPreview()).json()).toEqual(original);
    vi.setSystemTime(new Date("2026-03-10T12:00:00Z"));
    currentBytes = newerBytes;
    const newer = await (await httpPreview()).json();
    expect(newer.media.versionId).not.toBe(originalId);
    expect(newer.provenance.language).toBeNull();
    expect((await runPreview()).result).toEqual(newer);
    expect(Buffer.from(await (await media(originalId)).arrayBuffer())).toEqual(firstBytes);
    expect(Buffer.from(await (await media(newer.media.versionId)).arrayBuffer())).toEqual(newerBytes);

    const cachePath = (id: string) => join(dirname(fixture.databasePath), "artwork", "v1", id.slice(0, 2), id);
    await writeFile(cachePath(newer.media.versionId), firstBytes);
    expect((await media(newer.media.versionId)).status).toBe(404);
    expect(await (await httpPreview()).json()).toEqual(newer);
    expect(Buffer.from(await (await media(newer.media.versionId)).arrayBuffer())).toEqual(newerBytes);

    await unlink(cachePath(originalId));
    expect((await media(originalId)).status).toBe(404);
    await mkdir(cachePath(originalId)); // Make replacing the old version's path fail.
    vi.setSystemTime(new Date("2026-04-11T12:00:00Z"));
    currentBytes = firstBytes;
    expect(await (await httpPreview()).json()).toEqual(newer);
    expect(Buffer.from(await (await media(newer.media.versionId)).arrayBuffer())).toEqual(newerBytes);

    vi.stubEnv("TMDB_ARTWORK_PERMISSION", "");
    expect(await (await httpPreview()).json()).toMatchObject({ state: "permission_unavailable" });
    expect((await media(newer.media.versionId)).status).toBe(404);

    vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
    const maintenance = new DatabaseSync(fixture.databasePath);
    try {
      maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(asset);
    } finally {
      maintenance.close();
    }
    fetcher.mockClear();
    expect(await (await httpPreview()).json()).toMatchObject({ state: "withdrawn" });
    expect(fetcher).toHaveBeenCalledTimes(1); // Discover the provider path but withhold its bytes.
    expect((await media(newer.media.versionId)).status).toBe(404);
    vi.setSystemTime(new Date("2026-05-12T12:00:00Z"));
    asset = "/synthetic-replacement.png";
    expect(await (await httpPreview()).json()).toMatchObject({
      state: "available", media: { versionId: expect.not.stringMatching(newer.media.versionId) },
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    access.close();
    fixture.dispose();
  }
});

it("uses the CLI's persisted decision, revision guard and replay at the HTTP boundary", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const inspected = inspectSyntheticDvd(access, { driveName: "http-identification" });
    const id = inspected.inspection.discRecordId!;
    const origin = "http://operator.example";
    const url = `${origin}/api/disc-identification/${id}`;
    const route = (request: Request) => createDiscIdentificationRoute(request, id, () => access, () => origin);
    const get = (inspection?: string) => route(new Request(inspection ? `${url}?inspection=${inspection}` : url));
    const post = (input: object, requestOrigin = origin) => route(new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: requestOrigin, Host: "operator.example" },
      body: JSON.stringify(input),
    }));
    const run = (action: string, ...flags: string[]) => fixture.run(["disc-identification", action, id, ...flags]);
    const read = await get(inspected.inspection.id);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual((await run("show", "--inspection", inspected.inspection.id)).result);
    expect((await get("synthetic-different-inspection")).status).toBe(404);

    const input = { expectedDecisionRevision: 0, kind: "movie", title: "The Tern Signal" };
    const mutationKey = "synthetic-http-identification";
    const save = { action: "save", mutationKey, ...input };
    expect((await post(save, "http://another.example")).status).toBe(403);
    const invalidSeason = await post({ ...save, seasonNumber: 1 });
    expect(invalidSeason.status).toBe(400);
    expect(await invalidSeason.json()).toEqual(
      (await run("save", "--key", mutationKey, "--json", JSON.stringify({ ...input, seasonNumber: 1 }))).result,
    );

    const longTitle = "a".repeat(501);
    const oversized = await post({ ...save, title: longTitle });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual(
      (await run("save", "--key", mutationKey, "--json", JSON.stringify({ ...input, title: longTitle }))).result,
    );

    access.discInspections.clearCurrent({ opticalDriveId: inspected.drive.id });
    const replacement = inspectSyntheticDvd(access, { driveName: "http-identification", durationSeconds: 1150 });
    const response = await post(save);
    expect(response.status).toBe(200);
    const committed = await response.json();
    expect(await run("save", "--key", mutationKey, "--json", JSON.stringify(input)))
      .toMatchObject({ exitCode: 0, result: committed });
    const identified = await (await get(inspected.inspection.id)).json();
    expect(identified).toEqual((await run("show", "--inspection", inspected.inspection.id)).result);
    expect(identified).toMatchObject({ ...committed, archive: null, cataloging: {
      discRecordId: id, identificationRevision: "1", layoutRevision: expect.any(String),
      draftRevision: null, completedRevisionId: null, actions: { start: true, reviewMappings: false },
    } });
    const catalogUrl = `${origin}/api/disc-catalogs/${id}?collection=titles`;
    const catalog = await readDiscCatalogRoute(new Request(catalogUrl), id, () => access).json();
    expect(catalog).toEqual((await fixture.run(["disc-catalog", "show", id, "--collection", "titles"])).result);
    expect(catalog).toMatchObject({
      ...identified.cataloging, identification: committed.identity, savedArchives: [],
      page: { items: [{ titleNumber: 1, durationSeconds: 2700 }] },
    });
    expect((await get(replacement.inspection.id)).status).toBe(404);

    const stale = await post({ ...save, mutationKey: "synthetic-stale-http" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual(
      (await run("save", "--key", "synthetic-stale-http", "--json", JSON.stringify(input))).result,
    );
    const conflict = await post({ ...save, title: "A Different Film" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

    const clear = { expectedDecisionRevision: 1 };
    const cleared = await run("mark-unidentified", "--key", "synthetic-http-clear", "--json", JSON.stringify(clear));
    expect(cleared.exitCode).toBe(0);
    expect(await (await post({ action: "mark-unidentified", mutationKey: "synthetic-http-clear", ...clear })).json())
      .toEqual(cleared.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("matches CLI search outcomes and candidate validation on the same Disc Record", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-identification-search" });
    const id = inspection.discRecordId!;
    const origin = "http://operator.example";
    const url = `${origin}/api/disc-identification/${id}`;
    access.catalog.createMediaItem({ kind: "tv_show", title: "The Tern Signal", year: 2018 });
    const lookup = {
      async search(query: string) {
        if (query === "Harbour outage") throw new Error("Synthetic provider outage");
        return [{ kind: "movie" as const, id: 62, title: "The Tern Signal", year: 2021 }];
      },
      async getTvDetails() { throw new Error("Unused"); },
      async getTvSeason() { throw new Error("Unused"); },
    };
    const call = (request: Request) => createDiscIdentificationRoute(request, id, () => access, () => origin, () => lookup);
    const get = (query: string, source?: string) => call(new Request(`${url}?${new URLSearchParams({
      query, ...(source ? { source } : {}),
    })}`));
    const runSearch = (query: string, source?: string) => fixture.run([
      "disc-identification", "search", id, "--query", query, ...(source ? ["--source", source] : []),
    ], lookup);
    const found = await get("Tern Signal");
    expect(found.status).toBe(200);
    expect(found.headers.get("Cache-Control")).toBe("no-store");
    const result = await found.json();
    expect(result).toEqual((await runSearch("Tern Signal")).result);
    expect(await (await get("Tern Signal", "local")).json()).toEqual((await runSearch("Tern Signal", "local")).result);
    expect(await (await get("Harbour outage", "provider")).json()).toEqual((await runSearch("Harbour outage", "provider")).result);
    const invalid = await get(" ");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await runSearch(" ")).result);

    const key = "synthetic-candidate-http";
    const save = (candidate: object, expectedDecisionRevision = 0) => call(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Host: "operator.example" },
      body: JSON.stringify({ action: "save", mutationKey: key, expectedDecisionRevision, candidate }),
    }));
    const candidate = result.provider.candidates[0].selection;
    const changed = { ...candidate, title: "Changed title" };
    const rejected = await save(changed);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual((await fixture.run([
      "disc-identification", "save", id, "--key", key, "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate: changed }),
    ], null)).result);

    const valid = await save(candidate);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual((await fixture.run([
      "disc-identification", "save", id, "--key", key, "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate }),
    ], null)).result);
    expect((await save(changed)).status).toBe(409);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("observes automatic lookup transitions and evidence through both adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-automatic", volumeLabel: "CLOCKWORK_ISLAND" });
    vi.setSystemTime(Date.now() + 5001);
    const id = inspection.discRecordId!;
    const url = `http://operator.example/api/disc-identification/${id}`;
    type Candidates = Array<{ id: number; kind: "movie"; title: string; year: null }>;
    let resolve!: (candidates: Candidates) => void;
    const promise = new Promise<Candidates>((accept) => { resolve = accept; });
    const get = async (state: string) => {
      const response = await createDiscIdentificationRoute(new Request(url), id, () => access);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(body).toEqual((await fixture.run(["disc-identification", "show", id])).result);
      expect(body).toMatchObject({ lookup: { state } });
      return body;
    };
    await get("pending");
    const work = runDiscIdentificationLookup(access, {
      searchIdentification: () => promise,
      getIdentificationDetails: async () => null,
    });
    await get("searching");
    resolve([{ id: 71, kind: "movie", title: "Clockwork Island", year: null }]);
    await work;
    expect(await get("selected")).toMatchObject({
      decisionRevision: 0, identity: { title: "Clockwork Island" },
      provenance: { kind: "automatic", evidence: { decisive: "exact_title" } },
    });
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
