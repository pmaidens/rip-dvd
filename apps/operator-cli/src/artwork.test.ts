import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

const poster = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC", "base64",
);
const transparentLogo = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAAEUlEQVR4nGNgAIL/J1L+g2gAFNADKzRPyPgAAAAASUVORK5CYII=", "base64",
);

function image(file_path: string, iso_639_1: string | null, vote_average = 7, vote_count = 10, width = 1000) {
  return { file_path, iso_639_1, vote_average, vote_count, width, height: width * 1.5 };
}

async function selectSubject(
  fixture: ReturnType<typeof createOperatorWorkflowFixture>,
  id: string,
  title: string,
  seasonNumber?: number,
) {
  const search = await fixture.run(["disc-identification", "search", id, "--query", title, "--source", "local"]);
  const { local: { candidates: [candidate] } } = search.result as { local: { candidates: { selection: unknown }[] } };
  const saved = await fixture.run(["disc-identification", "save", id, "--key", `synthetic-artwork-identity-${id}`, "--json",
    JSON.stringify({ expectedDecisionRevision: 0, candidate: candidate!.selection, seasonNumber })]);
  expect(saved).toMatchObject({ exitCode: 0, result: { identity: { title, seasonNumber: seasonNumber ?? null } } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reevaluates cached automatic art for the shared language and keeps pinned and generic choices", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-language-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
  let providerAvailable = true;
  const allPosters = [
    image("/english.png", "en", 10), image("/untagged.png", null, 9), image("/original.png", "ja", 8),
    image("/french.png", "fr", 5),
  ];
  let posters = allPosters;
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const url = new URL(input);
    if (!providerAvailable) return new Response(null, { status: 503 });
    if (url.pathname === "/3/movie/30") return Response.json({ original_language: "ja", images: {
      posters, logos: [image("/english-logo.png", "en"), image("/french-logo.png", "fr")],
    } });
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w185", "w780", "original"], logo_sizes: ["w500", "original"],
    } });
    if (url.hostname === "image.tmdb.org") {
      const bytes = url.pathname.endsWith("-logo.png") ? transparentLogo : poster;
      return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected synthetic provider URL");
  });

  const changeLanguage = async (expectedRevision: number, language: string) => {
    expect(await fixture.run(["artwork-language", "set", "--key", `synthetic-language-${expectedRevision}`, "--json",
      JSON.stringify({ expectedRevision, language })])).toMatchObject({
      exitCode: 0, result: { language, revision: expectedRevision + 1 },
    });
  };
  try {
    const title = "The Synthetic Observatory";
    access.catalog.createMediaItem({ kind: "movie", title, tmdbIdentity: { mediaType: "movie", tmdbId: 30 } });
    const recordIds = [];
    for (const name of ["automatic", "pinned", "generic"]) {
      const id = inspectSyntheticDvd(access, { driveName: name, volumeLabel: `SYNTHETIC ${name}` }).inspection.discRecordId!;
      await selectSubject(fixture, id, title);
      recordIds.push(id);
    }
    const [automatic, pinned, generic] = recordIds;
    const show = (id = automatic!) => fixture.run(["artwork", "show", id]);
    const showAt = (width: string) => fixture.run(["artwork", "show", automatic!, "--width", width]);
    expect(await showAt("175")).toMatchObject({ exitCode: 0, result: {
      poster: { provenance: { rendition: "w185" } },
    } });
    posters = [image("/unrelated-spanish.png", "es")];
    expect(await showAt("1000")).toMatchObject({ exitCode: 0, result: {
      poster: { provenance: { rendition: "w185" } },
    } });
    posters = allPosters;
    const english = await show();
    expect(english).toMatchObject({ exitCode: 0, result: {
      poster: { provenance: { language: "en" } }, logo: { provenance: { language: "en" } },
    } });
    const { rendered: { posterVersionId: versionId } } = english.result as { rendered: { posterVersionId: string } };
    const review = { expectedSubjectRevision: 1, expectedArtworkRevision: 0 };
    expect(await fixture.run(["artwork", "select", pinned!, "--key", "synthetic-language-pin", "--json",
      JSON.stringify({ ...review, versionId })])).toMatchObject({ exitCode: 0, result: { choice: { kind: "poster", versionId } } });
    expect(await fixture.run(["artwork", "use-generic", generic!, "--key", "synthetic-language-generic", "--json",
      JSON.stringify(review)])).toMatchObject({ exitCode: 0, result: { choice: { kind: "generic" } } });

    providerAvailable = false;
    await changeLanguage(0, "fr");
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      choice: { kind: "default", language: "fr" }, rendered: { posterVersionId: versionId },
      poster: { provenance: { language: "en" } }, logo: { provenance: { language: "en" } },
    } });
    providerAvailable = true;
    const french = await show();
    expect(french).toMatchObject({ exitCode: 0, result: {
      choice: { kind: "default", language: "fr" }, artworkRevision: 0,
      poster: { provenance: { language: "fr" } }, logo: { provenance: { language: "fr" } },
    } });
    expect(await show(pinned)).toMatchObject({ exitCode: 0, result: {
      choice: { kind: "poster", versionId }, rendered: { posterVersionId: versionId }, artworkRevision: 1,
      logo: { provenance: { language: "fr" } },
    } });
    expect(await show(generic)).toMatchObject({ exitCode: 0, result: {
      choice: { kind: "generic" }, artworkRevision: 1, fallbackReason: "generic",
    } });
    expect(await fixture.run(["disc-identification", "show", automatic!])).toMatchObject({
      exitCode: 0, result: { identity: { title } },
    });

    providerAvailable = false;
    expect(await show()).toEqual(french);
    providerAvailable = true;
    posters = allPosters.filter(({ iso_639_1 }) => iso_639_1 === "fr");
    await changeLanguage(1, "ko");
    expect(await showAt("175")).toMatchObject({
      exitCode: 0, result: { poster: { provenance: { language: "en", rendition: "w185" } } },
    });
    expect(await show()).toMatchObject({ result: { poster: { media: { versionId } } } });
    expect(await showAt("1000")).toMatchObject({ result: { poster: { media: { versionId } } } });
    const onlyFrench = posters;
    await changeLanguage(2, "pt");
    posters = [];
    expect(await showAt("175")).toMatchObject({ result: { poster: { state: "available" } } });
    const withdrawnAsset = "/synthetic-withdrawn-portuguese.png";
    const maintenance = new DatabaseSync(fixture.databasePath);
    try {
      maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(withdrawnAsset);
    } finally {
      maintenance.close();
    }
    posters = [image("/english.png", "es"), ...onlyFrench, image(withdrawnAsset, "pt")];
    for (let read = 0; read < 2; read += 1) {
      expect(await show()).toMatchObject({ exitCode: 0, result: {
        poster: { state: "withdrawn" }, rendered: { posterVersionId: null },
      } });
    }
    expect(await showAt("175")).toMatchObject({ result: {
      poster: { state: "withdrawn" }, rendered: { posterVersionId: null },
    } });
    vi.useFakeTimers({ toFake: ["Date"] });
    const month = 31 * 24 * 60 * 60 * 1000;
    vi.setSystemTime(Date.now() + month);
    posters = [image("/english.png", "es"), image("/synthetic-portuguese.png", "pt")];
    const portuguese = await show();
    expect(portuguese).toMatchObject({ exitCode: 0, result: { poster: { provenance: { language: "pt" } } } });
    const missing = (portuguese.result as { rendered: { posterVersionId: string } }).rendered.posterVersionId;
    rmSync(join(dirname(fixture.databasePath), "artwork", "v1", missing.slice(0, 2), missing));
    expect(await show()).toMatchObject({ result: {
      poster: { state: "missing_file" }, rendered: { posterVersionId: null },
    } });
    vi.setSystemTime(Date.now() + month);
    posters = [image("/english.png", "es"), ...onlyFrench, image(withdrawnAsset, "pt")];
    for (let read = 0; read < 2; read += 1) {
      expect(await show()).toMatchObject({ exitCode: 0, result: {
        poster: { state: "withdrawn" }, rendered: { posterVersionId: null },
      } });
    }
    vi.useRealTimers();
    await changeLanguage(3, "da");
    for (let read = 0; read < 2; read += 1) {
      expect(await show()).toMatchObject({ exitCode: 0, result: {
        poster: { state: "no_matching_language" }, rendered: { posterVersionId: null },
      } });
    }
    posters = [image("/unrelated-spanish.png", "es")];
    await changeLanguage(4, "sv");
    const swedishFallback = await show();
    expect(swedishFallback).toMatchObject({ exitCode: 0, result: {
      poster: { provenance: { language: expect.stringMatching(/^(en|fr)$/u) } },
    } });
    const retained = swedishFallback.result as { rendered: { posterVersionId: string } };
    await changeLanguage(5, "es");
    expect(await show()).toMatchObject({ result: { poster: { provenance: { language: "es" } } } });
    await changeLanguage(6, "sv");
    expect(await show()).toMatchObject({ result: { rendered: retained.rendered } });

    posters = allPosters;
    await changeLanguage(7, "de");
    expect(await show()).toMatchObject({ result: { poster: { provenance: { language: null } } } });
    posters = posters.filter(({ iso_639_1 }) => iso_639_1 !== null);
    await changeLanguage(8, "it");
    expect(await show()).toMatchObject({ result: { poster: { provenance: { language: "ja" } } } });
    posters = posters.filter(({ iso_639_1 }) => iso_639_1 !== "ja");
    await changeLanguage(9, "pl");
    expect(await show()).toMatchObject({ result: { poster: { provenance: { language: "en" } } } });
    posters = [];
    await changeLanguage(10, "nl");
    expect(await show()).toMatchObject({ result: { poster: { media: { versionId } } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("chooses the ranked Movie poster and reuses the permitted version across records and revisits", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  const day = 24 * 60 * 60 * 1000;
  const start = new Date("2026-01-01T00:00:00Z").valueOf();
  vi.setSystemTime(start);
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "");
  let providerStatus = 200;
  let omit = false;
  let imageBytes = poster;
  let waitForImage: (() => Promise<void>) | undefined;
  const fetcher = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname === "/3/movie/17") {
      if (providerStatus !== 200) return new Response(null, { status: providerStatus });
      return Response.json({ original_language: "fr", images: { posters: omit ? [image("/alternate-english.png", "en")] : [
        image("/other-language.png", "es", 10), image("/original.png", "fr", 10), image("/untagged.png", null, 10),
        image("/rank-rating.png", "en", 6, 99, 2000), image("/rank-votes.png", "en", 7, 9, 2000),
        image("/rank-resolution.png", "en", 7, 10, 900), image("/zeta.png", "en"), image("/alpha.png", "en"),
      ], logos: [] } });
    }
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w780", "original", "w500"],
    } });
    if (["/t/p/w780/alpha.png", "/t/p/w500/alpha.png", "/t/p/w780/alternate-english.png"].includes(url.pathname)) {
      const bytes = imageBytes;
      await waitForImage?.();
      return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected synthetic provider URL");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const first = inspectSyntheticDvd(access, { driveName: "artwork-first", volumeLabel: "THE TERN SIGNAL" });
    const second = inspectSyntheticDvd(access, { driveName: "artwork-second", volumeLabel: "TERN SIGNAL BONUS" });
    const firstId = first.inspection.discRecordId!;
    const secondId = second.inspection.discRecordId!;
    const show = (id = firstId, flags: string[] = []) => fixture.run(["artwork", "show", id, ...flags]);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      discRecordId: firstId, subjectRevision: 0, poster: { state: "unidentified" },
    } });
    access.catalog.createMediaItem({ kind: "movie", title: "The Tern Signal", tmdbIdentity: { mediaType: "movie", tmdbId: 17 } });
    await selectSubject(fixture, firstId, "The Tern Signal");
    await selectSubject(fixture, secondId, "The Tern Signal");
    expect(await show()).toMatchObject({ exitCode: 0, result: { poster: { state: "permission_unavailable" } } });
    expect(fetcher).not.toHaveBeenCalled();

    vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
    expect(await show(firstId, ["--subject-revision", "0"])).toMatchObject({
      exitCode: 2, result: { error: { code: "ARTWORK_SUBJECT_CHANGED" } },
    });
    const loaded = await show(firstId, ["--subject-revision", "1"]);
    expect(loaded).toMatchObject({ exitCode: 0, result: {
      schemaVersion: 1, discRecordId: firstId, subjectRevision: 1, choice: { kind: "default", language: "en" },
      poster: { state: "available", provenance: { subject: { mediaType: "movie", tmdbId: 17 }, kind: "poster",
        rendition: "w780", language: "en" } }, logo: { state: "no_asset" },
    } });
    const { poster: { media } } = loaded.result as { poster: { media: { versionId: string; url: string } } };
    expect(media.url).toBe(`/api/artwork/media/${media.versionId}`);
    expect(loaded.stdout).not.toMatch(/synthetic-artwork-token|alpha\.png|image\.tmdb\.org|catalog\.sqlite/u);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await show(secondId)).toMatchObject({ exitCode: 0, result: { discRecordId: secondId, poster: { media } } });
    providerStatus = 503;
    expect(await show(firstId, ["--width", "175"])).toEqual(loaded);
    expect(await show(firstId, ["--width", "800"])).toEqual(loaded);
    providerStatus = 200;
    const narrow = await show(firstId, ["--width", "175"]);
    expect(narrow).toMatchObject({ exitCode: 0, result: { poster: {
      state: "available", provenance: { rendition: "w500" },
    } } });
    expect(await show(firstId, ["--width", "242"])).toEqual(narrow);
    expect(fetcher).toHaveBeenCalledTimes(8);

    vi.setSystemTime(start + 30 * day - 1);
    expect(await show()).toEqual(loaded);
    expect(fetcher).toHaveBeenCalledTimes(8);
    vi.setSystemTime(start + 30 * day);
    providerStatus = 503;
    expect(await show()).toMatchObject({ exitCode: 0, result: { poster: { media }, logo: { state: "provider_unavailable" } } });
    expect(fetcher).toHaveBeenCalledTimes(9);
    providerStatus = 200;
    omit = true;
    expect(await show()).toEqual(loaded);
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(await show()).toEqual(loaded);
    expect(fetcher).toHaveBeenCalledTimes(10);

    rmSync(join(dirname(fixture.databasePath), "artwork", "v1", media.versionId.slice(0, 2), media.versionId));
    expect(await show()).toEqual(narrow);
    const narrowId = (narrow.result as { poster: { media: { versionId: string } } }).poster.media.versionId;
    rmSync(join(dirname(fixture.databasePath), "artwork", "v1", narrowId.slice(0, 2), narrowId));
    expect(await show()).toMatchObject({ exitCode: 0, result: { poster: { state: "missing_file" } } });

    // An older refresh can finish after a later refresh has already selected a new version.
    omit = false;
    vi.setSystemTime(start + 60 * day);
    let started!: () => void;
    let release!: () => void;
    const olderStarted = new Promise<void>((resolve) => { started = resolve; });
    const olderHeld = new Promise<void>((resolve) => { release = resolve; });
    waitForImage = () => { started(); return olderHeld; };
    const older = show();
    try {
      await olderStarted;
      waitForImage = undefined;
      vi.setSystemTime(start + 60 * day + 1);
      imageBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR42mO4MzODAYgBD9gDu/N6RXEAAAAASUVORK5CYII=", "base64",
      );
      const newer = await show();
      expect(newer).toMatchObject({ exitCode: 0, result: { poster: { media: {
        versionId: expect.not.stringMatching(media.versionId), height: 2,
      } } } });
      release();
      expect(await older).toEqual(newer);
    } finally {
      release();
    }
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses a selected TV Season poster with a transparent Show logo and falls back to Show artwork", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
  vi.stubEnv("TMDB_API_KEY", "");
  let showStatus = 429;
  let showPosterRateLimited = false;
  let seasonThreeDiscoveries = 0;
  const opaqueLogos = ["opaque-one", "opaque-two", "opaque-three"];
  const fetcher = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname === "/3/tv/62" || url.pathname === "/3/tv/63") {
      if (showStatus !== 200) return new Response(null, { status: showStatus });
      expect(url.searchParams.has("language")).toBe(false);
      return Response.json({ original_language: "fr", images: {
        posters: [image("/show.png", null, 6), image("/original-show.png", "fr", 10)],
        logos: [image("/opaque.jpg", "en", 10),
          ...opaqueLogos.map((name) => image(`/${name}.png`, "en")),
          image("/logo.png", "fr"), image("/other-logo.png", "de", 10)],
      } });
    }
    if (url.pathname === "/3/tv/62/season/0") {
      return Response.json({ images: { posters: [image("/season.png", "fr"), image("/other-season.png", "de", 10)] } });
    }
    if (url.pathname === "/3/tv/62/season/2") return new Response(null, { status: 404 });
    if (url.pathname === "/3/tv/63/season/3") {
      seasonThreeDiscoveries += 1;
      if (seasonThreeDiscoveries > 1) return new Response(null, { status: 503 });
      return Response.json({ images: { posters: [image("/season-three.png", "en")] } });
    }
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w780", "original"],
      logo_sizes: ["w185", "w500", "original"],
    } });
    if (showPosterRateLimited && url.pathname === "/t/p/w780/show.png") return new Response(null, { status: 429 });
    if (["/t/p/w780/show.png", "/t/p/w780/season.png", "/t/p/w780/season-three.png", "/t/p/w500/logo.png",
      ...opaqueLogos.map((name) => `/t/p/w500/${name}.png`)].includes(url.pathname)) {
      return new Response(new Uint8Array(url.pathname.endsWith("/logo.png") ? transparentLogo : poster),
        { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected synthetic provider URL");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour", tmdbIdentity: { mediaType: "tv_show", tmdbId: 62 } });
    async function identifySeason(season?: number) {
      const { inspection } = inspectSyntheticDvd(access, {
        driveName: `artwork-tv-${season}`, volumeLabel: `LANTERN HARBOUR ${season ?? "SHOW"}`,
      });
      const id = inspection.discRecordId!;
      await selectSubject(fixture, id, "Lantern Harbour", season);
      return id;
    }
    const specialsId = await identifySeason(0);
    const missingSeasonId = await identifySeason(2);
    const showId = await identifySeason();
    const show = (id: string) => fixture.run(["artwork", "show", id]);

    expect(await show(specialsId)).toMatchObject({ exitCode: 0, result: {
      poster: { state: "rate_limited" }, logo: { state: "rate_limited" },
    } });
    showStatus = 200;
    const specials = await show(specialsId);
    expect(specials).toMatchObject({ exitCode: 0, result: {
      poster: { state: "available", provenance: { subject: { mediaType: "tv_show", tmdbId: 62, seasonNumber: 0 }, language: "fr" } },
      logo: { state: "available", provenance: { subject: { mediaType: "tv_show", tmdbId: 62 }, language: "fr", rendition: "w500" } },
    } });
    const { logo, poster: seasonPoster } = specials.result as { logo: unknown; poster: { media: { versionId: string } } };
    const seasonFallback = await show(missingSeasonId);
    expect(seasonFallback).toMatchObject({ exitCode: 0, result: {
      poster: { state: "available", provenance: { subject: { mediaType: "tv_show", tmdbId: 62 }, language: null } }, logo,
    } });
    const calls = fetcher.mock.calls.length;
    expect(await show(showId)).toMatchObject({ result: {
      ...(seasonFallback.result as object), discRecordId: showId,
    } });
    expect(fetcher).toHaveBeenCalledTimes(calls);

    const db = new DatabaseSync(fixture.databasePath);
    try {
      db.prepare(`INSERT INTO artwork_withdrawals (provider_asset_id)
        SELECT provider_asset_id FROM artwork_versions WHERE version_id = ?`).run(seasonPoster.media.versionId);
    } finally {
      db.close();
    }
    expect(await show(specialsId)).toMatchObject({ result: {
      ...(seasonFallback.result as object), discRecordId: specialsId,
    } });
    expect(fetcher).toHaveBeenCalledTimes(calls);

    access.catalog.createMediaItem({ kind: "tv_show", title: "Lantern Harbour Returns",
      tmdbIdentity: { mediaType: "tv_show", tmdbId: 63 } });
    const seasonThreeId = inspectSyntheticDvd(access, { driveName: "artwork-cold-season", volumeLabel: "LANTERN HARBOUR RETURNS" })
      .inspection.discRecordId!;
    await selectSubject(fixture, seasonThreeId, "Lantern Harbour Returns", 3);
    showPosterRateLimited = true;
    expect(await fixture.run(["artwork", "options", seasonThreeId])).toMatchObject({ exitCode: 0, result: {
      discovery: { state: "rate_limited" },
      poster: { state: "available", provenance: { subject: { seasonNumber: 3 } } },
    } });
    expect(seasonThreeDiscoveries).toBe(1);
    await show(seasonThreeId);
    expect(seasonThreeDiscoveries).toBe(2);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("saves an exact poster choice per Disc Record and replays the original receipt", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_ARTWORK_COMPOSITION_PERMISSION", "true");
  let currentBytes = poster;
  let providerStatus = 200;
  let imageStatus = 200;
  let automaticPosterStatus = 200;
  let automaticDownloadsRemaining: number | undefined;
  const newer = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR42mO4MzODAYgBD9gDu/N6RXEAAAAASUVORK5CYII=", "base64",
  );
  const fetcher = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (providerStatus !== 200 && url.pathname.startsWith("/3/")) return new Response(null, { status: providerStatus });
    if (url.pathname.startsWith("/3/movie/")) return Response.json({ original_language: "en", images: {
      posters: [image("/automatic.png", "en"), image("/alternate.png", "es")], logos: [],
    } });
    if (url.pathname === "/3/configuration") return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w780", "original"],
    } });
    if (url.pathname.startsWith("/t/p/w780/")) {
      if (imageStatus !== 200) return new Response(null, { status: imageStatus });
      if (url.pathname.endsWith("/automatic.png")) {
        if (automaticPosterStatus !== 200) return new Response(null, { status: automaticPosterStatus });
        if (automaticDownloadsRemaining !== undefined && automaticDownloadsRemaining-- === 0) {
          return new Response(null, { status: 503 });
        }
      }
      return new Response(new Uint8Array(url.pathname.endsWith("/alternate.png") ? currentBytes : poster),
        { headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected synthetic provider URL");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    access.catalog.createMediaItem({
      kind: "movie", title: "The Paper Observatory", tmdbIdentity: { mediaType: "movie", tmdbId: 46 },
    });
    access.catalog.createMediaItem({
      kind: "movie", title: "The Tern Signal", tmdbIdentity: { mediaType: "movie", tmdbId: 17 },
    });
    const first = inspectSyntheticDvd(access, { driveName: "first-choice", volumeLabel: "PAPER OBSERVATORY" }).inspection.discRecordId!;
    const second = inspectSyntheticDvd(access, { driveName: "second-choice", volumeLabel: "PAPER OBSERVATORY BONUS" }).inspection.discRecordId!;
    const other = inspectSyntheticDvd(access, { driveName: "other-subject", volumeLabel: "TERN SIGNAL" }).inspection.discRecordId!;
    await selectSubject(fixture, first, "The Paper Observatory");
    await selectSubject(fixture, second, "The Paper Observatory");
    const search = await fixture.run(["disc-identification", "search", other, "--query", "The Tern Signal", "--source", "provider"], {
      search: async () => [{ title: "The Tern Signal", id: 17, kind: "movie", year: 2001 }],
      getTvDetails: vi.fn(),
      getTvSeason: vi.fn(),
    });
    const { provider: { candidates: [remote] } } = search.result as { provider: { candidates: { selection: unknown }[] } };
    expect(await fixture.run(["disc-identification", "save", other, "--key", "synthetic-provider-identity", "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate: remote!.selection })])).toMatchObject({
      exitCode: 0, result: { subjectRevision: 1, identity: { subject: { source: "tmdb", id: 17 } } },
    });
    const options = (id: string) => fixture.run(["artwork", "options", id, "--subject-revision", "1"]);
    const show = (id = first, width = "704") => fixture.run(["artwork", "show", id, "--width", width]);
    const write = (action: string, id: string, key: string, input: object) =>
      fixture.run(["artwork", action, id, "--key", key, "--json", JSON.stringify(input)]);
    imageStatus = 429;
    expect(await options(other)).toMatchObject({ exitCode: 0, result: {
      discovery: { state: "rate_limited" }, fallbackReason: "rate_limited", options: [],
    } });
    expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname.startsWith("/t/p/"))).toHaveLength(2);
    imageStatus = 200;
    automaticDownloadsRemaining = 1;
    const initial = await options(other);
    expect(initial).toMatchObject({ exitCode: 0, result: {
      fallbackReason: null, poster: { state: "available", provenance: { language: "en" } },
    } });
    expect(automaticDownloadsRemaining).toBe(0);
    automaticDownloadsRemaining = undefined;
    const { poster: { media: initialMedia } } = initial.result as { poster: { media: { versionId: string } } };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    automaticPosterStatus = 503;
    expect(await options(other)).toMatchObject({ exitCode: 0, result: {
      discovery: { state: "fetch_failed" }, poster: { state: "available", media: initialMedia },
    } });
    automaticPosterStatus = 200;
    const requestsBeforeRetry = fetcher.mock.calls.length;
    expect(await show(other)).toMatchObject({ result: { poster: { state: "available", media: initialMedia } } });
    expect(fetcher.mock.calls.length).toBeGreaterThan(requestsBeforeRetry);
    vi.useRealTimers();
    const reviewed = await options(first);
    expect(reviewed).toMatchObject({ exitCode: 0, result: {
      artworkRevision: 0, choice: { kind: "default" }, discovery: { state: "checked" },
      options: [expect.anything(), expect.objectContaining({ provenance: expect.objectContaining({ language: "es" }) })],
    } });
    const { options: [, alternate] } = reviewed.result as { options: { media: { versionId: string } }[] };
    const versionId = alternate!.media.versionId;
    const guards = { expectedSubjectRevision: 1, expectedArtworkRevision: 0 };
    const selection = { ...guards, versionId };
    expect(await write("select", other, "synthetic-wrong-subject", selection)).toMatchObject({
      exitCode: 2, result: { error: { code: "ARTWORK_OPTION_UNAVAILABLE" } },
    });
    const saved = await write("select", first, "synthetic-pin", selection);
    expect(saved).toMatchObject({ exitCode: 0, result: {
      discRecordId: first, subjectRevision: 1, artworkRevision: 1, choice: { kind: "poster", versionId },
      choiceProvenance: { kind: "operator" },
    } });
    expect(await options(second)).toMatchObject({ result: { artworkRevision: 0, choice: { kind: "default" },
      options: expect.arrayContaining([alternate]) } });
    expect(await write("select", second, "synthetic-second-pin", selection)).toMatchObject({ exitCode: 0 });
    expect(await show(second)).toMatchObject({ result: { rendered: { posterVersionId: versionId } } });
    expect(await write("use-generic", second, "synthetic-generic", { ...guards, expectedArtworkRevision: 1 }))
      .toMatchObject({ exitCode: 0 });
    expect(await show(second)).toMatchObject({ result: { choice: { kind: "generic" }, poster: { state: "generic" },
      rendered: { posterVersionId: null, logoVersionId: null } } });
    expect(await write("reset", first, "synthetic-stale-artwork", guards)).toMatchObject({
      exitCode: 2, result: { error: { code: "ARTWORK_REVISION_CHANGED" } },
    });

    currentBytes = newer;
    expect(await options(first)).toMatchObject({ result: { choice: { kind: "poster", versionId },
      poster: { media: { versionId } }, options: expect.arrayContaining([
        expect.objectContaining({ media: expect.objectContaining({ height: 2, versionId: expect.not.stringMatching(versionId) }) }),
      ]) } });
    expect(await show(first, "1600")).toMatchObject({ result: { rendered: { posterVersionId: versionId } } });
    providerStatus = 503;
    expect(await options(first)).toMatchObject({ result: { discovery: { state: "provider_unavailable" },
      poster: { media: { versionId } }, options: expect.arrayContaining([alternate]) } });
    const pinnedPath = join(dirname(fixture.databasePath), "artwork", "v1", versionId.slice(0, 2), versionId);
    rmSync(pinnedPath);
    providerStatus = 200;
    imageStatus = 429;
    expect(await show()).toMatchObject({ result: { fallbackReason: "missing_file", restoration: { state: "rate_limited" } } });
    imageStatus = 503;
    expect(await show()).toMatchObject({ result: { fallbackReason: "missing_file", restoration: { state: "fetch_failed" } } });
    imageStatus = 200;
    expect(await show()).toMatchObject({ result: { choice: { versionId }, poster: { state: "missing_file" },
      restoration: { state: "different_bytes" },
      rendered: { posterVersionId: null, logoVersionId: null } } });
    currentBytes = poster;
    providerStatus = 503;
    expect(await options(first)).toMatchObject({ result: {
      discovery: { state: "provider_unavailable" }, restoration: { state: "restored" }, rendered: { posterVersionId: versionId },
    } });
    providerStatus = 200;
    const db = new DatabaseSync(fixture.databasePath);
    try {
      db.prepare(`INSERT INTO artwork_withdrawals (provider_asset_id)
        SELECT provider_asset_id FROM artwork_versions WHERE version_id = ?`).run(versionId);
    } finally {
      db.close();
    }
    expect(await show()).toMatchObject({ result: { choice: { versionId }, poster: { state: "withdrawn" } } });
    expect(await write("reset", first, "synthetic-reset", { ...guards, expectedArtworkRevision: 1 })).toMatchObject({
      exitCode: 0, result: { artworkRevision: 2, choice: { kind: "default" } },
    });
    expect(await fixture.run(["disc-identification", "mark-unidentified", first, "--key", "synthetic-unidentified",
      "--json", '{"expectedDecisionRevision":1}'])).toMatchObject({ exitCode: 0 });
    expect(await write("use-generic", first, "synthetic-stale-subject", { ...guards, expectedArtworkRevision: 2 })).toMatchObject({
      exitCode: 2, result: { error: { code: "ARTWORK_SUBJECT_CHANGED" } },
    });
    expect(await write("select", first, "synthetic-pin", selection)).toEqual(saved);
    expect(await write("select", first, "synthetic-pin", { ...selection, expectedArtworkRevision: 1 })).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });

    const discovered = await options(other);
    const { options: [remotePoster] } = discovered.result as { options: { media: { versionId: string } }[] };
    const otherVersion = remotePoster!.media.versionId;
    expect(await write("select", other, "synthetic-pin-before-catalog", { ...guards, versionId: otherVersion }))
      .toMatchObject({ exitCode: 0 });
    const catalog = access.discCatalog.save({ discRecordId: other, kind: "movie", intent: "save_draft",
      expected: access.discCatalog.read(other).expected, edits: [], mutationKey: "synthetic-catalog-binding" });
    expect(catalog.identification.subjectRevision).toBe(2);
    expect(await show(other)).toMatchObject({ result: { subjectRevision: 2, artworkRevision: 1,
      choice: { kind: "poster", versionId: otherVersion }, rendered: { posterVersionId: otherVersion } } });
    expect(await write("reset", other, "synthetic-stale-after-catalog", { ...guards, expectedArtworkRevision: 1 }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "ARTWORK_SUBJECT_CHANGED" } } });
    const local = await fixture.run(["disc-identification", "search", other, "--query", "The Tern Signal", "--source", "local"]);
    const { local: { candidates: [linked] } } = local.result as { local: { candidates: { selection: unknown }[] } };
    expect(await fixture.run(["disc-identification", "save", other, "--key", "synthetic-reselect-linked-subject", "--json",
      JSON.stringify({ expectedDecisionRevision: 2, candidate: linked!.selection })])).toMatchObject({
      exitCode: 0, result: { subjectRevision: 3, identity: { subject: { source: "catalog" } } },
    });
    expect(await show(other)).toMatchObject({ result: { subjectRevision: 3, artworkRevision: 1,
      choice: { kind: "poster", versionId: otherVersion }, rendered: { posterVersionId: otherVersion } } });
    expect(await fixture.run(["disc-identification", "mark-unidentified", other, "--key", "synthetic-clear-pinned-subject",
      "--json", '{"expectedDecisionRevision":3}'])).toMatchObject({ exitCode: 0 });
    expect(await show(other)).toMatchObject({ result: { subjectRevision: 4, artworkRevision: 1,
      choice: { kind: "default" }, rendered: { posterVersionId: null } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});
