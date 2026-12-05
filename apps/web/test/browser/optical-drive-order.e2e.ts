import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { OpticalDriveOrderReview } from "@rip-dvd/application";
import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ hasTouch: true });

const orderUrl = "/api/optical-drive-order";

async function capture(page: Page, name: string) {
  const directory = process.env.RIP_DVD_DISC_INTAKE_REVIEW_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`), animations: "disabled" });
}

const readOrder = (page: Page): Promise<OpticalDriveOrderReview> => page.evaluate(async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Browser fixture drive order unavailable");
  return response.json();
}, orderUrl);

async function expectControlExposed(control: Locator) {
  await expect.poll(() => control.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  })).toBe(true);
}

test("saves with keyboard or touch and preserves another live client's selection in the new order", async ({ page, browser, baseURL }, info) => {
  const mobile = info.project.name === "narrow-mobile";
  const settings = page.getByRole("region", { name: "Optical Drive order" });
  const rows = settings.getByRole("listitem");
  const save = settings.getByRole("button", { name: "Save", exact: true });
  await page.goto("/settings#optical-drive-order");
  const original = await readOrder(page);
  const [first, selected, ...rest] = original.drives;
  if (!first || !selected || rest.length === 0) throw new Error("Expected at least three browser fixture drives");
  const reordered = [selected, first, ...rest];

  const observerContext = await browser.newContext({ baseURL, viewport: page.viewportSize() ?? undefined });
  try {
    const observer = await observerContext.newPage();
    await observer.goto(`/discs/candidate?drive=${selected.id}`);
    const strip = observer.getByRole("group", { name: "Choose an Optical Drive" });
    const chips = strip.getByRole("button");
    const selection = chips.filter({ hasText: selected.name });
    await expect(selection).toHaveAttribute("aria-pressed", "true");
    await expect(chips.first()).toContainText(first.name);
    await chips.first().focus();
    const focusedChip = chips.filter({ hasText: first.name });

    await expect(rows.first()).toContainText(first.name);
    await expect(save).toBeDisabled();
    const up = settings.getByRole("button", { name: `Move up ${selected.name}`, exact: true });
    const down = settings.getByRole("button", { name: `Move down ${selected.name}`, exact: true });
    if (mobile) await up.tap();
    else {
      await up.focus();
      await page.setViewportSize({ width: 1440, height: 520 });
      await page.keyboard.press("Enter");
      await expect(up).toBeFocused();
      await expectControlExposed(up);
    }
    await expect(rows.first()).toContainText(selected.name);
    await expect(up).toBeDisabled();
    if (mobile) {
      await down.tap();
      await up.tap();
      await save.tap();
    } else {
      await down.focus();
      await page.keyboard.press("Space");
      await expect(save).toBeDisabled();
      await page.keyboard.press("Space");
      await expect(down).toBeFocused();
      await expectControlExposed(down);
      await up.press("Enter");
      await up.press("Enter");
      await save.press("Enter");
      await page.setViewportSize({ width: 1440, height: 1_000 });
    }
    await expect(settings.getByText("Optical Drive order saved.", { exact: true })).toBeVisible();
    await settings.evaluate((section) => section.scrollIntoView({ block: "start" }));
    await capture(page, `optical-drive-order-${info.project.name}`);
    if (!mobile) {
      await page.setViewportSize({ width: 820, height: 940 });
      await settings.evaluate((section) => section.scrollIntoView({ block: "start" }));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(820);
      await capture(page, "optical-drive-order-tablet");
    }

    await page.reload();
    await expect(rows.locator("strong")).toHaveText(reordered.map(({ name }) => name));
    await expect.poll(() => chips.evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-drive-id"))))
      .toEqual(reordered.map(({ id }) => id));
    await expect(selection).toHaveAttribute("aria-pressed", "true");
    await expect(focusedChip).toBeFocused();
    await expect(observer.getByRole("heading", { name: selected.name, exact: true })).toBeVisible();
    await expect(observer.getByRole("button", { name: `Show ${first.name}`, exact: true })).toBeVisible();
    await capture(observer, `optical-drive-intake-${info.project.name}`);
    await observer.getByRole("button", { name: "Next Optical Drive", exact: true }).click();
    await expect(observer.getByRole("heading", { name: first.name, exact: true })).toBeVisible();
  } finally {
    await observerContext.close();
    const current = await readOrder(page);
    if (current.revision !== original.revision) {
      expect(await page.evaluate(async ({ orderUrl, original, current }) => (await fetch(orderUrl, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mutationKey: `synthetic-reset-order-${current.revision}`,
          expectedRevision: current.revision, membershipToken: current.membershipToken, driveIds: original.driveIds }),
      })).status, { orderUrl, original, current })).toBe(200);
    }
  }
});
