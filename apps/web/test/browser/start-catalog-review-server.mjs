import { cpSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const standaloneRoot = resolve(".next/standalone");
const standaloneAppRoot = resolve(standaloneRoot, "apps/web");
const staticDestination = resolve(standaloneAppRoot, ".next/static");

mkdirSync(staticDestination, { recursive: true });
cpSync(resolve(".next/static"), staticDestination, { recursive: true });
cpSync(resolve("public"), resolve(standaloneAppRoot, "public"), { recursive: true });

// Only the identification fixture server configures TMDB.
if (process.env.RIP_DVD_TEST_IDENTIFICATION_PROVIDER === "true") {
  process.env.TMDB_API_TOKEN = "synthetic-browser-test-token";
  process.env.TMDB_ARTWORK_PERMISSION = "true";
  const poster = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACwAAABCCAIAAACjGKN8AAAAwUlEQVR42u3WwQ2CQBBAUXrgYAkUwElv1sKFi21QglVYgT1QhB1QAiQkXoRhZll3Fv3J57wvQxamaB5394rpOZ2vjoEAAQIECBB/hhj6bq1ECEEQ4DAjNo8PoBwQYRLoHQZEgEDpAAEiZ0R1a+eyQAgaB8QnyBnx7rtfTCXC6rD9Ow6GUFJC9gkrQnbIVz0mQt8uxOvZRS8LxOJsJERZX6K3+LL8EVMgQIAAAQIECBCpEHtWOibxO5NIFggQOSPcGwETF++1YWVeXAAAAABJRU5ErkJggg==", "base64",
  );
  const fetchUpstream = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "image.tmdb.org") {
      return Promise.resolve(["/t/p/w154/synthetic-tern.png", "/t/p/w154/synthetic-observatory.png"].includes(url.pathname)
        ? new Response(poster, { headers: { "Content-Type": "image/png" } }) : new Response(null, { status: 404 }));
    }
    if (url.hostname !== "api.themoviedb.org") return fetchUpstream(input, init);
    if (url.pathname === "/3/configuration") return Promise.resolve(Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w92", "w154", "w342", "original"],
    } }));
    if (url.pathname === "/3/tv/205") return Promise.resolve(Response.json({ poster_path: "/synthetic-tern.png" }));
    if (url.pathname === "/3/movie/206") return Promise.resolve(Response.json({ poster_path: "/synthetic-observatory.png" }));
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
