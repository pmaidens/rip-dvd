import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";

import { inspectDvd } from "./disc-inspection-fixture";

test("finds the separate workflows and rejects old requests after refreshing a browser tab", async ({ page }, info) => {
  const { createLegacySidecarDataAccess } = await import("@rip-dvd/data-access/legacy-sidecars");
  const { createRawDvdContentIdHasher } = await import("@rip-dvd/data-access/dvd-content-id");
  const root = resolve("test-results/catalog-review-browser-data");
  const databasePath = resolve(root, "rip-dvd.sqlite");
  const access = createLegacySidecarDataAccess({ databasePath });
  const suffix = `synthetic-cutover-${info.project.name}`;
  const label = `Synthetic Cutover Feature ${info.project.name}`;
  try {
    const devicePath = `/dev/${suffix}`;
    const drive = access.catalog.upsertOpticalDrive({ devicePath, isPresent: true, isEnabled: true });
    const { disc, inspection } = await inspectDvd(access, drive.id, suffix, 2600);
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archivePath = resolve(root, "originals", `${suffix}.iso`);
    const image = Buffer.alloc(4096);
    image.write(suffix);
    writeFileSync(archivePath, image);
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id, discKind: "dvd", archiveFormat: "iso",
      archivePath, fingerprint: disc.fingerprint, sizeBytes: image.length,
    });
    // Pair the metadata fingerprint with the saved image's content identity so
    // subsequent Archiving tests do not inherit an unresolved legacy archive.
    const content = createRawDvdContentIdHasher(image.length);
    content.update(image);
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.prepare("INSERT INTO original_disc_archive_content_ids (original_disc_archive_id, content_id) VALUES (?, ?)")
        .run(archive.id, content.digest());
    } finally {
      fixture.close();
    }
    access.discInspections.clearCurrent({ opticalDriveId: drive.id });
    access.catalog.upsertOpticalDrive({ devicePath, isPresent: false, isEnabled: false });
    const record = inspection.discRecordId!;
    const movie = access.catalog.createMediaItem({ kind: "movie", title: label });
    access.discIdentification.save({ discRecordId: record, mutationKey: `${suffix}-identification`,
      expectedDecisionRevision: 0, identity: { kind: "movie", title: label, seasonNumber: null } });
    const catalog = access.discCatalog.read(record);
    access.discCatalog.save({ discRecordId: record, mutationKey: `${suffix}-draft`, expected: catalog.expected,
      kind: "movie", intent: "save_draft", subject: { mediaItemId: movie.id }, edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: catalog.layout!.titles[0]!.layoutTitleId },
          target: { identifiedMovie: true } },
      ] });

    await page.goto("/");
    const overview = page.getByRole("region", { name: "What needs action" });
    await expect(overview.getByRole("link", { name: label, exact: true })).toHaveAttribute("href", `/catalog/discs/${record}`);
    const nav = page.getByRole("navigation", { name: "Primary navigation" });
    await nav.getByRole("link", { name: "Disc Catalogs", exact: true }).click();
    await page.waitForURL("/catalog");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Disc Catalogs" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Review catalog" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: label, exact: true })).toHaveAttribute("href", `/catalog/discs/${record}`);
    await page.screenshot({ path: info.outputPath("disc-catalogs.png"), animations: "disabled" });

    await nav.getByRole("link", { name: "Archive Reviews", exact: true }).click();
    await page.waitForURL("/discs/archives");
    await expect(page.getByRole("heading", { name: "Archive Reviews" })).toBeVisible();
    await page.getByRole("textbox", { name: "Find archives" }).fill(suffix);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.waitForURL((url) => url.searchParams.get("query") === suffix);
    const reviewLink = page.locator(`a[href="/discs/archives/${archive.id}/review"]`);
    await expect(reviewLink).toBeVisible();
    await page.screenshot({ path: info.outputPath("archive-reviews.png"), animations: "disabled" });
    await reviewLink.click();
    await expect(page.getByRole("heading", { name: "Archive Review", exact: true })).toBeVisible();

    const observed = await page.evaluate(async ({ archiveId }) => {
      const current = `/api/archive-reviews/${archiveId}`;
      const legacy = `/api/catalog-reviews/${archiveId}`;
      const before = await (await fetch(current)).json();
      const offsets = ["selectionOffset", "correctionOffset", "correctionJobOffset", "correctionOutputOffset", "replacementOffset", "replacementProfileOffset"];
      const reads = [
        legacy, ...offsets.map((field) => `${legacy}?${field}=1`),
        `${legacy}/damage`, `${legacy}/suggestion?tmdbId=42&mediaType=movie`,
      ];
      const damageWrites = [
        "title-damage-acceptance-preview", "title-damage-acceptance",
        "title-damage-acceptance-withdrawal-preview", "title-damage-acceptance-withdrawal",
      ].map((suffix) => fetch(`${legacy}/${suffix}`, { method: "POST" }));
      const actions = [
        "create_mapping_proposal", "create_episodic_mapping_proposal",
        "create_disc_selection", "update_disc_selection", "repair_disc_selection",
        "correct_disc_selection", "delete_disc_selection",
        "create_media_item", "update_media_item", "delete_media_item",
        "complete_review", "archive_only", "reopen",
        "preview_rearchive_mapping_proposal", "save_rearchive_mapping_proposal", "accept_rearchive",
      ];
      const writes = actions.flatMap((action) => [false, true].map((preview) => fetch(legacy, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, preview, mutationKey: `synthetic-retired-${action}-${preview}` }),
      })));
      const oldMediaWrite = fetch(legacy, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create_media_item", mutationKey: "synthetic-retired-valid-media",
          mediaItem: { kind: "movie", title: "Synthetic Retired Write" } }),
      });
      const responses = await Promise.all([...reads.map((path) => fetch(path)), ...damageWrites, ...writes, oldMediaWrite]);
      const after = await (await fetch(current)).json();
      return { before, after, responses: await Promise.all(responses.map(async (response) => ({
        status: response.status, code: (await response.json()).error?.code,
      }))) };
    }, { archiveId: archive.id });
    expect(observed.before).toMatchObject({ archive: { id: archive.id } });
    expect(observed.after).toEqual(observed.before);
    expect(observed.responses).toHaveLength(46);
    expect(access.catalog.listMediaItems().some((item) => item.title === "Synthetic Retired Write")).toBe(false);
    for (const response of observed.responses) {
      expect(response).toEqual({ status: 410, code: "LEGACY_CATALOG_REVIEW_RETIRED" });
    }

    const submit = page.getByRole("button", { name: "Request fresh archive" });
    const submission = "**/api/rearchive-requests";
    let initialKey = "";
    await page.route(submission, async (route) => {
      initialKey = route.request().postDataJSON().mutationKey;
      const endpoint = new URL(route.request().url());
      const host = endpoint.host;
      endpoint.hostname = "127.0.0.1";
      const response = await route.fetch({ url: endpoint.href, headers: { ...route.request().headers(), host } });
      expect(response.status()).toBe(201);
      await route.abort();
    }, { times: 1 });
    await submit.click();
    await expect(page.getByText("Re-archive Request creation failed. Try again.")).toBeVisible();
    const [request] = access.archiveRequests.listForRearchiveSources([archive.id]);
    expect(request?.status).toBe("pending");
    access.archiveRequests.cancelWithReplay({ mutationKey: `${suffix}-cancel`, id: request!.id });

    await nav.getByRole("link", { name: "Archive Reviews", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Archive Reviews" })).toBeVisible();
    await reviewLink.click();
    const replay = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/rearchive-requests"));
    await submit.click();
    expect((await replay).postDataJSON().mutationKey).toBe(initialKey);
    const requestLink = page.getByRole("link", { name: "View Re-archive Request" });
    await expect(requestLink).toHaveAttribute("href", `/discs/requests/${request!.id}`);
    expect(access.archiveRequests.listForRearchiveSources([archive.id])).toHaveLength(1);
    await requestLink.click();
    await expect(page.getByRole("heading", { name: "Archive Request", exact: true })).toBeVisible();
  } finally {
    access.close();
  }
});
