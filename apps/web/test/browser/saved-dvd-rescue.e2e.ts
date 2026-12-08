import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test } from "@playwright/test";

import { inspectDvd } from "./disc-inspection-fixture";

test("records and revisits rescue evidence before Cataloging", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const { nativeRescueFixtures, publishSavedDvdRescueFixture, savedDvdRescueFixtureImage } =
    await import("../../../operator-cli/src/saved-dvd-rescue.test-support.js");
  const root = resolve("test-results/catalog-review-browser-data");
  const originals = resolve(root, "originals");
  const access = createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite"), originalsLibraryPath: originals });
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-rescue-${info.project.name}`, isPresent: true, isEnabled: true });
    const image = savedDvdRescueFixtureImage(nativeRescueFixtures ? "proved" : undefined);
    // Give each browser project distinct saved bytes while leaving the mapped
    // zero sector and the DVD navigation intact.
    const markerOffset = image.badLba === 0 ? 2048 : 0;
    image.bytes.write(`Synthetic saved rescue ${info.project.name}`, markerOffset);
    const inspected = await inspectDvd(access, drive.id, `Synthetic Rescue ${info.project.name}`, 3, image.bytes.length);
    const { id, evidence, archivePath, bytes } = publishSavedDvdRescueFixture(access, originals, inspected, image);
    await page.goto(`/discs/archives/${id}/review`);
    const rescue = page.getByRole("region", { name: "Saved DVD rescue" });
    await page.getByText("Committed outcomes", { exact: true }).click();
    const history = page.getByRole("group", { name: "Committed outcomes" });
    await expect(history.getByText("No committed outcomes recorded.")).toBeVisible();
    await rescue.getByLabel("Rescue evidence JSON").setInputFiles({
      name: "synthetic-rescue-evidence.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(evidence)),
    });
    const confirm = rescue.getByRole("button", { name: "Verify and record rescue" });
    await expect(confirm).toBeEnabled();

    const captures = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (captures) {
      mkdirSync(captures, { recursive: true });
      await rescue.screenshot({ path: resolve(captures, `saved-rescue-confirm-${info.project.name}.png`) });
    }
    await confirm.click();
    await expect(rescue.getByText(evidence.sourceSha256, { exact: true })).toBeVisible();
    await expect(rescue.getByText(/Playback Observation · Sample succeeded/)).toBeVisible();
    await expect(history.getByText("archive review record saved rescue", { exact: true })).toBeVisible();
    if (nativeRescueFixtures) await expect(rescue.getByText(/Title 1 · Angle 1 · Chapters 1–1 · Damage impact unknown/)).toBeVisible();
    if (captures) await rescue.screenshot({ path: resolve(captures, `saved-rescue-recorded-${info.project.name}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));

    const replacement = Buffer.from(bytes);
    replacement[markerOffset] = replacement[markerOffset]! ^ 1;
    writeFileSync(archivePath, replacement);
    await page.reload();
    await expect(rescue.getByText(/recorded playback findings are historical/)).toBeVisible();
    if (captures) await rescue.screenshot({ path: resolve(captures, `saved-rescue-stale-${info.project.name}.png`) });
  } finally {
    access.close();
  }
});
