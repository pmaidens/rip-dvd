import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support";
import { saveTvCatalogRoute } from "./route";

it("rejects incomplete and stale TV Catalog writes without losing the saved draft", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const title = "Synthetic Railway";
    const { inspection } = inspectSyntheticDvd(access, {
      driveName: "tv-write-parity", volumeLabel: title, titleDurationsSeconds: [1500, 180],
    });
    const id = inspection.discRecordId!;
    access.discIdentification.save({
      discRecordId: id, mutationKey: "identify-railway", expectedDecisionRevision: 0,
      identity: { kind: "tv_show", title, seasonNumber: 1 },
    });
    const before = access.discCatalog.read(id);
    const [feature, extra] = before.layout!.titles;
    const write = {
      kind: "tv_show", intent: "save_draft", expected: before.expected,
      subject: { create: { title } }, season: { seasonNumber: 1, create: true },
      rosterChanges: { manual: [{ clientRef: "arrival", episodeNumber: 1, title: "Arrival" }] },
      edits: [{ action: "map", role: "episode", target: { clientRef: "arrival" },
        source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId } }],
    };
    const http = (input: object, mutationKey: string) => saveTvCatalogRoute(
      new Request(`http://operator.example/api/disc-catalogs/${id}/tv`, {
        method: "POST",
        headers: { "content-type": "application/json", host: "operator.example",
          origin: "http://operator.example", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ ...input, mutationKey }),
      }), id, () => access, () => "http://operator.example",
    );
    const cli = (input: object, key: string) => fixture.run([
      "disc-catalog", "save-tv", id, "--key", key, "--json", JSON.stringify(input),
    ]);

    expect(await cli(write, "save-railway-draft")).toMatchObject({ exitCode: 0, result: {
      unresolvedLayoutTitleIds: [extra!.layoutTitleId],
    } });
    const saved = access.discCatalog.read(id);
    const mapping = saved.draft!.dispositions.find((item) => item.action === "map");
    const roster = access.discCatalog.readRoster(mapping!.seasonId!);
    const completion = {
      kind: "tv_show", intent: "complete", expected: saved.expected, edits: [],
      season: { seasonId: roster.season.id, expectedRosterRevision: roster.rosterRevision },
    };
    const incomplete = await http(completion, "complete-incomplete-railway");
    expect(incomplete.status).toBe(409);
    const incompleteCli = await cli(completion, "complete-incomplete-railway");
    expect(incompleteCli).toMatchObject({ exitCode: 2, result: {
      error: { code: "CATALOGING_INCOMPLETE", layoutTitleIds: [extra!.layoutTitleId] },
    } });
    expect(await incomplete.json()).toEqual(incompleteCli.result);
    expect(access.discCatalog.read(id)).toEqual(saved);
    expect(access.discCatalog.readRoster(roster.season.id)).toEqual(roster);

    const dismissal = { action: "dismiss", layoutTitleId: extra!.layoutTitleId, reason: "Navigation menu" };
    expect((await http({ ...completion, intent: "save_draft", edits: [dismissal] }, "save-railway-dismissal")).status).toBe(200);
    const current = access.discCatalog.read(id);
    expect(current.draft?.dispositions).toMatchObject([
      { action: "map", mediaItemId: roster.episodes[0]!.id }, dismissal,
    ]);

    const stale = await http(completion, "complete-railway");
    expect(stale.status).toBe(409);
    const staleCli = await cli(completion, "complete-railway");
    expect(staleCli).toMatchObject({ exitCode: 2, result: {
      error: { code: "STALE_CATALOG_REVISION", current: current.expected },
    } });
    expect(await stale.json()).toEqual(staleCli.result);
    expect(access.discCatalog.read(id)).toEqual(current);

    const finished = await http({ ...completion, expected: current.expected }, "complete-railway");
    expect(finished.status).toBe(200);
    expect(await finished.json()).toMatchObject({ draft: null, unresolvedLayoutTitleIds: [], completed: {
      dispositions: [{ action: "map", mediaItemId: roster.episodes[0]!.id }, dismissal],
    } });
  } finally {
    access.close();
    fixture.dispose();
  }
});
