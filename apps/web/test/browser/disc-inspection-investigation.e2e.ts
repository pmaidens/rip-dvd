import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";

const browserDataRoot = resolve("test-results/catalog-review-browser-data");
const candidate = "/discs/candidate";
const reviewDirectory = process.env.RIP_DVD_INSPECTION_REVIEW_DIR;

test.use({ video: reviewDirectory ? "on" : "retain-on-failure" });

async function openAccess() {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  return createDataAccess({ databasePath: resolve(browserDataRoot, "rip-dvd.sqlite") });
}

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), fullPage: true, animations: "disabled" });
}

test("keeps an open report through retry, reload and navigation, and restores intake focus", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-browser-report-${info.project.name}`,
      displayName: `Synthetic investigation drive ${info.project.name}`, isPresent: true, isEnabled: true,
    });
    const input = { opticalDriveId: drive.id, mediaGeneration: "synthetic-report", mediaCapacityBytes: 2048 };
    const started = access.discInspections.beginOrResume(input);
    const id = started.inspection.id;
    access.discInspections.record(started.claim!, { type: "fail", reasonCode: "metadata_read_failed" });

    await page.addInitScript(() => {
      const clipboard = {
        async writeText(text: string) {
          if (window.sessionStorage.getItem("synthetic-clipboard-off")) throw new Error("Synthetic restricted clipboard");
          window.sessionStorage.setItem("synthetic-copied-report", text);
        },
      };
      Object.defineProperty(navigator, "clipboard", { value: clipboard });
    });
    const driveUrl = `${candidate}?drive=${drive.id}`;
    await page.goto(driveUrl);
    const viewDetails = page.getByRole("link", { name: "View details" });
    await viewDetails.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/discs/inspections/${id}\\?`));
    await expect(page.getByRole("heading", { name: "Disc Inspection", exact: true })).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(driveUrl);
    await expect(viewDetails).toBeFocused();

    const investigate = page.getByRole("link", { name: "Investigate problem" });
    await investigate.focus();
    await page.keyboard.press("Enter");
    const heading = page.getByRole("heading", { name: "Attempt report" });
    const report = page.getByLabel("Selectable report text");
    await expect(heading).toBeFocused();
    await expect(report).toContainText("metadata_read_failed");
    const originalUrl = page.url();
    const displayed = await report.textContent();

    await page.getByRole("button", { name: "Copy report" }).click();
    await expect(page.getByText("Report copied.")).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem("synthetic-copied-report"))).toBe(displayed);
    await page.evaluate(() => sessionStorage.setItem("synthetic-clipboard-off", "true"));
    await page.getByRole("button", { name: "Copy report" }).click();
    await expect(page.getByText("Clipboard access is unavailable.", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(displayed);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    if (info.project.name === "desktop") {
      await capture(page, "inspection-report-desktop");
      await page.setViewportSize({ width: 820, height: 900 });
      await capture(page, "inspection-report-tablet");
    }

    const retryStatus = await page.evaluate(async (inspectionId) => {
      const response = await fetch(`/api/disc-inspections/${inspectionId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mutationKey: `synthetic-browser-report-retry:${inspectionId}` }),
      });
      return response.status;
    }, id);
    expect(retryStatus).toBe(200);
    const later = access.discInspections.beginOrResume(input);
    expect(later.inspection.id).toBe(id);
    expect(later.inspection.attemptCount).toBe(2);
    await expect(page.getByText("Attempt 1 · Previous attempt", { exact: true })).toBeVisible();
    await expect(report).toHaveText(displayed!);
    await expect(page.getByText("A newer attempt is available.", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Refresh history" }).click();
    await expect(page.getByText("Attempt 2", { exact: true })).toBeVisible();
    await expect(page.getByText("Current attempt", { exact: true })).toBeVisible();
    await expect(report).toHaveText(displayed!);
    access.discInspections.record(later.claim!, { type: "fail", reasonCode: "invalid_metadata" });
    await expect(page.getByRole("link", { name: "View report for attempt 2" })).toBeVisible();
    await expect(page.getByText("A newer attempt is available.", { exact: false })).toHaveCount(0);
    await expect(report).toHaveText(displayed!);
    if (info.project.name === "narrow-mobile") await capture(page, "inspection-report-phone-after-retry");

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByText("Previous insertion", { exact: true })).toBeVisible();
    await expect(report).toHaveText(displayed!);
    const replacement = access.discInspections.beginOrResume({ ...input, mediaGeneration: "synthetic-report-replacement" });
    await page.reload();
    await expect(heading).toBeFocused();
    await expect(page).toHaveURL(originalUrl);
    await expect(report).toHaveText(displayed!);
    await expect(page.getByText("Previous insertion", { exact: true })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(driveUrl);
    await expect(page.getByRole("heading", { name: drive.displayName! })).toBeFocused();
    await expect(viewDetails).toHaveAttribute("href", new RegExp(replacement.inspection.id));
    await page.goForward();
    await expect(page).toHaveURL(originalUrl);
    await expect(heading).toBeFocused();
    await expect(report).toHaveText(displayed!);

    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(page.getByRole("heading", { name: drive.displayName! })).toBeFocused();

    if (reviewDirectory && info.project.name === "narrow-mobile") {
      const video = page.video();
      await page.close();
      await video?.saveAs(resolve(reviewDirectory, "inspection-report-phone.webm"));
    }
  } finally {
    access.close();
  }
});

test("returns focus to the original carousel link after opening or closing a report", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-browser-focus-${info.project.name}`, isPresent: true, isEnabled: true,
    });
    const { claim } = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-focus", mediaCapacityBytes: 2048,
    });
    access.discInspections.record(claim!, { type: "fail", reasonCode: "metadata_read_failed" });

    await page.goto(`${candidate}?drive=${drive.id}`);
    const view = page.getByRole("link", { name: "View details" });
    const investigate = page.getByRole("link", { name: "Investigate problem" });
    const back = page.getByRole("link", { name: "Back to Disc intake" });
    const heading = page.getByRole("heading", { name: "Disc Inspection", exact: true });
    const reportHeading = page.getByRole("heading", { name: "Attempt report", exact: true });

    await view.click();
    await page.getByRole("link", { name: "View report for attempt 1" }).click();
    await expect(reportHeading).toBeFocused();
    await back.click();
    await expect(view).toBeFocused();

    await investigate.click();
    await page.getByRole("link", { name: "Close report" }).click();
    await expect(heading).toBeFocused();
    await back.click();
    await expect(investigate).toBeFocused();

    await view.click();
    let releaseObservation!: () => void;
    let observationWaiting = false;
    const held = new Promise<void>((resolveHeld) => { releaseObservation = resolveHeld; });
    await page.route((url) => url.pathname === "/api/disc-intake", async (route) => {
      observationWaiting = true;
      await held;
      await route.continue();
    });
    await back.click();
    await expect.poll(() => observationWaiting).toBe(true);
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await page.getByRole("link", { name: "Open Disc intake actions" }).press("Tab");
    await expect(refresh).toBeFocused();
    releaseObservation();
    await expect(view).toBeVisible();
    await expect(refresh).toBeFocused();
  } finally {
    access.close();
  }
});

test("loads technical evidence on demand and recovers a failed or stale section locally", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-browser-evidence-${info.project.name}`, displayName: "Synthetic technical evidence drive",
      isPresent: true, isEnabled: true,
    });
    const mediaGeneration = "synthetic-technical-evidence";
    const started = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration, mediaCapacityBytes: 2048,
    });
    for (const delay of [2505, 2505]) {
      await setTimeout(delay);
      access.discInspections.recordSettlingObservation(started.claim!, { mediaGeneration, mediaCapacityBytes: 2048 });
    }
    access.discInspections.record(started.claim!, {
      type: "metadata", volumeLabel: "Synthetic technical evidence", titleCount: 1, chapterCount: 25,
      audioStreamCount: 1, subtitleStreamCount: 1, totalBytes: 2048,
    });
    access.discInspections.record(started.claim!, {
      type: "hash_progress", bytesHashed: 1024, bytesPerSecond: null, etaSeconds: null,
    });
    const fingerprint = `dvdmeta-sha256:${"a".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: "Synthetic technical evidence",
      scanData: { schemaVersion: 2, contentId: fingerprint, titles: [
        { number: 1, durationSeconds: 462, chapters: 25,
          audioStreams: [{ id: 128, language: "English", format: "AC3", channels: 2 }],
          subtitles: [{ id: 32, language: "English", content: "Captions" }] },
      ] },
    });
    const { id } = started.inspection;
    let failSummary = true;
    await page.route("**/api/operations?*", async (route) => {
      if (failSummary) {
        failSummary = false;
        await route.fulfill({ status: 503 });
      } else {
        await route.continue();
      }
    });
    let titleReads = 0;
    let staleChapterPage = true;
    await page.route("**/api/disc-intake/history?*", async (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("collection") === "titles" && ++titleReads === 1) {
        await route.fulfill({ status: 503 });
      } else if (query.get("collection") === "chapters" && query.has("cursor") && staleChapterPage) {
        staleChapterPage = false;
        await route.fulfill({ status: 409 });
      } else {
        await route.continue();
      }
    });

    await page.goto(`/discs/inspections/${id}`);
    await expect(page.getByRole("heading", { name: "Disc Inspection", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).press("Enter");
    await expect(page.getByText("Current insertion", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeFocused();
    expect(titleReads).toBe(0);
    await page.getByText("Technical evidence", { exact: true }).click();
    await expect(page.getByText("This section is temporarily unavailable.", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).press("Enter");
    const titles = page.getByRole("group", { name: "Titles", exact: true });
    await expect(page.getByText("No technical evidence was retained for this collection.")).toBeVisible();
    await expect(titles).toBeFocused();
    access.discInspections.record(started.claim!, { type: "complete", detectedDiscId: disc.id });
    await expect(page.getByText("completed", { exact: true })).toBeVisible();
    await expect(page.getByText("Read 1,024 of 2,048 bytes")).toBeVisible();
    await page.getByRole("button", { name: "Check for evidence" }).press("Enter");
    await expect(page.getByText("Title 1", { exact: true })).toBeVisible();
    await expect(titles).toBeFocused();
    await page.getByText("Title 1", { exact: true }).click();
    await page.getByText("Chapters", { exact: true }).click();
    await expect(page.getByText("Chapter 20", { exact: true })).toBeVisible();
    const chapters = page.getByRole("group", { name: "Page chapters" });
    await chapters.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByText("This page no longer matches the recorded evidence.", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "First page" }).press("Enter");
    await expect(page.getByText("Chapter 20", { exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Chapters", exact: true })).toBeFocused();
    await chapters.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByText("Chapter 21", { exact: true })).toBeVisible();
    await page.getByText("Audio streams", { exact: true }).click();
    await expect(page.getByText("Stream 128 · English · AC3 · 2 channels")).toBeVisible();
    await page.getByText("Subtitle streams", { exact: true }).click();
    await expect(page.getByText("Stream 32 · English · Captions")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
    if (info.project.name === "desktop") await capture(page, "inspection-evidence-desktop");
  } finally {
    access.close();
  }
});

test("shows a scheduled retry as waiting while the failed attempt stays readable", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-retry-wait-${info.project.name}`, isPresent: true, isEnabled: true,
    });
    const { inspection, claim } = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-retry-wait", mediaCapacityBytes: 2048,
    });
    access.discInspections.record(claim!, {
      type: "retry", reasonCode: "drive_not_ready", retryAt: new Date(Date.now() + 60_000),
    });
    await page.goto(`/discs/inspections/${inspection.id}`);
    await expect(page.getByRole("status").filter({ hasText: "Inspection retry waiting" })).toBeVisible();
    await page.getByRole("link", { name: "View report for attempt 1" }).click();
    await expect(page.getByLabel("Selectable report text")).toContainText("drive_not_ready");
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /^aborted$/ })).toBeVisible();
    await expect(page.getByLabel("Selectable report text")).toContainText("drive_not_ready");
  } finally {
    access.close();
  }
});

test("distinguishes missing records and attempts with no retained report", async ({ page }, info) => {
  await page.goto("/discs/inspections/synthetic-missing");
  await expect(page.getByText("This Disc Inspection is unavailable.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Disc intake" })).toBeVisible();

  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-browser-unrecorded-${info.project.name}`, isEnabled: true, isPresent: true,
    });
    const { inspection, claim } = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-unrecorded", mediaCapacityBytes: 2048,
    });
    const id = inspection.id;
    const { currentAttemptId } = await page.evaluate(async (inspectionId) => {
      const query = new URLSearchParams({ kind: "disc-inspections", id: inspectionId });
      return (await fetch(`/api/disc-intake/history?${query}`)).json();
    }, id);
    await page.goto(`/discs/inspections/${id}?attempt=${encodeURIComponent(currentAttemptId)}`);
    await expect(page.getByRole("heading", { name: "Attempt report" })).toBeFocused();
    await expect(page.getByText("No investigation report was recorded for this attempt.")).toBeVisible();
    await page.getByText("Technical evidence", { exact: true }).click();
    await expect(page.getByText("No technical evidence was retained for this collection.")).toBeVisible();
    access.discInspections.record(claim!, { type: "fail", reasonCode: "drive_not_ready" });
    await page.getByRole("button", { name: "Check for report" }).press("Enter");
    await expect(page.getByLabel("Selectable report text")).toContainText("drive_not_ready");
    await expect(page.getByRole("group", { name: "Attempt report evidence", exact: true })).toBeFocused();
  } finally {
    access.close();
  }
});
