import { createTmdbCatalogLookup } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { inspectSyntheticDvd } from "../../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support";
import { saveTvCatalogRoute } from "../tv/route";
import { previewDiscCatalogRoute } from "../preview/route";
import { readDiscCatalogRoute } from "../route";
import { readDiscCatalogSuggestionRoute } from "./route";

it("returns the same inspected Episode proposal and argument errors as the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, {
      driveName: "suggestion-parity", volumeLabel: "SYNTHETIC_RAILWAY_S1_E1-E1", durationSeconds: 1500,
    });
    const id = inspection.discRecordId!;
    const subject = { source: "tmdb", kind: "tv_show", id: 500 } as const;
    const candidate = { discRecordId: id, expectedDecisionRevision: 0, queryId: "synthetic-query", subject, title: "Synthetic Railway" };
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify-show", expectedDecisionRevision: 0,
      identity: { subject, kind: "tv_show", title: candidate.title, seasonNumber: 1 },
      candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
    });
    const lookup = createTmdbCatalogLookup({ kind: "api_key", apiKey: "synthetic-key" }, async (url) => {
      return new URL(url).pathname.endsWith("/episode_groups") ? Response.json({ results: [] }) : Response.json({
        id: 501, season_number: 1, episodes: [{ id: 502, name: "Arrival", season_number: 1, episode_number: 1, runtime: 25 }],
      });
    });
    const get = (target: string, query = "") => readDiscCatalogSuggestionRoute(
      new Request(`http://operator.example/api/disc-catalogs/${target}/suggestion?${query}`),
      target, () => access, () => lookup,
    );
    const run = (target: string, ...flags: string[]) => fixture.run(["disc-catalog", "suggest", target, ...flags], lookup);

    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const response = await get(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const payload = await response.json();
    expect(payload).toMatchObject({ status: "proposed", titles: [{ action: "map", episode: { title: "Arrival" } }] });
    expect(payload).toEqual((await run(id)).result);

    const mutationKey = "synthetic-acceptance";
    const submit = (input: unknown, origin = "http://operator.example") => saveTvCatalogRoute(
      new Request(`http://operator.example/api/disc-catalogs/${id}/tv`, {
        method: "POST",
        headers: { "content-type": "application/json", host: "operator.example", origin, "sec-fetch-site": "same-origin" },
        body: JSON.stringify(input),
      }), id, () => access, () => "http://operator.example",
    );
    expect((await submit({ ...payload.acceptance, mutationKey }, "http://untrusted.example")).status).toBe(403);
    const accepted = await submit({ ...payload.acceptance, mutationKey });
    expect(accepted.status).toBe(200);
    const cli = await fixture.run(["disc-catalog", "save-tv", id, "--key", mutationKey, "--json", JSON.stringify(payload.acceptance)]);
    expect(cli.exitCode).toBe(0);
    const committed = await accepted.json();
    expect(committed).toMatchObject({ schemaVersion: 1, completed: { kind: "tv_show" } });
    expect(committed).toEqual(cli.result);
    const retained = await readDiscCatalogRoute(new Request(`http://operator.example/api/disc-catalogs/${id}?collection=titles`), id, () => access);
    expect(await retained.json()).toEqual((await fixture.run(["disc-catalog", "show", id, "--collection", "titles"])).result);

    const completed = access.discCatalog.read(id);
    const draft = access.discCatalog.reopen({
      discRecordId: id, completedRevisionId: completed.completed!.id, expected: completed.expected, mutationKey: "synthetic-reopen",
    });
    const seasonId = committed.seasonId;
    const correction = {
      kind: "tv_show", intent: "complete", expected: draft.expected, edits: [],
      season: { seasonId, expectedRosterRevision: access.discCatalog.readRoster(seasonId).rosterRevision },
    };
    const preview = (input: unknown, origin = "http://operator.example") => previewDiscCatalogRoute(new Request(
      `http://operator.example/api/disc-catalogs/${id}/preview`, {
        method: "POST", headers: { "content-type": "application/json", host: "operator.example", origin },
        body: JSON.stringify(input),
      }), id, () => access, () => "http://operator.example");
    const previewCli = (input: unknown) => fixture.run(["disc-catalog", "preview", id, "--json", JSON.stringify(input)]);
    expect((await preview(correction, "http://untrusted.example")).status).toBe(403);
    const stale = { ...correction, expected: { ...correction.expected, draftRevision: "synthetic-stale" } };
    const rejected = await preview(stale);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual((await previewCli(stale)).result);
    const reviewed = await preview(correction);
    expect(reviewed.status).toBe(200);
    const { previewToken, ...impact } = await reviewed.json();
    expect(previewToken).toEqual(expect.any(String));
    expect(impact.futureOutputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ titleNumber: expect.any(Number), relativePath: expect.stringMatching(/S01E01.*\.mkv$/) }),
    ]));
    expect((await previewCli(correction)).result).toEqual({ ...impact, previewToken: expect.any(String) });
    expect((await submit({ ...correction, mutationKey: "synthetic-corrected", previewToken, acknowledge: true })).status).toBe(200);

    const invalid = await get(id, "seasonNumber=wrong");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await run(id, "--season-number", "wrong")).result);
    expect((await get(id, "seasonNumber=1&seasonNumber=2")).status).toBe(400);
    expect((await get(id, "limit=10")).status).toBe(400);

    const missing = await get("synthetic-missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual((await run("synthetic-missing")).result);
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});
