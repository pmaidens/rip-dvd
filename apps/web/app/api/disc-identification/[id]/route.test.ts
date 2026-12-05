import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../operator-cli/src/operator-workflow.test-support";
import { createDiscIdentificationRoute } from "./route";

it("uses the CLI's persisted decision, revision guard and replay at the HTTP boundary", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const inspected = inspectSyntheticDvd(access, { driveName: "http-identification" });
    const id = inspected.inspection.discRecordId!;
    const origin = "http://operator.example";
    const url = `${origin}/api/disc-identification/${id}`;
    const route = (request: Request) => createDiscIdentificationRoute(request, id, () => access, () => origin);
    const get = (inspection?: string) => route(new Request(inspection ? `${url}?inspection=${inspection}` : url));
    const post = (input: object, requestOrigin = origin) => route(new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: requestOrigin, Host: "operator.example" },
      body: JSON.stringify(input),
    }));
    const run = (action: string, ...flags: string[]) => fixture.run(["disc-identification", action, id, ...flags]);
    const read = await get(inspected.inspection.id);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual((await run("show", "--inspection", inspected.inspection.id)).result);
    expect((await get("synthetic-different-inspection")).status).toBe(404);

    const input = { expectedDecisionRevision: 0, kind: "movie", title: "The Tern Signal" };
    const mutationKey = "synthetic-http-identification";
    const save = { action: "save", mutationKey, ...input };
    expect((await post(save, "http://another.example")).status).toBe(403);
    const invalidSeason = await post({ ...save, seasonNumber: 1 });
    expect(invalidSeason.status).toBe(400);
    expect(await invalidSeason.json()).toEqual(
      (await run("save", "--key", mutationKey, "--json", JSON.stringify({ ...input, seasonNumber: 1 }))).result,
    );

    const longTitle = "a".repeat(501);
    const oversized = await post({ ...save, title: longTitle });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual(
      (await run("save", "--key", mutationKey, "--json", JSON.stringify({ ...input, title: longTitle }))).result,
    );

    access.discInspections.clearCurrent({ opticalDriveId: inspected.drive.id });
    const response = await post(save);
    expect(response.status).toBe(200);
    const committed = await response.json();
    expect(await run("save", "--key", mutationKey, "--json", JSON.stringify(input)))
      .toMatchObject({ exitCode: 0, result: committed });
    expect(await (await get()).json()).toMatchObject(committed);

    const stale = await post({ ...save, mutationKey: "synthetic-stale-http" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual(
      (await run("save", "--key", "synthetic-stale-http", "--json", JSON.stringify(input))).result,
    );
    const conflict = await post({ ...save, title: "A Different Film" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

    const clear = { expectedDecisionRevision: 1 };
    const cleared = await run("mark-unidentified", "--key", "synthetic-http-clear", "--json", JSON.stringify(clear));
    expect(cleared.exitCode).toBe(0);
    expect(await (await post({ action: "mark-unidentified", mutationKey: "synthetic-http-clear", ...clear })).json())
      .toEqual(cleared.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("matches CLI search outcomes and candidate validation on the same Disc Record", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { inspection } = inspectSyntheticDvd(access, { driveName: "http-identification-search" });
    const id = inspection.discRecordId!;
    const origin = "http://operator.example";
    const url = `${origin}/api/disc-identification/${id}`;
    access.catalog.createMediaItem({ kind: "tv_show", title: "The Tern Signal", year: 2018 });
    const lookup = {
      async search(query: string) {
        if (query === "Harbour outage") throw new Error("Synthetic provider outage");
        return [{ kind: "movie" as const, id: 62, title: "The Tern Signal", year: 2021 }];
      },
      async getTvDetails() { throw new Error("Unused"); },
      async getTvSeason() { throw new Error("Unused"); },
    };
    const call = (request: Request) => createDiscIdentificationRoute(request, id, () => access, () => origin, () => lookup);
    const get = (query: string, source?: string) => call(new Request(`${url}?${new URLSearchParams({
      query, ...(source ? { source } : {}),
    })}`));
    const runSearch = (query: string, source?: string) => fixture.run([
      "disc-identification", "search", id, "--query", query, ...(source ? ["--source", source] : []),
    ], lookup);
    const found = await get("Tern Signal");
    expect(found.status).toBe(200);
    expect(found.headers.get("Cache-Control")).toBe("no-store");
    const result = await found.json();
    expect(result).toEqual((await runSearch("Tern Signal")).result);
    expect(await (await get("Tern Signal", "local")).json()).toEqual((await runSearch("Tern Signal", "local")).result);
    expect(await (await get("Harbour outage", "provider")).json()).toEqual((await runSearch("Harbour outage", "provider")).result);
    const invalid = await get(" ");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await runSearch(" ")).result);

    const key = "synthetic-candidate-http";
    const save = (candidate: object, expectedDecisionRevision = 0) => call(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Host: "operator.example" },
      body: JSON.stringify({ action: "save", mutationKey: key, expectedDecisionRevision, candidate }),
    }));
    const candidate = result.provider.candidates[0].selection;
    const changed = { ...candidate, title: "Changed title" };
    const rejected = await save(changed);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual((await fixture.run([
      "disc-identification", "save", id, "--key", key, "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate: changed }),
    ], null)).result);

    const valid = await save(candidate);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual((await fixture.run([
      "disc-identification", "save", id, "--key", key, "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate }),
    ], null)).result);
    expect((await save(changed)).status).toBe(409);
  } finally {
    access.close();
    fixture.dispose();
  }
});
