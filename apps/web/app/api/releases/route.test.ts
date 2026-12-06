import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../operator-cli/src/disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support.js";
import { getReleaseRoute, postReleaseRoute } from "../../../lib/server/release-route";

it("shares Release reads, guarded writes and replay between HTTP and the public CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const origin = "http://operator.example";
  const dependencies = { getAccess: () => access, getTrustedOrigin: () => origin };
  const search = "/api/releases?query=Tern+Signal&exact=true";
  const get = (path: string, releaseId?: string) => getReleaseRoute(new Request(origin + path), releaseId, dependencies);
  const post = (path: string, input: unknown, releaseId?: string, requestOrigin = origin) =>
    postReleaseRoute(new Request(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: requestOrigin, Host: "operator.example" },
      body: JSON.stringify(input),
    }), releaseId, dependencies);
  const { inspection: first } = inspectSyntheticDvd(access, { driveName: "one", volumeLabel: "Synthetic feature" });
  const { inspection: second } = inspectSyntheticDvd(access, { driveName: "two", volumeLabel: "Synthetic extras" });
  const firstId = first.discRecordId!;
  const secondId = second.discRecordId!;
  const cli = (...args: string[]) => fixture.run(["release", ...args]);
  const cliWrite = (action: string, id: string, key: string, input: object) =>
    cli(action, id, "--key", key, "--json", JSON.stringify(input));
  try {
    const exact = await get(search);
    expect(exact.headers.get("Cache-Control")).toEqual("no-store");
    const blank = await exact.json();
    expect(blank).toEqual((await cli("search", "--query", "Tern Signal", "--exact", "true")).result);
    const write = { label: "Tern Signal", expectedDuplicateToken: blank.duplicateReview };
    const key = "synthetic-http-create";
    expect((await post("/api/releases", { ...write, discRecordId: firstId, mutationKey: key }, undefined, "http://elsewhere.example")).status).toBe(403);
    const invalid = await post("/api/releases", { ...write, discRecordId: firstId, mutationKey: key, role: 4 });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await cliWrite("create", firstId, key, { ...write, role: 4 })).result);
    const malformed = { ...write, details: "\ud800" };
    const rejected = await post("/api/releases", { ...malformed, mutationKey: key, discRecordId: firstId });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual((await cliWrite("create", firstId, key, malformed)).result);


    const saved = await post("/api/releases", { ...write, discRecordId: firstId, mutationKey: key });
    expect(saved.status).toBe(200);
    const firstReceipt = await saved.json();
    const id = firstReceipt.release.id as string;
    expect(await cliWrite("create", firstId, key, write)).toMatchObject({ exitCode: 0, result: firstReceipt });
    const stale = await post("/api/releases", { ...write, discRecordId: secondId, mutationKey: "synthetic-stale" });
    expect(stale.status).toBe(409);
    const staleConflict = await stale.json();
    expect(staleConflict).toMatchObject({ error: { code: "RELEASE_DUPLICATES_CHANGED",
      current: { label: write.label, firstMatch: firstReceipt.release },
    } });
    expect(staleConflict).toEqual((await cliWrite("create", secondId, "synthetic-stale", write)).result);

    const detail = `/api/releases/${id}?discRecordId=${secondId}`;
    const members = `/api/releases/${id}/memberships`;
    const link = { discRecordId: secondId, expectedMembershipRevision: null, discNumber: "3", role: "Bonus" };
    const linkKey = "synthetic-cli-membership";
    const cliResult = await cliWrite("put-membership", id, linkKey, link);
    expect(cliResult.exitCode).toBe(0);
    const replay = await post(members, { ...link, mutationKey: linkKey }, id);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(cliResult.result);
    const conflict = await post(members, { ...link, mutationKey: "synthetic-another-link" }, id);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual((await cliWrite("put-membership", id, "synthetic-another-link", link)).result);

    const shown = await get(detail, id);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual((await cli("show", id, "--disc-record-id", secondId)).result);
    const missing = await get("/api/releases/synthetic-missing", "synthetic-missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual((await cli("show", "synthetic-missing")).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
