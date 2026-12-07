import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";
import type { DataAccess } from "@rip-dvd/data-access";

const reviewDirectory = process.env.RIP_DVD_ARCHIVING_REVIEW_DIR;
test.use({ video: reviewDirectory ? "on" : "retain-on-failure" });
test.setTimeout(90_000);

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), fullPage: true, animations: "disabled" });
}

async function openFixture() {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  return createDataAccess({ databasePath: resolve("test-results/catalog-review-browser-data/rip-dvd.sqlite") });
}

async function insertDisc(access: DataAccess, variant: string) {
  const label = `Synthetic Archiving disc ${variant}`;
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-archiving-${variant}`, displayName: "Synthetic Archiving drive", isPresent: true, isEnabled: true,
  });
  const input = { opticalDriveId: drive.id, mediaGeneration: `synthetic-archiving-${variant}`, mediaCapacityBytes: 4096 };
  let claim = access.discInspections.beginOrResume(input).claim!;
  for (let observation = 0; observation < 2; observation += 1) {
    await setTimeout(2500);
    claim = access.discInspections.recordSettlingObservation(claim, input).claim;
  }
  const isoBytes = Buffer.alloc(input.mediaCapacityBytes);
  isoBytes.write(label, "utf8");
  const fingerprint = `sha256:${createHash("sha256").update(isoBytes).digest("hex")}`;
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: label, sizeBytes: input.mediaCapacityBytes,
  });
  access.discInspections.record(claim, {
    type: "metadata", volumeLabel: label, titleCount: 1, chapterCount: 1, audioStreamCount: 0,
    subtitleStreamCount: 0, totalBytes: input.mediaCapacityBytes,
  });
  const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
  return { drive, disc, inspection, label, input, isoBytes };
}

for (const width of [390, 820, 1440]) {
  test(`reviews cancellation and a new request at ${width} CSS px`, async ({ page }, info) => {
    test.skip((width === 390) !== (info.project.name === "narrow-mobile"), "This width runs in its matching Chromium project.");
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    const access = await openFixture();
    try {
      const variant = `${width}-${info.retry}-${info.repeatEachIndex}`;
      const { drive, disc, inspection, label, isoBytes } = await insertDisc(access, variant);
      await page.goto(`/discs?drive=${drive.id}`);
      const actions = page.getByRole("group", { name: "Disc intake actions" });
      const requestArchive = actions.getByRole("button", { name: "Request archive", exact: true });
      await expect(requestArchive).toBeEnabled();
      await requestArchive.click();
      await expect(page.getByText("Archive Request accepted.", { exact: false })).toBeVisible();
      const accepted = page.getByRole("link", { name: "Open Archive Request", exact: true });
      await accepted.click();
      await page.getByRole("link", { name: "Back to Disc intake" }).click();
      await expect(accepted).toBeFocused();
      const [request] = access.archiveRequests.listForDetectedDisc(disc.id);
      const failedJob = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
      access.archiveJobs.fail(failedJob, "Synthetic Archive Job read failure");
      const investigate = actions.getByRole("link", { name: "Investigate problem" });
      await expect(investigate).toBeVisible();
      await expect(actions.getByRole("button", { name: "Retry archive", exact: true })).toBeVisible();
      await investigate.click();
      await expect(page.getByRole("heading", { name: "Attempt report" })).toBeFocused();
      await expect(page.getByLabel("Selectable report text")).toContainText(failedJob.id);
      await page.getByRole("link", { name: "Back to Disc intake" }).click();
      await expect(investigate).toBeFocused();
      await actions.getByRole("button", { name: "Retry archive", exact: true }).click();
      await expect(page.getByText("Retry requested.", { exact: false })).toBeVisible();
      const waiting = actions.getByRole("button", { name: "Cancel request", exact: true });
      await waiting.click();
      const waitingReview = page.getByRole("dialog", { name: "Cancel request" });
      await expect(waitingReview.getByRole("button", { name: "Keep current state" })).toBeFocused();
      await expect(waitingReview).toContainText(label);
      await page.keyboard.press("ArrowRight");
      await expect(page).toHaveURL(new RegExp(`drive=${drive.id}`));
      await expect(waitingReview.getByRole("button", { name: "Keep current state" })).toBeFocused();
      await capture(page, `archiving-waiting-${width}`);
      await page.keyboard.press("Escape");
      await expect(waiting).toBeFocused();

      await waiting.click();
      const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
      await waitingReview.getByRole("button", { name: "Cancel request", exact: true }).click();
      await expect(page.getByText("Archiving has started.", { exact: false })).toBeVisible();
      expect(access.archiveRequests.find(request!.id)?.status).toBe("running");
      await actions.getByRole("button", { name: "Cancel archive", exact: true }).click();
      const runningReview = page.getByRole("dialog", { name: "Cancel archive" });
      await expect(runningReview.getByText("Cancellation stays pending", { exact: false })).toBeVisible();
      await expect(runningReview.getByRole("button", { name: "Keep current state" })).toBeFocused();
      await capture(page, `archiving-running-${width}`);
      await runningReview.getByRole("button", { name: "Cancel archive", exact: true }).click();
      await expect(page.locator("#disc-intake-selected-status")).toHaveText("Cancelling archive");
      expect(access.archiveRequests.find(request!.id)?.status).toBe("cancellation_requested");
      access.archiveJobs.abort(job, "Synthetic helper released the source");
      await expect(page.locator("#disc-intake-selected-status")).toHaveText("Archive cancelled");
      await expect(actions.getByRole("button", { name: "Request archive again", exact: true })).toHaveCount(0);

      const detail = page.getByRole("link", { name: "View Archive Request", exact: true });
      await detail.click();
      await expect(page.getByRole("heading", { name: "Archive Request", exact: true })).toBeFocused();
      await page.getByRole("button", { name: "Request archive again", exact: true }).click();
      const newRequest = page.getByRole("dialog", { name: "Request archive again" });
      await expect(newRequest.getByRole("button", { name: "Keep current state" })).toBeFocused();
      await expect(newRequest.getByText("Create a new Archive Request", { exact: false })).toBeVisible();
      await capture(page, `archiving-again-${width}`);
      await newRequest.getByRole("button", { name: "Request archive again", exact: true }).click();
      await expect(page.getByRole("link", { name: "Open Archive Request", exact: true })).toBeVisible();
      expect(access.archiveRequests.listForDetectedDisc(disc.id).map(({ status }) => status).sort()).toEqual(["cancelled", "pending"]);
      await page.getByRole("link", { name: "Back to Disc intake" }).click();
      await expect(page.getByRole("heading", { name: "Synthetic Archiving drive", exact: false })).toBeFocused();

      const saving = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
      if (width === 1440) {
        await page.goto(`/discs/requests/${saving.archiveRequestId}?drive=${drive.id}&from=overview`);
        await expect(page.getByRole("link", { name: "Back to Overview" })).toBeVisible();
      }
      await actions.getByRole("button", { name: "Cancel archive", exact: true }).click();
      const archivePath = resolve("test-results/catalog-review-browser-data/originals", `synthetic-archiving-${variant}.iso`);
      writeFileSync(archivePath, isoBytes);
      const { createCleanReadArchiveIntegrityEvidence, createNormalDvdArchiveBoundaryEvidence } = await import("@rip-dvd/data-access");
      const published = access.archiveJobs.publish(saving, {
        archivePath, sizeBytes: isoBytes.length,
        boundaryEvidence: createNormalDvdArchiveBoundaryEvidence({
          reportedSizeBytes: isoBytes.length,
          endpointProof: {
            proofVersion: "dvd-normal-endpoint-proof-v1", confirmationCount: 2, firstExcludedLba: 2,
            outOfRangeEvidence: {
              classifierVersion: "scsi-read-classifier-v2", scsiStatus: 2, hostStatus: 0, driverStatus: 8,
              senseResponseCode: 0x72, senseKey: 0x05, asc: 0x21, ascq: 0,
            },
          },
        }),
        integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy"),
      });
      await runningReview.getByRole("button", { name: "Cancel archive", exact: true }).click();
      await expect(page.getByText("Archive already saved.", { exact: false })).toBeVisible();
      const savedLink = page.getByRole("link", { name: "View saved archive" });
      await expect(savedLink).toHaveAttribute("href", new RegExp(`/discs/archives/${published.originalDiscArchiveId}`));
      if (width === 1440) {
        await savedLink.click();
        await expect(page.getByRole("link", { name: "Back to Overview" })).toBeVisible();
        await page.goto(`/discs?drive=${drive.id}`);
      }

      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
      const failedInspection = access.discInspections.beginOrResume({
        opticalDriveId: drive.id, mediaGeneration: `synthetic-unreadable-${width}`, mediaCapacityBytes: null,
      });
      access.discInspections.record(failedInspection.claim!, { type: "fail", reasonCode: "drive_not_ready" });
      await expect(investigate).toBeVisible();
      const retryInspection = actions.getByRole("button", { name: "Retry inspection", exact: true });
      await expect(retryInspection).toBeVisible();
      await retryInspection.click();
      await expect(page.locator("#disc-intake-selected-status")).toHaveText("Retry inspection requested");
      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    } finally {
      access.close();
    }
  });
}

test("checks and replays a lost response on the original Detected Disc after replacement", async ({ page }, info) => {
  const access = await openFixture();
  try {
    const original = await insertDisc(access, `lost-${info.project.name}`);
    const spareLabel = `Synthetic spare drive ${info.project.name}`;
    const spare = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-spare-${info.project.name}`, displayName: spareLabel, isPresent: true, isEnabled: true,
    });
    const submitted: unknown[] = [];
    await page.route("**/api/archive-requests", async (route) => {
      submitted.push(route.request().postDataJSON());
      if (submitted.length > 1) {
        await route.continue();
        return;
      }
      const upstream = new URL(route.request().url());
      const host = upstream.host;
      upstream.hostname = "127.0.0.1";
      const committed = await route.fetch({
        url: upstream.href, headers: { ...await route.request().allHeaders(), host },
      });
      expect(committed.status()).toBe(201);
      access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
      access.discInspections.beginOrResume({ ...original.input, mediaGeneration: "synthetic-replacement" });
      await route.abort();
    });
    await page.goto(`/discs?drive=${original.drive.id}`);
    await page.getByRole("button", { name: "Request archive", exact: true }).click();
    await expect(page.getByText("Outcome not yet confirmed.", { exact: false })).toBeVisible();
    const driveStrip = page.getByRole("group", { name: "Choose an Optical Drive" });
    await driveStrip.getByRole("button", { name: spareLabel, exact: false }).click();
    await expect(page).toHaveURL(new RegExp(`drive=${spare.id}`));
    await page.reload();
    await expect(page.getByText("Outcome not yet confirmed.", { exact: false })).toBeVisible();
    await expect(page.getByText("Original target now: pending.", { exact: false })).toBeVisible();
    const originalTarget = page.getByRole("link", { name: "View original target" });
    await expect(originalTarget).toHaveAttribute("href",
      new RegExp(`/discs/inspections/${original.inspection.id}\\?drive=${original.drive.id}`));
    await originalTarget.click();
    await expect(page.getByRole("heading", { name: "Disc Inspection", exact: true })).toBeFocused();
    const replay = page.getByRole("button", { name: "Check outcome with the same submission" });
    await replay.focus();
    await page.keyboard.press("Enter");
    const feedback = page.getByText("Archive Request accepted.", { exact: false });
    await expect(feedback).toBeVisible();
    await expect(feedback).toBeFocused();
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).toMatchObject({
      detectedDiscId: original.disc.id,
      review: { inspectionId: original.inspection.id, previousRequestId: null },
    });
    expect(submitted[1]).toEqual(submitted[0]);
    expect(access.archiveRequests.listForDetectedDisc(original.disc.id)).toHaveLength(1);
    access.discInspections.clearCurrent({ opticalDriveId: original.drive.id });
  } finally {
    access.close();
  }
});

test("restores Request archive after the same reviewed insertion reconnects", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "One Chromium project covers this admission race.");
  const access = await openFixture();
  try {
    const { drive, disc, inspection } = await insertDisc(access, "reconnect");
    let first = true;
    await page.route("**/api/archive-requests", async (route) => {
      if (first) {
        first = false;
        access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: false });
      }
      await route.continue();
    });
    await page.goto(`/discs?drive=${drive.id}`);
    const request = page.getByRole("button", { name: "Request archive", exact: true });
    await request.click();
    await expect(page.getByText("The inspected DVD is no longer eligible in its Optical Drive.", { exact: false })).toBeVisible();
    expect(access.archiveRequests.listForDetectedDisc(disc.id)).toHaveLength(0);
    access.catalog.upsertOpticalDrive({ devicePath: drive.devicePath, isPresent: true });
    await expect(request).toBeEnabled();
    const inspectionLink = page.getByRole("link", { name: "View details", exact: true });
    await inspectionLink.click();
    await expect(page.getByRole("heading", { name: "Disc Inspection", exact: true })).toBeFocused();
    await request.click();
    await expect(page.getByText("Archive Request accepted.", { exact: false })).toBeVisible();
    await page.getByRole("link", { name: "Open Archive Request", exact: true }).click();
    await page.getByRole("link", { name: "Back to Disc intake", exact: true }).click();
    await expect(inspectionLink).toBeFocused();
    const waiting = page.getByRole("button", { name: "Cancel request", exact: true });
    await waiting.focus();
    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-browser-worker")!;
    await expect(page.getByRole("button", { name: "Cancel archive", exact: true })).toBeFocused();
    access.archiveRequests.cancel(job.archiveRequestId);
    await expect(page.getByRole("heading", { name: "Synthetic Archiving drive", exact: false })).toBeFocused();
    access.archiveJobs.abort(job, "Synthetic helper released the source");
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  } finally {
    access.close();
  }
});
