import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const gates = process.env.RIP_DVD_IDENTIFICATION_TEST_GATES;
const fetchUpstream = globalThis.fetch;
const fixtures = new Map([
  ["Clockwork Island", { id: 71, title: "The Clockwork Island" }],
  ["Pine Lantern", { id: 72, title: "The Pine Lantern" }],
]);

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.themoviedb.org") return fetchUpstream(input, init);
  if (url.pathname !== "/3/search/multi") return new Response(null, { status: 404 });
  const query = url.searchParams.get("query");
  const candidate = fixtures.get(query);
  if (!candidate) return Response.json({ results: [] });
  while (!existsSync(join(gates, String(candidate.id)))) await setTimeout(30, undefined, { signal: init.signal });
  return Response.json({ results: [{ ...candidate, original_title: query, media_type: "movie" }] });
};
