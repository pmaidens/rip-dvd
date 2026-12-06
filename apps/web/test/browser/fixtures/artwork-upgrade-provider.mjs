import { readFileSync } from "node:fs";

const statePath = process.env.RIP_DVD_TEST_ARTWORK_PROVIDER_STATE;
if (!statePath) throw new Error("The synthetic artwork provider requires a state file");

const original = readFileSync(new URL("./synthetic-tern-season.png", import.meta.url));
const changed = readFileSync(new URL("./synthetic-tern-logo.png", import.meta.url));
const upstream = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.themoviedb.org" && url.hostname !== "image.tmdb.org") {
    return upstream(input, init);
  }

  const state = readFileSync(statePath, "utf8");
  if (state === "offline") return new Response(null, { status: 503 });
  if (state !== "original" && state !== "changed") {
    throw new Error("Unexpected synthetic artwork provider state");
  }

  if (url.hostname === "api.themoviedb.org" && url.pathname === "/3/movie/625") {
    return Response.json({ original_language: "en", images: {
      posters: [{ file_path: "/synthetic-upgrade.png", iso_639_1: "en", width: 520, height: 780 }],
      logos: [],
    } });
  }
  if (url.hostname === "api.themoviedb.org" && url.pathname === "/3/configuration") {
    return Response.json({ images: {
      secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w780", "original"],
    } });
  }
  if (url.hostname === "image.tmdb.org" && url.pathname === "/t/p/w780/synthetic-upgrade.png") {
    return new Response(state === "original" ? original : changed, { headers: { "Content-Type": "image/png" } });
  }
  return new Response(null, { status: 404 });
};
