import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { expect, test } from "@playwright/test";

import { inspectDvd } from "./disc-inspection-fixture";

test("reviews a specific saved playback path when DVD titles share metadata", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const { createApplicationOperations } = await import("@rip-dvd/application");
  const { completeSyntheticSavedRescueCatalog, publishSavedDvdRescueFixture, savedDvdRescueFixtureImage,
    writeSyntheticSavedRescueInspector } =
    await import("../../../operator-cli/src/saved-dvd-rescue.test-support.js");
  const root = resolve("test-results/catalog-review-browser-data");
  const originals = resolve(root, "originals");
  const access = createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite"), originalsLibraryPath: originals });
  const scripts = mkdtempSync(join(tmpdir(), "synthetic-rescue-binding-"));
  const path = process.env.PATH;
  try {
    const title = `Synthetic Shared Layout ${info.project.name}`;
    const image = savedDvdRescueFixtureImage();
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-shared-layout-${info.project.name}`, isPresent: true, isEnabled: true,
    });
    const inspected = await inspectDvd(access, drive.id, title, 2500, image.bytes.length, 2, 2);
    const { id, evidence } = publishSavedDvdRescueFixture(access, originals, inspected, image);
    const discRecordId = inspected.inspection.discRecordId!;
    access.discIdentification.save({ discRecordId, mutationKey: `synthetic-rescue-identify-${info.project.name}`,
      expectedDecisionRevision: 0, identity: { kind: "movie", title, seasonNumber: null } });
    const movie = access.catalog.createMediaItem({ kind: "movie", title });
    writeSyntheticSavedRescueInspector(scripts, { secondProved: true, secondDurationSeconds: 2500 });
    process.env.PATH = [scripts, path].join(delimiter);
    completeSyntheticSavedRescueCatalog(access, { id: discRecordId, movie });
    const app = createApplicationOperations(access);
    const selection = { titleNumber: 2, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 };
    await app.commitArchiveReview(id, {
      action: "handoff_saved_rescue_approval", evidence, mutationKey: `synthetic-rescue-binding-${info.project.name}`,
      approval: { accepted: true, operator: "Synthetic Operator", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256, selections: [selection] },
    }, undefined, () => originals);

    await page.goto(`/discs/archives/${id}/review`);
    const mapping = page.getByRole("listitem").filter({ has: page.getByText(title, { exact: true }) });
    const first = mapping.getByRole("button", { name: /Review binding for title 1/i });
    const second = mapping.getByRole("button", { name: /Review binding for title 2/i });
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    await expect(mapping.getByText("Playback unresolved")).toBeVisible();
    const captures = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (captures) {
      mkdirSync(captures, { recursive: true });
      await mapping.screenshot({ path: resolve(captures, `saved-rescue-path-choices-${info.project.name}.png`) });
    }
    await second.click();
    const dialog = page.getByRole("dialog", { name: "Confirm playback binding" });
    const playback = "Title 2, chapters 1 to 2, angle 1";
    await expect(dialog.getByText(playback, { exact: true })).toBeVisible();
    if (captures) await dialog.screenshot({ path: resolve(captures, `saved-rescue-path-confirm-${info.project.name}.png`) });
    await dialog.getByRole("button", { name: "Confirm binding" }).click();
    await expect(mapping.getByText("Binding reviewed")).toBeVisible();
    await expect(mapping.getByText(playback, { exact: true })).toBeVisible();
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    access.close();
    rmSync(scripts, { recursive: true, force: true });
  }
});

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
    if (nativeRescueFixtures) await expect(rescue.getByText(/Title 1 · Angle 1 · Chapters 1–2 · No overlap with Unrecovered Source/)).toBeVisible();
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

for (const unaffected of [false, true]) {
  const title = unaffected ? "queues an unaffected saved rescue selection through the Encoding picker"
    : "queues an accepted saved rescue selection and withdraws its acceptance";
  test(title, async ({ page }, info) => {
    if (!unaffected) test.setTimeout(60_000);
    const { createDataAccess } = await import("@rip-dvd/data-access");
    const { createApplicationOperations } = await import("@rip-dvd/application");
    const { publishSavedDvdRescueFixture, savedDvdRescueFixtureImage, writeSyntheticSavedRescueInspector } =
      await import("../../../operator-cli/src/saved-dvd-rescue.test-support.js");
    const root = resolve("test-results/catalog-review-browser-data");
    const originals = resolve(root, "originals");
    const access = createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite"), originalsLibraryPath: originals });
    const scripts = mkdtempSync(join(tmpdir(), "synthetic-rescue-inspector-"));
    const path = process.env.PATH;
    try {
      const variant = `${unaffected ? "Unaffected" : "Reviewed"} ${info.project.name}`;
      const title = `Synthetic ${variant} Rescue`;
      const image = savedDvdRescueFixtureImage();
      image.bytes.write(title, 1);
      const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-encoding-rescue-${unaffected}-${info.project.name}`, isPresent: true, isEnabled: true });
      const inspected = await inspectDvd(access, drive.id, title, 2500, image.bytes.length);
      const { id, evidence } = publishSavedDvdRescueFixture(access, originals, inspected, image);
      const discRecordId = inspected.inspection.discRecordId!;
      access.discIdentification.save({ discRecordId, mutationKey: `synthetic-rescue-identify-${unaffected}-${info.project.name}`,
        expectedDecisionRevision: 0, identity: { kind: "movie", title, seasonNumber: null } });
      const movie = access.catalog.createMediaItem({ kind: "movie", title });
      const catalog = access.discCatalog.read(discRecordId);
      access.discCatalog.save({ discRecordId, expected: catalog.expected, mutationKey: `synthetic-rescue-catalog-${unaffected}-${info.project.name}`,
        kind: "movie", intent: "complete", subject: { mediaItemId: movie.id },
        edits: [{ action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: catalog.layout!.titles[0]!.layoutTitleId },
          target: { identifiedMovie: true } }] });
      const profile = access.encodingProfiles.create({ key: `synthetic-rescue-${unaffected}-${info.project.name}`, displayName: "Synthetic Rescue DVD",
        mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
      const navigation = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
      const partial = { complete: false, ranges: [{ startLba: 1, sectorCount: 1 }] };
      writeSyntheticSavedRescueInspector(scripts, { includeSecond: false, sourceMaps: [
        { navigation, chapters: unaffected ? [navigation, navigation] : [navigation, partial] },
      ] });
      process.env.PATH = [scripts, path].join(delimiter);
      const app = createApplicationOperations(access);
      const input = { action: "record_saved_rescue", evidence };
      const preview = app.previewArchiveReview(id, input);
      await app.commitArchiveReview(id, { ...input, previewToken: preview.previewToken, acknowledge: true,
        mutationKey: `synthetic-rescue-evidence-${unaffected}-${info.project.name}` }, undefined, () => originals);

      await page.goto(`/discs/archives/${id}/review`);
      const rescue = page.getByRole("region", { name: "Saved DVD rescue" });
      const captures = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
      if (captures) mkdirSync(captures, { recursive: true });
      if (unaffected) {
        await expect(rescue.getByText(/Eligible for Encoding/)).toBeVisible();
        await expect(rescue.getByRole("group", { name: "Title Damage Acceptance" })).toHaveCount(0);
        if (captures) await rescue.screenshot({ path: resolve(captures, `rescue-unaffected-${info.project.name}.png`) });
      } else {
        await rescue.getByLabel("Catalog selection").selectOption({ label: "Catalog title 1" });
        await rescue.getByLabel("Operator name").fill("Synthetic Operator");
        await rescue.getByRole("button", { name: "Preview acceptance" }).click();
        const accept = rescue.getByRole("button", { name: "Accept damage for this selection" });
        await expect(accept).toBeEnabled();
        await expect(rescue.getByText(/Title 1, angle 1, chapters 1–2 · 1 known unrecovered sector · Source mapping incomplete, damage impact unknown/)).toBeVisible();
        await rescue.getByText("Known unrecovered ranges", { exact: true }).last().click();
        await expect(rescue.getByText("Sector 1", { exact: true }).last()).toBeVisible();
        if (captures) await rescue.screenshot({ path: resolve(captures, `title-damage-acceptance-${info.project.name}.png`) });
        await accept.click();
        await expect(rescue.getByText(/Title Damage Acceptance recorded by Synthetic Operator/)).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
      expect(access.encodeJobs.list().filter(({ encodingProfileId }) => encodingProfileId === profile.id)).toEqual([]);

      await page.goto("/encoding");
      await page.getByRole("tab", { name: "Queue new jobs" }).click();
      const picker = page.getByRole("region", { name: "Queue Encode Jobs" });
      await picker.getByRole("combobox", { name: "Worklist Encoding Profile" }).selectOption(profile.id);
      const search = picker.getByRole("searchbox", { name: "Search reviewed Disc Selections" });
      await search.fill(title);
      await search.press("Enter");
      await picker.getByRole("checkbox", { name: `Select ${title} · DVD title 1` }).check();
      await picker.getByRole("button", { name: /Add selected to worklist/ }).click();
      const queue = picker.getByRole("button", { name: /Queue 1 Encode Job/ });
      await expect(queue).toBeEnabled();
      if (captures && unaffected) await picker.screenshot({ path: resolve(captures, `rescue-encoding-picker-${info.project.name}.png`) });
      await queue.click();
      await expect(picker.getByText(/1 new job queued/)).toBeVisible();
      const jobs = access.encodeJobs.list().filter(({ encodingProfileId }) => encodingProfileId === profile.id);
      expect(jobs).toMatchObject([{ status: "queued" }]);
      if (unaffected) return;
      const reviewPath = `/discs/archives/${id}/review?drive=${encodeURIComponent(drive.id)}&from=intake`;
      await page.goto(reviewPath);
      const backHref = await page.getByRole("link", { name: "Back to Disc intake" }).getAttribute("href");
      const previewWithdrawal = async () => {
        await rescue.getByLabel("Accepted selection").selectOption({ label: "Title 1, angle 1, chapters 1–2" });
        await rescue.getByLabel("Withdrawing operator").fill("Synthetic Reviewer");
        await rescue.getByRole("button", { name: "Preview withdrawal" }).click();
        await expect(rescue.getByRole("heading", { name: "Reviewed withdrawal" })).toBeFocused();
      };
      await previewWithdrawal();
      await rescue.getByRole("list", { name: "Affected Encode Jobs" }).getByRole("link", { name: `Encode Job ${jobs[0]!.id}` }).click();
      await expect(page.getByRole("group", { name: "Encode Job history" }).getByText(jobs[0]!.id, { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "Back to Disc intake" })).toHaveAttribute("href", backHref!);
      await page.goto(reviewPath);
      await page.getByText("Committed outcomes", { exact: true }).click();
      const history = page.getByRole("group", { name: "Committed outcomes" });
      await expect(history.getByText("archive review accept saved rescue title damage", { exact: true })).toBeVisible();
      await previewWithdrawal();
      const withdraw = rescue.getByRole("button", { name: "Withdraw damage acceptance" });
      await expect(rescue.getByRole("list", { name: "Affected Encode Jobs" }).getByRole("link", { name: `Encode Job ${jobs[0]!.id}` })).toBeVisible();
      await expect(withdraw).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
      if (captures) await rescue.screenshot({ path: resolve(captures, `withdrawal-confirmation-${info.project.name}.png`) });
      await withdraw.click();
      await expect(rescue.getByRole("status")).toHaveText("Title Damage Acceptance withdrawn.");
      await expect(rescue.getByRole("status")).toBeFocused();
      await expect(history.getByText("archive review withdraw saved rescue title damage", { exact: true })).toBeVisible();

      await page.goto("/encoding");
      const blockedJob = page.getByRole("article").filter({ has: page.getByRole("heading", { name: title }) });
      await expect(blockedJob.getByText("Title Damage Acceptance was withdrawn for this Encode Job.")).toBeVisible();
      await expect(blockedJob.getByRole("button", { name: "Cancel queued encode" })).toBeVisible();
      if (captures) await blockedJob.screenshot({ path: resolve(captures, `withdrawal-blocked-job-${info.project.name}.png`) });
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      access.close();
      rmSync(scripts, { force: true, recursive: true });
    }
  });
}

test("shows rescue approval coverage and queues covered chapters through the Encoding picker", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const { createApplicationOperations } = await import("@rip-dvd/application");
  const { publishSavedDvdRescueFixture, savedDvdRescueFixtureImage, writeSyntheticSavedRescueInspector } =
    await import("../../../operator-cli/src/saved-dvd-rescue.test-support.js");
  const root = resolve("test-results/catalog-review-browser-data");
  const originals = resolve(root, "originals");
  const access = createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite"), originalsLibraryPath: originals });
  const scripts = mkdtempSync(join(tmpdir(), "synthetic-rescue-inspector-"));
  const path = process.env.PATH;
  try {
    const title = `Synthetic Reviewed Rescue ${info.project.name}`;
    const image = savedDvdRescueFixtureImage();
    image.bytes.write(title, 1);
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-accepted-rescue-${info.project.name}`, isPresent: true, isEnabled: true });
    const inspected = await inspectDvd(access, drive.id, title, 2500, image.bytes.length, 4);
    const { id, evidence } = publishSavedDvdRescueFixture(access, originals, inspected, image);
    const discRecordId = inspected.inspection.discRecordId!;
    access.discIdentification.save({ discRecordId, mutationKey: `synthetic-rescue-identify-${info.project.name}`,
      expectedDecisionRevision: 0, identity: { kind: "movie", title, seasonNumber: null } });
    const movie = access.catalog.createMediaItem({ kind: "movie", title });
    const catalog = access.discCatalog.read(discRecordId);
    const layoutTitleId = catalog.layout!.titles[0]!.layoutTitleId;
    const excerptTitle = `${title} excerpt`;
    const subject = { mediaItemId: movie.id };
    access.discCatalog.save({ discRecordId, expected: catalog.expected, mutationKey: `synthetic-rescue-catalog-${info.project.name}`,
      kind: "movie", intent: "complete", subject,
      edits: [
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId, chapterStart: 2, chapterEnd: 3 },
          target: { createExtra: { title: excerptTitle } }, label: excerptTitle },
      ] });
    function changeRange(chapterStart: number, chapterEnd: number) {
      const tag = `${info.project.name}-${chapterStart}-${chapterEnd}`;
      const state = access.discCatalog.read(discRecordId);
      const current = state.completed!.dispositions.find((item) => item.action === "map")!;
      const draft = access.discCatalog.reopen({ discRecordId, expected: state.expected, completedRevisionId: state.completed!.id,
        mutationKey: `synthetic-rescue-reopen-${tag}` });
      const input = { discRecordId, kind: "movie", intent: "complete", subject, expected: draft.expected, edits: [
        { action: "remove_disposition", layoutTitleId, mappingId: current.mappingId },
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId, chapterStart, chapterEnd },
          target: { mediaItemId: current.mediaItemId }, label: excerptTitle },
      ] } as const;
      const { previewToken } = access.discCatalog.previewCompletion(input);
      access.discCatalog.save({ ...input, previewToken, acknowledge: true, mutationKey: `synthetic-rescue-correction-${tag}` });
    }
    const profile = access.encodingProfiles.create({ key: `synthetic-rescue-${info.project.name}`, displayName: "Synthetic Rescue DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    writeSyntheticSavedRescueInspector(scripts, { includeSecond: false, firstChapters: 4 });
    process.env.PATH = [scripts, path].join(delimiter);
    const app = createApplicationOperations(access);
    const input = { action: "record_saved_rescue", evidence };
    const preview = app.previewArchiveReview(id, input);
    await app.commitArchiveReview(id, { ...input, previewToken: preview.previewToken, acknowledge: true,
      mutationKey: `synthetic-rescue-evidence-${info.project.name}` }, undefined, () => originals);

    await page.goto(`/discs/archives/${id}/review`);
    const rescue = page.getByRole("region", { name: "Saved DVD rescue" });
    await rescue.getByLabel("Catalog selection").selectOption({ label: excerptTitle });
    await rescue.getByLabel("Operator name").fill("Synthetic Operator");
    await rescue.getByRole("button", { name: "Preview acceptance" }).click();
    const accept = rescue.getByRole("button", { name: "Accept damage for this selection" });
    await expect(accept).toBeEnabled();
    await expect(rescue.getByText(/Title 1, angle 1, chapters 2–3 · Source mapping incomplete, damage impact unknown/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
    const captures = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (captures) {
      mkdirSync(captures, { recursive: true });
      await rescue.screenshot({ path: resolve(captures, `title-damage-acceptance-${info.project.name}.png`) });
    }
    await accept.click();
    await expect(rescue.getByText(/Title Damage Acceptance recorded by Synthetic Operator/)).toBeVisible();
    expect(access.encodeJobs.list().filter(({ encodingProfileId }) => encodingProfileId === profile.id)).toEqual([]);

    changeRange(2, 2);
    await page.reload();
    await expect(rescue.getByText(/Compatible with title 1, angle 1, chapters 2–2.*Reviewed chapters 2–3/)).toBeVisible();
    if (captures) await rescue.screenshot({ path: resolve(captures, `rescue-covered-range-${info.project.name}.png`) });

    await page.goto("/encoding");
    await page.getByRole("tab", { name: "Queue new jobs" }).click();
    const picker = page.getByRole("region", { name: "Queue Encode Jobs" });
    await picker.getByRole("combobox", { name: "Worklist Encoding Profile" }).selectOption(profile.id);
    const search = picker.getByRole("searchbox", { name: "Search reviewed Disc Selections" });
    await search.fill(excerptTitle);
    await search.press("Enter");
    await picker.getByRole("checkbox", { name: `Select ${excerptTitle} · DVD title 1, chapters 2–2` }).check();
    await picker.getByRole("button", { name: /Add selected to worklist/ }).click();
    const queue = picker.getByRole("button", { name: /Queue 1 Encode Job/ });
    await expect(queue).toBeEnabled();
    if (captures) await picker.screenshot({ path: resolve(captures, `rescue-encoding-picker-${info.project.name}.png`) });
    await queue.click();
    await expect(picker.getByText(/1 new job queued/)).toBeVisible();
    expect(access.encodeJobs.list().filter(({ encodingProfileId }) => encodingProfileId === profile.id)).toMatchObject([{ status: "queued" }]);

    changeRange(1, 3);
    await page.goto(`/discs/archives/${id}/review`);
    await expect(rescue.getByText("The Catalog chapter range extends beyond the reviewed chapters for this saved playback path.")).toBeVisible();
    await expect(rescue.getByText(/Title Damage Acceptance recorded by Synthetic Operator/)).toHaveCount(0);
    if (captures) await rescue.screenshot({ path: resolve(captures, `rescue-expanded-range-${info.project.name}.png`) });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    access.close();
    rmSync(scripts, { force: true, recursive: true });
  }
});
