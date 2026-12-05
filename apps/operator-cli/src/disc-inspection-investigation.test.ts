import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { beginSettledDiscInspectionForTest } from "@rip-dvd/data-access/test-support";

import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("keeps attempt pages and reports anchored through retries and replacement", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-investigation", isEnabled: true, isPresent: true,
    });
    const input = { opticalDriveId: drive.id, mediaGeneration: "synthetic-original", mediaCapacityBytes: 2048 };
    const started = beginSettledDiscInspectionForTest(access, input);
    const { id } = started.inspection;
    access.discInspections.record(started.claim, {
      type: "metadata", volumeLabel: "Synthetic investigation", titleCount: 1, chapterCount: 1,
      audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2048,
    });
    access.discInspections.record(started.claim, {
      type: "hash_progress", bytesHashed: 100, bytesPerSecond: null, etaSeconds: null,
    });
    access.discInspections.record(started.claim, {
      type: "hash_progress", bytesHashed: 101, bytesPerSecond: null, etaSeconds: null,
    });
    access.discInspections.record(started.claim, {
      type: "fail", reasonCode: "metadata_read_failed", diagnostic: "Synthetic raw diagnostic",
    });
    started.restoreSystemTime();
    const history = (options: string[] = [], parent = id) =>
      fixture.run(["disc-intake", "history", "disc-inspections", parent, ...options]);
    const report = (attempt: string, parent = id) =>
      fixture.run(["disc-intake", "report", "disc-inspections", parent, attempt]);
    const retry = (key: string) =>
      fixture.run(["retry-disc-inspection", "--disc-inspection-id", id, "--key", key]);

    const original = await history();
    expect(original).toMatchObject({ exitCode: 0, result: { items: [
      { attemptNumber: 1, outcome: "failed", progress: { bytesHashed: 101, totalBytes: 2048 } },
    ] } });
    const { items: [first] } = original.result as { items: { id: string }[] };
    const originalReport = await report(first!.id);
    expect(originalReport).toMatchObject({ exitCode: 0, result: {
      inspectionId: id, attempt: { id: first!.id, attemptNumber: 1, outcome: "failed" },
      text: expect.stringContaining("metadata_read_failed"),
    } });
    expect(originalReport.stdout).not.toContain("Synthetic raw diagnostic");
    expect(originalReport.stdout).toContain("Read: 101 of 2048 bytes");

    expect(await retry("synthetic-retry-one")).toMatchObject({ exitCode: 0 });
    const next = access.discInspections.beginOrResume(input);
    const firstPage = await history(["--limit", "1"]);
    expect(firstPage).toMatchObject({ exitCode: 0, result: {
      items: [{ attemptNumber: 2, outcome: "running", progress: null }], nextCursor: expect.any(String), previousCursor: null,
    } });
    const page = firstPage.result as { currentAttemptId: string; items: { id: string }[]; nextCursor: string; pageCursor: string };
    expect(page.currentAttemptId).toBe(page.items[0]!.id);
    expect(await report(page.currentAttemptId)).toMatchObject({ exitCode: 0, result: {
      availability: "unavailable", text: null,
    } });

    access.discInspections.record(next.claim!, { type: "fail", reasonCode: "invalid_metadata" });
    expect(await retry("synthetic-retry-two")).toMatchObject({ exitCode: 0 });
    const third = access.discInspections.beginOrResume(input);
    expect(third.inspection.attemptCount).toBe(3);
    const secondPage = await history(["--limit", "1", "--cursor", page.nextCursor]);
    expect(secondPage).toMatchObject({ exitCode: 0, result: {
      items: [{ id: first!.id, progress: { bytesHashed: 101, totalBytes: 2048 } }],
      nextCursor: null, previousCursor: expect.any(String),
    } });
    const { previousCursor } = secondPage.result as { previousCursor: string };
    expect(await history(["--limit", "1", "--cursor", previousCursor])).toMatchObject({
      result: { items: [{ id: page.currentAttemptId, outcome: "failed" }], previousCursor: null },
    });
    expect(await history(["--limit", "1", "--cursor", page.pageCursor])).toMatchObject({
      result: { items: [{ id: page.currentAttemptId, outcome: "failed" }], previousCursor: null },
    });
    expect(await history(["--limit", "1"])).toMatchObject({ result: { items: [{ attemptNumber: 3 }] } });
    expect(await report(page.currentAttemptId)).toMatchObject({
      result: { attempt: { id: page.currentAttemptId }, text: expect.stringContaining("invalid_metadata") },
    });

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacement = access.discInspections.beginOrResume({ ...input, mediaGeneration: "synthetic-replacement" }).inspection;
    expect(await report(first!.id)).toEqual(originalReport);
    expect(await report(first!.id, replacement.id)).toMatchObject({ exitCode: 2, result: { error: { code: "NOT_FOUND" } } });
    expect(await history(["--cursor", page.nextCursor], replacement.id)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    const summary = await fixture.run(["inspect", "disc-inspections", id, "--view", "summary"]);
    expect(summary).toMatchObject({
      exitCode: 0, result: { item: { id, isCurrent: false, opticalDriveId: drive.id } },
    });
    expect(summary.result).not.toHaveProperty("item.attempts");
    expect(summary.result).not.toHaveProperty("item.archiveJobs");
    expect(summary.result).not.toHaveProperty("item.diagnostic");
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shows automatic retry wait without reporting the previous read as active", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-retry-wait", isEnabled: true, isPresent: true,
    });
    const started = beginSettledDiscInspectionForTest(access, {
      opticalDriveId: drive.id, mediaGeneration: "synthetic-retry-wait", mediaCapacityBytes: 2048,
    });
    try {
      access.discInspections.record(started.claim, {
        type: "metadata", volumeLabel: null, titleCount: 1, chapterCount: 1,
        audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2048,
      });
      access.discInspections.record(started.claim, {
        type: "hash_progress", bytesHashed: 1024, bytesPerSecond: null, etaSeconds: null,
      });
      access.discInspections.record(started.claim, {
        type: "retry", reasonCode: "content_read_failed", retryAt: new Date(Date.now() + 60_000),
      });
    } finally {
      started.restoreSystemTime();
    }
    const { id } = started.inspection;
    expect(await fixture.run(["inspect", "disc-inspections", id, "--view", "summary"])).toMatchObject({
      exitCode: 0, result: { item: { phase: "retry_wait", bytesHashed: null, totalBytes: null } },
    });
    expect(await fixture.run(["disc-intake", "history", "disc-inspections", id])).toMatchObject({
      exitCode: 0, result: { items: [{ outcome: "failed", progress: { bytesHashed: 1024, totalBytes: 2048 } }] },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("pages each DVD evidence collection with inspection and title ownership", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-evidence", isPresent: true, isEnabled: true });
    const fingerprint = `dvdmeta-sha256:${"1".repeat(64)}`;
    const register = (chapters: number) => access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: "Synthetic disc",
      scanData: { schemaVersion: 2, contentId: fingerprint, titles: [
        { number: 1, durationSeconds: 90, chapters,
          audioStreams: [{ id: 128, languageCode: "en" }, { id: 129, languageCode: "fr" }],
          subtitles: [{ id: 32, languageCode: "en" }, { id: 33, languageCode: "fr" }] },
        { number: 5, durationSeconds: 2, chapters: 1, audioStreams: [], subtitles: [] },
      ] },
    });
    const complete = (generation: string, chapters: number) => {
      const disc = register(chapters);
      const settled = beginSettledDiscInspectionForTest(access, {
        opticalDriveId: drive.id, mediaGeneration: generation, mediaCapacityBytes: 2048,
      });
      try {
        return access.discInspections.record(settled.claim, { type: "complete", detectedDiscId: disc.id }).id;
      } finally {
        settled.restoreSystemTime();
      }
    };
    const id = complete("synthetic-evidence-original", 101);
    const read = (collection: string, options: string[] = [], parent = id) =>
      fixture.run(["disc-intake", "history", "disc-inspections", parent, "--collection", collection, ...options]);
    const summary = (parent: string) => fixture.run(["inspect", "disc-inspections", parent, "--view", "summary"]);

    expect(await summary(id)).toMatchObject({ result: { item: { collectionAvailability: {
      attempts: "available", titles: "available", chapters: "available", audio: "available", subtitles: "available",
    } } } });
    expect(await read("titles", ["--limit", "1"])).toMatchObject({ result: {
      availability: "available", items: [{ number: 1, durationSeconds: 90, chapterCount: 101 }], nextCursor: expect.any(String),
    } });
    const chapters = await read("chapters", ["--title", "1"]);
    expect(chapters).toMatchObject({ result: {
      items: Array.from({ length: 20 }, (_, index) => ({ number: index + 1 })), nextCursor: expect.any(String),
    } });
    const { nextCursor } = chapters.result as { nextCursor: string };
    expect(await read("chapters", ["--title", "1", "--cursor", nextCursor])).toMatchObject({
      result: { items: Array.from({ length: 20 }, (_, index) => ({ number: 21 + index })) },
    });
    const singleChapter = await read("chapters", ["--title", "1", "--limit", "1"]);
    const afterFirstChapter = (singleChapter.result as { nextCursor: string }).nextCursor;
    const widerChapterPage = await read("chapters", ["--title", "1", "--cursor", afterFirstChapter]);
    expect(widerChapterPage).toMatchObject({ result: {
      items: Array.from({ length: 20 }, (_, index) => ({ number: index + 2 })), previousCursor: expect.any(String),
    } });
    const beforeChapterTwo = (widerChapterPage.result as { previousCursor: string }).previousCursor;
    expect(await read("chapters", ["--title", "1", "--cursor", beforeChapterTwo])).toMatchObject({
      result: { items: [{ number: 1 }], previousCursor: null, nextCursor: afterFirstChapter },
    });
    expect(await read("audio", ["--title", "1", "--limit", "1"])).toMatchObject({
      result: { items: [{ id: 128, languageCode: "en" }], nextCursor: expect.any(String) },
    });
    expect(await read("subtitles", ["--title", "1", "--limit", "1"])).toMatchObject({
      result: { items: [{ id: 32, languageCode: "en" }], nextCursor: expect.any(String) },
    });
    expect(await read("audio", ["--title", "5"])).toMatchObject({ result: { availability: "available", items: [] } });
    expect(await read("audio", ["--title", "2"])).toMatchObject({ exitCode: 2, result: { error: { code: "NOT_FOUND" } } });
    expect(await read("chapters", ["--title", "5", "--cursor", nextCursor])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    expect(await read("chapters", ["--title", "1", "--limit", "101"])).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacement = complete("synthetic-evidence-replacement", 2);
    expect(await read("titles")).toMatchObject({ result: { items: [{ chapterCount: 101 }, { number: 5 }] } });
    expect(await read("chapters", ["--title", "1"], replacement)).toMatchObject({
      result: { items: [{ number: 1 }, { number: 2 }], nextCursor: null },
    });
    expect(await read("chapters", ["--title", "1", "--cursor", nextCursor], replacement)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    // Simulate a record from before insertion-scoped scans were retained.
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare("DELETE FROM disc_inspection_scans WHERE disc_inspection_id = ?").run(replacement);
      expect(await read("chapters", ["--title", "1"], replacement)).toMatchObject({
        result: { availability: "available", items: [{ number: 1 }, { number: 2 }] },
      });
      sqlite.prepare(`
        UPDATE detected_discs SET scan_data = ?
        WHERE id = (SELECT detected_disc_id FROM disc_inspections WHERE id = ?)
      `).run(JSON.stringify({
        legacySchemaVersion: 2,
        titles: [{ number: 1, seconds: 90, chapters: 2, audio_streams: 2, subtitles: 1 }, { number: 5 }],
      }), replacement);
      expect(await summary(replacement)).toMatchObject({ result: { item: { collectionAvailability: {
        titles: "available", chapters: "available", audio: "unavailable", subtitles: "unavailable",
      } } } });
      expect(await read("titles", [], replacement)).toMatchObject({ result: { items: [
        { number: 1, durationSeconds: 90, chapterCount: 2 },
        { number: 5, durationSeconds: null, chapterCount: null },
      ] } });
      expect(await read("chapters", ["--title", "5"], replacement)).toMatchObject({
        exitCode: 0, result: { availability: "unavailable", items: [] },
      });
      expect(await read("audio", ["--title", "1"], replacement)).toMatchObject({
        exitCode: 0, result: { availability: "unavailable", items: [] },
      });
      const legacyPage = await read("chapters", ["--title", "1", "--limit", "1"], replacement);
      const legacyCursor = (legacyPage.result as { nextCursor: string }).nextCursor;
      expect(legacyCursor).toEqual(expect.any(String));
      sqlite.prepare(`
        UPDATE detected_discs SET detected_at = (
          SELECT completed_at + 1 FROM disc_inspections WHERE id = ?
        ) WHERE id = (SELECT detected_disc_id FROM disc_inspections WHERE id = ?)
      `).run(replacement, replacement);
      expect(await read("chapters", ["--title", "1", "--cursor", legacyCursor], replacement)).toMatchObject({
        exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
      });
      expect(await read("chapters", ["--title", "1"], replacement)).toMatchObject({
        exitCode: 0, result: { availability: "unavailable" },
      });
      expect(await summary(replacement)).toMatchObject({ result: { item: { collectionAvailability: {
        attempts: "available", titles: "unavailable", chapters: "unavailable", audio: "unavailable", subtitles: "unavailable",
      } } } });
    } finally {
      sqlite.close();
    }
    const noMedia = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-no-evidence", isPresent: true, isEnabled: true });
    const unrecorded = access.discInspections.beginOrResume({
      opticalDriveId: noMedia.id, mediaGeneration: "synthetic-unrecorded", mediaCapacityBytes: 2048,
    }).inspection;
    expect(await read("titles", [], unrecorded.id)).toMatchObject({
      exitCode: 0, result: { availability: "unavailable", items: [], reason: expect.any(String) },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});
