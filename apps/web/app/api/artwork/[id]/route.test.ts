import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../operator-cli/src/operator-workflow.test-support";
import { createArtworkMediaResponse } from "../media/[versionId]/route";
import { createDefaultArtworkResponse } from "./route";

it("shares default artwork, guard errors and withdrawal with the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC", "base64",
  );
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  let delayedDiscovery: { started: () => void; wait: Promise<void> } | undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname === "/3/movie/46") {
      delayedDiscovery?.started();
      await delayedDiscovery?.wait;
      return Response.json({ original_language: "en", images: {
        posters: [{ file_path: "/synthetic.png", iso_639_1: "en", width: 1000, height: 1500 }], logos: [],
      } });
    }
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["original", "w780"],
    } });
    if (url.href === "https://image.tmdb.org/t/p/w780/synthetic.png") {
      return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected synthetic provider URL");
  }));
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-intake-artwork" });
    const id = inspection.discRecordId!;
    access.catalog.createMediaItem({
      kind: "movie", title: "The Paper Observatory", tmdbIdentity: { mediaType: "movie", tmdbId: 46 },
    });
    const search = await fixture.run(["disc-identification", "search", id, "--query", "Paper Observatory", "--source", "local"]);
    const { local: { candidates: [candidate] } } = search.result as { local: { candidates: { selection: unknown }[] } };
    expect(await fixture.run(["disc-identification", "save", id, "--key", "synthetic-http-artwork", "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate: candidate!.selection })])).toMatchObject({ exitCode: 0 });
    const http = (query = "subjectRevision=1&width=700", target: string = id) =>
      createDefaultArtworkResponse(new Request(`http://operator.example/api/artwork/${target}?${query}`), target, () => access);
    const cli = (revision = "1", target: string = id) =>
      fixture.run(["artwork", "show", target, "--subject-revision", revision, "--width", "700"]);

    const imageResponse = await http();
    expect(imageResponse.headers.get("Cache-Control")).toBe("no-store");
    const loaded = await imageResponse.json();
    expect(await cli()).toMatchObject({ exitCode: 0, result: loaded });
    expect(loaded).toMatchObject({ discRecordId: id, subjectRevision: 1, poster: { state: "available" }, logo: { state: "no_asset" } });

    const idOnDisk = loaded.poster.media.versionId;
    const media = () => createArtworkMediaResponse(idOnDisk, () => access);
    const image = await media();
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Cache-Control")).toBe("no-store");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
    const db = new DatabaseSync(fixture.databasePath);
    try {
      db.prepare(`INSERT INTO artwork_withdrawals (provider_asset_id)
        SELECT provider_asset_id FROM artwork_versions WHERE version_id = ?`).run(idOnDisk);
    } finally {
      db.close();
    }
    const withdrawal = await (await http()).json();
    expect(withdrawal).toMatchObject({ poster: { state: "withdrawn" } });
    expect(await cli()).toMatchObject({ exitCode: 0, result: withdrawal });
    expect((await media()).status).toBe(404);

    for (const [revision, record, status, code] of [
      ["0", id, 409, "ARTWORK_SUBJECT_CHANGED"], ["-1", id, 400, "INVALID_ARGUMENTS"],
      ["1", "synthetic-unknown-record", 404, "NOT_FOUND"],
    ] as const) {
      const response = await http(`subjectRevision=${revision}`, record);
      expect(response.status).toBe(status);
      const error = await response.json();
      expect(error.error.code).toBe(code);
      expect(await cli(revision, record)).toMatchObject({ exitCode: 2, result: error });
    }
    expect((await http("subjectRevision=1&subjectRevision=1")).status).toBe(400);
    expect((await http("width=2049")).status).toBe(400);
    expect((await http("url=https://operator.example")).status).toBe(400);

    vi.setSystemTime(new Date("2026-02-01T12:00:00Z"));
    let started!: () => void;
    let release!: () => void;
    const discoveryStarted = new Promise<void>((resolve) => { started = resolve; });
    const discoveryHeld = new Promise<void>((resolve) => { release = resolve; });
    delayedDiscovery = { started, wait: discoveryHeld };
    const oldRead = http();
    try {
      await discoveryStarted;
      expect(await fixture.run(["disc-identification", "mark-unidentified", id, "--key", "synthetic-http-clear",
        "--json", '{"expectedDecisionRevision":1}'])).toMatchObject({ exitCode: 0, result: { subjectRevision: 2 } });
    } finally {
      release();
    }
    expect((await oldRead).status).toBe(409);
    const corrected = await (await http("subjectRevision=2")).json();
    expect(corrected).toMatchObject({ discRecordId: id, subjectRevision: 2, poster: { state: "unidentified" } });
    expect(await cli("2")).toMatchObject({ exitCode: 0, result: corrected });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    access.close();
    fixture.dispose();
  }
});
