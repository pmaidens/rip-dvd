import { expect, it } from "vitest";

import { useDataAccessFixture } from "../../../test/data-access-fixture";
import { createDiscIntakeRoute } from "./route";
import { createDiscIntakeEventRoute } from "./events/route";

const fixture = useDataAccessFixture();

const eventRequest = (signal: AbortSignal) => new Request("http://rip-dvd.test/api/disc-intake/events", {
  headers: { "Last-Event-ID": "synthetic-old-observation" }, signal,
});

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value } = await reader.read();
  const event = new TextDecoder().decode(value);
  expect(event).toContain("event: disc-intake\n");
  const data = event.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data!.slice(6));
}

it("refresh, updates and reconnection carry the same complete persisted drive membership", async () => {
  const [writer, readerAccess] = fixture.createPair();
  const historical = Array.from({ length: 130 }, (_, index) => writer.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-http-${index}`, isPresent: false,
  }));
  const drive = writer.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-http-live", isEnabled: true, isPresent: true,
  });
  const refresh = createDiscIntakeRoute(() => readerAccess);
  expect(refresh.headers.get("Cache-Control")).toBe("no-store");
  const initial = await refresh.json();
  expect(initial).toMatchObject({ schemaVersion: 1, observedAt: expect.any(String) });
  expect(initial.drives.map(({ id }: { id: string }) => id).sort())
    .toEqual([...historical, drive].map(({ id }) => id).sort());

  const first = new AbortController();
  const response = createDiscIntakeEventRoute(eventRequest(first.signal), () => readerAccess, 5);
  const stream = response.body!.getReader();
  try {
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect((await readEvent(stream)).drives).toEqual(initial.drives);
    writer.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const empty = await readEvent(stream);
    expect(empty.drives).toEqual((await createDiscIntakeRoute(() => readerAccess).json()).drives);
    expect(empty.drives.find(({ id }: { id: string }) => id === drive.id).insertion.state).toBe("empty");
  } finally {
    first.abort();
    await stream.cancel();
  }

  writer.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: false });
  const second = new AbortController();
  const reconnected = createDiscIntakeEventRoute(eventRequest(second.signal), () => readerAccess).body!.getReader();
  try {
    const latest = await readEvent(reconnected);
    expect(latest.drives).toHaveLength(131);
    expect(latest.drives.find(({ id }: { id: string }) => id === drive.id)).toMatchObject({
      connection: { state: "disconnected" }, insertion: { state: "unknown" },
    });
  } finally {
    second.abort();
    await reconnected.cancel();
  }
});

it("fails an unavailable observation rather than sending an empty overview", () => {
  const unavailable = () => { throw new Error("Synthetic unavailable persistence"); };
  const signal = new AbortController().signal;
  expect(createDiscIntakeRoute(unavailable).status).toBe(503);
  expect(createDiscIntakeEventRoute(eventRequest(signal), unavailable).status).toBe(503);
});
