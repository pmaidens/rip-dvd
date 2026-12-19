import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import type { DataAccess } from "@rip-dvd/data-access";

import { cacheSyntheticOutcomePoster, identifySyntheticOutcomeDisc } from "../../../operator-cli/src/last-outcome-artwork.test-support";

import { recordArchiveContentId } from "./archive-content-fixture";
import { inspectDvd } from "./disc-inspection-fixture";

const browserDataRoot = resolve("test-results/catalog-review-browser-data");
const reviewDirectory = process.env.RIP_DVD_DISC_IDENTIFICATION_REVIEW_DIR;

test.use({
  video: reviewDirectory ? "on" : "retain-on-failure",
  ...(process.env.RIP_DVD_DISC_IDENTIFICATION_INSTALLED_CHROME === "true" ? { channel: "chrome" } : {}),
});

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), animations: "disabled" });
}

async function openAccess() {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  return createDataAccess({
    databasePath: resolve(browserDataRoot, "rip-dvd.sqlite"),
    originalsLibraryPath: resolve(browserDataRoot, "originals"),
    mediaLibraryPath: resolve(browserDataRoot, "media"),
  });
}

test("keeps the original draft and save through Archiving, removal and replacement", async ({ page }, info) => {
  test.setTimeout(55_000);
  const access = await openAccess();
  try {
    const variant = `${info.project.name}-${info.retry}`;
    const driveName = `Synthetic identification drive ${variant}`;
    const durationOffset = info.retry * 100;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-identification-${variant}`,
      displayName: driveName, isEnabled: true, isPresent: true,
    });
    access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-identification-neighbor-${info.project.name}`,
      isEnabled: true, isPresent: true,
    });
    const originalLabel = "Synthetic harbour disc";
    const original = await inspectDvd(access, drive.id, originalLabel,
      (info.project.name === "desktop" ? 2700 : 2710) + durationOffset);
    access.archiveRequests.create({ detectedDiscId: original.disc.id });
    const claim = access.archiveJobs.startForInspection(original.inspection.id, "synthetic-identification-worker")!;
    access.archiveJobs.updateProgress(claim, { phase: "copying", progressPercent: 37, copyExtent: { processedBytes: 1536, requestedBytes: 4096 } });
    const driveUrl = `/discs?drive=${drive.id}`;
    await page.goto(driveUrl);
    const action = page.getByRole("button", { name: "Identify disc", exact: true });
    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    const title = dialog.getByLabel("Title", { exact: true });
    const manual = dialog.getByRole("button", { name: "Enter a title manually" });
    const selectedDriveHeading = page.getByRole("heading", { name: driveName, exact: true });

    await action.press("ArrowRight");
    await expect(action).toBeFocused();
    await expect(page).toHaveURL(driveUrl);
    await action.click();
    await expect(close).toBeFocused();
    await expect(dialog.getByText(originalLabel, { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Title search")).toBeVisible();
    if (info.project.name === "narrow-mobile") {
      expect((await dialog.boundingBox())?.height).toBeGreaterThan(page.viewportSize()!.height * 0.95);
    }
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("link", { name: "TMDB Credits" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(action).toBeFocused();

    await action.click();
    await page.goBack();
    await expect(dialog).toBeHidden();
    await expect(action).toBeFocused();

    await action.click();
    await manual.click();
    await dialog.getByLabel("Type").selectOption("tv_show");
    await title.fill("Lantern Harbour");
    await dialog.getByLabel(/Season/).fill("2");
    await expect(dialog.getByRole("progressbar", { name: "Archiving progress" })).toHaveAttribute("value", "37");
    await capture(page, `disc-identification-${info.project.name}-archiving`);
    if (info.project.name === "desktop") {
      await page.setViewportSize({ width: 820, height: 900 });
      await capture(page, "disc-identification-tablet-archiving");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }

    const keep = dialog.getByRole("button", { name: "Keep editing" });
    for (const dismiss of [() => close.click(), () => page.keyboard.press("Escape"), () => page.goBack()]) {
      await dismiss();
      await expect(keep).toBeFocused();
      await keep.click();
      await expect(title).toHaveValue("Lantern Harbour");
    }

    access.archiveJobs.updateProgress(claim, { phase: "copying", progressPercent: 75, copyExtent: { processedBytes: 3072, requestedBytes: 4096 } });
    await expect(dialog.getByRole("progressbar")).toHaveAttribute("value", "75");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await expect(dialog.getByText(/Disc removed/)).toBeVisible();
    await expect(title).toHaveValue("Lantern Harbour");

    access.archiveJobs.fail(claim, "Synthetic copy failure");
    const replacementLabel = "Synthetic replacement disc";
    const replacement = await inspectDvd(access, drive.id, replacementLabel,
      (info.project.name === "desktop" ? 1150 : 1160) + durationOffset);
    await expect(dialog.getByText("Archive failed", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/Another disc is in the drive/)).toBeVisible();
    await expect(dialog.getByText(originalLabel, { exact: true })).toBeVisible();
    await expect(dialog.getByLabel(/Season/)).toHaveValue("2");

    const keys: string[] = [];
    let releaseResponse!: () => void;
    const heldResponse = new Promise<void>((release) => { releaseResponse = release; });
    await page.route("**/api/disc-identification/*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().postDataJSON().mutationKey);
      if (keys.length !== 1) return route.continue();
      const upstream = new URL(route.request().url());
      const host = upstream.host;
      upstream.hostname = "127.0.0.1";
      const committed = await route.fetch({
        url: upstream.href, headers: { ...await route.request().allHeaders(), host },
      });
      expect(committed.ok()).toBe(true);
      await heldResponse;
      await route.abort();
    });
    await title.press("Enter");
    await expect(dialog.getByText("Saving identification…")).toBeVisible();
    await expect(save).toBeFocused();
    releaseResponse();
    await expect(dialog.getByRole("alert")).toContainText("The save could not be confirmed");
    await expect(title).toHaveValue("Lantern Harbour");
    await capture(page, `disc-identification-${info.project.name}-replacement`);
    await dialog.getByRole("button", { name: "Save and open Cataloging" }).click();
    await expect(dialog).toBeHidden();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${original.inspection.discRecordId}\\?`));
    await expect(page.getByRole("heading", { name: "Lantern Harbour" })).toBeVisible();
    await expect(page.getByText("Identified Season")).toBeVisible();
    await expect(page.getByRole("region", { name: "Disc inbox" }).getByText("Title 1", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Review archive" })).toHaveCount(0);
    await capture(page, `identification-handoff-tv-${info.project.name}`);
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(selectedDriveHeading).toBeFocused();
    await expect(page.getByRole("heading", { name: replacementLabel })).toBeVisible();

    await page.goto(`/discs/inspections/${original.inspection.id}`);
    const retainedEdit = page.getByRole("button", { name: "Edit identification" });
    await expect(page.getByText("Previous insertion", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Start Cataloging" }))
      .toHaveAttribute("href", `/catalog/discs/${original.inspection.discRecordId}?drive=${drive.id}`);
    await retainedEdit.click();
    await expect(dialog.getByText("Lantern Harbour · TV Show · Season 2", { exact: true })).toBeVisible();
    await capture(page, `retained-identification-${info.project.name}`);
    await close.click();
    await expect(retainedEdit).toBeFocused();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(selectedDriveHeading).toBeFocused();
    await expect(page.getByRole("heading", { name: replacementLabel })).toBeVisible();

    await action.click();
    await expect(dialog.getByText("No identification saved", { exact: true })).toBeVisible();
    await expect(dialog.getByText(replacementLabel, { exact: true })).toBeVisible();
    await manual.click();
    await title.fill("Pending title");

    const newer = await page.evaluate(async ({ id, key }) => {
      const response = await fetch(`/api/disc-identification/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save", mutationKey: key, expectedDecisionRevision: 0, kind: "movie", title: "The Paper Observatory" }),
      });
      return response.status;
    }, { id: replacement.inspection.discRecordId, key: `synthetic-newer-${variant}` });
    expect(newer).toBe(200);
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText("Close and reopen");
    await expect(title).toHaveValue("Pending title");
    await close.click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(dialog).toBeHidden();
    const edit = page.getByRole("button", { name: "Edit identification" });
    await expect(edit).toBeFocused();
    await edit.click();
    await expect(dialog.getByText("Operator decision")).toBeVisible();
    await manual.click();
    await expect(title).toHaveValue("The Paper Observatory");
    await dialog.getByRole("button", { name: "Mark unidentified" }).click();
    await expect(dialog).toBeHidden();
    await action.click();
    await expect(dialog.getByText("Marked unidentified", { exact: true })).toBeVisible();
    await close.click();
    await expect(action).toBeFocused();
  } finally {
    access.close();
  }
});

test("opens the particular saved archive from intake before Cataloging and restores focus on return", async ({ page }, info) => {
  test.setTimeout(55_000);
  const access = await openAccess();
  try {
    const { createCleanReadArchiveIntegrityEvidence } = await import("@rip-dvd/data-access");
    const { createNormalDvdArchiveBoundaryEvidenceForTest } = await import("@rip-dvd/data-access/test-support");
    const variant = info.project.name;
    const driveName = `Synthetic Beacon drive ${variant}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-beacon-${variant}`, displayName: driveName, isEnabled: true, isPresent: true,
    });
    const { disc, inspection } = await inspectDvd(access, drive.id, `Synthetic Beacon ${variant}`, 2520);
    const archiveRequest = access.archiveRequests.create({ detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    await page.goto(`/discs?drive=${drive.id}`);
    await expect(page.getByRole("button", { name: "Identify disc", exact: true })).toBeVisible();
    const reviewLink = page.getByRole("link", { name: "Review archive", exact: true });
    await expect(reviewLink).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Start Cataloging" })).toHaveCount(0);

    const archivePath = resolve(browserDataRoot, "originals", `synthetic-beacon-${variant}.iso`);
    const image = Buffer.alloc(4096);
    image.write(`Synthetic Beacon archive ${variant}`);
    writeFileSync(archivePath, image);
    const { originalDiscArchiveId } = access.archiveJobs.publish(claim, {
      archivePath, sizeBytes: image.length,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-beacon-archive"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(image.length),
    });
    if (!originalDiscArchiveId) throw new Error("Missing synthetic Original Disc Archive");
    await recordArchiveContentId(resolve(browserDataRoot, "rip-dvd.sqlite"), originalDiscArchiveId, image);
    const href = `/discs/archives/${originalDiscArchiveId}/review`;
    const intakeReview = `${href}?drive=${drive.id}&from=intake`;
    await expect(reviewLink).toHaveAttribute("href", intakeReview);
    await reviewLink.focus();
    await capture(page, `intake-archive-action-${variant}`);
    if (variant === "desktop") {
      await page.setViewportSize({ width: 820, height: 900 });
      await expect(reviewLink).toBeVisible();
      await capture(page, "intake-archive-action-tablet");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    await reviewLink.press("Enter");
    await expect(page.getByRole("heading", { name: "Archive Review", exact: true })).toBeFocused();
    await expect(page).toHaveURL(intakeReview);
    await expect(page.getByText("Playback binding requires a completed Disc Catalog.")).toBeVisible();
    await capture(page, `intake-archive-review-${variant}`);
    await page.goBack();
    await expect(reviewLink).toBeFocused();

    await reviewLink.press("Enter");
    await expect(page.getByRole("heading", { name: "Archive Review", exact: true })).toBeFocused();
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.reload();
    await page.getByRole("link", { name: "Back to Disc intake", exact: true }).click();
    await expect(page.getByRole("heading", { name: driveName, exact: true })).toBeFocused();
    await expect(page.getByText("No disc inserted", { exact: true })).toBeVisible();
    await expect(reviewLink).toHaveCount(0);

    const lastOutcome = page.getByRole("region", { name: "Last outcome" }).getByRole("link", { name: "View details" });
    await lastOutcome.click();
    const retainedReview = page.getByRole("link", { name: "Open Archive Review" });
    const context = new URLSearchParams({ drive: drive.id, focus: `outcome:original-disc-archives:${originalDiscArchiveId}` });
    const retainedHref = `${href}?${context}`;
    await expect(retainedReview).toHaveAttribute("href", retainedHref);
    await expect(page.getByRole("button", { name: "Identify disc", exact: true })).toBeVisible();
    await retainedReview.click();
    await expect(page).toHaveURL(retainedHref);
    await page.getByRole("link", { name: "Back to Original Disc Archive" }).click();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(lastOutcome).toBeFocused();
    await lastOutcome.press("Enter");
    await page.getByRole("link", { name: "View Archive Request" }).click();
    await expect(page).toHaveURL((url) => url.pathname === `/discs/requests/${archiveRequest.id}`);
    await expect(retainedReview).toHaveAttribute("href", retainedHref);
    await retainedReview.click();
    await expect(page).toHaveURL(retainedHref);

    const navigation = page.getByRole("navigation", { name: "Primary navigation" });
    for (const [name, url] of [
      ["Overview", "/"], ["Disc Catalogs", "/catalog"], ["Archive Reviews", "/discs/archives"],
      ["Encoding", "/encoding"], ["Verification", "/verification"], ["Settings", "/settings"], ["Disc intake", "/discs"],
    ] as const) {
      await navigation.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(url);
    }
    await expect(page.getByRole("heading", { name: "Disc intake", exact: true })).toBeVisible();
  } finally {
    access.close();
  }
});

test("moves restored action focus to the drive heading when a delayed observation reports replacement", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const driveName = `Synthetic delayed observation drive ${info.project.name}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-identification-focus-${info.project.name}`,
      displayName: driveName, isEnabled: true, isPresent: true,
    });
    await inspectDvd(access, drive.id, "Synthetic focus disc", 1720);
    await page.route("**/api/disc-intake/events", (route) => route.abort());
    await page.goto(`/discs?drive=${drive.id}`);
    const action = page.getByRole("button", { name: "Identify disc", exact: true });
    await action.click();

    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    let releaseRefresh!: () => void;
    const held = new Promise<void>((resolveRefresh) => { releaseRefresh = resolveRefresh; });
    // Hold the replacement observation before the fallback poll can see it.
    await page.route("**/api/disc-intake", async (route) => {
      await held;
      await route.continue();
    });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacementLabel = "Synthetic focus replacement";
    await inspectDvd(access, drive.id, replacementLabel, 1140);

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(action).toBeFocused();
    releaseRefresh();
    await expect(page.getByRole("heading", { name: replacementLabel })).toBeVisible();
    await expect(page.getByRole("heading", { name: driveName, exact: true })).toBeFocused();
  } finally {
    access.close();
  }
});

test("searches titles, retries TMDB and keeps candidate saves on the original disc", async ({ page }, info) => {
  test.setTimeout(45_000);
  const access = await openAccess();
  try {
    const variant = `${info.project.name}-${info.retry}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-title-search-${variant}`, isEnabled: true, isPresent: true,
    });
    const duration = (info.project.name === "desktop" ? 3500 : 3550) + info.retry * 100;
    const original = await inspectDvd(access, drive.id, "TERN_SIGNAL_S01D02", duration);
    const localTitle = `A Tern Signal ${variant}`;
    const localItem = access.catalog.createMediaItem({ kind: "movie", title: localTitle, year: 2020 });
    access.discIdentification.save({
      discRecordId: original.inspection.discRecordId!, mutationKey: `synthetic-search-previous-${variant}`,
      expectedDecisionRevision: 0, identity: { kind: "movie", title: "The Cloud Compass", seasonNumber: null },
    });
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);
    await page.getByRole("button", { name: "Edit identification" }).click();
    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    const query = dialog.getByLabel("Title search");
    const search = dialog.getByRole("button", { name: "Search", exact: true });
    const provider = dialog.getByRole("group", { name: "TMDB" });
    const local = dialog.getByRole("group", { name: "Local Catalog" });
    const providerMatch = provider.getByRole("radio", { name: /The Tern Signal.*TV Show.*2018.*Signal of the Terns/ });
    const manual = dialog.getByRole("button", { name: "Enter a title manually" });
    const manualTitle = dialog.getByLabel("Title", { exact: true });
    await expect(query).toHaveValue("Tern Signal");
    await query.fill("!!!");
    await search.click();
    await expect(dialog.getByRole("alert")).toHaveText("Enter a title with at least one letter or number.");
    await expect(provider).toHaveCount(0);
    await query.fill("Tern\tSignal");
    await search.click();
    await expect(dialog.getByRole("alert")).toHaveText("Remove control characters from the title query.");
    await expect(provider).toHaveCount(0);
    await query.fill("Tern Signal");

    let failProvider = false;
    let releaseOlder!: () => void;
    let startedOlder!: () => void;
    const olderStarted = new Promise<void>((resolve) => { startedOlder = resolve; });
    const holdOlder = new Promise<void>((resolve) => { releaseOlder = resolve; });
    await page.route("**/api/disc-identification/*", async (route) => {
      const { searchParams } = new URL(route.request().url());
      if (searchParams.get("source") === "provider") {
        const title = searchParams.get("query");
        if (title === "Tern Signal" && failProvider) {
          failProvider = false;
          return route.fulfill({ status: 503 });
        }
        if (title === "Paper Observatory") {
          startedOlder();
          await holdOlder;
          return route.continue().catch(() => {}); // The editor has already aborted this request.
        }
      }
      await route.continue();
    });
    await search.click();
    await local.getByRole("radio", { name: new RegExp(localTitle) }).check();
    await expect(local.getByRole("status")).toContainText(/local Catalog match/);
    await expect(provider.getByRole("status")).toHaveText("1 TMDB match.");
    await expect(providerMatch).toBeVisible();
    const renamedTitle = `The Renewed Tern Signal ${variant}`;
    access.catalog.updateMediaItem(localItem.id, { title: renamedTitle });
    await search.click();
    const refreshedLocal = local.getByRole("radio", { name: new RegExp(renamedTitle) });
    await expect(refreshedLocal).not.toBeChecked();
    await refreshedLocal.check();
    await expect(dialog.getByText(new RegExp(`Selected candidate · ${renamedTitle}`))).toBeVisible();
    await providerMatch.check();
    await expect(dialog.getByText("The Cloud Compass · Movie")).toBeVisible();
    await capture(page, `identification-search-${info.project.name}-success`);

    await manual.click();
    await manualTitle.fill("Synthetic preserved draft");
    await expect(providerMatch).not.toBeChecked();
    await providerMatch.check();
    await expect(manualTitle).toBeHidden();
    failProvider = true;
    await search.click();
    await expect(provider.getByText("TMDB search failed.")).toBeVisible();
    await expect(refreshedLocal).toBeVisible();
    await expect(dialog.getByText(/Selected candidate · The Tern Signal/)).toBeVisible();
    await capture(page, `identification-search-${info.project.name}-retry`);
    await provider.getByRole("button", { name: "Retry search" }).click();
    await expect(providerMatch).toBeChecked();
    await expect(query).toHaveValue("Tern Signal");
    await manual.click();
    await expect(manualTitle).toHaveValue("Synthetic preserved draft");
    await dialog.getByRole("button", { name: "Use search results" }).click();

    await query.fill("Paper Observatory");
    await search.click();
    await olderStarted;
    await expect(provider.getByText("Searching TMDB…")).toBeVisible();
    await query.fill("Tern Signal");
    await search.click();
    releaseOlder();
    await expect(providerMatch).toBeChecked();
    await expect(provider.getByRole("radio")).toHaveCount(1);

    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const replacement = await inspectDvd(access, drive.id, "DVD_VIDEO", duration + 10);
    await expect(dialog.getByText(/Another disc is in the drive/)).toBeVisible();
    await expect(providerMatch).toBeChecked();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(access.discIdentification.find(original.inspection.discRecordId!)?.identity).toMatchObject({
      title: "The Tern Signal", subject: { kind: "tv_show", source: "tmdb", id: 205 },
    });
    expect(access.discIdentification.find(replacement.inspection.discRecordId!)?.identity).toBeNull();

    await page.getByRole("button", { name: "Identify disc", exact: true }).click();
    await expect(query).toHaveValue("");
    await query.fill("Silent Quay");
    await search.click();
    await expect(provider.getByText("TMDB search failed.")).toBeVisible();
    await manual.click();
    await manualTitle.fill("Silent Quay");
    await capture(page, `identification-search-${info.project.name}-manual`);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Identification saved for Silent Quay.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Silent Quay", exact: true })).toBeVisible();
  } finally {
    access.close();
  }
});

test("selects a result during poster loading, reaches Credits and ignores superseded previews", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-poster-${info.project.name}`, displayName: "Synthetic poster drive",
      isEnabled: true, isPresent: true,
    });
    await inspectDvd(access, drive.id, "TERN_SIGNAL", info.project.name === "desktop" ? 3480 : 3490);
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);
    await page.getByRole("button", { name: "Identify disc", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    const provider = dialog.getByRole("group", { name: "TMDB" });
    const match = provider.getByRole("radio", { name: /The Tern Signal/ });
    const poster = provider.locator("[data-poster]");
    const query = dialog.getByLabel("Title search");
    const search = dialog.getByRole("button", { name: "Search", exact: true });

    let releaseImage!: () => void;
    let startImage!: () => void;
    const heldImage = new Promise<void>((resolve) => { releaseImage = resolve; });
    const imageStarted = new Promise<void>((resolve) => { startImage = resolve; });
    let firstImageUrl: string | undefined;
    let failedImageRequests = 0;
    await page.route("**/api/artwork/media/*", async (route) => {
      const url = route.request().url();
      if (firstImageUrl) {
        if (url === firstImageUrl) return route.continue();
        failedImageRequests += 1;
        return route.abort();
      }
      firstImageUrl = url;
      startImage();
      await heldImage;
      await route.continue();
    });
    await expect(query).toHaveValue("Tern Signal");
    await search.click();
    await match.scrollIntoViewIfNeeded();
    await imageStarted;
    await expect(poster).toHaveAttribute("data-poster", "placeholder");
    await match.check();
    await expect(match).toBeChecked();
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await capture(page, `identification-poster-${info.project.name}-loading`);

    releaseImage();
    await expect(poster).toHaveAttribute("data-poster", "available");
    const image = poster.locator("img");
    await expect(image).toHaveAttribute("src", /^\/api\/artwork\/media\/[a-f0-9]{64}$/);
    await expect(image).toHaveCSS("object-fit", "contain");
    await expect(match).toBeChecked();
    await capture(page, `identification-poster-${info.project.name}-loaded`);

    const credits = dialog.getByRole("link", { name: "TMDB Credits", exact: true });
    await credits.click();
    await expect(dialog.getByRole("heading", { name: "Credits", exact: true })).toBeFocused();
    await expect(dialog.getByText("This product uses the TMDB API but is not endorsed or certified by TMDB.")).toBeVisible();
    const logo = dialog.getByRole("img", { name: "The Movie Database (TMDB)" });
    await expect(logo).toHaveAttribute("src", "/credits/tmdb.svg");
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await capture(page, `identification-poster-${info.project.name}-credits`);
    await credits.click();

    let releasePreview!: () => void;
    let startPreview!: () => void;
    let finishPreview!: () => void;
    const heldPreview = new Promise<void>((resolve) => { releasePreview = resolve; });
    const previewStarted = new Promise<void>((resolve) => { startPreview = resolve; });
    const previewFinished = new Promise<void>((resolve) => { finishPreview = resolve; });
    let holdOlderPreview = true;
    await page.route("**/api/disc-identification/*", async (route) => {
      const url = new URL(route.request().url());
      if (!holdOlderPreview || !url.searchParams.get("preview")?.startsWith("movie.206.")) return route.continue();
      holdOlderPreview = false;
      const host = url.host;
      url.hostname = "127.0.0.1";
      const response = await route.fetch({ url: url.href, headers: { ...await route.request().allHeaders(), host } });
      expect(await response.json()).toMatchObject({ state: "available" });
      startPreview();
      await heldPreview;
      await route.fulfill({ response }).catch(() => {});
      finishPreview();
    });
    await query.fill("Paper Observatory");
    await search.click();
    const older = provider.getByRole("radio", { name: /The Paper Observatory/ });
    await older.scrollIntoViewIfNeeded();
    await previewStarted;

    await query.fill("Tern Signal");
    await search.click();
    await match.scrollIntoViewIfNeeded();
    releasePreview();
    await previewFinished;
    await expect(older).toHaveCount(0);
    await expect(match).toBeChecked();
    expect(failedImageRequests).toBe(0);

    // Request a different version because Chromium can reuse the decoded first poster.
    await query.fill("Paper Observatory");
    await search.click();
    await older.scrollIntoViewIfNeeded();
    await expect.poll(() => failedImageRequests).toBe(1);
    await expect(poster).toHaveAttribute("data-poster", "placeholder");
    await expect(poster.locator("img")).toHaveCount(0);
    await older.check();
    await expect(older).toBeChecked();
    await capture(page, `identification-poster-${info.project.name}-fallback`);
  } finally {
    access.close();
  }
});

test.describe("automatic Disc Identification", () => {
  for (const automatic of [false, true]) {
    const mode = automatic ? "automatic" : "manual";
    test(`updates identification during ${mode} Archiving and keeps the operator’s focus`, async ({ page }, info) => {
      test.setTimeout(45_000);
      const access = await openAccess();
      const gates = mkdtempSync(resolve(tmpdir(), "rip-dvd-lookup-gates-"));
      const variant = `${info.project.name}-${mode}`;
      const title = automatic ? "The Pine Lantern" : "The Clockwork Island";
      const observed = automatic ? "PINE_LANTERN" : "CLOCKWORK_ISLAND";
      const gate = resolve(gates, automatic ? "72" : "71");
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/synthetic-background-${variant}`, isPresent: true, isEnabled: true,
      });
      let worker: ReturnType<typeof spawn> | undefined;
      let stopped: Promise<unknown> | undefined;
      try {
        const { disc, inspection } = await inspectDvd(access, drive.id, observed,
          (automatic ? 6500 : 5800) + (info.project.name === "desktop" ? 0 : 1));
        if (automatic) {
          access.archivingSettings.set({ mutationKey: `synthetic-lookup-enable-${variant}`, automaticallyArchiveInsertedDvds: true });
          access.archiveRequests.admitAutomatically({ inspectionId: inspection.id, mediaGeneration: inspection.mediaGeneration });
          access.archivingSettings.set({ mutationKey: `synthetic-lookup-disable-${variant}`, automaticallyArchiveInsertedDvds: false });
        } else {
          access.archiveRequests.create({ detectedDiscId: disc.id });
        }
        const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-copy-while-identifying");
        if (!claim) throw new Error("Expected an Archive Job claim");
        access.archiveJobs.updateProgress(claim, {
          phase: "copying", progressPercent: 37, copyExtent: { processedBytes: 1536, requestedBytes: 4096 },
        });

        const url = new URL(`/discs?drive=${drive.id}`, info.config.metadata.identificationBaseURL);
        await page.goto(url.href);
        await expect(page.getByRole("heading", { name: observed })).toBeVisible();
        await expect(page.getByText("Automatic lookup queued.")).toBeVisible();
        const action = page.getByRole("button", { name: /^(Identify disc|Edit identification)$/ });
        const dialog = page.getByRole("dialog", { name: "Disc Identification" });
        const query = dialog.getByLabel("Title search");
        const draft = dialog.getByLabel("Title", { exact: true });
        const candidateTitle = `Synthetic retained candidate ${info.project.name}`;
        const candidate = dialog.getByRole("radio", { name: new RegExp(candidateTitle) });
        if (automatic) {
          access.catalog.createMediaItem({ kind: "movie", title: candidateTitle, year: 2020 });
          await action.click();
          await dialog.getByRole("button", { name: "Enter a title manually" }).click();
          await query.fill(candidateTitle);
          await draft.fill("A retained manual draft");
          await dialog.getByRole("button", { name: "Use search results" }).click();
          await dialog.getByRole("button", { name: "Search", exact: true }).click();
          await candidate.check();
        } else {
          await action.focus();
        }

        // Launch the deployed entry point as a separate process with only TMDB stubbed.
        worker = spawn(process.execPath, [
          "--import", resolve("test/browser/fixtures/automatic-identification-provider.mjs"),
          resolve("../notification-worker/dist/index.js"),
        ], { env: {
          ...process.env,
          RIP_DVD_DATABASE_PATH: resolve(browserDataRoot, "rip-dvd.sqlite"),
          RIP_DVD_MEDIA_LIBRARY_PATH: resolve(browserDataRoot, "media"),
          RIP_DVD_ORIGINALS_LIBRARY_PATH: resolve(browserDataRoot, "originals"),
          RIP_DVD_WORKER_POLL_INTERVAL_MS: "50",
          RIP_DVD_IDENTIFICATION_TEST_GATES: gates,
          TMDB_API_TOKEN: "synthetic-test-token",
        }, stdio: "inherit" });
        stopped = once(worker, "exit");
        const status = automatic ? dialog : page;
        await expect(status.getByText("Searching for the disc title…")).toBeVisible({ timeout: 15_000 });
        writeFileSync(gate, "");
        await expect(status.getByText(/Automatic match. Exact title match/)).toBeVisible();
        if (automatic) {
          await expect(dialog.getByText(`${title} · Movie`, { exact: true })).toBeVisible();
          await expect(query).toHaveValue(candidateTitle);
          await expect(candidate).toBeChecked();
          await expect(candidate).toBeFocused();
          await dialog.getByRole("button", { name: "Enter a title manually" }).click();
          await expect(draft).toHaveValue("A retained manual draft");
          await expect(dialog.getByRole("progressbar")).toHaveAttribute("value", "37");
          await capture(page, `automatic-identification-${variant}-draft`);
          await dialog.getByRole("button", { name: "Mark unidentified" }).click();
          await expect(dialog).toBeHidden();
          await page.reload();
          await expect(page.getByRole("heading", { name: observed })).toBeVisible();
          await action.click();
          await expect(dialog.getByText("Marked unidentified", { exact: true })).toBeVisible();
        } else {
          await expect(page.getByRole("heading", { name: title })).toBeVisible();
          await expect(dialog).toBeHidden();
          await expect(action).toBeFocused();
          await expect(page.getByText("37% of copy processed")).toBeVisible();
          await capture(page, `automatic-identification-${variant}-intake`);
        }
      } finally {
        worker?.kill("SIGTERM");
        await stopped;
        access.close();
        rmSync(gates, { recursive: true, force: true });
      }
    });
  }
});

test("renders scoped Season artwork, readable fallback and Credits in installed Disc intake", async ({ page }, info) => {
  test.setTimeout(60_000);
  const access = await openAccess();
  const maintenance = new DatabaseSync(resolve(browserDataRoot, "rip-dvd.sqlite"));
  const syntheticLogo = "/synthetic-tern-logo.png";
  try {
    const variant = info.project.name;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-intake-artwork-${variant}`, displayName: "Synthetic artwork drive",
      isEnabled: true, isPresent: true,
    });
    const original = await inspectDvd(access, drive.id, "TERN_SIGNAL_S02", variant === "desktop" ? 3800 : 3810);
    const recordId = original.inspection.discRecordId!;
    access.archiveRequests.create({ detectedDiscId: original.disc.id });
    const claim = access.archiveJobs.startForInspection(original.inspection.id, "synthetic-artwork-worker")!;
    access.archiveJobs.updateProgress(claim, { phase: "copying", progressPercent: 37, copyExtent: { processedBytes: 1536, requestedBytes: 4096 } });

    const originalArtwork = (url: URL) =>
      url.pathname === `/api/artwork/${recordId}` && url.searchParams.get("subjectRevision") === "1";
    let held = Promise.withResolvers<void>();
    let requested = Promise.withResolvers<void>();
    await page.route(originalArtwork, async (route) => {
      // Chromium maps rip-dvd.test to loopback. The server-side fetch needs the loopback address.
      const upstream = new URL(route.request().url());
      upstream.hostname = "127.0.0.1";
      const response = await route.fetch({ url: upstream.href });
      requested.resolve();
      await held.promise;
      // Replacement aborts the request. A delayed result cannot attach to the replacement.
      await route.fulfill({ response }).catch(() => {});
    });
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);
    await page.getByRole("button", { name: "Identify disc", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    await dialog.getByLabel("Title search").fill("Tern Signal");
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
    await dialog.getByRole("group", { name: "TMDB" }).getByRole("radio", { name: /The Tern Signal.*TV Show/ }).check();
    await dialog.getByRole("spinbutton", { name: "Season (optional)" }).fill("2");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await requested.promise;

    const discFace = page.locator('[class*="swipeArea"] [data-inserted="true"]');
    const poster = discFace.locator("img").first();
    const logo = discFace.locator("img").nth(1);
    const progress = page.getByRole("progressbar", { name: "Archiving" });
    const discTitle = "The Tern Signal — Season 2";
    await expect(page.getByRole("heading", { name: discTitle, exact: true })).toBeVisible();
    await expect(progress).toHaveAttribute("aria-valuenow", "37");
    await expect(page.getByRole("button", { name: "Edit identification" })).toBeEnabled();
    await expect(discFace).toHaveText(discTitle);
    await expect(discFace.locator("img")).toHaveCount(0);

    held.resolve();
    await expect(poster).toHaveAttribute("src", /^\/api\/artwork\/media\/[a-f0-9]{64}$/);
    await expect(poster).toHaveAttribute("alt", "");
    await expect(poster).toHaveCSS("object-fit", "cover");
    await expect(poster).toHaveCSS("border-radius", "50%");
    await expect(poster).toHaveCSS("mask-image", /radial-gradient/);
    await expect(logo).toBeVisible();
    await expect(logo).toHaveAttribute("alt", "");
    await expect(logo).toHaveCSS("object-fit", "contain");
    await expect(discFace).not.toContainText("The Tern Signal");
    await capture(page, `disc-intake-artwork-${variant}-season-logo`);
    if (variant === "desktop") {
      await page.setViewportSize({ width: 820, height: 900 });
      await capture(page, "disc-intake-artwork-tablet-season-logo");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }

    maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(syntheticLogo);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(poster).toBeVisible();
    await expect(logo).toBeHidden();
    await expect(discFace).toHaveText(discTitle);
    await expect(progress).toHaveAttribute("aria-valuenow", "37");
    await capture(page, `disc-intake-artwork-${variant}-title-fallback`);

    const credits = page.getByRole("link", { name: "TMDB Credits" });
    await credits.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Credits", exact: true })).toBeFocused();
    await expect(page.getByRole("img", { name: "The Movie Database (TMDB)" })).toBeVisible();
    await expect(page.getByText(/This product uses the TMDB API/)).toBeVisible();
    await capture(page, `disc-intake-artwork-${variant}-credits`);

    held = Promise.withResolvers<void>();
    requested = Promise.withResolvers<void>();
    try {
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await requested.promise;
      access.discInspections.clearCurrent({ opticalDriveId: drive.id });
      await inspectDvd(access, drive.id, "Synthetic replacement disc", variant === "desktop" ? 3820 : 3830);
      await expect(page.getByRole("heading", { name: "Synthetic replacement disc", exact: true })).toBeVisible();
    } finally {
      held.resolve();
    }
    await expect(page.getByRole("button", { name: "Identify disc", exact: true })).toBeEnabled();
    await expect(discFace).toContainText("Synthetic replacement disc");
    await expect(discFace.locator("img")).toHaveCount(0);
    await capture(page, `disc-intake-artwork-${variant}-replacement-fallback`);
  } finally {
    maintenance.prepare("DELETE FROM artwork_withdrawals WHERE provider_asset_id = ?").run(syntheticLogo);
    maintenance.close();
    access.close();
  }
});

test("shows cached Last outcome artwork on an empty drive and clears it when a replacement is observed", async ({ page }, info) => {
  const access = await openAccess();
  try {
    const variant = info.project.name;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-last-outcome-${variant}`, displayName: "Synthetic Last outcome drive",
      isEnabled: true, isPresent: true,
    });
    const { inspection } = await inspectDvd(access, drive.id, "Synthetic prior feature", variant === "desktop" ? 3900 : 3910);
    const tmdbId = variant === "desktop" ? 4194 : 4294;
    identifySyntheticOutcomeDisc(access, inspection.discRecordId!, tmdbId);
    const posterBytes = readFileSync(resolve("test/browser/fixtures/synthetic-tern-season.png"));
    const poster = await cacheSyntheticOutcomePoster(access, tmdbId, { bytes: posterBytes });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });

    const historicalArtworkPath = `/api/artwork/${inspection.discRecordId}`;
    let historicalDiscoveries = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === historicalArtworkPath) historicalDiscoveries += 1;
    });
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);
    const outcome = page.getByRole("region", { name: "Last outcome" });
    const thumbnail = outcome.locator("img");
    await expect(page.getByText("No disc inserted", { exact: true })).toBeVisible();
    await expect(page.getByRole("progressbar")).toHaveCount(0);
    await expect(outcome.getByText("Disc Inspection complete", { exact: false })).toBeVisible();
    await expect(outcome.locator("time")).toHaveAttribute("datetime", inspection.completedAt!.toISOString());
    await expect(outcome.getByRole("link", { name: "View details" })).toHaveAttribute("href", new RegExp(`/discs/inspections/${inspection.id}`));
    await expect(thumbnail).toHaveAttribute("src", `/api/artwork/media/${poster.versionId}`);
    await expect(thumbnail).toHaveAttribute("alt", "");
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await capture(page, `last-outcome-artwork-${variant}`);
    if (variant === "desktop") {
      await page.setViewportSize({ width: 820, height: 900 });
      await capture(page, "last-outcome-artwork-tablet");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }

    const mediaPath = `/api/artwork/media/${poster.versionId}`;
    await page.route(`**${mediaPath}`, (route) => route.fulfill({ status: 404 }));
    const failedImage = page.waitForResponse((response) => new URL(response.url()).pathname === mediaPath && response.status() === 404);
    await page.reload();
    await failedImage;
    await expect(thumbnail).toHaveCount(0);
    await expect(outcome.getByRole("link", { name: "View details" })).toBeVisible();
    await expect(outcome.locator("time")).toBeVisible();
    await capture(page, `last-outcome-fallback-${variant}`);
    await page.unroute(`**${mediaPath}`);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);

    access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-last-outcome-replacement", mediaCapacityBytes: 4096,
    });
    await expect(page.getByRole("heading", { name: "Unidentified disc", exact: true })).toBeVisible();
    await expect(outcome).toBeHidden();
    await expect(thumbnail).toHaveCount(0);
    expect(historicalDiscoveries).toBe(0);
    await capture(page, `last-outcome-replacement-${variant}`);
  } finally {
    access.close();
  }
});

test("changes automatic artwork from Settings while retaining the local title and an explicit poster", async ({ page }, info) => {
  const access = await openAccess();
  const settings = await page.context().newPage();
  try {
    const variant = info.project.name;
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-artwork-language-${variant}-${info.retry}`,
      displayName: "Synthetic language drive", isEnabled: true, isPresent: true });
    const { inspection } = await inspectDvd(access, drive.id, `SYNTHETIC LANGUAGE DISC ${info.retry}`, variant === "desktop" ? 3870 : 3880);
    identifySyntheticOutcomeDisc(access, inspection.discRecordId!, 207);
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);
    const poster = page.locator('[class*="swipeArea"] [class*="discPoster"]');
    await expect(poster).toHaveAttribute("src", /^\/api\/artwork\/media\/[a-f0-9]{64}$/);
    const englishPoster = await poster.getAttribute("src");
    const title = "Synthetic prior feature";
    await expect(page.getByText(title, { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await capture(page, `artwork-language-${variant}-english-intake`);

    await settings.goto(new URL("/settings", identificationBaseURL).href);
    const section = settings.getByRole("region", { name: "Artwork language", exact: true });
    const language = section.getByLabel("Preferred language", { exact: true });
    await expect(language).toBeEnabled();
    const sectionLink = settings.getByRole("navigation", { name: "Settings sections" })
      .getByRole("link", { name: "Artwork language", exact: true });
    await sectionLink.focus();
    await settings.keyboard.press("Enter");
    await expect(settings).toHaveURL(/\/settings#artwork-language$/);
    await settings.keyboard.press("Tab");
    await expect(language).toBeFocused();
    await expect(language).toHaveValue("en");

    const artworkPath = `/api/artwork/${inspection.discRecordId}`;
    const holdArtwork = Promise.withResolvers<void>();
    await page.route((url) => url.pathname === artworkPath, async (route) => {
      await holdArtwork.promise;
      await route.continue();
    });
    const save = section.getByRole("button", { name: "Save Artwork language" });
    try {
      await language.selectOption({ label: "French" });
      await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname === artworkPath),
        save.click(),
      ]);
      await expect(section.getByRole("status")).toHaveText("Artwork language saved.");
      await expect(poster).toHaveAttribute("src", englishPoster!);
      await expect(poster).toBeVisible();
    } finally {
      holdArtwork.resolve();
    }
    await capture(settings, `artwork-language-${variant}-settings`);
    await settings.reload();
    await expect(language).toHaveValue("fr");
    await expect(poster).toHaveAttribute("src", /^\/api\/artwork\/media\/[a-f0-9]{64}$/);
    await expect(poster).not.toHaveAttribute("src", englishPoster!);
    await expect(poster).toBeVisible();
    await expect(page.getByText(title, { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await capture(page, `artwork-language-${variant}-french-intake`);

    await page.getByRole("button", { name: "Change artwork", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Change artwork" });
    const french = dialog.getByRole("radio", { name: /Poster \d+.*French/ });
    await french.check();
    const pin = await french.locator("..").locator("img").getAttribute("src");
    await dialog.getByRole("button", { name: "Save artwork" }).click();
    await expect(dialog).toBeHidden();
    await language.selectOption({ label: "English" });
    await save.click();
    await expect(section.getByText("Saved language: English")).toBeVisible();
    await page.reload();
    await expect(poster).toHaveAttribute("src", pin!);
  } finally {
    const setting = access.artworkLanguage.read();
    if (setting.language !== "en") access.artworkLanguage.save({
      language: "en", expectedRevision: setting.revision, mutationKey: `synthetic-language-cleanup-${setting.revision}`,
    });
    await settings.close();
    access.close();
  }
});

test("changes artwork on the original disc through withdrawal, restore and replacement", async ({ page }, info) => {
  test.setTimeout(75_000);
  const access = await openAccess();
  const maintenance = new DatabaseSync(resolve(browserDataRoot, "rip-dvd.sqlite"));
  const alternateAsset = "/synthetic-choice-show.png";
  try {
    const variant = info.project.name;
    const driveName = `Synthetic poster drive ${variant}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-artwork-choice-${variant}`, displayName: driveName, isEnabled: true, isPresent: true,
    });
    const original = await inspectDvd(access, drive.id, "SYNTHETIC TERN COLLECTION", variant === "desktop" ? 3850 : 3860);
    const record = original.inspection.discRecordId!;
    const { identificationBaseURL } = info.config.metadata;
    await page.goto(new URL(`/discs?drive=${drive.id}`, identificationBaseURL).href);

    async function identify() {
      await page.getByRole("button", { name: "Identify disc", exact: true }).click();
      const identification = page.getByRole("dialog", { name: "Disc Identification" });
      await identification.getByLabel("Title search").fill("Tern Signal");
      await identification.getByRole("button", { name: "Search", exact: true }).click();
      await identification.getByRole("group", { name: "TMDB" }).getByRole("radio", { name: /The Tern Signal.*TV Show/ }).check();
      await identification.getByRole("spinbutton", { name: "Season (optional)" }).fill("2");
      await identification.getByRole("button", { name: "Save", exact: true }).click();
      await expect(identification).toBeHidden();
    }
    await identify();
    const change = page.getByRole("button", { name: "Change artwork", exact: true });
    const dialog = page.getByRole("dialog", { name: "Change artwork" });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const save = dialog.getByRole("button", { name: "Save artwork" });
    const discFace = page.locator('[class*="swipeArea"] [data-inserted="true"]');
    const intakePoster = discFace.locator("img").first();
    await expect(intakePoster).toBeVisible();
    const defaultPath = await intakePoster.getAttribute("src");
    const currentImage = dialog.locator('[class*="artworkCurrent"]');
    const previewRequest = `**${defaultPath}`;
    await page.route(previewRequest, (route) => route.fulfill({ status: 404 }));
    await change.click();
    await expect(currentImage.getByText("Local disc and title")).toBeVisible();
    await expect(dialog.getByRole("status").filter({ hasText: "The current poster could not be loaded." })).toBeVisible();
    await close.click();
    await page.unroute(previewRequest);
    await change.click();
    await expect(close).toBeFocused();
    await expect(dialog.getByText("Default artwork", { exact: true })).toBeVisible();
    await expect(currentImage.locator("img")).toHaveAttribute("src", defaultPath!);
    await expect(currentImage.locator("img")).toBeVisible();
    const alternate = dialog.getByRole("radio", { name: /Poster \d+ Show · English/ });
    await alternate.check();
    const pinnedPath = await alternate.locator("..").locator("img").getAttribute("src");
    expect(pinnedPath).toMatch(/^\/api\/artwork\/media\/[a-f0-9]{64}$/);
    expect(pinnedPath).not.toBe(defaultPath);
    await expect(dialog.getByRole("link", { name: "TMDB Credits" })).toBeVisible();
    await capture(page, `change-artwork-${variant}-pick-poster`);
    if (variant === "desktop") {
      await page.setViewportSize({ width: 820, height: 900 });
      await capture(page, "change-artwork-tablet-pick-poster");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    await save.click();
    await expect(dialog).toBeHidden();
    await expect(change).toBeFocused();
    await expect(intakePoster).toHaveAttribute("src", pinnedPath!);

    maintenance.prepare("INSERT INTO artwork_withdrawals (provider_asset_id) VALUES (?)").run(alternateAsset);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(discFace.locator("img")).toHaveCount(0);
    await change.click();
    await expect(dialog.getByText("Pinned poster", { exact: true })).toBeVisible();
    await expect(dialog.getByText("The poster was withdrawn.", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Local disc and title", { exact: true })).toBeVisible();
    await expect(alternate).toHaveCount(0);
    await capture(page, `change-artwork-${variant}-withdrawn`);
    await page.keyboard.press("Escape");
    await expect(change).toBeFocused();

    const versionId = pinnedPath!.split("/").at(-1)!;
    rmSync(resolve(browserDataRoot, "artwork", "v1", versionId.slice(0, 2), versionId));
    maintenance.prepare("DELETE FROM artwork_withdrawals WHERE provider_asset_id = ?").run(alternateAsset);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(intakePoster).toHaveAttribute("src", pinnedPath!);
    await expect(intakePoster).toBeVisible();

    await change.click();
    await dialog.getByRole("radio", { name: "Use generic artwork" }).check();
    const stale = await page.evaluate(async (id) => {
      const response = await fetch(`/api/disc-identification/${id}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          action: "mark-unidentified", expectedDecisionRevision: 1, mutationKey: `synthetic-stale-artwork-${id}`,
        }),
      });
      return response.status;
    }, record);
    expect(stale).toBe(200);
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText("Disc Identification changed");
    await close.click();
    await expect(dialog).toBeHidden();
    await identify();

    await change.click();
    await dialog.getByRole("radio", { name: "Use generic artwork" }).check();
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await inspectDvd(access, drive.id, "Synthetic replacement disc", variant === "desktop" ? 3870 : 3880);
    await expect(dialog.getByRole("status").filter({ hasText: "Another disc is in the drive" })).toBeVisible();
    await save.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("heading", { name: driveName, exact: true })).toBeFocused();
    await expect(page.getByRole("heading", { name: "Synthetic replacement disc", exact: true })).toBeVisible();
    const artwork = await page.evaluate(async (id) => (await fetch(`/api/artwork/${id}`)).json(), record);
    expect(artwork).toMatchObject({ discRecordId: record, choice: { kind: "generic" }, fallbackReason: "generic" });
  } finally {
    maintenance.prepare("DELETE FROM artwork_withdrawals WHERE provider_asset_id = ?").run(alternateAsset);
    maintenance.close();
    access.close();
  }
});
