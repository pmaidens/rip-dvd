import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, test } from "@playwright/test";

const browserDataRoot = resolve("test-results/catalog-review-browser-data");

test("opens one durable Cataloging destination and keeps the completed revision during correction", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const { createDvdMetadataFingerprint } = await import("@rip-dvd/data-access/dvd-metadata-fingerprint");
  const access = createDataAccess({
    databasePath: resolve(browserDataRoot, "rip-dvd.sqlite"), originalsLibraryPath: resolve(browserDataRoot, "originals"),
    mediaLibraryPath: resolve(browserDataRoot, "media"),
  });
  try {
    const title = "Synthetic Orchard Feature";
    const volumeLabel = `SYNTHETIC_ORCHARD_${info.project.name}`;
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-catalog-${info.project.name}`,
      displayName: "Synthetic Cataloging drive", isPresent: true, isEnabled: true });
    const observation = { opticalDriveId: drive.id, mediaGeneration: volumeLabel, mediaCapacityBytes: 4096 };
    let { claim } = access.discInspections.beginOrResume(observation);
    if (!claim) throw new Error("Missing synthetic inspection claim");
    for (let count = 0; count < 2; count += 1) {
      await setTimeout(2505);
      claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
    }
    const titles = [2700, 40].map((durationSeconds, index) => ({
      number: index + 1, durationSeconds, chapters: 2, audioStreams: [], subtitles: [],
    }));
    const fingerprint = createDvdMetadataFingerprint({ volumeLabel, titles, sizeBytes: 4096 });
    const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel,
      scanData: { schemaVersion: 2, contentId: fingerprint, titles } });
    access.discInspections.record(claim, { type: "metadata", volumeLabel, titleCount: 2, chapterCount: 4,
      audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 4096 });
    const { discRecordId: id } = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
    if (!id) throw new Error("Missing synthetic Disc Record");
    const media = access.catalog.createMediaItem({ kind: "movie", title });
    const [feature, menu] = access.discCatalog.read(id).layout!.titles;
    const changes = { discRecordId: id, kind: "movie", subject: { mediaItemId: media.id }, edits: [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
        target: { identifiedMovie: true } },
      { action: "dismiss", layoutTitleId: menu!.layoutTitleId, reason: "Disc menu" },
    ] } as const;

    await page.goto(`/discs/candidate?drive=${drive.id}`);
    await page.getByRole("button", { name: "Identify disc" }).click();
    const identification = page.getByRole("dialog", { name: "Disc Identification" });
    await identification.getByRole("button", { name: "Enter a title manually" }).click();
    await identification.getByLabel("Title", { exact: true }).fill(title);
    const screenshots = process.env.RIP_DVD_CATALOG_REVIEW_DIR;
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      await page.screenshot({ path: resolve(screenshots, `identification-handoff-movie-${info.project.name}.png`), animations: "disabled" });
    }
    await identification.getByRole("button", { name: "Save and open Cataloging" }).click();
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${id}\\?`));
    await expect(page.getByRole("heading", { name: "Inspected titles" })).toBeVisible();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.getByText("No saved archive")).toBeVisible();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(page.getByRole("button", { name: "Edit identification" })).toBeFocused();

    const start = page.getByRole("link", { name: "Start Cataloging" });
    await start.click();
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${id}`));
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByText("No saved archive")).toBeVisible();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(start).toBeFocused();
    const draft = access.discCatalog.save({ ...changes, expected: access.discCatalog.read(id).expected,
      intent: "save_draft", mutationKey: `draft-${id}` });
    await page.getByRole("link", { name: "Resume Cataloging" }).click();
    await expect(page.getByRole("region", { name: "Draft dispositions" }).first()).toContainText(title);
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    const completed = access.discCatalog.save({ ...changes, expected: draft.expected, intent: "complete", mutationKey: `complete-${id}` });
    await page.getByRole("link", { name: "View Disc Catalog" }).click();
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.getByRole("link", { name: "Revision history" }).click();
    await page.getByRole("link", { name: "View revision" }).click();
    await expect(page).toHaveURL(new RegExp(`revisionId=${completed.completed!.id}`));
    await expect(page.getByText("Dismissed · Disc menu")).toBeVisible();
    await expect(page.getByText(`Current Catalog name · ${title}`)).toBeVisible();
    if (screenshots && info.project.name === "desktop") {
      mkdirSync(screenshots, { recursive: true });
      await page.screenshot({ path: resolve(screenshots, "revision-history.png"), animations: "disabled" });
    }
    await page.getByRole("link", { name: "Cataloging", exact: true }).click();
    await page.getByRole("button", { name: "Correct Disc Catalog" }).click();
    await page.getByLabel("Reason (optional)").fill("Confirm the menu title");
    let sent: string | null = null;
    const reopenUrl = `**/api/disc-catalogs/${id}/reopen`;
    const submit = page.getByRole("button", { name: "Open correction draft" });
    await page.route(reopenUrl, (route) => route.fulfill({ status: 403, json: { error: "Cross-origin mutation rejected" } }), { times: 1 });
    await submit.click();
    await expect(page.getByText("Cross-origin mutation rejected")).toBeVisible();
    await expect(submit).toBeEnabled();
    await page.route(reopenUrl, async (route) => {
      sent = route.request().postData();
      const upstream = new URL(route.request().url());
      const host = upstream.host;
      upstream.hostname = "127.0.0.1";
      const result = await route.fetch({ url: upstream.href, headers: { ...await route.request().allHeaders(), host } });
      expect(result.ok()).toBe(true);
      await route.abort();
    }, { times: 1 });
    await submit.click();
    await expect(page.getByRole("button", { name: "Retry opening correction draft" })).toBeVisible();
    await page.reload();
    const replayed = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith(`/api/disc-catalogs/${id}/reopen`));
    await page.getByRole("button", { name: "Retry opening correction draft" }).click();
    expect((await replayed).postData()).toBe(sent);
    await expect(page.getByText("Correction draft opened.")).toBeVisible();
    await expect(page.getByText("Correction draft open. The completed revision is still current.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Draft dispositions" }).last()).toContainText("Disc menu");
    await expect(page.getByRole("region", { name: "Completed dispositions" }).last()).toContainText("Disc menu");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    if (screenshots && info.project.name === "desktop") {
      await page.screenshot({ path: resolve(screenshots, "correction-draft.png"), animations: "disabled" });
    }
    await page.getByRole("link", { name: "Dispositions", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Title Dispositions" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Draft dispositions" }).last()).toContainText("Disc menu");
    const correction = { discRecordId: id, kind: "movie", intent: "complete", edits: [], expected: access.discCatalog.read(id).expected } as const;
    const { previewToken } = access.discCatalog.previewCompletion(correction);
    access.discCatalog.save({ ...correction, previewToken, acknowledge: true, mutationKey: `finish-correction-${id}` });
    await page.getByRole("link", { name: "Cataloging", exact: true }).click();
    await expect(page.getByRole("button", { name: "Correct Disc Catalog" })).toBeVisible();
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(page.getByRole("heading", { name: "Synthetic Cataloging drive" })).toBeFocused();
  } finally {
    access.close();
  }
});
