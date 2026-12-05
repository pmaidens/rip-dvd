import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";

const fixtureRoot = resolve("test-results/catalog-review-browser-data");
const reviewDirectory = process.env.RIP_DVD_ARCHIVE_REVIEW_DIR;
test.use({ video: reviewDirectory ? "on" : "retain-on-failure" });

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), fullPage: true, animations: "disabled" });
}

test("keeps the Archive Job report through retry, replacement, reload and Overview history", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const access = createDataAccess({ databasePath: resolve(fixtureRoot, "rip-dvd.sqlite") });
  try {
    const variant = info.project.name;
    const label = `Synthetic investigation disc ${variant}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-archive-investigation-${variant}`,
      displayName: `Investigation drive ${variant}`, isEnabled: true, isPresent: true,
    });
    const insertion = { opticalDriveId: drive.id, mediaGeneration: `synthetic-${variant}`, mediaCapacityBytes: 2048 };
    let claim = access.discInspections.beginOrResume(insertion).claim!;
    for (let observation = 0; observation < 2; observation += 1) {
      await setTimeout(2500);
      claim = access.discInspections.recordSettlingObservation(claim, insertion).claim;
    }
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint: `synthetic-archive-investigation-${variant}`, volumeLabel: label,
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id });
    const request = access.archiveRequests.create({ detectedDiscId: disc.id });
    const firstAttempt = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
    access.archiveJobs.fail(firstAttempt, "Synthetic disc read failed");

    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text: string) {
          if (sessionStorage.getItem("synthetic-copy-blocked")) throw new Error("Synthetic clipboard denial");
          sessionStorage.setItem("synthetic-copied-report", text);
        },
      } });
    });
    await page.goto("/");
    const overviewTrigger = page.getByRole("link", { name: label, exact: true });
    await expect(overviewTrigger).toBeVisible();
    await overviewTrigger.focus();
    await page.keyboard.press("Enter");
    const details = page.getByRole("heading", { name: "Archive Request", exact: true });
    await expect(details).toBeFocused();
    await page.goBack();
    await expect(overviewTrigger).toBeFocused();
    await page.goForward();
    await expect(details).toBeFocused();
    await page.goBack();
    await expect(overviewTrigger).toBeFocused();
    await page.goForward();
    await expect(details).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`/discs/requests/${request.id}\\?`));

    await page.getByRole("link", { name: "Investigate problem", exact: true }).click();
    await expect(page.getByRole("link", { name: "Back to Overview" })).toBeVisible();
    const reportHeading = page.getByRole("heading", { name: "Attempt report" });
    const report = page.getByLabel("Selectable report text");
    await expect(reportHeading).toBeFocused();
    await expect(report).toContainText(firstAttempt.id);
    const text = await report.textContent();
    await page.getByRole("button", { name: "Copy report" }).click();
    await expect(page.getByText("Report copied.")).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem("synthetic-copied-report"))).toBe(text);
    await page.evaluate(() => sessionStorage.setItem("synthetic-copy-blocked", "true"));
    await page.getByRole("button", { name: "Copy report" }).click();
    await expect(page.getByText("Clipboard access is unavailable.", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(text);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    await page.getByRole("button", { name: "Retry archive", exact: true }).click();
    await expect(page.getByText("Retry requested.", { exact: false })).toBeVisible();
    const retry = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacement = access.discInspections.beginOrResume({ ...insertion, mediaGeneration: "synthetic-replacement" });
    expect(replacement.inspection.id).not.toBe(inspection.id);

    await expect(page.getByText("Attempt 1 · Previous attempt", { exact: true })).toBeVisible();
    await expect(page.getByText("A newer attempt is available.", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Refresh history" }).click();
    await expect(page.getByText("Attempt 2", { exact: true })).toBeVisible();
    await expect(report).toHaveText(text!);
    await page.reload();
    await expect(reportHeading).toBeFocused();
    await expect(report).toHaveText(text!);
    await capture(page, `archive-report-${variant}`);

    await expect(page.getByRole("list", { name: "Current action availability" })).toBeVisible();
    await expect(page.getByText("Elapsed time", { exact: false })).toBeVisible();

    const headerRead = (url: URL) => url.pathname === "/api/operations" && url.searchParams.get("id") === request.id;
    const historyRead = (url: URL) => url.pathname === "/api/disc-intake/history" && url.searchParams.get("id") === request.id;
    for (const match of [headerRead, historyRead]) {
      await page.route(match, (route) => route.fulfill({ status: 503, json: { error: { code: "INSPECTION_UNAVAILABLE" } } }));
    }
    await expect(page.getByRole("list", { name: "Last known action availability" })).toBeVisible();
    await expect(page.getByText("Provisional, job status unconfirmed", { exact: true })).toBeVisible();
    await expect(report).toHaveText(text!);
    for (const match of [headerRead, historyRead]) await page.unroute(match);

    await page.getByRole("link", { name: "Back to Overview" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    access.archiveRequests.cancel(request.id);
    access.archiveJobs.abort(retry, "Synthetic cancellation settled");
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  } finally {
    access.close();
  }
});

test("opens the saved archive from its original request and reloads stale checkpoint evidence", async ({ page }, info) => {
  const variant = info.project.name === "desktop" ? "desktop" : "mobile";
  const recoveryId = `browser-damage-${variant}-recovery`;
  const requestId = `browser-damage-${variant}-request`;
  const operations = "http://127.0.0.1:3100/api/operations";
  const { item: recovery } = await (await page.request.get(`${operations}?kind=archive-recoveries&id=${recoveryId}`)).json();
  const archiveId = recovery.originalDiscArchiveId;
  const summary = await page.request.get(`${operations}?kind=original-disc-archives&id=${archiveId}&view=summary`);
  expect(summary.ok()).toBeTruthy();
  const archive = (await summary.json()).item;
  expect(archive.initialJob.archiveRequestId).toBe(requestId);
  if (variant === "desktop") await page.setViewportSize({ width: 820, height: 900 });

  const rangesPattern = `**/api/archive-recoveries/${recoveryId}/ranges*`;
  let staleShown = false;
  // Persistence tests advance a real checkpoint. Simulate that same response here
  // so the browser can also exercise an isolated transition and local recovery.
  await page.route(rangesPattern, async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    if (cursor === "synthetic-previous-checkpoint-page") {
      staleShown = true;
      await route.fulfill({ json: { available: false, unavailableReason: "DVD_RECOVERY_RANGE_CURSOR_STALE", ranges: null, nextCursor: null } });
      return;
    }
    const resource = new URL(route.request().url());
    const browserHost = resource.host;
    resource.hostname = "127.0.0.1";
    resource.searchParams.delete("cursor");
    const response = await route.fetch({ url: resource.href, headers: { ...route.request().headers(), host: browserHost } });
    const evidence = await response.json();
    expect(evidence.available, evidence.unavailableReason).toBe(true);
    if (cursor === "synthetic-next-checkpoint-page") {
      await route.fulfill({ response, json: {
        ...evidence, nextCursor: null, previousCursor: "synthetic-previous-checkpoint-page",
      } });
    } else {
      await route.fulfill({ response, json: {
        ...evidence, nextCursor: staleShown ? null : "synthetic-next-checkpoint-page",
      } });
    }
  });

  await page.goto(`/discs/requests/${requestId}`);
  await page.getByRole("link", { name: "View Original Disc Archive" }).click();
  await expect(page).toHaveURL(`/discs/archives/${archiveId}`);
  await expect(page.getByRole("heading", { name: "Original Disc Archive", exact: true })).toBeFocused();
  const [rangeRequest] = await Promise.all([
    page.waitForRequest((request) => request.url().includes(`/${recoveryId}/ranges`)),
    page.getByText("Source and checkpoint evidence", { exact: true }).click(),
  ]);
  expect(new URL(rangeRequest.url()).search).toBe("");
  await expect(page.getByText("Evidence from checkpoint revision 1")).toBeVisible();
  await expect(page.getByText("LBA 10", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  const previous = page.getByRole("button", { name: "Previous page" });
  await expect(previous).toBeEnabled();
  await previous.click();
  await expect(page.getByText("The checkpoint changed.", { exact: false })).toBeVisible();
  if (variant === "desktop") await capture(page, "archive-checkpoint-tablet-stale");
  await page.getByRole("button", { name: "First page" }).click();
  await expect(page.getByText("Evidence from checkpoint revision 1")).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);
  await page.getByText("Recovery history", { exact: true }).click();
  await expect(page.getByText("No Recovery passes were recorded.")).toBeVisible();
  await expect(page.getByText("History from checkpoint revision 1")).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh history" })).toBeEnabled();
  if (variant === "desktop") await capture(page, "archive-checkpoint-tablet-current");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Initial Archive Job", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/discs/requests/${requestId}`);
  await page.goForward();
  await expect(page).toHaveURL(`/discs/archives/${archiveId}`);
});

test("returns safely from an unavailable durable archive", async ({ page }) => {
  await page.goto("/discs/archives/synthetic-missing-archive?from=overview");
  await expect(page.getByText("This Original Disc Archive is unavailable.")).toBeVisible();
  await page.getByRole("link", { name: "Back to Overview" }).click();
  await expect(page).toHaveURL("/");
});
