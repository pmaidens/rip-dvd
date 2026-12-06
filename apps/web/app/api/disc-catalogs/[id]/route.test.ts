import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../operator-cli/src/operator-workflow.test-support";
import { readDiscCatalogRoute } from "./route";

it("returns identical CLI and HTTP workspace data and validation errors", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-season-workspace" });
    const id = inspection.discRecordId!;
    const run = (target: string, ...flags: string[]) => fixture.run(["disc-catalog", "show", target, ...flags], null);
    const get = (target: string, query: string, getAccess = () => access) =>
      readDiscCatalogRoute(new Request(`http://operator.example/api/disc-catalogs/${target}?${query}`), target, getAccess);

    const page = get(id, "collection=titles&limit=1");
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(await page.json()).toEqual((await run(id, "--collection", "titles", "--limit", "1")).result);

    const invalid = get(id, "limit=101");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await run(id, "--limit", "101")).result);
    const malformedCursor = get(id, "cursor=bad");
    expect(malformedCursor.status).toBe(400);
    expect(await malformedCursor.json()).toEqual((await run(id, "--cursor", "bad")).result);
    const malformedTarget = Buffer.from(JSON.stringify([null, null, null, null, "binding", 1, "next"])).toString("base64url");
    expect(get(id, `cursor=${malformedTarget}`).status).toBe(400);
    expect(get(id, "limit=1&limit=2").status).toBe(400);
    expect(get(id, "unknown=value").status).toBe(400);

    const missing = get("synthetic-unknown-disc", "");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual((await run("synthetic-unknown-disc")).result);

    const unavailable = get(id, "", () => { throw new Error("Synthetic SQLite read failure"); });
    expect(unavailable.status).toBe(503);
    const cliUnavailable = await fixture.run(["disc-catalog", "show", id], null, undefined, {
      openAccess: () => { throw new Error("Synthetic SQLite read failure"); },
    });
    expect(cliUnavailable.exitCode).toBe(1);
    expect(await unavailable.json()).toEqual(cliUnavailable.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses the same revision and stale cursor response after a Season Roster changes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-roster-paging" });
    const id = inspection.discRecordId!;
    const title = "Synthetic Railway";
    const show = access.catalog.createMediaItem({ kind: "tv_show", title });
    const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, title: "Season 1", seasonNumber: 1 });
    const addEpisode = (episodeNumber: number) => access.catalog.createMediaItem({
      kind: "episode", parentId: season.id, title: `Episode ${episodeNumber}`, episodeNumber,
    });
    addEpisode(1);
    addEpisode(2);
    const subject = { source: "catalog", kind: "tv_show", id: show.id } as const;
    const candidate = { discRecordId: id, expectedDecisionRevision: 0, queryId: "synthetic-query", subject, title };
    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-identify-railway", expectedDecisionRevision: 0,
      identity: { subject, kind: "tv_show", title, seasonNumber: 1 },
      candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
    });

    const get = (parameters: URLSearchParams) =>
      readDiscCatalogRoute(new Request(`http://operator.example/api/disc-catalogs/${id}?${parameters}`), id, () => access);
    const run = (...flags: string[]) => fixture.run(["disc-catalog", "show", id, "--limit", "1", ...flags], null);
    const parameters = new URLSearchParams({ seasonId: season.id, limit: "1" });
    const response = get(parameters);
    expect(response.status).toBe(200);
    const first = await response.json();
    expect(first).toEqual((await run("--season-id", season.id)).result);
    parameters.set("cursor", first.page.nextCursor);
    expect(await get(parameters).json()).toEqual((await run("--cursor", first.page.nextCursor)).result);

    addEpisode(3);
    const stale = get(parameters);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual((await run("--cursor", first.page.nextCursor)).result);

    parameters.delete("cursor");
    const current = await get(parameters).json();
    const replacement = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Tramway" });
    const newSubject = { source: "catalog", kind: "tv_show", id: replacement.id } as const;
    const correction = {
      discRecordId: id, expectedDecisionRevision: 1, queryId: "synthetic-correction-query",
      subject: newSubject, title: replacement.title,
    };
    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-correct-identification", expectedDecisionRevision: 1,
      identity: { subject: newSubject, kind: "tv_show", title: replacement.title, seasonNumber: 1 },
      candidateReview: { queryId: correction.queryId, token: access.discIdentification.signCandidate(correction) },
    });
    expect(get(parameters).status).toBe(404);
    parameters.set("cursor", current.page.nextCursor);
    const changedSubject = get(parameters);
    expect(changedSubject.status).toBe(409);
    expect(await changedSubject.json()).toEqual(
      (await run("--season-id", season.id, "--cursor", current.page.nextCursor)).result,
    );
  } finally {
    access.close();
    fixture.dispose();
  }
});
