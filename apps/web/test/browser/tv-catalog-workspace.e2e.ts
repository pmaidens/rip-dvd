import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import type { DataAccess } from "@rip-dvd/data-access";

const root = resolve("test-results/catalog-review-browser-data");

async function openAccess() {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  return createDataAccess({ databasePath: resolve(root, "rip-dvd.sqlite"),
    originalsLibraryPath: resolve(root, "originals"), mediaLibraryPath: resolve(root, "media") });
}

async function inspectDisc(access: DataAccess, fixture: string, project: string, durations: number[], seasonNumber: number | null,
  providerId?: number) {
  const { createDvdMetadataFingerprint } = await import("@rip-dvd/data-access/dvd-metadata-fingerprint");
  const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-${fixture}-${project}`, isPresent: true, isEnabled: true });
  const range = fixture === "later-harbour" ? "S1D2_E1-E1" : "S1D1_E1-E2";
  const volumeLabel = providerId ? `SYNTHETIC_HARBOUR_${range}_${project}` : `Synthetic ${fixture} ${project}`;
  const titles = durations.map((durationSeconds, index) => ({ number: index + 1, durationSeconds,
    chapters: durationSeconds <= 3 ? 1 : 2, audioStreams: [], subtitles: [], }));
  const fingerprint = createDvdMetadataFingerprint({ volumeLabel, titles, sizeBytes: 4096 });
  const observation = { opticalDriveId: drive.id, mediaGeneration: `synthetic-${fixture}-${project}`, mediaCapacityBytes: 4096 };
  let { claim } = access.discInspections.beginOrResume(observation);
  if (!claim) throw new Error("Missing inspection claim");
  for (let count = 0; count < 2; count += 1) {
    await setTimeout(2505);
    claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
  }
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel,
    scanData: { schemaVersion: 2, contentId: fingerprint, titles } });
  access.discInspections.record(claim, { type: "metadata", volumeLabel, titleCount: titles.length,
    chapterCount: titles.reduce((sum, item) => sum + item.chapters, 0), audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 4096 });
  const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
  const id = inspection.discRecordId;
  if (!id) throw new Error("Missing Disc Record");
  const title = providerId ? "Synthetic Harbour" : `Synthetic ${fixture} ${project}`;
  const subject = providerId ? { source: "tmdb", kind: "tv_show", id: providerId } as const : undefined;
  const queryId = "synthetic-browser-query";
  access.discIdentification.save({ discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
    identity: { kind: "tv_show", title, seasonNumber, subject },
    ...(subject ? { candidateReview: { queryId, token: access.discIdentification.signCandidate({
      discRecordId: id, expectedDecisionRevision: 0, queryId, subject, title,
    }) } } : {}),
  });
  return { id, drive, disc, inspection, title };
}

async function capture(page: Page, info: TestInfo, name: string) {
  const directory = process.env.RIP_DVD_TV_CATALOG_SCREENSHOTS;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, `${name}-${info.project.name}.png`), animations: "disabled", fullPage: true });
}

test("reviews explainable proposals and completes a TV Disc Catalog with one confirmation", async ({ page }, info) => {
  test.setTimeout(90_000);
  const access = await openAccess();
  try {
    const providerId = info.project.name === "desktop" ? 8101 : 8102;
    const { id, drive, disc, inspection } = await inspectDisc(access, "harbour", info.project.name, [2, 1440, 1500], 1, providerId);
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-tv-cataloging")!;
    const baseUrl = info.config.metadata.identificationBaseURL;
    await page.goto(`${baseUrl}/catalog/discs/${id}`);
    const inbox = page.getByRole("region", { name: "Disc inbox" });
    const roster = page.getByRole("region", { name: "Season Roster" });
    await expect(page.getByRole("region", { name: "Archive Review" })).toContainText("Archiving in progress");
    await expect(inbox.getByText("Proposed dismissal", { exact: true })).toBeVisible();
    await expect(roster.getByText("The Ferry")).toBeVisible();
    await expect(roster.getByText("Missing from discs")).toBeVisible();
    await inbox.getByText("Why dismiss this title?").click();
    await expect(inbox.getByText("Single chapter, at most three seconds, with no audio or subtitles.")).toBeVisible();
    await inbox.getByRole("button", { name: "Undo dismissal for Title 1" }).press("Enter");
    const setDisposition = inbox.getByRole("button", { name: "Set disposition for Title 1" });
    await expect(setDisposition).toBeFocused();
    await expect(inbox.getByText("1 unresolved with selections below")).toBeVisible();
    await expect(inbox.getByText("Why dismiss this title?")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Complete Cataloging" })).toBeDisabled();
    await setDisposition.press("Enter");
    await page.getByRole("button", { name: "Discard title edit" }).click();
    await expect(setDisposition).toBeFocused();
    await expect(page.getByRole("button", { name: "Confirm & complete" })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    await capture(page, info, "review-proposed-placements");
    await page.getByRole("button", { name: "Confirm & complete" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Cataloging complete." })).toBeVisible();
    await expect(roster.getByText("Cataloged on this disc")).toHaveCount(2);
    await inbox.getByText("Why dismiss this title?").click();
    await expect(inbox.getByText("Single chapter, at most three seconds, with no audio or subtitles.")).toBeVisible();
    expect(access.discCatalog.read(id).completed?.dispositions).toHaveLength(3);
    const completedRevision = access.discCatalog.read(id).completed!.id;
    const editSharedEpisode = roster.getByRole("button", { name: "Edit shared Episode details for The Lantern" });
    const metadataReview = page.getByRole("dialog", { name: "Review shared Episode change" });
    const previewEpisodeChange = async () => {
      await expect(editSharedEpisode).toBeEnabled();
      await editSharedEpisode.press("Enter");
      await page.getByLabel("Episode name").fill("The Harbour Lantern");
      await page.getByRole("button", { name: "Preview Episode change" }).click();
    };
    await previewEpisodeChange();
    await expect(metadataReview.getByText(/0 affected archive/)).toBeVisible();
    const file = resolve(root, "originals", `synthetic-tv-${info.project.name}.iso`);
    writeFileSync(file, Buffer.alloc(4096));
    const { createCleanReadArchiveIntegrityEvidence, createNormalDvdArchiveBoundaryEvidence } = await import("@rip-dvd/data-access");
    const archived = access.archiveJobs.publish(job, {
      archivePath: file, sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidence({
        reportedSizeBytes: 4096, endpointProof: {
          proofVersion: "dvd-normal-endpoint-proof-v1", confirmationCount: 2, firstExcludedLba: 2,
          outOfRangeEvidence: { classifierVersion: "scsi-read-classifier-v2", scsiStatus: 2, hostStatus: 0, driverStatus: 8,
            senseResponseCode: 0x72, senseKey: 0x05, asc: 0x21, ascq: 0 },
        },
      }),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-tv-policy"),
    });
    await metadataReview.getByRole("button", { name: "Save shared Episode details" }).click();
    await expect(metadataReview.getByRole("alert")).toContainText("preview again before saving");
    await page.keyboard.press("Escape");
    await expect(editSharedEpisode).toBeFocused();
    await expect(page.getByRole("link", { name: "Review archive", exact: true }))
      .toHaveAttribute("href", `/discs/archives/${archived.originalDiscArchiveId}/review`, { timeout: 12_000 });
    await capture(page, info, "cataloging-complete");
    await previewEpisodeChange();
    await expect(metadataReview.getByRole("link", { name: "Disc Catalog 1" })).toHaveAttribute("href", `/catalog/discs/${id}`);
    await expect(metadataReview.getByRole("link", { name: "Saved archive 1" }))
      .toHaveAttribute("href", `/discs/archives/${archived.originalDiscArchiveId}/review`);
    await expect(metadataReview.getByText(/S01E01 - The Harbour Lantern\.mkv/)).toBeVisible();
    await expect(metadataReview.getByText(/Encoding can append a source qualifier/)).toBeVisible();
    await metadataReview.getByRole("button", { name: "Save shared Episode details" }).click();
    await expect(roster.getByText("The Harbour Lantern", { exact: true })).toBeVisible();
    expect(access.discCatalog.read(id)).toMatchObject({ draft: null, completed: { id: completedRevision } });

    await page.getByRole("button", { name: "Correct Disc Catalog" }).click();
    await page.getByRole("button", { name: "Open correction draft" }).click();
    await page.getByRole("button", { name: "Review correction" }).click();
    const correction = page.getByRole("dialog", { name: "Complete Cataloging correction" });
    await expect(correction.getByRole("link", { name: "Saved archive 1" }))
      .toHaveAttribute("href", `/discs/archives/${archived.originalDiscArchiveId}/review`);
    await expect(correction.getByText("Current playback paths", { exact: true })).toBeVisible();
    await expect(correction.getByText("Playback paths after completion", { exact: true })).toBeVisible();
    await expect(correction.getByText(/Inspected Title 2 ·/)).toHaveCount(2);
    await expect(correction.getByText("Synthetic Harbour/Season 01/Synthetic Harbour - S01E01 - The Harbour Lantern.mkv")).toBeVisible();
    await correction.getByRole("button", { name: "Cancel", exact: true }).click();

    const later = await inspectDisc(access, "later-harbour", info.project.name, [1440], 1, providerId);
    await page.goto(`${baseUrl}/catalog/discs/${later.id}`);
    await expect(inbox.getByText("Needs review", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(roster.getByText("Cataloged on another disc", { exact: true })).toBeVisible();
    await expect(roster.getByText("Missing from discs", { exact: true })).toBeVisible();
    await capture(page, info, "review-alternate-source");
    await inbox.getByRole("button", { name: "Set disposition for Title 1" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/I reviewed the other disc sources/).check();
    await dialog.getByRole("button", { name: "Set disposition" }).click();
    await page.getByRole("button", { name: "Complete Cataloging" }).click();
    await expect(roster.getByText("Cataloged on this disc", { exact: true })).toBeVisible();
    expect(access.discCatalog.read(later.id).completed?.dispositions[0]).toMatchObject({
      action: "map", reviewedOtherSources: [{ discRecordId: id }],
    });

    await page.goto(`${baseUrl}/discs/candidate?drive=${drive.id}`);
    await page.getByRole("button", { name: "Edit identification" }).click();
    const identification = page.getByRole("dialog", { name: "Disc Identification" });
    await identification.getByRole("button", { name: "Enter a title manually" }).click();
    await identification.getByLabel(/Season/).fill("2");
    await expect(identification.getByText(/requires reviewing prior title mappings/)).toBeVisible();
    await capture(page, info, "identification-season-correction");
    await identification.getByRole("button", { name: "Save and open Cataloging" }).click();
    await expect(page).toHaveURL(new RegExp(`/catalog/discs/${id}\\?`));
    await expect(page.getByText(/The identified Season changed/)).toBeVisible();
    await expect(page.getByText("Correction draft open. The completed revision is still current.")).toBeVisible();
    const prior = inbox.getByText("Prior dispositions to review", { exact: true }).locator("..")
      .filter({ hasText: "The Harbour Lantern" });
    await expect(prior.getByText(/The Harbour Lantern/)).toBeVisible();
    expect(access.discCatalog.read(id)).toMatchObject({
      identification: { identity: { seasonNumber: 2 } },
      draft: { previousRevisionId: completedRevision },
      completed: { id: completedRevision },
    });
    await capture(page, info, "identification-prior-mapping-review");
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(page.getByRole("button", { name: "Edit identification" })).toBeFocused();
    await page.getByRole("link", { name: "Review title mappings" }).click();
    await expect(page.getByText(/The identified Season changed/)).toBeVisible();
    await page.getByRole("link", { name: "Review archive", exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/discs/archives/${archived.originalDiscArchiveId}/review`);
    await expect(page.getByRole("heading", { name: "Archive Review" })).toBeVisible();
  } finally { access.close(); }
});

test("moves keyboard focus to the first loaded title and Episode", async ({ page }, info) => {
  test.setTimeout(90_000);
  const access = await openAccess();
  try {
    const { id, title } = await inspectDisc(access, "pavilion", info.project.name, Array(21).fill(1440), 1);
    const catalog = access.discCatalog.read(id);
    access.discCatalog.save({
      discRecordId: id, expected: catalog.expected, mutationKey: `seed-pavilion-roster-${info.project.name}`,
      kind: "tv_show", intent: "save_draft", subject: { create: { title } }, season: { seasonNumber: 1, create: true },
      rosterChanges: { manual: Array.from({ length: 41 }, (_, index) => ({
        clientRef: `pavilion-${index + 1}`, episodeNumber: index + 1, title: `Pavilion Episode ${index + 1}`,
      })) },
      edits: [{ action: "map", role: "episode", target: { clientRef: "pavilion-1" },
        source: { kind: "whole_title", layoutTitleId: catalog.layout!.titles[0]!.layoutTitleId } }],
    });
    await page.goto(`/catalog/discs/${id}`);
    const inbox = page.getByRole("region", { name: "Disc inbox" });
    const loadTitles = inbox.getByRole("button", { name: "Load more titles" });
    const lastTitle = inbox.getByRole("listitem").filter({
      has: page.getByRole("heading", { name: "Title 21", exact: true }),
    });
    const alert = page.getByRole("region", { name: "Save Cataloging" }).getByRole("alert");
    await expect(lastTitle).toHaveCount(0);
    await expect(loadTitles).toBeEnabled();
    await page.route((url) => url.pathname === `/api/disc-catalogs/${id}` && url.searchParams.get("collection") === "titles" &&
      url.searchParams.has("cursor"), (route) => route.abort(), { times: 1 });
    await loadTitles.press("Enter");
    await expect(alert).toBeVisible();
    await expect(loadTitles).toBeEnabled();
    await loadTitles.press("Enter");
    await expect(lastTitle).toBeFocused();
    await expect(alert).toHaveCount(0);
    await expect(loadTitles).toHaveCount(0);

    const roster = page.getByRole("region", { name: "Season Roster" });
    const loadEpisodes = roster.getByRole("button", { name: "Load more Episodes" });
    const nextEpisode = roster.getByRole("listitem").filter({ hasText: "Pavilion Episode 21" });
    await expect(nextEpisode).toHaveCount(0);
    await expect(loadEpisodes).toBeEnabled();
    await loadEpisodes.press("Enter");
    await expect(nextEpisode).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(nextEpisode.getByRole("button", { name: "Edit shared Episode details for Pavilion Episode 21" })).toBeFocused();
    await page.route((url) => url.pathname === `/api/disc-catalogs/${id}` && url.searchParams.get("collection") === "roster" &&
      url.searchParams.has("cursor"), (route) => route.fulfill({
        status: 409, json: { error: { code: "STALE_CURSOR", message: "The roster changed while paging." } },
      }), { times: 1 });
    await expect(loadEpisodes).toBeEnabled();
    await loadEpisodes.press("Enter");
    await expect(alert).toContainText("The roster changed while paging.");
    await expect(page.getByRole("button", { name: "Load current revision" })).toBeVisible();
    await expect(loadEpisodes).toBeDisabled();
  } finally { access.close(); }
});

test("saves successive manual Season passes on the same Disc Record and retries the exact save", async ({ page }, info) => {
  test.setTimeout(90_000);
  const access = await openAccess();
  try {
    const { id, drive, title } = await inspectDisc(access, "paper-island", info.project.name, [1440, 1500], null);
    await page.goto(`/catalog/discs/${id}?drive=${drive.id}`);
    await expect(page.getByText("Select a Season to see its Episodes.")).toBeVisible();
    await page.getByLabel("Season number", { exact: true }).fill("1");
    await page.getByRole("button", { name: "Open Season" }).click();
    await expect(page).toHaveURL(/seasonNumber=1$/);
    await expect(page.getByText("No Episodes in this Season yet.")).toBeVisible();
    await page.getByRole("button", { name: "Add Episode" }).click();
    await page.getByLabel("Episode number").fill("1");
    await page.getByLabel("Episode name").fill("Hilltop");
    await page.getByRole("button", { name: "Save Episode details" }).click();
    await page.getByRole("button", { name: "Set disposition for Title 1" }).click();
    await page.getByLabel("Title disposition").selectOption({ label: "S01E01 · Hilltop" });
    await page.getByRole("dialog").getByRole("button", { name: "Set disposition", exact: true }).click();
    await page.getByRole("button", { name: "Edit Episode details for Hilltop" }).click();
    await page.getByLabel("Episode name").fill("The Hilltop");
    await page.getByRole("button", { name: "Save Episode details" }).click();
    await expect(page.getByRole("region", { name: "Disc inbox" }).getByText("S01E01 · The Hilltop")).toBeVisible();
    await page.getByRole("button", { name: "Add Episode" }).click();
    await page.getByLabel("Episode number").fill("1");
    await page.getByLabel("Episode name").fill("Duplicate Episode");
    await page.getByRole("button", { name: "Save Episode details" }).click();
    const saveRegion = page.getByRole("region", { name: "Save Cataloging" });
    await saveRegion.getByRole("button", { name: "Save draft" }).click();
    await expect(saveRegion.getByRole("alert")).toContainText("already has a episode numbered 1");
    await page.getByRole("button", { name: "Edit Episode details for Duplicate Episode" }).click();
    await page.getByRole("button", { name: "Discard pending Episode" }).click();
    await expect(page.getByRole("heading", { name: "Season Roster" })).toBeFocused();
    await page.getByRole("button", { name: "Add Episode" }).click();
    await page.getByLabel("Episode number").fill("2");
    const placeholder = page.getByLabel("Accept a numbered placeholder if the name is blank");
    await placeholder.check();
    await page.getByRole("button", { name: "Save Episode details" }).click();
    await page.getByRole("button", { name: "Edit Episode details for Episode 2" }).click();
    await expect(placeholder).toBeChecked();
    await expect(page.getByLabel("Episode name")).toHaveValue("");
    await page.getByLabel("Episode number").fill("3");
    await page.getByRole("button", { name: "Save Episode details" }).click();
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    let originalBody: string | null = null;
    await page.route(`**/api/disc-catalogs/${id}/tv`, async (route) => {
      originalBody = route.request().postData();
      await route.abort();
    }, { times: 1 });
    await page.getByLabel("Season number", { exact: true }).fill("2");
    await page.getByRole("button", { name: "Save & map another Season" }).click();
    await expect(page.getByRole("region", { name: "Save Cataloging" }).getByRole("alert")).toContainText("unconfirmed");
    const retry = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith(`/api/disc-catalogs/${id}/tv`));
    await page.getByRole("button", { name: "Retry save" }).click();
    expect((await retry).postData()).toBe(originalBody);
    await expect(page).toHaveURL(/seasonNumber=2$/);
    const firstMapping = access.discCatalog.read(id).draft?.dispositions.find((item) => item.action === "map");
    expect(access.discCatalog.readRoster(firstMapping!.seasonId!).episodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Episode 3", episodeNumber: 3, missingName: true }),
    ]));
    await expect(page.getByText("S01E01 · The Hilltop")).toBeVisible();
    await expect(page.getByRole("button", { name: "Complete Cataloging" })).toBeDisabled();
    await page.getByRole("button", { name: "Add Episode" }).click();
    await page.getByLabel("Episode number").fill("1");
    await page.getByLabel("Episode name").fill("Low Tide");
    await page.getByRole("button", { name: "Save Episode details" }).click();
    await page.getByRole("button", { name: "Set disposition for Title 2" }).click();
    await page.getByLabel("Title disposition").selectOption({ label: "S02E01 · Low Tide" });
    await page.getByRole("dialog").getByRole("button", { name: "Set disposition" }).click();
    await page.getByRole("button", { name: "Complete Cataloging" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Cataloging complete." })).toBeVisible();
    const completed = access.discCatalog.read(id).completed;
    expect(new Set(completed?.dispositions.flatMap((item) => item.action === "map" ? [item.seasonId] : [] )).size).toBe(2);
    await page.getByRole("button", { name: "Correct Disc Catalog" }).click();
    await page.getByRole("button", { name: "Open correction draft" }).click();
    await expect(page.getByText("Correction draft open. The completed revision is still current.")).toBeVisible();
    const reviewCorrection = page.getByRole("button", { name: "Review correction" });
    await expect(reviewCorrection).toBeEnabled();
    await reviewCorrection.press("Enter");
    const preview = page.getByRole("dialog", { name: "Complete Cataloging correction" });
    await expect(preview.getByText(/S02E01 - Low Tide\.mkv/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(reviewCorrection).toBeFocused();
    await reviewCorrection.press("Enter");
    await preview.getByRole("button", { name: "Acknowledge & complete" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Cataloging complete." })).toBeVisible();
    expect(access.discCatalog.read(id).completed?.id).not.toBe(completed?.id);
  } finally { access.close(); }
});
