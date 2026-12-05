import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";

import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("saves a reviewed order and appends drives registered by another connection after review", async () => {
  const fixture = createOperatorWorkflowFixture();
  const registry = fixture.openAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const first = registry.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-first", displayName: "Example drive", isEnabled: true, isPresent: true,
    });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const second = registry.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-second", displayName: "Example drive", isEnabled: false, isPresent: false,
    });
    const initial = await fixture.run(["optical-drive-order", "get"]);
    expect(initial).toMatchObject({ exitCode: 0, result: {
      schemaVersion: 1, revision: 0, membershipToken: expect.any(String), driveIds: [first.id, second.id],
    } });
    const { revision, membershipToken } = initial.result as { revision: number; membershipToken: string };
    // One discovery transaction shares a timestamp, which may precede existing registrations.
    vi.setSystemTime(new Date("2025-12-31T00:00:00Z"));
    const discovered = registry.catalog.reconcileOpticalDrives(
      ["a", "b", "c", "d", "e"].map((label) => ({
        devicePath: `/dev/synthetic-discovered-${label}`, displayName: `Discovered drive ${label}`, isConfiguredDevice: false,
      })),
    );
    const appended = discovered.filter(({ id }) => id !== first.id && id !== second.id).map(({ id }) => id).sort();
    expect(appended).toHaveLength(5);
    expect(await fixture.run(["optical-drive-order", "get"])).toMatchObject({ result: {
      revision: 0, driveIds: [first.id, second.id, ...appended],
      drives: [{ id: first.id, name: "Example drive (drive 1)" }, { id: second.id, name: "Example drive (drive 2)" },
        ...appended.map((id) => ({ id }))],
    } });
    const args = ["optical-drive-order", "set", "--key", "synthetic-reorder", "--json", JSON.stringify({
      expectedRevision: revision, membershipToken, driveIds: [second.id, first.id],
    })];
    const saved = await fixture.run(args);
    expect(saved).toMatchObject({ exitCode: 0, result: {
      schemaVersion: 1, revision: 1, membershipToken: expect.any(String), driveIds: [second.id, first.id, ...appended],
    } });
    expect(await fixture.run(["optical-drive-order", "get"])).toMatchObject({
      exitCode: 0, result: saved.result,
    });
    expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: {
      driveOrderRevision: 1,
      drives: [{ id: second.id, name: "Example drive (drive 2)", configuration: { enabled: false }, connection: { state: "disconnected" } },
        { id: first.id, name: "Example drive (drive 1)" }, ...appended.map((id) => ({ id }))],
    } });

    vi.setSystemTime(new Date("2026-01-04T00:00:00Z"));
    const disconnected = registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-disconnected", isPresent: false });
    expect(await fixture.run(["optical-drive-order", "get"])).toMatchObject({ result: {
      revision: 1, driveIds: [second.id, first.id, ...appended, disconnected.id],
    } });
    vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
    const afterClockChange = registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-clock-change", isPresent: true });
    expect(await fixture.run(["optical-drive-order", "get"])).toMatchObject({ result: {
      revision: 1, driveIds: [second.id, first.id, ...appended, disconnected.id, afterClockChange.id],
    } });
    const knownIds = [second.id, first.id, ...appended, disconnected.id, afterClockChange.id];
    const laterBatch = registry.catalog.reconcileOpticalDrives(
      ["f", "g", "h", "i", "j"].map((label) => ({
        devicePath: `/dev/synthetic-discovered-${label}`, displayName: `Discovered drive ${label}`, isConfiguredDevice: false,
      })),
    );
    const newestIds = laterBatch.filter(({ id }) => !knownIds.includes(id)).map(({ id }) => id).sort();
    expect(newestIds).toHaveLength(5);
    expect(await fixture.run(["optical-drive-order", "get"])).toMatchObject({ result: {
      revision: 1, driveIds: [...knownIds, ...newestIds],
    } });
  } finally {
    vi.useRealTimers();
    registry.close();
    fixture.dispose();
  }
});

it("rejects changes to the reviewed set and returns the original result on exact replay after a newer save", async () => {
  const fixture = createOperatorWorkflowFixture();
  const registry = fixture.openAccess();
  type Review = { revision: number; membershipToken: string; driveIds: string[] };
  const read = async () => (await fixture.run(["optical-drive-order", "get"])).result as Review;
  const write = (key: string, { revision, membershipToken, driveIds }: Review) => fixture.run([
    "optical-drive-order", "set", "--key", key, "--stdin",
  ], undefined, JSON.stringify({ expectedRevision: revision, membershipToken, driveIds }));
  const failure = (code: string) => ({ exitCode: 2, result: { error: { code } } });

  try {
    expect(await read()).toMatchObject({ revision: 0, driveIds: [] });
    registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-order-a", isPresent: true });
    registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-order-b", isPresent: false });
    const initial = await read();
    const [first, second] = initial.driveIds as [string, string];
    const key = "synthetic-review-guard";
    expect(await write(key, { ...initial, driveIds: [first] })).toMatchObject(failure("DRIVE_ORDER_MEMBERSHIP_CHANGED"));
    expect(await write(key, { ...initial, driveIds: [first, first] })).toMatchObject(failure("INVALID_ARGUMENTS"));
    expect(await write(key, { ...initial, driveIds: [first, "synthetic-unregistered"] })).toMatchObject(failure("INVALID_ARGUMENTS"));
    const added = registry.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-order-c", isPresent: true });
    expect(await write(key, { ...initial, driveIds: [first, second, added.id] }))
      .toMatchObject(failure("DRIVE_ORDER_MEMBERSHIP_CHANGED"));
    expect(await read()).toMatchObject({ revision: initial.revision });

    const valid = { ...initial, driveIds: [second, first] };
    const committed = await write(key, valid);
    expect(committed).toMatchObject({ exitCode: 0, result: { revision: 1, driveIds: [second, first, added.id] } });
    const { revision, membershipToken, driveIds } = committed.result as Review;
    expect(await write("synthetic-stale-revision", valid)).toMatchObject({ exitCode: 2, result: {
      error: { code: "DRIVE_ORDER_REVISION_CHANGED", current: { revision, membershipToken, driveIds } },
    } });
    expect(await write(key, initial)).toMatchObject(failure("MUTATION_KEY_CONFLICT"));

    const next = await read();
    expect(await write("synthetic-next-order", { ...next, driveIds: [first, second, added.id] }))
      .toMatchObject({ exitCode: 0, result: { revision: 2, driveIds: [first, second, added.id] } });
    const beforeRemoval = await read();
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare("DELETE FROM optical_drives WHERE id = ?").run(added.id);
    } finally {
      sqlite.close();
    }
    expect(await write("synthetic-removed-member", beforeRemoval)).toMatchObject({ exitCode: 2, result: {
      error: { code: "DRIVE_ORDER_MEMBERSHIP_CHANGED", current: { revision: 2, driveIds: [first, second] } },
    } });
    expect(await write(key, valid)).toMatchObject({ exitCode: 0, result: committed.result });
    expect(await read()).toMatchObject({ revision: 2, driveIds: [first, second] });
  } finally {
    registry.close();
    fixture.dispose();
  }
});
