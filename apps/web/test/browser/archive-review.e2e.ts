import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

test("opens standalone Archive Review and follows saved evidence before Cataloging", async ({ page, request }, info) => {
  const variant = info.project.name === "desktop" ? "desktop" : "mobile";
  const recoveryResponse = await request.get(
    `http://127.0.0.1:3100/api/operations?kind=archive-recoveries&id=browser-damage-${variant}-recovery`,
  );
  expect(recoveryResponse.ok()).toBeTruthy();
  const { item: recovery } = await recoveryResponse.json();
  const archive = `/discs/archives/${recovery.originalDiscArchiveId}`;
  await page.goto(archive);
  const link = page.getByRole("link", { name: "Open Archive Review" });
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${archive}/review$`));
  await expect(page.getByRole("heading", { name: "Archive Review", exact: true })).toBeFocused();
  await expect(page.getByText("The saved source has no proved Disc Record association.")).toBeVisible();
  await expect(page.getByText("Playback binding requires a completed Disc Catalog.")).toBeVisible();
  await expect(page.getByText("Archive Recovery must stop or complete before a damage decision.")).toBeVisible();
  await expect(page.getByText("filesystem structure · valid")).toBeVisible();

  const capture = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
  if (capture) {
    mkdirSync(capture, { recursive: true });
    await page.screenshot({ path: resolve(capture, `archive-review-${variant}.png`), fullPage: true, animations: "disabled" });
  }

  await page.getByText("Checkpoint history", { exact: true }).click();
  const history = page.getByRole("group", { name: "Checkpoint history", exact: true });
  await expect(history.getByText("Checkpoint 1")).toBeVisible();
  await history.getByRole("link", { name: "View recorded evidence" }).click();
  await expect(page.getByRole("heading", { name: "Source ranges" })).toBeVisible();
  await expect(page.getByText("Recorded current checkpoint", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Source ranges" })).toBeVisible();
  await page.getByRole("link", { name: "Close evidence" }).click();
  await page.getByRole("link", { name: "View Title Damage Assessment" }).click();
  await expect(page.getByText("Current evidence · checkpoint 1")).toBeVisible();
  await expect(page.getByText("Title 1 · ", { exact: false }).first()).toBeVisible();

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  await page.getByRole("link", { name: "Back to Original Disc Archive" }).click();
  await expect(page).toHaveURL(new RegExp(`${archive}$`));
});
