import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

import { expect, test, type Page } from "@playwright/test";
import type { DataAccess, DiscRecordId } from "@rip-dvd/data-access";

const root = resolve("test-results/catalog-review-browser-data");

async function seedDisc(access: DataAccess, name: string, kind: "movie" | "tv_show", title: string) {
  const { createDvdMetadataFingerprint } = await import("@rip-dvd/data-access/dvd-metadata-fingerprint");
  const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-release-${name}`, isPresent: true, isEnabled: true });
  const volumeLabel = `Synthetic ${name}`;
  const mediaCapacityBytes = 4096;
  const observation = { opticalDriveId: drive.id, mediaGeneration: volumeLabel, mediaCapacityBytes };
  let { claim } = access.discInspections.beginOrResume(observation);
  if (!claim) throw new Error("Missing synthetic inspection claim");
  for (let index = 0; index < 2; index += 1) {
    await setTimeout(2505);
    claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
  }
  const titles = [{ number: 1, durationSeconds: 2700, chapters: 2, audioStreams: [], subtitles: [] }];
  const fingerprint = createDvdMetadataFingerprint({ volumeLabel, titles, sizeBytes: mediaCapacityBytes });
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel,
    scanData: { schemaVersion: 2, contentId: fingerprint, titles }, sizeBytes: mediaCapacityBytes });
  access.discInspections.record(claim, { type: "metadata", volumeLabel, titleCount: 1, chapterCount: 2,
    audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: mediaCapacityBytes });
  const completed = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
  if (!completed.discRecordId) throw new Error("Missing synthetic Disc Record");
  const discRecordId = completed.discRecordId;
  access.discIdentification.save({ discRecordId, mutationKey: `identify-${name}`, expectedDecisionRevision: 0,
    identity: kind === "movie" ? { kind, title, seasonNumber: null } : { kind, title, seasonNumber: 1 } });
  access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  return discRecordId;
}

function seedRelease(access: DataAccess, label: string, details: string, discRecordId: DiscRecordId, discNumber: string) {
  const { duplicateReview } = access.releases.search({ query: label, exact: true, limit: 1 });
  return access.releases.create({ label, details, discRecordId, discNumber, role: "Episodes",
    mutationKey: `synthetic-release-${discRecordId}-${details}`, expectedDuplicateToken: duplicateReview! });
}

async function capture(page: Page, name: string) {
  const viewport = page.viewportSize()!;
  const box = await page.getByRole("dialog").boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.height).toBeLessThanOrEqual(viewport.height);
  if (viewport.width < 576) {
    if (!(await page.getByRole("dialog", { name: "Disc Identification" }).count())) {
      expect(box!.width).toBeGreaterThan(viewport.width - 25);
    }
    const close = page.getByRole("dialog").getByRole("button", { name: "Close" });
    if (await close.count()) expect(await close.evaluate((button) => {
      const text = document.createRange();
      text.selectNodeContents(button);
      return text.getClientRects().length;
    })).toBe(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
  const directory = process.env.RIP_DVD_RELEASE_REVIEW_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}.png`), animations: "disabled" });
}

const layouts = [
  { name: "desktop", project: "desktop", width: 1440, height: 1000 },
  { name: "tablet", project: "desktop", width: 820, height: 1080 },
  { name: "phone", project: "narrow-mobile", width: 390, height: 844 },
];

for (const layout of layouts) {
  test(`preserves Cataloging drafts around Release review, dismissal and replay on ${layout.name}`, async ({ page }, info) => {
    test.skip(info.project.name !== layout.project);
    test.setTimeout(90_000);
    await page.setViewportSize({ width: layout.width, height: layout.height });
    const { createDataAccess } = await import("@rip-dvd/data-access");
    const access = createDataAccess({
      databasePath: resolve(root, "rip-dvd.sqlite"),
      originalsLibraryPath: resolve(root, "originals"),
      mediaLibraryPath: resolve(root, "media"),
    });
    const label = `Synthetic Lantern Harbour ${layout.name}`;
    try {
      const [movieId, tvId, oneId, threeId] = await Promise.all([
        seedDisc(access, `feature-${layout.name}`, "movie", "Synthetic Lantern Feature"),
        seedDisc(access, `second-${layout.name}`, "tv_show", "Synthetic Lantern Harbour"),
        seedDisc(access, `first-${layout.name}`, "tv_show", "Synthetic Lantern Harbour"),
        seedDisc(access, `third-${layout.name}`, "tv_show", "Synthetic Lantern Harbour"),
      ]);
      const existing = seedRelease(access, label, "Blue sleeve", oneId, "1");
      access.releases.putMembership(existing.release.id, { discRecordId: threeId, discNumber: "3", role: "Episodes",
        mutationKey: `synthetic-release-disc-three-${layout.name}`, expectedMembershipRevision: null });
      await page.goto(`/catalog/discs/${movieId}`);
      const trigger = page.getByRole("button", { name: "Choose Release" });
      const dialog = page.getByRole("dialog");
      await page.getByRole("button", { name: "Edit Title 1" }).click();
      await page.getByLabel("Disposition").selectOption("dismiss");
      const reason = page.getByLabel("Dismissal reason");
      await reason.fill("Synthetic mapping draft");
      await trigger.press("Enter");
      await expect(dialog.getByRole("heading", { name: "Choose Release" })).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(dialog.getByRole("button", { name: "Create Release" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
      await page.goBack();
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(reason).toHaveValue("Synthetic mapping draft");

      await trigger.press("Space");
      await expect(dialog.getByRole("heading", { name: "Choose Release" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await trigger.press("Enter");
      await dialog.getByRole("button", { name: "Create Release" }).press("Enter");
      const packageLabel = dialog.getByLabel("Package label");
      await packageLabel.fill(label);
      await page.keyboard.press("Escape");
      const keep = dialog.getByRole("button", { name: "Keep editing" });
      await expect(keep).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(dialog.getByRole("button", { name: "Discard changes" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(keep).toBeFocused();
      await keep.press("Enter");
      await expect(packageLabel).toBeFocused();
      await expect(packageLabel).toHaveValue(label);
      await page.goBack();
      await expect(keep).toBeFocused();
      await dialog.getByRole("button", { name: "Discard changes" }).press("Enter");
      await expect(trigger).toBeFocused();
      await expect(reason).toHaveValue("Synthetic mapping draft");

      await trigger.press("Enter");
      await dialog.getByRole("button", { name: "Create Release" }).press("Enter");
      await packageLabel.fill(label);
      const review = dialog.getByRole("button", { name: "Review matching Releases" });
      const save = dialog.getByRole("button", { name: "Save Release", exact: true });
      await expect(save).toBeDisabled();
      await page.route((url) => url.pathname === "/api/releases" && url.searchParams.get("exact") === "true",
        (route) => route.fulfill({ status: 503, json: { error: { message: "Synthetic comparison unavailable." } } }), { times: 1 });
      await review.press("Enter");
      await expect(dialog.getByRole("alert")).toContainText("Synthetic comparison unavailable.");
      await expect(review).toBeFocused();
      await dialog.getByRole("button", { name: "Retry read" }).press("Enter");
      await expect(dialog.getByRole("button", { name: /Blue sleeve/ })).toBeVisible();
      await capture(page, `release-compare-${layout.name}`);
      await dialog.getByRole("button", { name: /Blue sleeve/ }).press("Enter");
      await expect(dialog.getByRole("heading", { name: "Known memberships (2)" })).toBeVisible();
      await expect(dialog.getByText("Disc 1 · Episodes")).toBeVisible();
      await expect(dialog.getByText("Disc 3 · Episodes")).toBeVisible();
      await expect(dialog.getByText("Any other discs in the package are unknown.")).toBeVisible();
      await dialog.getByRole("button", { name: "Back to Create Release" }).press("Enter");
      await expect(packageLabel).toHaveValue(label);
      await save.press("Enter");
      const error = dialog.getByRole("alert");
      await expect(error).toContainText("distinguish this Release");
      await expect(error).toBeFocused();
      await dialog.getByLabel("Packaging details").fill("Card slipcase");
      await dialog.getByLabel("Printed disc number").fill("A");
      seedRelease(access, label, "Metal tin", oneId, "1");
      await save.press("Enter");
      await expect(error).toContainText("Matching Releases changed");
      await expect(dialog.getByLabel("Packaging details")).toHaveValue("Card slipcase");
      await expect(save).toBeDisabled();
      await review.press("Enter");
      await expect(dialog.getByRole("button", { name: /Metal tin/ })).toBeVisible();

      let original: string | null = null;
      await page.route("**/api/releases", async (route) => {
        original = route.request().postData();
        const upstream = new URL(route.request().url());
        const host = upstream.host;
        upstream.hostname = "127.0.0.1";
        expect((await route.fetch({ url: upstream.href, headers: { ...await route.request().allHeaders(), host } })).ok()).toBe(true);
        await route.abort();
      }, { times: 1 });
      await save.press("Enter");
      const retry = dialog.getByRole("button", { name: "Retry original save" });
      await expect(retry).toBeFocused();
      await capture(page, `release-replay-${layout.name}`);
      // The confirmed save must close even when history cleanup does not emit popstate.
      await page.evaluate(() => {
        const back = history.back;
        history.back = () => { history.back = back; };
      });
      const replay = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/releases");
      await retry.press("Enter");
      expect((await replay).postData()).toBe(original);
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(reason).toHaveValue("Synthetic mapping draft");
      expect(access.releases.search({ query: label, exact: true, limit: 10 }).items).toHaveLength(3);
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await page.getByRole("button", { name: "Complete Movie Catalog" }).click();
      await expect(page.getByText("Movie Catalog completed.")).toBeVisible();
      await expect(trigger).toBeVisible();
      const decision = access.discIdentification.find(movieId);
      if (!decision?.identity) throw new Error("Missing saved Movie identification");
      access.discIdentification.save({ discRecordId: movieId, mutationKey: `mark-unidentified-${layout.name}`,
        expectedDecisionRevision: decision.decisionRevision, identity: null });
      await page.reload();
      await expect(page.getByText("Unidentified", { exact: true })).toBeVisible();
      await expect(trigger).toBeVisible();
      await expect(page.getByText(label, { exact: true })).toBeVisible();

      await page.goto(`/catalog/discs/${tvId}`);
      await expect(page.getByText("No Release linked", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Set disposition for Title 1" }).click();
      await page.getByLabel("Title disposition").selectOption("dismiss");
      await page.getByLabel("Reason for dismissal").fill("Synthetic TV draft");
      await page.getByRole("button", { name: "Set disposition", exact: true }).click();
      await expect(page.getByText(/Synthetic TV draft/)).toBeVisible();
      await trigger.press("Enter");
      await packageLabel.fill(label);
      await dialog.getByRole("button", { name: "Search", exact: true }).press("Enter");
      await dialog.getByRole("button", { name: /Blue sleeve/ }).press("Enter");
      await expect(dialog.getByRole("heading", { name: "Known memberships (2)" })).toBeVisible();
      expect(access.releases.search({ query: "", exact: false, limit: 10, discRecordId: tvId }).items).toEqual([]);
      await dialog.getByLabel("Printed disc number").fill("2");
      await dialog.getByLabel("Role (optional)").fill("Bonus");
      await capture(page, `release-link-${layout.name}`);
      await dialog.getByRole("button", { name: "Save membership" }).press("Enter");
      await expect(trigger).toBeFocused();
      await expect(page.getByText(/Synthetic TV draft/)).toBeVisible();
      await trigger.press("Enter");
      await dialog.getByRole("button", { name: /Blue sleeve/ }).press("Enter");
      await expect(dialog.getByText("This Disc Record is linked · Disc 2 · Bonus")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Save membership" })).toHaveCount(0);
    } finally {
      access.close();
    }
  });
}

for (const layout of layouts) {
  test(`edits and removes Release memberships for an absent Disc Record on ${layout.name}`, async ({ page }, info) => {
    test.skip(info.project.name !== layout.project);
    test.setTimeout(90_000);
    await page.setViewportSize({ width: layout.width, height: layout.height });
    const { createDataAccess } = await import("@rip-dvd/data-access");
    const access = createDataAccess({
      databasePath: resolve(root, "rip-dvd.sqlite"),
      originalsLibraryPath: resolve(root, "originals"),
      mediaLibraryPath: resolve(root, "media"),
    });
    try {
      const disc = `tern-membership-${layout.name}`;
      const id = await seedDisc(access, disc, "movie", "The Tern Signal");
      const label = `Tern Signal Edition ${layout.name}`;
      const collectorLabel = `Tern Signal Collector Set ${layout.name}`;
      const { release } = seedRelease(access, label, "Blue sleeve", id, "1");
      seedRelease(access, collectorLabel, "Card slipcase", id, "2");
      await page.goto(`/catalog/discs/${id}`);
      const releaseButton = page.getByRole("button", { name: "Choose Release" });
      const identifyButton = page.getByRole("button", { name: "Edit identification" });
      const releaseDialog = page.getByRole("dialog");
      const exactButton = (name: string) => releaseDialog.getByRole("button", { name, exact: true });
      const openRelease = async () => {
        await releaseButton.press("Enter");
        await exactButton(`${label} · Blue sleeve`).press("Enter");
        await expect(releaseDialog.getByRole("heading", { name: "Known memberships (1)" })).toBeVisible();
      };
      await page.getByRole("button", { name: "Edit Title 1" }).click();
      await page.getByLabel("Disposition").selectOption("dismiss");
      const mappingDraft = page.getByLabel("Dismissal reason");
      await mappingDraft.fill("Synthetic mapping draft");

      await identifyButton.press("Enter");
      const identification = page.getByRole("dialog", { name: "Disc Identification" });
      const context = identification.getByLabel("Release context");
      await identification.getByRole("button", { name: "Enter a title manually" }).press("Enter");
      await identification.getByRole("textbox", { name: "Title", exact: true }).fill("");
      await context.selectOption({ label: `${label} · Blue sleeve` });
      await expect(identification.getByText("Printed disc number 1 · Role Episodes")).toBeVisible();
      await identification.getByRole("button", { name: "Save", exact: true }).press("Enter");
      await expect(identification).toHaveCount(0);
      await expect(identifyButton).toBeFocused();
      await expect(mappingDraft).toHaveValue("Synthetic mapping draft");

      await openRelease();
      await exactButton("Edit membership").press("Enter");
      const number = releaseDialog.getByLabel("Printed disc number");
      await expect(number).toBeFocused();
      await expect(number).toHaveValue("1");
      await number.fill("2");
      await releaseDialog.getByLabel("Role").fill("Feature");
      await capture(page, `membership-edit-${layout.name}`);
      await exactButton("Save membership").press("Enter");
      await expect(releaseDialog).toHaveCount(0);
      await expect(releaseButton).toBeFocused();
      await expect(mappingDraft).toHaveValue("Synthetic mapping draft");

      await identifyButton.press("Enter");
      await expect(context).toHaveValue(release.id);
      await expect(identification.getByText("Printed disc number 2 · Role Feature")).toBeVisible();
      await capture(page, `membership-context-${layout.name}`);
      await identification.getByRole("button", { name: "Close", exact: true }).press("Enter");
      await expect(identifyButton).toBeFocused();

      await openRelease();
      const remove = exactButton("Remove membership");
      await remove.press("Enter");
      await expect(releaseDialog.getByText(`Remove Synthetic ${disc} from ${label} · Blue sleeve?`)).toBeVisible();
      await expect(exactButton("Cancel")).toBeFocused();
      await capture(page, `membership-removal-${layout.name}`);
      await page.keyboard.press("Escape");
      await expect(remove).toBeFocused();
      await remove.press("Enter");
      await exactButton("Remove disc and keep Release").press("Enter");
      await expect(releaseDialog).toHaveCount(0);
      await expect(releaseButton).toBeFocused();
      await expect(mappingDraft).toHaveValue("Synthetic mapping draft");

      await identifyButton.press("Enter");
      await expect(context).toHaveValue("");
      await expect(context.locator("option")).toHaveText(["No Release context", `${collectorLabel} · Card slipcase`]);
      await expect(identification.getByText("The Tern Signal · Movie")).toBeVisible();
      await identification.getByRole("button", { name: "Close", exact: true }).press("Enter");

      await releaseButton.press("Enter");
      await releaseDialog.getByLabel("Package label").fill(label);
      await exactButton("Search").press("Enter");
      await exactButton(`${label} · Blue sleeve`).press("Enter");
      await expect(releaseDialog.getByRole("heading", { name: "Known memberships (0)" })).toBeVisible();
      await exactButton("Save membership").press("Enter");
      await expect(releaseButton).toBeFocused();
      await openRelease();
      await remove.press("Enter");

      let original: string | null = null;
      const membershipUrl = `**/api/releases/${release.id}/memberships`;
      await page.route(membershipUrl, async (route) => {
        original = route.request().postData();
        const upstream = new URL(route.request().url());
        const host = upstream.host;
        upstream.hostname = "127.0.0.1";
        expect((await route.fetch({ url: upstream.href, headers: { ...await route.request().allHeaders(), host } })).ok()).toBe(true);
        await route.abort();
      }, { times: 1 });
      await exactButton("Remove disc and delete Release").press("Enter");
      const retry = exactButton("Retry original save");
      await expect(retry).toBeFocused();
      const replay = page.waitForRequest((request) => request.method() === "DELETE" &&
        new URL(request.url()).pathname === `/api/releases/${release.id}/memberships`);
      await retry.press("Enter");
      expect((await replay).postData()).toBe(original);
      await expect(releaseDialog).toHaveCount(0);
      await expect(releaseButton).toBeFocused();
      await expect(mappingDraft).toHaveValue("Synthetic mapping draft");
      await expect(page.getByText(`Release deleted · ${label} · Blue sleeve`)).toBeVisible();
      await expect(page.getByText(collectorLabel, { exact: true })).toBeVisible();
    } finally {
      access.close();
    }
  });
}

test("keeps the open TV Season and its unsaved mapping when saving Release context", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const access = createDataAccess({
    databasePath: resolve(root, "rip-dvd.sqlite"),
    originalsLibraryPath: resolve(root, "originals"),
    mediaLibraryPath: resolve(root, "media"),
  });
  try {
    const id = await seedDisc(access, "season-context", "tv_show", "Synthetic Tern Harbour");
    const { release } = seedRelease(access, "Synthetic Tern Harbour Box Set", "Blue sleeve", id, "2");
    await page.goto(`/catalog/discs/${id}?seasonNumber=2`);
    await page.getByRole("button", { name: "Set disposition for Title 1" }).click();
    await page.getByLabel("Title disposition").selectOption("dismiss");
    await page.getByLabel("Reason for dismissal").fill("Synthetic Season draft");
    await page.getByRole("button", { name: "Set disposition", exact: true }).click();

    const identify = page.getByRole("button", { name: "Edit identification" });
    const dialog = page.getByRole("dialog", { name: "Disc Identification" });
    await identify.press("Enter");
    await dialog.getByLabel("Release context").selectOption(release.id);
    await dialog.getByRole("button", { name: "Save", exact: true }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(identify).toBeFocused();
    await expect(page).toHaveURL(/\?seasonNumber=2$/);
    await expect(page.getByText(/Synthetic Season draft/)).toBeVisible();
    await identify.press("Enter");
    await expect(dialog.getByLabel("Release context")).toHaveValue(release.id);
    await expect(dialog.getByText("Synthetic Tern Harbour · TV Show · Season 1")).toBeVisible();
  } finally {
    access.close();
  }
});
