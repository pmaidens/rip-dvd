import type { DataAccess, DiscRecordId } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { seedMovie } from "../../../../operator-cli/src/disc-catalog-lifecycle.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { readDiscCatalogHistoryRoute } from "./[id]/history/route";
import { reopenDiscCatalogRoute } from "./[id]/reopen/route";
import { readDiscCatalogRoute } from "./[id]/route";
import { listDiscCatalogsRoute } from "./route";

const origin = "http://rip-dvd.test";

it("loads only the requested page of catalog details and retains CLI paging parity", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    seedMovie(access, "Synthetic Orchard").complete("save_draft", "synthetic-orchard-draft");
    seedMovie(access, "Synthetic Harbour").complete("complete", "synthetic-harbour-completed");
    const readIds: DiscRecordId[] = [];
    const observed: DataAccess = {
      ...access,
      readConsistentSnapshot: (read) => access.readConsistentSnapshot((snapshot) => read({
        ...snapshot,
        discCatalog: { ...snapshot.discCatalog, read(id) {
          readIds.push(id);
          return snapshot.discCatalog.read(id);
        } },
      })),
    };
    const url = `${origin}/api/disc-catalogs?limit=1`;
    const first = await listDiscCatalogsRoute(new Request(url), () => observed);
    expect(first.status).toBe(200);
    const page = await first.json();
    expect(page).toMatchObject({ count: 2, items: [expect.anything()], nextCursor: expect.any(String) });
    expect(readIds).toEqual([page.items[0].discRecordId]);
    const second = await listDiscCatalogsRoute(new Request(`${url}&cursor=${page.nextCursor}`), () => observed);
    expect(second.status).toBe(200);
    const remaining = await second.json();
    expect(remaining).toMatchObject({ count: 2, items: [expect.anything()], nextCursor: null });
    expect(readIds).toEqual([page.items[0].discRecordId, remaining.items[0].discRecordId]);
    const cli = await fixture.run(["disc-catalog", "list", "--limit", "1", "--cursor", page.nextCursor]);
    expect(cli).toMatchObject({ exitCode: 0, result: remaining });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the CLI lifecycle reads and exact correction receipt through trusted HTTP", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const { id, complete } = seedMovie(access, "Synthetic HTTP Orchard");
    const getAccess = () => access;
    const url = `${origin}/api/disc-catalogs/${id}`;
    const saved = complete("complete", "synthetic-http-completion");
    const revisionId = saved.completed!.id;
    const reads = [
      [readDiscCatalogRoute(new Request(`${url}?collection=titles`), id, getAccess), ["show", id, "--collection", "titles"]],
      [readDiscCatalogHistoryRoute(new Request(`${url}/history?revisionId=${revisionId}`), id, getAccess),
        ["history", id, "--revision-id", revisionId]],
      [listDiscCatalogsRoute(new Request(`${origin}/api/disc-catalogs?state=completed`), getAccess), ["list", "--state", "completed"]],
    ] as const;
    for (const [response, args] of reads) {
      const cli = await fixture.run(["disc-catalog", ...args]);
      expect(cli.exitCode).toBe(0);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual(cli.result);
    }

    const post = (input: unknown, requestOrigin = origin) => reopenDiscCatalogRoute(new Request(`${url}/reopen`, {
      method: "POST", headers: { Origin: requestOrigin, Host: new URL(origin).host, "Content-Type": "application/json" }, body: JSON.stringify(input),
    }), id, getAccess, () => origin);
    const { expected } = saved;
    const input = { completedRevisionId: revisionId, expected, reason: "Review menu evidence" };
    const mutationKey = "synthetic-http-correction";
    expect((await post({ ...input, mutationKey }, "http://elsewhere.test")).status).toBe(403);
    expect((await post({ ...input, discRecordId: "another-record", mutationKey })).status).toBe(400);
    expect((await post({ ...input, expected: { ...expected, unknown: true }, mutationKey })).status).toBe(400);
    const stale = { ...input, expected: { ...expected, draftRevision: "stale-draft" } };
    const rejected = await post({ ...stale, mutationKey });
    expect(rejected.status).toBe(409);
    const cli = (key: string, value: unknown) => fixture.run(["disc-catalog", "reopen", id, "--key", key, "--stdin"],
      null, JSON.stringify(value));
    expect(await rejected.json()).toEqual((await cli(mutationKey, stale)).result);
    const opened = await post({ ...input, mutationKey });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual((await cli(mutationKey, input)).result);
    const conflict = await post({ ...input, reason: "Changed reason", mutationKey });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual((await cli(mutationKey, { ...input, reason: "Changed reason" })).result);
    expect((await readDiscCatalogHistoryRoute(new Request(`${url}/history?limit=101`), id, getAccess)).status).toBe(400);
  } finally {
    access.close();
    fixture.dispose();
  }
});
