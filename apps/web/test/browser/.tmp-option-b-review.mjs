// Disposable Playwright check for the Option B prototype. Run with node after
// starting its local static server. Uses the project's installed Chromium.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const screenshots = fileURLToPath(new URL("../../../../docs/prototypes/episodic-catalog/", import.meta.url));
const base = process.env.OPTION_B_PREVIEW_URL || "http://127.0.0.1:3001/";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const control = name => page.getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog");
  async function open(scenario) {
    await page.goto(new URL(`?scenario=${scenario}`, base).href);
    await expect(page.getByRole("button", { name: "Reset example" })).toBeVisible();
  }
  async function shot(name) {
    await page.screenshot({ path: `${screenshots}option-b-review-${name}.png`, fullPage: true });
  }

  await open("late-disc");
  await expect(page.getByText("Also on Disc 4. This disc can be another source.")).toBeVisible();
  await expect(page.locator('[data-state="missing"]')).toHaveCount(2);
  await expect(page.locator('[data-title="2"]')).toContainText("S01E08");
  await expect(control("Review archive")).toHaveCount(0);
  await shot("desktop");
  await control("Confirm & complete").click();
  await expect(page.getByText("Disc Catalog complete", { exact: true })).toBeVisible();
  await page.getByText("Walkthrough & simulated events", { exact: true }).click();
  await control("Save archive").click();
  await control("Review archive").click();
  await expect(dialog()).toContainText("completed Disc Catalog is available");
  await dialog().getByRole("button", { name: "Close", exact: true }).click();
  console.log("PASS later disc, overlapping Episode, visible gap, Cataloging before Archiving");

  await open("two-seasons");
  await control("Review archive").click();
  await expect(dialog()).toContainText("still needs completed Cataloging");
  await dialog().getByRole("button", { name: "Close", exact: true }).click();
  await expect(control("Confirm & complete")).toBeDisabled();
  await control("Accept 2 suggestions").click();
  await expect(control("Complete Cataloging")).toBeDisabled();
  await control("Save & map another Season").click();
  await dialog().getByRole("button", { name: "Save & switch" }).click();
  await expect(page.getByRole("heading", { name: "Season 2", exact: true })).toBeVisible();
  await page.getByText("2 mappings from other Seasons", { exact: true }).click();
  await expect(page.locator('[data-title="1"]')).toContainText("S01E07");
  await expect(page.locator('[data-title="3"]')).toContainText("S02E01");
  await shot("two-seasons");
  await control("Confirm & complete").click();
  await expect(page.getByText("Revision 1 complete", { exact: true })).toBeVisible();
  console.log("PASS one Disc Catalog across two Season passes and Archive Review before Cataloging");

  await open("late-disc");
  await control("Accept 3 suggestions").click();
  await control("Add Release").click();
  await dialog().getByLabel("Existing Release").selectOption("Complete Series Box Set");
  await dialog().getByLabel("Printed disc number (optional)").fill("03");
  await dialog().getByText("Simulate a disc change").click();
  await dialog().getByRole("button", { name: "Replace disc" }).click();
  await expect(dialog()).toContainText("save to the original Disc Record");
  await dialog().getByRole("button", { name: "Save membership" }).click();
  await expect(page.getByText("Another disc is in the drive", { exact: true })).toBeVisible();
  await expect(page.locator('[data-title="1"]')).toContainText("Mapped in draft");
  await expect(control("Release: Complete Series Box Set")).toBeVisible();
  await control("Return to intake").click();
  await expect(dialog()).toContainText("Winter Crossing");
  await dialog().getByRole("button", { name: "Resume Cataloging" }).click();
  await expect(page.getByRole("heading", { name: "Lantern Harbour" })).toBeVisible();
  console.log("PASS Release save and draft survive a replacement while editing");

  await open("correction");
  await control("Edit identification").click();
  await dialog().getByLabel("Known Season (optional)").fill("2");
  await dialog().getByRole("button", { name: "Save identification" }).click();
  await expect(page.getByText("Revision 1 current · correction draft", { exact: true })).toBeVisible();
  await expect(page.locator('[data-title="1"]')).toContainText("Previously S01E06");
  await expect(control("Complete Cataloging")).toBeDisabled();
  await shot("correction");
  console.log("PASS identification correction retains mappings and the current revision");

  await open("new-season");
  await page.getByText("Walkthrough & simulated events", { exact: true }).click();
  await control("Load metadata").click();
  await expect(page.getByText("Loading metadata…", { exact: true })).toBeVisible();
  await control("Finish metadata lookup").click();
  await control("Accept TMDB roster").click();
  await expect(page.locator(".episode-row")).toHaveCount(3);
  await control("Fail next save").click();
  await control("Confirm & complete").click();
  await expect(page.getByText("Save failed. Your draft is still here.", { exact: true })).toBeVisible();
  await control("Confirm & complete").click();
  await expect(page.getByText("Disc Catalog complete", { exact: true })).toBeVisible();
  console.log("PASS roster adoption, loading and save failure/retry");

  await open("ambiguous");
  const chooseFor = title => page.locator(`[data-title="${title}"]`).getByRole("button", { name: "Choose episode" });
  await expect(page.getByText("Uncertain placement", { exact: true }).first()).toBeVisible();
  await chooseFor(1).click();
  await dialog().getByLabel("Title disposition").selectOption({ label: "S01E04 · North of the Jetty" });
  await dialog().getByRole("button", { name: "Save disposition" }).click();
  await chooseFor(2).click();
  await dialog().getByLabel("Title disposition").selectOption({ label: "S01E04 · North of the Jetty" });
  await dialog().getByRole("button", { name: "Save disposition" }).click();
  await expect(dialog().getByRole("alert")).toContainText("already maps to that Episode");
  await dialog().getByRole("button", { name: "Cancel" }).click();
  await expect(control("Complete Cataloging")).toBeDisabled();
  console.log("PASS uncertain titles and same-disc duplicate mapping conflict");

  await open("offline");
  await control("Add Episode manually").click();
  await dialog().getByLabel("Episode number", { exact: true }).fill("4");
  await dialog().getByLabel(/Accept a numbered placeholder/).check();
  await dialog().getByRole("button", { name: "Save Episode" }).click();
  await expect(page.getByText("Missing · Name unverified", { exact: true })).toBeVisible();
  await chooseFor(1).click();
  await dialog().getByLabel("Title disposition").selectOption({ label: "S03E04 · Episode 4" });
  await dialog().getByRole("button", { name: "Save disposition" }).click();
  await control("Complete Cataloging").click();
  await expect(page.getByText("Disc Catalog complete", { exact: true })).toBeVisible();
  console.log("PASS metadata outage and an explicitly accepted placeholder");

  await open("new-show");
  await control("Identify disc").click();
  await dialog().getByLabel("Known title").selectOption("Signal House");
  await dialog().getByRole("button", { name: "Save identification" }).click();
  await control("Accept TMDB roster").click();
  await expect(page.getByText("S01E01", { exact: true })).toBeVisible();
  await open("movie");
  await expect(page.getByRole("heading", { name: "Movie Cataloging" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Main feature/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Extras/ })).toBeVisible();
  await control("Confirm & complete").click();
  await expect(page.getByText("Disc Catalog complete", { exact: true })).toBeVisible();
  console.log("PASS new Show and structured Movie path");

  await open("late-disc");
  await control("Edit Episode details for S01E06").click();
  await dialog().getByLabel("Episode number", { exact: true }).fill("9");
  await dialog().getByLabel("Episode name", { exact: true }).fill("The Keeper");
  await dialog().getByRole("button", { name: "Save Episode" }).click();
  await expect(page.locator('[data-title="1"]')).toContainText("S01E09 · The Keeper");
  await expect(page.locator('[data-title="1"]')).toContainText("Also on Disc 4");
  await page.getByText("1 dismissed or proposed dismissal", { exact: true }).click();
  await page.locator('[data-title="4"]').getByRole("button", { name: "Undo dismissal" }).click();
  await expect(page.locator('[data-title="4"]')).toContainText("Needs review");
  await expect(control("Confirm & complete")).toBeDisabled();
  console.log("PASS local number and name override keeps the same Episode identity; dismissal is reversible");

  for (const width of [820, 390]) {
    await page.setViewportSize({ width, height: 920 });
    await open("late-disc");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `overflow at ${width}px`);
    if (width === 390) await shot("phone");
  }
  assert.deepEqual(errors, []);
  console.log("PASS tablet and phone width with no browser script errors");
} finally {
  await browser.close();
}
