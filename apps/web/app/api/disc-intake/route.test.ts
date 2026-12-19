import { renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import type { DiscIntakeOverview } from "@rip-dvd/application";

import { inspectSyntheticDvd } from "../../../../operator-cli/src/disc-record.test-support";
import { cacheSyntheticOutcomePoster, identifySyntheticOutcomeDisc } from "../../../../operator-cli/src/last-outcome-artwork.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { useDataAccessFixture } from "../../../test/data-access-fixture";
import { readArchiveReviewRoute } from "../archive-reviews/http";
import { createDiscIdentificationRoute } from "../disc-identification/[id]/route";
import { createOperationsResponse } from "../operations/route";
import { createDiscIntakeRoute } from "./route";
import { createDiscIntakeEventRoute } from "./events/route";
import { saveTimingArchive } from "../../../../operator-cli/src/archive-job-timing.test-support.js";

const fixture = useDataAccessFixture();

const eventRequest = (signal: AbortSignal) => new Request("http://rip-dvd.test/api/disc-intake/events", {
  headers: { "Last-Event-ID": "synthetic-old-observation" }, signal,
});

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value } = await reader.read();
  const event = new TextDecoder().decode(value);
  expect(event).toContain("event: disc-intake\n");
  const data = event.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data!.slice(6)) as DiscIntakeOverview;
}

async function readChangedEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  changed: (event: DiscIntakeOverview) => boolean,
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const event = await readEvent(reader);
    if (changed(event)) return event;
  }
  throw new Error("The stream did not deliver the changed observation");
}

it("refresh, updates and reconnection carry the same complete persisted drive membership", async () => {
  const [writer, readerAccess] = fixture.createPair();
  const historical = Array.from({ length: 130 }, (_, index) => writer.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-http-${index}`, isPresent: false,
  }));
  const drive = writer.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-http-live", isEnabled: true, isPresent: true,
  });
  const refresh = await createDiscIntakeRoute(() => readerAccess);
  expect(refresh.headers.get("Cache-Control")).toBe("no-store");
  const initial = await refresh.json();
  expect(initial).toMatchObject({ schemaVersion: 1, observedAt: expect.any(String) });
  expect(initial.drives.map(({ id }: { id: string }) => id).sort())
    .toEqual([...historical, drive].map(({ id }) => id).sort());

  const first = new AbortController();
  const response = await createDiscIntakeEventRoute(eventRequest(first.signal), () => readerAccess, 5);
  const stream = response.body!.getReader();
  try {
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect((await readEvent(stream)).drives).toEqual(initial.drives);
    writer.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const empty = await readChangedEvent(stream, (event) =>
      event.drives.find(({ id }) => id === drive.id)?.insertion.state === "empty");
    expect(empty.drives).toEqual((await (await createDiscIntakeRoute(() => readerAccess)).json()).drives);
    expect(empty.drives.find(({ id }) => id === drive.id)?.insertion.state).toBe("empty");
  } finally {
    first.abort();
    await stream.cancel();
  }

  writer.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: false });
  const second = new AbortController();
  const reconnected = (await createDiscIntakeEventRoute(eventRequest(second.signal), () => readerAccess)).body!.getReader();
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

it("projects the same local Last outcome artwork and fallbacks through refresh and SSE", async () => {
  const { access, databasePath } = fixture.createWithDatabasePath();
  const controller = new AbortController();
  const maintenance = new DatabaseSync(databasePath);
  vi.stubEnv("TMDB_ARTWORK_PERMISSION", "true");
  vi.stubEnv("TMDB_API_TOKEN", "synthetic-artwork-token");
  const fetcher = vi.fn(() => { throw new Error("Last outcome must never contact the provider"); });
  vi.stubGlobal("fetch", fetcher);
  try {
    const { drive, inspection } = inspectSyntheticDvd(access, { driveName: "http-outcome-artwork" });
    const tmdbId = 3094;
    identifySyntheticOutcomeDisc(access, inspection.discRecordId!, tmdbId);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const stream = (await createDiscIntakeEventRoute(eventRequest(controller.signal), () => access, 5)).body!.getReader();
    try {
      async function expectArtwork(artwork: { versionId: string; url: string } | null) {
        const refresh: DiscIntakeOverview = await (await createDiscIntakeRoute(() => access)).json();
        const current = await readChangedEvent(stream, ({ drives: [drive] }) =>
          !!drive && "lastOutcome" in drive && drive.lastOutcome?.artwork?.url === artwork?.url);
        expect(refresh.drives).toEqual(current.drives);
        expect(current.drives).toMatchObject([{
          insertion: { state: "empty" }, presentation: { metric: null, ring: "unfilled" },
          lastOutcome: { target: { kind: "disc-inspections", id: inspection.id }, artwork },
        }]);
      }

      await expectArtwork(null);
      const version = await cacheSyntheticOutcomePoster(access, tmdbId);
      const reference = { versionId: version.versionId, url: `/api/artwork/media/${version.versionId}` };
      await expectArtwork(reference);
      rmSync(join(dirname(databasePath), "artwork", "v1", version.versionId.slice(0, 2), version.versionId));
      await expectArtwork(null);
      await cacheSyntheticOutcomePoster(access, tmdbId);
      await expectArtwork(reference);
      maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(version.providerAssetId);
      await expectArtwork(null);

      access.discInspections.beginOrResume({
        opticalDriveId: drive.id, mediaGeneration: "synthetic-replacement", mediaCapacityBytes: 4096,
      });
      const replacement = await readChangedEvent(stream, (event) => event.drives[0]?.insertion.state === "inserted");
      expect(replacement.drives[0]).not.toHaveProperty("lastOutcome");
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await stream.cancel();
    }
  } finally {
    maintenance.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("captures the failed report link for an unknown insertion inside the overview snapshot", async () => {
  const [writer, reader] = fixture.createPair();
  const drive = writer.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-capacity-unknown", isEnabled: true, isPresent: true,
  });
  const { inspection, claim } = writer.discInspections.beginOrResume({
    opticalDriveId: drive.id, mediaGeneration: "synthetic-capacity-unknown", mediaCapacityBytes: null,
  });
  writer.discInspections.record(claim!, { type: "fail", reasonCode: "drive_not_ready" });
  const attempt = writer.discInspections.listAttempts(inspection.id)[0]!;
  const guardedReader: typeof reader = {
    ...reader,
    readConsistentSnapshot(read) {
      return reader.readConsistentSnapshot((snapshot) => {
        let reading = true;
        try {
          return read({
            ...snapshot,
            discInspections: {
              ...snapshot.discInspections,
              findAttempt(...args) {
                if (!reading) throw new Error("Attempt read after the overview snapshot closed");
                return snapshot.discInspections.findAttempt(...args);
              },
            },
          });
        } finally {
          reading = false;
        }
      });
    },
  };
  const response = await createDiscIntakeRoute(() => guardedReader);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ drives: [{
    id: drive.id, insertion: {
      state: "unknown", inspection: { id: inspection.id, status: "failed", reportAttemptId: attempt.id },
    },
  }] });
});

it("fails an unavailable observation rather than sending an empty overview", async () => {
  const unavailable = () => { throw new Error("Synthetic unavailable persistence"); };
  const signal = new AbortController().signal;
  expect((await createDiscIntakeRoute(unavailable)).status).toBe(503);
  expect((await createDiscIntakeEventRoute(eventRequest(signal), unavailable)).status).toBe(503);
});

it("sends scoped metrics and full-set counts through both refresh and SSE", async () => {
  const [writer, readerAccess] = fixture.createPair();
  const drive = writer.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-intake-progress", isPresent: true, isEnabled: true,
  });
  const disc = writer.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-intake-progress" });
  writer.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  const request = writer.archiveRequests.create({ detectedDiscId: disc.id });
  const settled = beginSettledDiscInspectionForTest(writer, {
    opticalDriveId: drive.id, mediaGeneration: "synthetic-metric-generation", mediaCapacityBytes: 4096,
  });
  writer.discInspections.record(settled.claim, {
    type: "metadata", volumeLabel: null, titleCount: 0, chapterCount: 0, audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 4096,
  });
  const inspection = writer.discInspections.record(settled.claim, { type: "complete", detectedDiscId: disc.id });
  settled.restoreSystemTime();
  const job = writer.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
  writer.archiveJobs.updateProgress(job, {
    phase: "copying", progressPercent: 75, copyExtent: { processedBytes: 3000, requestedBytes: 4000 },
  });

  const controller = new AbortController();
  const stream = (await createDiscIntakeEventRoute(eventRequest(controller.signal), () => readerAccess, 5)).body!.getReader();
  try {
    const refresh = async () => (await createDiscIntakeRoute(() => readerAccess)).json();
    const initial = await refresh();
    const event = await readEvent(stream);
    expect(event.counts).toEqual(initial.counts);
    expect(event.drives[0]?.presentation).toEqual(initial.drives[0].presentation);
    expect(event).toMatchObject({
      counts: { active: 1, saved: 0, needAttention: 0 },
      drives: [{ presentation: { status: { code: "archiving" }, metric: { percent: 75 } },
        insertion: { archiveRequest: { id: request.id }, archiveJob: { id: job.id } } }],
    });

    writer.discInspections.clearCurrent({ opticalDriveId: drive.id });
    writer.archiveRequests.cancel(request.id);
    const absent = await readChangedEvent(stream, (event) => event.drives[0]?.insertion.state === "empty");
    const refreshed = await refresh();
    expect(absent.counts).toEqual(refreshed.counts);
    expect(absent.drives[0]?.presentation).toEqual(refreshed.drives[0].presentation);
    expect(absent).toMatchObject({ counts: { active: 1, saved: 0, needAttention: 0 }, drives: [{
      insertion: { state: "empty" }, presentation: { status: { code: "drive_empty" }, metric: null },
    }] });

    writer.archiveJobs.abort(job, "Synthetic cancellation settled");
    expect(await readChangedEvent(stream, (event) => event.counts?.active === 0))
      .toMatchObject({ counts: { active: 0, saved: 0, needAttention: 0 } });
  } finally {
    controller.abort();
    await stream.cancel();
  }
});

it("shares checkpoint progress and counts a saved archive only once across two live drive associations", async () => {
  const { fixture: recoveryFixture, access: writer, archive, evidenceDirectory } = await saveTimingArchive({ correctedExtentSectors: 2000 });
  const readerAccess = recoveryFixture.openAccess();
  const controller = new AbortController();
  try {
    const source = writer.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] })[0]!;
    const otherDrive = writer.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-second-association", isPresent: true, isEnabled: true });
    const otherDisc = writer.catalog.registerDetectedDisc({
      opticalDriveId: otherDrive.id, discKind: "dvd", fingerprint: source.fingerprint,
    });
    const other = beginSettledDiscInspectionForTest(writer, {
      opticalDriveId: otherDrive.id, mediaGeneration: "synthetic-second-association", mediaCapacityBytes: 8192000,
    });
    writer.discInspections.record(other.claim, { type: "complete", detectedDiscId: otherDisc.id, publishScanned: true });
    other.restoreSystemTime();
    vi.useRealTimers();
    for (let index = 0; index < 6; index++) {
      const disc = writer.catalog.registerDetectedDisc({
        opticalDriveId: source.opticalDriveId, discKind: "dvd", fingerprint: `synthetic-absent-request-${index}`,
      });
      writer.catalog.updateDetectedDiscStatus(disc.id, "scanned");
      writer.archiveRequests.create({ detectedDiscId: disc.id });
    }
    const stream = (await createDiscIntakeEventRoute(eventRequest(controller.signal), () => readerAccess, 5)).body!.getReader();
    try {
      const refresh = async () => (await createDiscIntakeRoute(() => readerAccess)).json();
      const event = await readEvent(stream);
      const fresh = await refresh();
      expect(event.counts).toEqual(fresh.counts);
      expect(event.counts).toEqual({ active: 0, saved: 1, needAttention: 6 });
      expect(await recoveryFixture.run(["disc-intake", "overview"])).toMatchObject({
        exitCode: 0, result: { counts: event.counts, drives: fresh.drives.map((drive: { id: string; presentation: unknown }) => ({
          id: drive.id, presentation: drive.presentation,
        })) },
      });
      expect(event.drives).toHaveLength(2);
      for (const drive of event.drives) {
        expect(drive.presentation).toEqual(fresh.drives.find(({ id }: { id: string }) => id === drive.id).presentation);
        expect(drive).toMatchObject({
          insertion: { originalDiscArchive: { id: archive.id } },
          presentation: { metric: { kind: "source_recovered", percent: 99.9, unresolvedSectorCount: 1, acceptedExtentSectorCount: 2000 } },
        });
      }
      const pointer = join(evidenceDirectory, "checkpoint.json");
      const movedPointer = join(evidenceDirectory, "synthetic-missing-pointer.json");
      renameSync(pointer, movedPointer);
      const fault = await readChangedEvent(stream, (event) => event.counts?.needAttention === 7);
      expect(fault.counts).toEqual((await refresh()).counts);
      expect(fault.counts).toEqual({ active: 0, saved: 1, needAttention: 7 });
      for (const drive of fault.drives) {
        expect(drive).toMatchObject({
          insertion: { checkpoint: null },
          presentation: { status: { code: "checkpoint_unavailable" }, metric: { percent: null } },
        });
      }
      renameSync(movedPointer, pointer);
      writer.discInspections.clearCurrent({ opticalDriveId: source.opticalDriveId });
      writer.discInspections.clearCurrent({ opticalDriveId: otherDrive.id });
      const absent = await readChangedEvent(stream, (event) => event.drives.every(({ insertion }) => insertion.state === "empty"));
      expect(absent.counts).toEqual((await refresh()).counts);
      expect(absent.counts).toEqual({ active: 0, saved: 1, needAttention: 6 });
      expect(absent.drives.map((drive: { presentation: { metric: unknown } }) => drive.presentation.metric)).toEqual([null, null]);
    } finally {
      controller.abort();
      await stream.cancel();
    }
  } finally {
    vi.useRealTimers();
    readerAccess.close();
    writer.close();
    recoveryFixture.dispose();
  }
});

it("cancels both first and subsequent checkpoint reads when a stream is retired", async () => {
  const { fixture: recoveryFixture, access } = await saveTimingArchive({ recoveryCompleted: true });
  vi.useRealTimers();
  try {
    for (const disconnect of ["initial", "update"] as const) {
      const request = new AbortController();
      let readStarted!: () => void;
      const started = new Promise<void>((resolve) => { readStarted = resolve; });
      let abortObserved!: () => void;
      const cancelled = new Promise<void>((resolve) => { abortObserved = resolve; });
      let reads = 0;
      const reader = {
        ...access,
        readDvdCheckpoint: (...args: Parameters<typeof access.readDvdCheckpoint>) => {
          reads++;
          if (disconnect === "update" && reads === 1) return access.readDvdCheckpoint(...args);
          return new Promise<never>((_resolve, reject) => {
            const signal = args[2]!.signal!;
            signal.addEventListener("abort", () => {
              abortObserved();
              reject(signal.reason);
            }, { once: true });
            readStarted();
          });
        },
      };
      const response = createDiscIntakeEventRoute(eventRequest(request.signal), () => reader, 5);
      if (disconnect === "update") {
        const stream = (await response).body!.getReader();
        await readEvent(stream);
        await started;
        await stream.cancel();
      } else {
        await started;
        request.abort();
        expect((await response).status).toBe(503);
      }
      await cancelled;
    }
  } finally {
    access.close();
    recoveryFixture.dispose();
  }
});

it("publishes the observation even if checkpoint verification cannot finish", async () => {
  const { fixture: recoveryFixture, access } = await saveTimingArchive({ recoveryCompleted: true });
  vi.useRealTimers();
  try {
    let passive: boolean | undefined;
    const reader = {
      ...access,
      readDvdCheckpoint: (...args: Parameters<typeof access.readDvdCheckpoint>) => {
        passive = args[2]?.passive;
        return new Promise<never>((_resolve, reject) => {
          const signal = args[2]!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const response = await createDiscIntakeRoute(() => reader);
    expect(response.status).toBe(200);
    expect(passive).toBe(true);
    expect(await response.json()).toMatchObject({
      counts: { active: 0, saved: 1, needAttention: 0 },
      drives: [{ insertion: { checkpoint: null }, presentation: {
        status: { code: "archive_saved" }, metric: { kind: "source_recovered", percent: null },
      } }],
    });
  } finally {
    access.close();
    recoveryFixture.dispose();
  }
}, 15_000);

it("shares Disc Record associations and unresolved reasons between HTTP, SSE and the JSON CLI", async () => {
  const workflow = createOperatorWorkflowFixture();
  const access = workflow.openAccess();
  const stream = new AbortController();
  try {
    const known = inspectSyntheticDvd(access, { driveName: "record-http-known" });
    const incomparable = inspectSyntheticDvd(access, {
      driveName: "record-http-incomparable", volumeLabel: "DVD_VIDEO", fingerprint: `sha256:${"c".repeat(64)}`,
    });
    const unreadableLabel = inspectSyntheticDvd(access, { driveName: "record-http-unreadable-label", volumeLabel: "unknown" });
    const blankLabel = inspectSyntheticDvd(access, {
      driveName: "record-http-blank-label", volumeLabel: "Title: 01, Length: 00:45:00.000 Chapters: 2",
    });
    const cli = await workflow.run(["disc-intake", "overview"]);
    expect(cli).toMatchObject({ exitCode: 0, result: { drives: [
      { id: known.drive.id, insertion: { discRecord: { state: "associated", id: expect.any(String) } } },
      { id: incomparable.drive.id, insertion: { label: null, discRecord: { state: "unresolved", reason: "incomparable_fingerprint" } } },
      { id: unreadableLabel.drive.id, insertion: { label: null, discRecord: { state: "associated", id: expect.any(String) } } },
      { id: blankLabel.drive.id, insertion: { label: null, discRecord: { state: "associated", id: expect.any(String) } } },
    ] } });
    const { observedAt: _cliTime, ...cliOverview } = cli.result as { observedAt: string };
    const refresh = await createDiscIntakeRoute(() => access);
    expect(refresh.status).toBe(200);
    const { observedAt: _httpTime, ...httpOverview } = await refresh.json();
    expect(httpOverview).toEqual(cliOverview);

    const events = await createDiscIntakeEventRoute(eventRequest(stream.signal), () => access);
    const reader = events.body!.getReader();
    try {
      const { observedAt: _sseTime, ...sseOverview } = await readEvent(reader);
      expect(sseOverview).toEqual(cliOverview);
    } finally {
      stream.abort();
      await reader.cancel();
    }

    for (const [kind, id] of [
      ["disc-inspections", known.inspection.id],
      ["disc-inspections", incomparable.inspection.id],
      ["detected-discs", known.disc.id],
      ["detected-discs", incomparable.disc.id],
    ] as const) {
      const result = await workflow.run(["inspect", kind, id]);
      const http = await createOperationsResponse(access, new Request(`http://rip-dvd.test/api/operations?kind=${kind}&id=${id}`));
      expect(http.status).toBe(200);
      expect(result.exitCode).toBe(0);
      const detail = await http.json();
      expect(detail).toEqual(result.result);
      if (kind === "disc-inspections") {
        const summary = await workflow.run(["inspect", kind, id, "--view", "summary"]);
        const summaryHttp = await createOperationsResponse(access,
          new Request(`http://rip-dvd.test/api/operations?kind=${kind}&id=${id}&view=summary`));
        expect(summaryHttp.status).toBe(200);
        const association = { item: { discRecord: detail.item.discRecord } };
        expect(summary).toMatchObject({ exitCode: 0, result: association });
        expect(await summaryHttp.json()).toMatchObject(association);
      }
    }
  } finally {
    access.close();
    workflow.dispose();
  }
});

it("returns the identified title and Season for the current disc through HTTP and the JSON CLI", async () => {
  const workflow = createOperatorWorkflowFixture();
  const access = workflow.openAccess();
  try {
    const { drive, inspection } = inspectSyntheticDvd(access, { driveName: "intake-season" });
    const identification = { kind: "tv_show", title: "Synthetic Harbour", seasonNumber: 0 };
    expect(await workflow.run(["disc-identification", "save", inspection.discRecordId!, "--key", "synthetic-intake-season",
      "--json", JSON.stringify({ expectedDecisionRevision: 0, ...identification })])).toMatchObject({ exitCode: 0 });

    const expected = { drives: [{ id: drive.id, insertion: { state: "inserted", identification } }] };
    const response = await createDiscIntakeRoute(() => access);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(expected);
    expect(await workflow.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: expected });
  } finally {
    access.close();
    workflow.dispose();
  }
});

it("resolves the same workflow targets and availability from current and retained intake through HTTP and the JSON CLI", async () => {
  const workflow = createOperatorWorkflowFixture();
  const access = workflow.openAccess();
  const requestFor = (path: string) => new Request(`http://rip-dvd.test${path}`);
  try {
    const { drive, disc, inspection } = inspectSyntheticDvd(access, { driveName: "intake-workflow-http" });
    const discRecordId = inspection.discRecordId!;
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const archiveId = access.archiveJobs.publish(claim, {
      archivePath: join(workflow.originalsLibraryPath, "synthetic-workflow.iso"), sizeBytes: 4096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    }).originalDiscArchiveId!;

    const initialCli = await workflow.run(["disc-intake", "overview"]);
    const initialHttp = await createDiscIntakeRoute(() => access);
    expect(initialHttp.status).toBe(200);
    const current = { drives: [{ id: drive.id, insertion: {
      identificationAction: { discRecordId, action: "identify" },
      cataloging: { discRecordId, actions: { start: false, resume: false, view: false } },
      originalDiscArchive: { id: archiveId },
    } }] };
    expect(await initialHttp.json()).toMatchObject(current);
    expect(initialCli).toMatchObject({ exitCode: 0, result: current });

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    expect(await workflow.run(["disc-identification", "save", discRecordId, "--key", "synthetic-handoff-http", "--json",
      JSON.stringify({ expectedDecisionRevision: 0, kind: "movie", title: "Synthetic Harbour" })])).toMatchObject({ exitCode: 0 });
    const identity = await createDiscIdentificationRoute(requestFor(`/api/disc-identification/${discRecordId}`), discRecordId, () => access);
    expect(identity.status).toBe(200);
    const { cataloging } = await identity.json();
    expect(cataloging).toMatchObject({ discRecordId, actions: { start: true, resume: false, view: false } });

    for (const [kind, id] of [
      ["disc-inspections", inspection.id], ["archive-requests", request.id], ["original-disc-archives", archiveId],
    ] as const) {
      const summary = await createOperationsResponse(access, requestFor(
        `/api/operations?${new URLSearchParams({ kind, id, view: "summary" })}`,
      ));
      expect(summary.status).toBe(200);
      const result = await workflow.run(["inspect", kind, id, "--view", "summary"]);
      const { item } = await summary.json();
      const expected = { id, identificationAction: { discRecordId, action: "edit" }, cataloging };
      expect(item).toMatchObject(expected);
      expect(result).toMatchObject({ exitCode: 0, result: { item: expected } });
      if (kind === "archive-requests") {
        expect(item.savedArchiveId).toBe(archiveId);
        expect(result.result).toMatchObject({ item: { savedArchiveId: archiveId } });
      }
    }

    const review = await readArchiveReviewRoute(requestFor(`/api/archive-reviews/${archiveId}`), { view: "show", id: archiveId }, () => access);
    expect(review.status).toBe(200);
    const result = await review.json();
    expect(result).toMatchObject({ archive: { id: archiveId }, association: { discRecordId }, cataloging: { state: "missing" } });
    expect(await workflow.run(["archive-review", "show", archiveId])).toMatchObject({ exitCode: 0, result });
  } finally {
    access.close();
    workflow.dispose();
  }
});
