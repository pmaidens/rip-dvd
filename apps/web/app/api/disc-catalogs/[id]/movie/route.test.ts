import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support";
import { previewDiscCatalogRoute } from "../preview/route";
import { readDiscCatalogSuggestionRoute } from "../suggestion/route";
import { saveMovieCatalogRoute } from "./route";

it("returns the Movie proposal, saved receipt and guarded correction through the same HTTP and CLI operations", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, {
      driveName: "synthetic-movie-parity", titleDurationsSeconds: [5200, 2], titleChapters: [8, 1],
    });
    const id = inspection.discRecordId!;
    access.discIdentification.save({ discRecordId: id, mutationKey: "synthetic-identify-movie", expectedDecisionRevision: 0,
      identity: { kind: "movie", title: "Synthetic Pine Crossing", seasonNumber: null } });
    const origin = "http://operator.example";
    const url = `${origin}/api/disc-catalogs/${id}`;
    const response = await readDiscCatalogSuggestionRoute(new Request(`${url}/suggestion`), id, () => access);
    expect(response.status).toBe(200);
    const proposed = await response.json();
    expect(proposed).toEqual((await fixture.run(["disc-catalog", "suggest", id])).result);

    function request(action: "movie" | "preview", input: object, sender = origin) {
      return new Request(`${url}/${action}`, {
        method: "POST", headers: { host: "operator.example", origin: sender, "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify(input),
      });
    }
    const save = (input: object, mutationKey: string, sender?: string) =>
      saveMovieCatalogRoute(request("movie", { ...input, mutationKey }, sender), id, () => access, () => origin);
    const cli = (action: string, input: object, key?: string) => fixture.run([
      "disc-catalog", action, id, ...(key ? ["--key", key] : []), "--json", JSON.stringify(input),
    ]);

    const denied = await save(proposed.acceptance, "synthetic-movie-accept", "http://untrusted.example");
    expect(denied.status).toBe(403);
    const invalid = { ...proposed.acceptance, discRecordId: "synthetic-other-record" };
    const invalidResponse = await save(invalid, "synthetic-movie-accept");
    expect(invalidResponse.status).toBe(400);
    expect(await invalidResponse.json()).toEqual((await cli("save-movie", invalid, "synthetic-movie-accept")).result);

    const saved = await save(proposed.acceptance, "synthetic-movie-accept");
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    const completed = await saved.json();
    expect(completed).toMatchObject({ completed: { kind: "movie" }, unresolvedLayoutTitleIds: [] });
    expect(completed).toEqual((await cli("save-movie", proposed.acceptance, "synthetic-movie-accept")).result);

    const input = { kind: "movie", intent: "complete", edits: [], expected: completed.expected };
    const stale = await save(input, "synthetic-complete-correction");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual((await cli("save-movie", input, "synthetic-complete-correction")).result);
    const reopened = await cli("reopen", { completedRevisionId: completed.completed.id, expected: completed.expected }, "synthetic-open-correction");
    expect(reopened.exitCode).toBe(0);
    const correction = { ...input, expected: (reopened.result as { expected: unknown }).expected };
    const preview = await previewDiscCatalogRoute(request("preview", correction), id, () => access, () => origin);
    expect(preview.status).toBe(200);
    const effects = await preview.json();
    expect(effects).toMatchObject({ completedRevisionId: completed.completed.id, previewToken: expect.any(String) });
    expect((await cli("preview", correction)).result).toEqual({ ...effects, previewToken: expect.any(String) });

    const confirmed = { ...correction, previewToken: effects.previewToken, acknowledge: true };
    const savedCorrection = await cli("save-movie", confirmed, "synthetic-complete-correction");
    expect(savedCorrection.exitCode).toBe(0);
    expect(await (await save(confirmed, "synthetic-complete-correction")).json()).toEqual(savedCorrection.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
