import { cpSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const standaloneRoot = resolve(".next/standalone");
const standaloneAppRoot = resolve(standaloneRoot, "apps/web");
const staticDestination = resolve(standaloneAppRoot, ".next/static");

mkdirSync(staticDestination, { recursive: true });
cpSync(resolve(".next/static"), staticDestination, { recursive: true });

// Only the identification fixture server configures TMDB.
if (process.env.RIP_DVD_TEST_IDENTIFICATION_PROVIDER === "true") {
  process.env.TMDB_API_TOKEN = "synthetic-browser-test-token";
  const fetchUpstream = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.themoviedb.org") return fetchUpstream(input, init);
    if (url.pathname !== "/3/search/multi") return Promise.resolve(new Response(null, { status: 404 }));
    const query = url.searchParams.get("query");
    if (query === "Silent Quay") return Promise.resolve(new Response(null, { status: 503 }));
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
