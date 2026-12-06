import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const standaloneRoot = resolve(".next/standalone");
const standaloneAppRoot = resolve(standaloneRoot, "apps/web");
const staticDestination = resolve(standaloneAppRoot, ".next/static");

execFileSync("sh", [resolve("../../scripts/copy-standalone-sharp-libraries.sh"), resolve("../.."), standaloneRoot]);
mkdirSync(staticDestination, { recursive: true });
cpSync(resolve(".next/static"), staticDestination, { recursive: true });
cpSync(resolve("public"), resolve(standaloneAppRoot, "public"), { recursive: true });

// Only the identification fixture server configures TMDB.
if (process.env.RIP_DVD_TEST_IDENTIFICATION_PROVIDER === "true") {
  process.env.TMDB_API_TOKEN = "synthetic-browser-test-token";
  process.env.TMDB_ARTWORK_PERMISSION = "true";
  process.env.TMDB_ARTWORK_COMPOSITION_PERMISSION = "true";
  const poster = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACwAAABCCAIAAACjGKN8AAAAwUlEQVR42u3WwQ2CQBBAUXrgYAkUwElv1sKFi21QglVYgT1QhB1QAiQkXoRhZll3Fv3J57wvQxamaB5394rpOZ2vjoEAAQIECBB/hhj6bq1ECEEQ4DAjNo8PoBwQYRLoHQZEgEDpAAEiZ0R1a+eyQAgaB8QnyBnx7rtfTCXC6rD9Ow6GUFJC9gkrQnbIVz0mQt8uxOvZRS8LxOJsJERZX6K3+LL8EVMgQIAAAQIECBCpEHtWOibxO5NIFggQOSPcGwETF++1YWVeXAAAAABJRU5ErkJggg==", "base64",
  );
  const seasonPoster = readFileSync(new URL("./fixtures/synthetic-tern-season.png", import.meta.url));
  const showLogo = readFileSync(new URL("./fixtures/synthetic-tern-logo.png", import.meta.url));
  const providerImages = new Map([
    ["/t/p/w154/synthetic-tern.png", poster],
    ["/t/p/w154/synthetic-observatory.png", poster],
    ...["w92", "w154", "w342", "w780"].map((rendition) => [`/t/p/${rendition}/synthetic-choice-show.png`, poster]),
    ...["w92", "w154", "w342", "w780"].map((rendition) => [`/t/p/${rendition}/synthetic-tern-season.png`, seasonPoster]),
    ...["w92", "w154", "w342", "w780"].map((rendition) => [`/t/p/${rendition}/synthetic-language-en.png`, poster]),
    ...["w92", "w154", "w342", "w780"].map((rendition) => [`/t/p/${rendition}/synthetic-language-fr.png`, seasonPoster]),
    ...["w185", "w500"].map((rendition) => [`/t/p/${rendition}/synthetic-tern-logo.png`, showLogo]),
  ]);
  const fetchUpstream = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "image.tmdb.org") {
      const bytes = providerImages.get(url.pathname);
      return Promise.resolve(bytes
        ? new Response(bytes, { headers: { "Content-Type": "image/png" } }) : new Response(null, { status: 404 }));
    }
    if (url.hostname !== "api.themoviedb.org") return fetchUpstream(input, init);
    if (/^\/3\/tv\/(8101|8102)\/episode_groups$/.test(url.pathname)) {
      return Promise.resolve(Response.json({ results: [] }));
    }
    if (/^\/3\/tv\/(8101|8102)\/season\/2$/.test(url.pathname)) {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    const catalogingShow = /^\/3\/tv\/(8101|8102)\/season\/1$/.exec(url.pathname);
    if (catalogingShow) {
      const id = Number(catalogingShow[1]);
      return Promise.resolve(Response.json({
        id: id * 10, season_number: 1, episodes: [
          { id: id * 10 + 1, name: "The Lantern", season_number: 1, episode_number: 1, runtime: 24 },
          { id: id * 10 + 2, name: "The Bridge", season_number: 1, episode_number: 2, runtime: 25 },
          { id: id * 10 + 3, name: "The Ferry", season_number: 1, episode_number: 3, runtime: 27 },
        ],
      }));
    }
    if (url.pathname === "/3/configuration") return Promise.resolve(Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w92", "w154", "w342", "w780", "original"],
      logo_sizes: ["w185", "w500", "original"],
    } }));
    if (url.pathname === "/3/tv/205") return Promise.resolve(Response.json({
      original_language: "en", poster_path: "/synthetic-tern.png", images: {
        posters: [{ file_path: "/synthetic-choice-show.png", iso_639_1: "en", width: 440, height: 660 }],
        logos: [{ file_path: "/synthetic-tern-logo.png", iso_639_1: "en", width: 480, height: 193 }],
      },
    }));
    if (url.pathname === "/3/tv/205/season/2") return Promise.resolve(Response.json({ images: { posters: [
      { file_path: "/synthetic-tern-season.png", iso_639_1: "en", width: 520, height: 780 },
    ] } }));
    if (url.pathname === "/3/movie/206") return Promise.resolve(Response.json({ poster_path: "/synthetic-observatory.png" }));
    if (url.pathname === "/3/movie/207") return Promise.resolve(Response.json({
      original_language: "en", images: { posters: [
        { file_path: "/synthetic-language-en.png", iso_639_1: "en", width: 440, height: 660 },
        { file_path: "/synthetic-language-fr.png", iso_639_1: "fr", width: 520, height: 780 },
      ], logos: [] },
    }));
    if (url.pathname !== "/3/search/multi") return Promise.resolve(new Response(null, { status: 404 }));
    const query = url.searchParams.get("query");
    if (query === "Silent Quay") return Promise.resolve(new Response(null, { status: 503 }));
    if (query === "Synthetic Harbour desktop" || query === "Synthetic Harbour narrow-mobile") {
      return Promise.resolve(Response.json({ results: [
        { id: query.endsWith("desktop") ? 8101 : 8102, media_type: "tv", name: "Synthetic Harbour" },
      ] }));
    }
    const results = query === "Tern Signal" ? [
      { id: 205, media_type: "tv", name: "The Tern Signal", first_air_date: "2018-04-12", original_name: "Signal of the Terns" },
    ] : query === "Paper Observatory" ? [
      { id: 206, media_type: "movie", title: "The Paper Observatory", release_date: "2019-06-14" },
    ] : [];
    return Promise.resolve(Response.json({ results }));
  };
}

process.chdir(standaloneRoot);
await import(pathToFileURL(resolve(standaloneAppRoot, "server.js")).href);
