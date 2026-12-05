import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../../operator-cli/src/operator-workflow.test-support";
import { createDiscIntakeRoute } from "../route";
import { createPreviousDiscsRoute } from "./route";

it("serves the same complete count, pages and stale revision as the public CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const read = async (cursor?: string) => {
    const url = new URL("http://rip-dvd.test/api/disc-intake/previous");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await createPreviousDiscsRoute(new Request(url), () => access);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    const cli = await fixture.run(["disc-intake", "previous", ...(cursor ? ["--cursor", cursor] : [])]);
    expect(body).toEqual(cli.result);
    expect(response.status).toBe(cli.exitCode === 0 ? 200 : 409);
    return body;
  };

  try {
    const requests = Array.from({ length: 6 }, (_, index) => {
      const { drive, disc } = inspectSyntheticDvd(access, {
        driveName: "previous-http", volumeLabel: `Synthetic HTTP disc ${index}`, durationSeconds: 2700 + index,
      });
      const saved = access.archiveRequests.create({ detectedDiscId: disc.id });
      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
      access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: false });
      return saved;
    });

    const first = await read();
    expect(first).toMatchObject({ totalCount: 6, items: expect.any(Array), nextCursor: expect.any(String) });
    expect(first.items).toHaveLength(5);
    expect(await read(first.nextCursor)).toMatchObject({ totalCount: 6, items: [expect.any(Object)] });
    const overview = await (await createDiscIntakeRoute(() => access)).json();
    expect(overview.previousDiscs).toEqual({ totalCount: 6, listRevision: first.listRevision });
    expect(overview.drives[0]).not.toHaveProperty("lastOutcome");

    inspectSyntheticDvd(access, { driveName: "http-returned", volumeLabel: "Synthetic HTTP disc 0" });
    const current = await read();
    expect(current.totalCount).toBe(5);
    expect(current.items.map(({ target }: { target: { id: string } }) => target.id)).not.toContain(requests[0]!.id);
    expect(await read(first.nextCursor)).toMatchObject({
      error: { code: "PREVIOUS_DISCS_LIST_CHANGED", listRevision: current.listRevision },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});
