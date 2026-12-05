import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support.js";
import { createOpticalDriveOrderRoute } from "./route";

it("shares the complete order, guarded save and keyed replay with the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const registry = fixture.openAccess();
  const origin = "http://operator.example";
  const url = `${origin}/api/optical-drive-order`;
  const route = (request: Request) => createOpticalDriveOrderRoute(request, () => registry, () => origin);
  const post = (input: unknown, requestOrigin = origin) => route(new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: requestOrigin, Host: "operator.example" },
    body: JSON.stringify(input),
  }));
  try {
    registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-order-one", displayName: "Example drive", isPresent: true });
    registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-order-two", displayName: "Example drive", isPresent: false });
    const response = await route(new Request(url));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const initial = await response.json();
    expect(initial).toEqual((await fixture.run(["optical-drive-order", "get"])).result);
    expect(initial.drives.map(({ name }: { name: string }) => name)).toEqual([
      "Example drive (drive 1)", "Example drive (drive 2)",
    ]);
    const { revision, membershipToken, driveIds } = initial;
    const input = { expectedRevision: revision, membershipToken, driveIds: [...driveIds].reverse() };
    const mutationKey = "synthetic-order-http";
    expect((await post({ ...input, mutationKey }, "http://another.example")).status).toBe(403);
    const missingKey = await post(input);
    expect(missingKey.status).toBe(400);
    expect(await missingKey.json()).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
    const duplicate = await post({ ...input, driveIds: [driveIds[0], driveIds[0]], mutationKey });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });

    const committed = await post({ ...input, mutationKey });
    expect(committed.status).toBe(200);
    const saved = await committed.json();
    expect(saved).toMatchObject({ revision: revision + 1, driveIds: input.driveIds });
    expect(await fixture.run(["optical-drive-order", "set", "--key", mutationKey, "--json", JSON.stringify(input)]))
      .toMatchObject({ exitCode: 0, result: saved });
    const readBack = await (await route(new Request(url))).json();
    expect(readBack).toMatchObject(saved);
    expect(readBack.drives).toEqual([...initial.drives].reverse());

    const stale = await post({ ...input, mutationKey: "synthetic-stale-order-http" });
    expect(stale.status).toBe(409);
    const current = { revision: saved.revision, membershipToken: saved.membershipToken, driveIds: saved.driveIds };
    expect(await stale.json()).toMatchObject({ error: { code: "DRIVE_ORDER_REVISION_CHANGED", current } });
    const missing = await post({ expectedRevision: saved.revision, membershipToken: saved.membershipToken,
      driveIds: [driveIds[0]], mutationKey: "synthetic-missing-member-http" });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "DRIVE_ORDER_MEMBERSHIP_CHANGED", current } });
    const conflict = await post({ ...input, driveIds, mutationKey });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
  } finally {
    registry.close();
    fixture.dispose();
  }
});
