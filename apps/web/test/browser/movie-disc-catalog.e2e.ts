import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { recordArchiveContentId } from "./archive-content-fixture";

const browserDataRoot = resolve("test-results/catalog-review-browser-data");

async function seedMovie(project: string, name: string, durations: readonly number[]) {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const { createDvdMetadataFingerprint } = await import("@rip-dvd/data-access/dvd-metadata-fingerprint");
  const access = createDataAccess({
    databasePath: resolve(browserDataRoot, "rip-dvd.sqlite"), originalsLibraryPath: resolve(browserDataRoot, "originals"),
    mediaLibraryPath: resolve(browserDataRoot, "media"),
  });
  try {
    const title = `Synthetic ${project === "desktop" ? "River" : "Lake"} ${name}`;
    const volumeLabel = `${title.replaceAll(" ", "_")}_${project}`;
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-river-${name.toLowerCase()}-${project}`,
      displayName: `Synthetic ${name} drive`, isPresent: true, isEnabled: true });
    const observation = { opticalDriveId: drive.id, mediaGeneration: volumeLabel, mediaCapacityBytes: 4096 };
    let { claim } = access.discInspections.beginOrResume(observation);
    if (!claim) throw new Error("Missing synthetic inspection claim");
    for (let count = 0; count < 2; count += 1) {
      await setTimeout(2505);
      claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
    }
    const titles = durations.map((durationSeconds, index) => ({
      number: index + 1, durationSeconds, chapters: durationSeconds <= 3 ? 1 : 5, audioStreams: [], subtitles: [],
    }));
    const fingerprint = createDvdMetadataFingerprint({ volumeLabel, titles, sizeBytes: 4096 });
    const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel,
      scanData: { schemaVersion: 2, contentId: fingerprint, titles }, sizeBytes: 4096 });
    access.discInspections.record(claim, { type: "metadata", volumeLabel, titleCount: titles.length,
      chapterCount: titles.reduce((count, item) => count + item.chapters, 0), audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 4096 });
    const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
    const id = inspection.discRecordId;
    if (!id) throw new Error("Missing synthetic Disc Record");
    access.discIdentification.save({ discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
      identity: { kind: "movie", title, seasonNumber: null } });
    const movie = access.catalog.createMediaItem({ kind: "movie", title });
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: `archive-${id}` });
    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker");
    if (!job) throw new Error("Missing synthetic Archive Job");
    return { access, id, drive, movie, title, job };
  } catch (error) {
    access.close();
    throw error;
  }
}

async function capture(page: Page, info: TestInfo, filename: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
  const screenshots = process.env.RIP_DVD_MOVIE_CATALOG_REVIEW_DIR;
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.screenshot({ path: resolve(screenshots, `${filename}-${info.project.name}.png`), fullPage: true, animations: "disabled" });
  }
}

test("confirms a Movie proposal in one action and reverses a dismissal in a correction", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { access, id, drive, title } = await seedMovie(info.project.name, "Feature", [5400, 2]);
  try {
    await page.goto(`/discs?drive=${drive.id}`);
    await page.getByRole("link", { name: "Start Cataloging" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByText("Title 2 · Dismiss · Brief silent clip")).toBeVisible();
    const confirm = page.getByRole("button", { name: "Confirm Movie proposal" });
    await expect(confirm).toBeEnabled();
    await capture(page, info, "movie-proposal");
    const url = `**/api/disc-catalogs/${id}/movie`;
    let originalBody: string | null = null;
    await page.route(url, async (route) => {
      originalBody = route.request().postData();
      const upstream = new URL(route.request().url());
      const host = upstream.host;
      upstream.hostname = "127.0.0.1";
      const result = await route.fetch({ url: upstream.href, headers: { ...await route.request().allHeaders(), host } });
      expect(result.ok()).toBe(true);
      expect(await result.json()).toMatchObject({ draft: null, completed: { dispositions: [
        { action: "map", role: "main_feature" }, { action: "dismiss", reason: "Brief silent clip" },
      ] } });
      await route.abort();
    }, { times: 1 });
    await confirm.click();
    await expect(page.getByRole("button", { name: "Retry original save" })).toBeVisible();
    await page.reload();
    const replay = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith(`/${id}/movie`));
    await page.getByRole("button", { name: "Retry original save" }).click();
    expect((await replay).postData()).toBe(originalBody);
    await expect(page.getByText("Movie Catalog completed.")).toBeVisible();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    const completedCatalog = page.getByRole("link", { name: "View Disc Catalog" });
    await expect(completedCatalog).toBeFocused();
    await completedCatalog.click();
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${id}`));
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.getByRole("button", { name: "Correct Disc Catalog" }).click();
    await page.getByRole("button", { name: "Open correction draft" }).click();
    await expect(page.getByText("Correction draft open. The completed revision is still current.")).toBeVisible();
    await page.getByRole("button", { name: "Undo dismissal" }).click();
    await expect(page.getByText("2 candidates · 1 unresolved")).toBeVisible();
    await expect(page.getByRole("region", { name: "Completed dispositions" }).last()).toContainText("Dismissed · Brief silent clip");
    await page.getByRole("button", { name: "Edit Title 2" }).click();
    const form = page.getByRole("form", { name: "Edit Title 2" });
    await form.getByLabel("Disposition").selectOption("dismiss");
    await form.getByLabel("Dismissal reason").fill("Verified navigation clip");
    await form.getByRole("button", { name: "Save draft" }).click();
    await page.getByRole("button", { name: "Preview correction" }).click();
    await expect(page.getByRole("region", { name: "Correction preview" })).toBeVisible();
    await capture(page, info, "movie-correction");
    await page.getByRole("button", { name: "Confirm correction" }).click();
    await expect(page.getByRole("region", { name: "Completed dispositions" }).last()).toContainText("Dismissed · Verified navigation clip");
    await page.getByRole("link", { name: "Revision history" }).click();
    await expect(page.getByRole("link", { name: "View revision" })).toHaveCount(2);
    await page.getByRole("link", { name: "View revision" }).last().click();
    await expect(page.getByText("Dismissed · Brief silent clip · Suggested")).toBeVisible();
  } finally {
    access.close();
  }
});

test("reuses an extra and saves overlapping chapters after reviewing the coverage", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { access, id, drive, movie, job } = await seedMovie(info.project.name, "Extras", [1200, 42]);
  try {
    const { createCleanReadArchiveIntegrityEvidence } = await import("@rip-dvd/data-access");
    const { createNormalDvdArchiveBoundaryEvidenceForTest } = await import("@rip-dvd/data-access/test-support");
    const extra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic River Interview", parentId: movie.id });
    await page.goto(`/discs?drive=${drive.id}`);
    await page.getByRole("link", { name: "Start Cataloging" }).click();
    const edit = page.getByRole("button", { name: "Edit Title 1" });
    await edit.click();
    const form = page.getByRole("form", { name: "Edit Title 1" });
    await form.getByLabel("Role").selectOption("bonus_feature");
    await form.getByLabel("Media Item").selectOption(extra.id);
    await form.getByLabel("Source").selectOption("chapters");
    await form.getByLabel("First chapter").fill("2");
    await form.getByLabel("Last chapter").fill("4");
    await form.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("region", { name: "Draft dispositions" }).first()).toContainText("Synthetic River Interview · Chapters 2–4");
    const archivePath = resolve(browserDataRoot, "originals", `synthetic-river-${info.project.name}.iso`);
    const image = Buffer.alloc(4096);
    image.write(`Synthetic Movie archive ${info.project.name}`);
    writeFileSync(archivePath, image);
    const { originalDiscArchiveId: archiveId } = access.archiveJobs.publish(job, {
      archivePath, sizeBytes: image.length,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-river-archive"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(image.length),
    });
    if (!archiveId) throw new Error("Missing synthetic saved archive");
    await recordArchiveContentId(resolve(browserDataRoot, "rip-dvd.sqlite"), archiveId, image);
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await page.getByRole("link", { name: "Resume Cataloging" }).click();
    await expect(page.getByRole("link", { name: "View saved archive" })).toHaveAttribute("href", `/discs/archives/${archiveId}`);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await edit.click();
    await form.getByLabel("Role").selectOption("trailer");
    await form.getByLabel("Extra title").fill("Synthetic River Teaser");
    await form.getByLabel("Source").selectOption("chapters");
    await form.getByLabel("First chapter").fill("4");
    await form.getByLabel("Last chapter").fill("5");
    await expect(form.getByRole("button", { name: "Save draft" })).toBeDisabled();
    await expect(form.getByRole("region", { name: "Overlapping mappings" })).toContainText("Synthetic River Interview · Chapters 2–4");
    await form.getByLabel("Keep these intentional overlaps").check();
    await capture(page, info, "movie-overlapping-chapters");
    await form.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("region", { name: "Draft dispositions" }).first()).toContainText("Synthetic River Teaser · Chapters 4–5");
    await page.getByRole("button", { name: "Edit Title 2" }).click();
    const remaining = page.getByRole("form", { name: "Edit Title 2" });
    await remaining.getByLabel("Disposition").selectOption("dismiss");
    await remaining.getByLabel("Dismissal reason").fill("Verified navigation menu");
    await remaining.getByRole("button", { name: "Save draft" }).click();
    await page.getByRole("button", { name: "Complete Movie Catalog" }).click();
    await expect(page.getByText("Movie Catalog completed.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${id}`));
    access.catalog.createDiscSelection({
      originalDiscArchiveId: archiveId, mediaItemId: extra.id,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 2, chapterEnd: 4 },
    });
    const reviewedArchive = access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!;
    access.catalog.completeCatalogReview(reviewedArchive.id, reviewedArchive.updatedAt, "reviewed_with_selections");
    await page.getByRole("button", { name: "Correct Disc Catalog" }).click();
    await page.getByRole("button", { name: "Open correction draft" }).click();
    await page.getByRole("button", { name: "Remove Synthetic River Interview · Chapters 2–4" }).click();
    await expect(page.getByRole("button", { name: "Remove Synthetic River Interview · Chapters 2–4" })).toHaveCount(0);
    await edit.click();
    await form.getByLabel("Role").selectOption("bonus_feature");
    await form.getByLabel("Extra title").fill("Synthetic River Commentary");
    await form.getByLabel("Source").selectOption("chapters");
    await form.getByLabel("First chapter").fill("2");
    await form.getByLabel("Last chapter").fill("4");
    await form.getByLabel("Keep these intentional overlaps").check();
    await form.getByRole("button", { name: "Save draft" }).click();
    const draft = page.getByRole("region", { name: "Draft dispositions" }).first();
    await expect(draft).toContainText("Synthetic River Commentary · Chapters 2–4");
    await page.getByRole("button", { name: "Preview correction" }).click();
    const preview = page.getByRole("region", { name: "Correction preview" });
    await preview.getByText("Playback bindings", { exact: true }).click();
    const savedPath = "Inspected Title 1 · Saved Title 1, chapters 2–4 · Angle 1";
    const priorBinding = preview.getByRole("listitem").filter({ hasText: `Synthetic River Interview · ${savedPath}` }).last();
    const newBinding = preview.getByRole("listitem").filter({ hasText: `Synthetic River Commentary · ${savedPath}` }).last();
    await expect(priorBinding).toBeVisible();
    await expect(priorBinding).not.toContainText("Review this exact playback path");
    await expect(newBinding).toContainText("Review this exact playback path and Media Item for this saved source.");
    await expect(preview.getByRole("link", { name: "Review saved archive" }))
      .toHaveAttribute("href", `/discs/archives/${archiveId}/review`);
    await capture(page, info, "movie-playback-preview");
    await preview.getByRole("button", { name: "Cancel preview" }).click();
  } finally {
    access.close();
  }
});

test("returns to a current title page after saving a title from page two", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { access, id } = await seedMovie(info.project.name, "Paginated", Array.from({ length: 21 }, () => 90));
  try {
    await page.goto(`/catalog/discs/${id}`);
    await page.getByRole("link", { name: "Next page" }).click();
    await page.getByRole("button", { name: "Edit Title 21" }).click();
    const edit = page.getByRole("form", { name: "Edit Title 21" });
    await edit.getByLabel("Disposition").selectOption("dismiss");
    await edit.getByLabel("Dismissal reason").fill("Verified navigation");
    await edit.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Movie Catalog draft saved.")).toBeVisible();
    await expect(page.getByText("21 candidates · 20 unresolved")).toBeVisible();
    await page.getByRole("link", { name: "Next page" }).click();
    await expect(page.getByText("Dismissed · Verified navigation")).toBeVisible();
  } finally {
    access.close();
  }
});
