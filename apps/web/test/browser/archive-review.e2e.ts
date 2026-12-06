import { mkdirSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { EncodeJob } from "@rip-dvd/data-access";
import { expect, test } from "@playwright/test";

import { recordArchiveContentId } from "./archive-content-fixture";
import { inspectDvd } from "./disc-inspection-fixture";

function writeArchiveFixture(archivePath: string, sizeBytes: number) {
  const bytes = Buffer.alloc(sizeBytes);
  bytes.write(basename(archivePath));
  writeFileSync(archivePath, bytes);
  return bytes;
}

test("finds a historical Encode Job from a migrated Disc Selection", async ({ page }, info) => {
  const { completeCatalogReview, previewCatalogReviewCompletion } = await import("@rip-dvd/application");
  const { createLegacySidecarDataAccess } = await import("@rip-dvd/data-access/legacy-sidecars");
  const root = resolve("test-results/catalog-review-browser-data");
  const access = createLegacySidecarDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite") });
  try {
    const fixture = `synthetic-legacy-history-${info.project.name}`;
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/${fixture}`, isEnabled: true, isPresent: true });
    const { disc } = await inspectDvd(access, drive.id, fixture, 2300);
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archivePath = resolve(root, "originals", `${fixture}.iso`);
    const image = writeArchiveFixture(archivePath, 4096);
    const archive = access.catalog.createOriginalDiscArchive({ detectedDiscId: disc.id, discKind: "dvd", archiveFormat: "iso",
      archivePath, fingerprint: disc.fingerprint });
    await recordArchiveContentId(resolve(root, "rip-dvd.sqlite"), archive.id, image);
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic History Film" });
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" }, label: "Synthetic original feature selection" });
    const mutationKey = `${fixture}-review`;
    const [review] = access.catalog.listOriginalDiscArchives({ ids: [archive.id] });
    const command = { action: "complete_review", outcome: "reviewed_with_selections", replacementEncodes: [],
      catalogRevision: review!.updatedAt.toISOString() } satisfies Parameters<typeof previewCatalogReviewCompletion>[2];
    const mediaLibraryPath = resolve(root, "media");
    const { previewToken } = previewCatalogReviewCompletion(access, archive.id, command, mediaLibraryPath);
    completeCatalogReview(access, archive.id, command, {
      mediaLibraryPath, mutationKey, previewToken, acknowledge: true, acknowledgedRevision: command.catalogRevision,
    });
    const profile = access.encodingProfiles.create({ key: fixture, displayName: "Synthetic History Profile", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" } });
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: resolve(root, "media", `${fixture}.mkv`) });
    const unit = access.legacyCatalogMigration.plan().find(({ archiveIds }) => archiveIds.includes(archive.id))!;
    access.legacyCatalogMigration.apply(unit);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });

    await page.goto(`/discs/archives/${archive.id}/review`);
    await page.getByText("Legacy Disc Selections", { exact: true }).click();
    const selections = page.getByRole("group", { name: "Legacy Disc Selections" });
    await expect(selections.getByText("Synthetic original feature selection")).toBeVisible();
    await expect(selections.getByText("unresolved · unproved main feature")).toBeVisible();
    const capture = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (capture) {
      mkdirSync(capture, { recursive: true });
      await page.locator("section[aria-labelledby='archive-review-history']").screenshot({
        path: resolve(capture, `legacy-disc-selection-${info.project.name}.png`), animations: "disabled",
      });
    }
    await selections.getByRole("link", { name: `View Encode Job ${job.id}` }).click();
    const jobs = page.getByRole("group", { name: "Encode Job history" });
    await expect(jobs.getByText(job.id, { exact: true })).toBeVisible();
    await expect(jobs.getByText("queued", { exact: true })).toBeVisible();
    await page.reload();
    await expect(jobs.getByText(job.id, { exact: true })).toBeVisible();
    await page.getByText("Committed outcomes", { exact: true }).click();
    await expect(page.getByRole("group", { name: "Committed outcomes" }).getByText(mutationKey, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  } finally { access.close(); }
});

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
  await expect(page.getByText("Archive Recovery must stop or complete before choosing archive-only.")).toBeVisible();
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
  await expect(page.getByText("Title 1", { exact: true })).toBeVisible();
  await expect(page.getByText("known unrecovered source sector", { exact: false }).first()).toBeVisible();

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  await page.getByRole("link", { name: "Back to Original Disc Archive" }).click();
  await expect(page).toHaveURL(new RegExp(`${archive}$`));
});

test("confirms archive-only and reopens after recovering a lost response", async ({ page, request }, info) => {
  const variant = info.project.name === "desktop" ? "desktop" : "mobile";
  const recoveryId = `browser-damage-${variant}-recovery`;
  const response = await request.get(`http://127.0.0.1:3100/api/operations?kind=archive-recoveries&id=${recoveryId}`);
  expect(response.ok()).toBeTruthy();
  const { item: recovery } = await response.json();
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(resolve("test-results/catalog-review-browser-data/rip-dvd.sqlite"));
  try {
    database.prepare(`UPDATE archive_recoveries SET status = 'stopped', stop_operation_id = ?,
      stop_requested_at = updated_at, stopped_at = updated_at WHERE id = ?`)
      .run(`synthetic-browser-review-stop-${variant}`, recoveryId);
    await page.goto(`/discs/archives/${recovery.originalDiscArchiveId}/review`);
    const open = page.getByRole("button", { name: "Keep archive only" });
    await open.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();

    const path = `**/api/archive-reviews/${recovery.originalDiscArchiveId}/decisions`;
    await page.route(path, async (route) => {
      const endpoint = new URL(route.request().url());
      const host = endpoint.host;
      endpoint.hostname = "127.0.0.1";
      const committed = await route.fetch({ url: endpoint.href, headers: { ...route.request().headers(), host } });
      expect(committed.ok()).toBeTruthy();
      await route.abort();
    }, { times: 1 });
    await open.click();
    await dialog.getByRole("button", { name: "Confirm decision" }).click();
    await expect(dialog.getByText("The outcome is unconfirmed.", { exact: false })).toBeVisible();
    await dialog.getByRole("button", { name: "Retry same decision" }).click();
    await expect(page.getByText("Archive-only decision recorded.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Reopen Archive Review" })).toBeVisible();

    await page.getByText("Decision history", { exact: true }).click();
    const history = page.getByRole("group", { name: "Decision history", exact: true });
    await expect(history.getByText("Keep archive only", { exact: true })).toHaveCount(1);

    const capture = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (capture && info.project.name === "desktop") {
      await page.screenshot({ path: resolve(capture, "archive-review-archive-only.png"), fullPage: true, animations: "disabled" });
    }

    await page.getByRole("button", { name: "Reopen Archive Review" }).click();
    await dialog.getByRole("button", { name: "Confirm decision" }).click();
    await expect(page.getByText("Archive Review reopened.", { exact: true })).toBeVisible();
    await expect(history.getByText("Keep archive only", { exact: true })).toHaveCount(1);
    await expect(history.getByText("Reopen Archive Review", { exact: true })).toHaveCount(1);
  } finally {
    database.prepare(`UPDATE archive_recoveries SET status = 'running', stop_operation_id = NULL,
      stop_requested_at = NULL, stopped_at = NULL WHERE id = ?`).run(recoveryId);
    database.close();
  }
});

test("opens the linked Disc Catalog from a saved archive", async ({ page }, info) => {
  const { createLegacySidecarDataAccess } = await import("@rip-dvd/data-access/legacy-sidecars");
  const root = resolve("test-results/catalog-review-browser-data");
  const access = createLegacySidecarDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite") });
  try {
    const label = `Synthetic Catalog link ${info.project.name}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-archive-review-link-${info.project.name}`, isEnabled: true, isPresent: true,
    });
    const { disc, inspection } = await inspectDvd(access, drive.id, label, 2300);
    const { discRecordId, mediaCapacityBytes } = inspection;
    if (!discRecordId || !mediaCapacityBytes) throw new Error("Expected a complete synthetic Disc Inspection");
    const archivePath = resolve(root, "originals", `synthetic-review-${info.project.name}.iso`);
    const image = writeArchiveFixture(archivePath, mediaCapacityBytes);
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id, discKind: "dvd", archiveFormat: "iso",
      archivePath, fingerprint: disc.fingerprint, sizeBytes: mediaCapacityBytes,
    });
    await recordArchiveContentId(resolve(root, "rip-dvd.sqlite"), archive.id, image);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });

    await page.goto(`/discs/archives/${archive.id}/review`);
    const link = page.getByRole("link", { name: "Open Disc Catalog", exact: true });
    await expect(link).toHaveAttribute("href", `/catalog/discs/${discRecordId}`);
    await link.click();
    await expect(page).toHaveURL(`/catalog/discs/${discRecordId}`);
    await page.getByRole("link", { name: "View saved archive" }).click();
    await expect(page).toHaveURL(`/discs/archives/${archive.id}`);
    await expect(page.getByRole("link", { name: "Open Archive Review" })).toBeVisible();
  } finally {
    access.close();
  }
});

test("reviews exclusions, acknowledges damage and withdraws the recorded decision", async ({ page, request }, info) => {
  const variant = info.project.name === "desktop" ? "desktop" : "mobile";
  const response = await request.get(`http://127.0.0.1:3100/api/operations?kind=archive-recoveries&id=browser-review-damage-${variant}-recovery`);
  expect(response.ok()).toBeTruthy();
  const { item } = await response.json();
  await page.goto(`/discs/archives/${item.originalDiscArchiveId}/review`);
  const decision = page.getByRole("region", { name: "Title Damage Decision" });
  await decision.getByRole("textbox", { name: "Operator" }).fill("Synthetic reviewer");
  await decision.getByRole("button", { name: "Review damage acceptance" }).click();
  await expect(decision.getByRole("heading", { name: "Reviewed damage acceptance" })).toBeFocused();
  await decision.getByRole("checkbox", { name: "Title 2, angle 1", exact: true }).check();
  await expect(decision.getByRole("button", { name: "Record Title Damage decision" })).toHaveCount(0);
  await decision.getByRole("button", { name: "Review damage acceptance" }).click();
  const record = decision.getByRole("button", { name: "Record Title Damage decision" });
  await expect(record).toBeDisabled();
  await expect(decision.getByRole("region", { name: "Title 1, angle 1" })).toContainText("unrecovered source sector");
  await expect(decision.getByRole("region", { name: "Title 2, angle 1" })).toContainText("Excluded from this decision.");
  await expect(decision.getByText("Unattributed source-continuity risk", { exact: false })).toBeVisible();
  await decision.getByRole("checkbox", { name: /I accept the reported damage/ }).check();

  const capture = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
  if (capture) {
    mkdirSync(capture, { recursive: true });
    await decision.screenshot({
      path: resolve(capture, `archive-review-damage-${variant}.png`),
      animations: "disabled",
      style: ".app-header { position: static; }",
    });
  }

  await record.click();
  await expect(decision.getByText("Title Damage decision recorded.")).toBeVisible();
  await decision.getByRole("button", { name: "Review withdrawal" }).click();
  await expect(decision.getByRole("heading", { name: "Reviewed withdrawal" })).toBeFocused();
  await expect(decision.getByText("Original acceptance", { exact: false })).toBeVisible();
  await decision.getByRole("button", { name: "Withdraw damage acceptance" }).click();
  await expect(decision.getByRole("status")).toHaveText("Damage acceptance withdrawn.");

  await page.getByText("Decision history", { exact: true }).click();
  const history = page.getByRole("group", { name: "Decision history", exact: true });
  await expect(history.getByText("Title Damage accepted", { exact: true })).toBeVisible();
  await expect(history.getByText("Damage acceptance withdrawn", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review preview availability" }).click();
  await expect(page.getByRole("combobox", { name: "Identified title" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));

  const foreignRequest = "synthetic-preview-for-another-source";
  await page.route(`**/api/damage-previews/${foreignRequest}`, (route) => route.fulfill({ json: {
    id: foreignRequest, originalDiscArchiveId: "synthetic-other-saved-archive",
  } }));
  await page.goto(`/discs/archives/${item.originalDiscArchiveId}/review?previewId=${foreignRequest}`);
  const cancel = page.getByRole("button", { name: "Cancel preview request" });
  await expect(cancel).toBeDisabled();
  await page.getByRole("button", { name: "Refresh preview status" }).click();
  await expect(page.getByRole("region", { name: "Damage Preview" }).getByRole("alert"))
    .toHaveText("This Damage Preview belongs to another saved archive.");
  await expect(cancel).toBeDisabled();
  await expect(page.getByRole("button", { name: "Review recreation" })).toBeDisabled();
});

test("reviews a proved path and can reopen its recorded binding evidence", async ({ page }, info) => {
  const { createCleanReadArchiveIntegrityEvidence } = await import("@rip-dvd/data-access");
  const { createLegacySidecarDataAccess } = await import("@rip-dvd/data-access/legacy-sidecars");
  const { createNormalDvdArchiveBoundaryEvidenceForTest } = await import("@rip-dvd/data-access/test-support");
  const root = resolve("test-results/catalog-review-browser-data");
  const access = createLegacySidecarDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite") });
  try {
    const label = `Synthetic Playback Review ${info.project.name}`;
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: `/dev/synthetic-playback-review-${info.project.name}`, isEnabled: true, isPresent: true,
    });
    const { disc, inspection } = await inspectDvd(access, drive.id, label, 2300);
    const { discRecordId: id, mediaCapacityBytes } = inspection;
    if (!id || !mediaCapacityBytes) throw new Error("Expected a complete synthetic Disc Inspection");
    const movie = access.catalog.createMediaItem({ kind: "movie", title: label });
    access.discIdentification.save({ discRecordId: id, mutationKey: `playback-identify-${id}`, expectedDecisionRevision: 0,
      identity: { kind: "movie", title: label, seasonNumber: null },
    });
    const { expected, layout } = access.discCatalog.read(id);
    access.discCatalog.save({
      discRecordId: id, expected, mutationKey: `playback-complete-${id}`, kind: "movie", intent: "complete",
      subject: { mediaItemId: movie.id },
      edits: [{ action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: layout!.titles[0]!.layoutTitleId },
        target: { identifiedMovie: true } }],
    });
    access.archiveRequests.submit({ mutationKey: `playback-archive-${id}`, detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-playback-worker")!;
    const archivePath = resolve(root, "originals", `synthetic-playback-review-${info.project.name}.iso`);
    const image = writeArchiveFixture(archivePath, mediaCapacityBytes);
    const job = access.archiveJobs.publish(claim, {
      archivePath,
      sizeBytes: mediaCapacityBytes,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(mediaCapacityBytes),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-clean-v1"),
    });
    if (!job.originalDiscArchiveId) throw new Error("Missing synthetic Original Disc Archive");
    await recordArchiveContentId(resolve(root, "rip-dvd.sqlite"), job.originalDiscArchiveId, image);
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await page.goto(`/discs/archives/${job.originalDiscArchiveId}/review`);
    const button = page.getByRole("button", { name: "Review binding for Title 1, angle 1" });
    await button.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Confirm playback binding" });
    await expect(dialog.getByText("Title 1, angle 1", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();

    await button.click();
    await dialog.getByRole("button", { name: "Confirm binding" }).click();
    await expect(page.getByText("Binding reviewed", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Binding reviewed", { exact: true })).toBeVisible();
    await page.getByText("Playback binding history", { exact: true }).click();
    const history = page.getByRole("group", { name: "Playback binding history", exact: true });
    await expect(history.getByText("Title 1, angle 1", { exact: true })).toBeVisible();
    await expect(history.getByText("Current", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));

    const capture = process.env.RIP_DVD_ARCHIVE_REVIEW_SCREENSHOTS;
    if (capture) {
      mkdirSync(capture, { recursive: true });
      await page.screenshot({ path: resolve(capture, `playback-binding-${info.project.name}.png`), fullPage: true, animations: "disabled" });
    }
  } finally {
    access.close();
  }
});

test("saves the fresh-source plan before explicitly accepting a selected replacement", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { createCleanReadArchiveIntegrityEvidence, createDataAccess } = await import("@rip-dvd/data-access");
  const { createNormalDvdArchiveBoundaryEvidenceForTest } = await import("@rip-dvd/data-access/test-support");
  const root = resolve("test-results/catalog-review-browser-data");
  const access = createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite") });
  const fixture = `synthetic-rearchive-review-${info.project.name}`;
  const title = "Synthetic Harbour Film";

  async function inspect(suffix: string) {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/${fixture}-${suffix}`, isEnabled: true, isPresent: true });
    return { drive, ...await inspectDvd(access, drive.id, fixture, 2400) };
  }

  async function publish(inspection: Awaited<ReturnType<typeof inspect>>["inspection"], suffix: string) {
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-rearchive-worker")!;
    const archivePath = resolve(root, "originals", `${fixture}-${suffix}.iso`);
    const image = writeArchiveFixture(archivePath, 4096);
    const { originalDiscArchiveId } = access.archiveJobs.publish(claim, {
      archivePath, sizeBytes: 4096, boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-clean-v1"),
    });
    if (!originalDiscArchiveId) throw new Error("Missing synthetic Original Disc Archive");
    await recordArchiveContentId(resolve(root, "rip-dvd.sqlite"), originalDiscArchiveId, image);
    return originalDiscArchiveId;
  }

  try {
    const { drive, disc, inspection } = await inspect("prior");
    access.archiveRequests.submit({ mutationKey: `${fixture}-source`, detectedDiscId: disc.id });
    const source = await publish(inspection, "prior");
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const id = inspection.discRecordId!;
    const movie = access.catalog.createMediaItem({ kind: "movie", title });
    access.discIdentification.save({ discRecordId: id, mutationKey: `${fixture}-identify`, expectedDecisionRevision: 0,
      identity: { kind: "movie", title, seasonNumber: null } });
    const { expected, layout } = access.discCatalog.read(id);
    access.discCatalog.save({ discRecordId: id, expected, mutationKey: `${fixture}-catalog`, kind: "movie", intent: "complete",
      subject: { mediaItemId: movie.id }, edits: [{ action: "map", role: "main_feature",
        source: { kind: "whole_title", layoutTitleId: layout!.titles[0]!.layoutTitleId }, target: { identifiedMovie: true } }],
    });
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: source, mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    const [archive] = access.catalog.listOriginalDiscArchives({ ids: [source] });
    access.catalog.completeCatalogReview(source, archive!.updatedAt, "reviewed_with_selections");
    const profile = access.encodingProfiles.create({ key: fixture, displayName: "Synthetic DVD", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" } });
    const predecessor = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: resolve(root, "media", `${fixture}.mkv`) });
    access.encodeJobs.requestCancellation(predecessor.id, `${fixture}-cancel`);
    access.archiveRequests.submitRearchive({ mutationKey: `${fixture}-fresh`, sourceArchiveId: source });
    const fresh = await inspect("fresh");
    const freshId = await publish(fresh.inspection, "fresh");
    access.discInspections.clearCurrent({ opticalDriveId: fresh.drive.id });

    await page.goto(`/discs/archives/${freshId}/review`);
    const region = page.getByRole("region", { name: "Re-archive Acceptance" });
    const planButton = region.getByRole("button", { name: "Preview fresh-source plan" });
    await expect(planButton).toBeEnabled();
    await planButton.focus();
    await page.keyboard.press("Enter");
    const plan = page.getByRole("dialog", { name: "Save fresh-source plan" });
    await expect(plan.getByText(`${title} · Title 1, angle 1`)).toBeVisible();
    const capture = process.env.RIP_DVD_REARCHIVE_SCREENSHOTS;
    if (capture) {
      mkdirSync(capture, { recursive: true });
      await plan.screenshot({ path: resolve(capture, `fresh-source-plan-${info.project.name}.png`), animations: "disabled" });
    }
    await page.keyboard.press("Escape");
    await expect(planButton).toBeFocused();
    await planButton.click();
    await plan.getByRole("button", { name: "Save plan" }).click();
    await expect(region.getByText("Fresh-source plan saved", { exact: true })).toBeVisible();
    await expect(region.getByText("Fresh source accepted.", { exact: false })).toHaveCount(0);
    await page.reload();

    const acceptanceButton = region.getByRole("button", { name: "Review acceptance" });
    await acceptanceButton.click();
    const acceptance = page.getByRole("dialog", { name: "Accept fresh source" });
    const replacement = acceptance.getByRole("checkbox");
    await expect(replacement).not.toBeChecked();
    await replacement.check();
    await expect(acceptance.getByRole("button", { name: "Accept Re-archive" })).toHaveCount(0);
    await acceptance.getByRole("button", { name: "Preview selected replacements" }).click();
    await expect(acceptance.getByText("1 replacement Encode Jobs selected.", { exact: true })).toBeVisible();
    await acceptance.getByRole("button", { name: "Accept Re-archive" }).click();
    await expect(region.getByText("Fresh source accepted. New Encoding from the prior archive is blocked.")).toBeVisible();
    await expect(region.getByText("Replacement Encode Jobs queued: 1", { exact: true })).toBeVisible();
    if (capture) {
      await region.screenshot({ path: resolve(capture, `rearchive-accepted-${info.project.name}.png`), animations: "disabled" });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
  } finally {
    access.close();
  }
});

test("confirms a legacy source with only the reviewed corrected replacement", async ({ page }, info) => {
  const { createCleanReadArchiveIntegrityEvidence } = await import("@rip-dvd/data-access");
  const { createLegacySidecarDataAccess } = await import("@rip-dvd/data-access/legacy-sidecars");
  const { createNormalDvdArchiveBoundaryEvidenceForTest } = await import("@rip-dvd/data-access/test-support");
  const root = resolve("test-results/catalog-review-browser-data");
  const access = createLegacySidecarDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite") });
  try {
    const seed = `synthetic-replacement-${info.project.name}`;
    const label = "Synthetic Corrected Film";
    const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/${seed}`, isEnabled: true, isPresent: true });
    const { disc, inspection } = await inspectDvd(access, drive.id, seed, 2300);
    const id = inspection.discRecordId!;
    const movie = access.catalog.createMediaItem({ kind: "movie", title: label });
    const oldMovie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Original Film" });
    access.discIdentification.save({ discRecordId: id, mutationKey: `${seed}-identify`, expectedDecisionRevision: 0,
      identity: { kind: "movie", title: label, seasonNumber: null } });
    access.archiveRequests.submit({ mutationKey: `${seed}-request`, detectedDiscId: disc.id });
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-replacement-copy")!;
    const archivePath = resolve(root, "originals", `${seed}.iso`);
    const image = writeArchiveFixture(archivePath, 4096);
    const archiveId = access.archiveJobs.publish(claim, { archivePath, sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-clean-v1") }).originalDiscArchiveId!;
    await recordArchiveContentId(resolve(root, "rip-dvd.sqlite"), archiveId, image);
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archiveId, mediaItemId: oldMovie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    const revision = () => access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!.updatedAt;
    access.catalog.completeCatalogReview(archiveId, revision(), "reviewed_with_selections");
    const predecessors: EncodeJob[] = [];
    for (const version of [1, 2]) {
      const profile = access.encodingProfiles.create({ key: `${seed}-profile-${version}`, displayName: `Synthetic DVD Profile ${version}`,
        mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
      const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
        outputPath: resolve(root, "media", `${seed}-${version}.mkv`) });
      const encode = access.encodeJobs.claimNext("synthetic-replacement-encode", { jobId: job.id,
        snapshotSource() { throw new Error("The synthetic legacy source should not require a checkpoint snapshot."); },
      });
      expect(encode?.id).toBe(job.id);
      access.encodeJobs.complete(encode!);
      predecessors.push(job);
    }
    access.catalog.correctDiscSelection(selection.id, { originalDiscArchiveId: archiveId, catalogRevision: revision(),
      mediaItemId: movie.id, sourceIdentity: { kind: "dvd_title", titleNumber: 1 }, reason: "Correct the synthetic film match." });
    const { expected, layout } = access.discCatalog.read(id);
    access.discCatalog.save({ discRecordId: id, expected, mutationKey: `${seed}-catalog`, kind: "movie", intent: "complete",
      subject: { mediaItemId: movie.id }, edits: [{ action: "map", role: "main_feature", target: { identifiedMovie: true },
        source: { kind: "whole_title", layoutTitleId: layout!.titles[0]!.layoutTitleId } }] });
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    const first = predecessors[0]!;
    const second = predecessors[1]!;

    await page.goto(`/discs/archives/${archiveId}/review`);
    const choose = page.getByRole("checkbox", { name: `Replace Encode Job ${first.id}` });
    const omit = page.getByRole("checkbox", { name: `Replace Encode Job ${second.id}` });
    await expect(choose).not.toBeChecked();
    await expect(omit).not.toBeChecked();
    await choose.check();
    await page.getByRole("spinbutton", { name: "Priority" }).fill("9");
    const preview = page.getByRole("button", { name: "Preview source confirmation" });
    await preview.click();
    const dialog = page.getByRole("dialog", { name: "Confirm legacy source review" });
    await expect(dialog.getByText("Synthetic DVD Profile 1 v1 · Priority 9", { exact: true })).toBeVisible();
    await expect(dialog.getByText(`Transfer reservation for ${first.outputPath}`)).toBeVisible();
    await expect(dialog.getByText(second.id, { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(preview).toBeFocused();
    await expect(choose).toBeChecked();

    await preview.click();
    const capture = process.env.RIP_DVD_REPLACEMENT_SCREENSHOTS;
    if (capture) {
      mkdirSync(capture, { recursive: true });
      await dialog.screenshot({ path: resolve(capture, `corrected-replacement-${info.project.name}.png`), animations: "disabled",
        mask: [dialog.locator("code"), dialog.getByText(`Transfer reservation for ${first.outputPath}`)], maskColor: "#2c453a" });
    }
    await dialog.getByRole("button", { name: "Confirm legacy source review" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Legacy source review confirmed. 1 corrected replacement queued." })).toBeVisible();
    await expect(choose).toHaveCount(0);
    await expect(omit).not.toBeChecked();
    const previewLater = page.getByRole("button", { name: "Preview corrected replacements" });
    await expect(previewLater).toBeDisabled();
    await omit.check();
    await previewLater.click();
    const later = page.getByRole("dialog", { name: "Queue corrected replacements" });
    await expect(later.getByText(`Transfer reservation for ${second.outputPath}`)).toBeVisible();
    await later.getByRole("button", { name: "Queue corrected replacements" }).click();
    await expect(page.getByRole("status").filter({ hasText: /^1 corrected replacement queued\.$/ })).toBeVisible();
    await expect(omit).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  } finally {
    access.close();
  }
});
