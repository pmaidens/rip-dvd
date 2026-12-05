import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { DiscIntakeOverview, OriginalArchiveSummary } from "@rip-dvd/application";
import type { ArchiveRecoveryAttemptId, ArchiveRecoveryId, DiscInspectionId } from "@rip-dvd/data-access";

const browserData = resolve("test-results/catalog-review-browser-data");
const reviewDirectory = process.env.RIP_DVD_RECOVERY_REVIEW_DIR;
test.use({ video: reviewDirectory ? "on" : "retain-on-failure" });

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), animations: "disabled" });
}

async function fetchInstalledRoute(route: Route) {
  const url = new URL(route.request().url());
  const host = url.host;
  url.hostname = "127.0.0.1";
  return route.fetch({ url: url.href, headers: { ...await route.request().allHeaders(), host } });
}

test("keeps a pending source request scoped to its Recovery across carousel navigation", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const access = createDataAccess({ databasePath: resolve(browserData, "rip-dvd.sqlite") });
  const recoveryId = "browser-damage-recovery-desktop-recovery" as ArchiveRecoveryId;
  const recovery = access.catalog.findArchiveRecoveryById(recoveryId)!;
  const archive = access.catalog.listOriginalDiscArchives({ ids: [recovery.originalDiscArchiveId] })[0]!;
  const disc = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] })[0]!;
  access.close();

  const reconcileUrl = `**/api/archive-recoveries/${recoveryId}/reconciliation`;
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  await page.addInitScript(() => {
    class SyntheticIntakeSource extends EventTarget {
      constructor() {
        super();
        Object.assign(window, { syntheticIntakeSource: this });
      }
      close() { /* The fixture publishes observations explicitly. */ }
    }
    Object.defineProperty(window, "EventSource", { value: SyntheticIntakeSource });
  });
  const observe = (overview: DiscIntakeOverview) => page.evaluate((snapshot) => {
    const { syntheticIntakeSource } = window as unknown as { syntheticIntakeSource: EventTarget };
    syntheticIntakeSource.dispatchEvent(new MessageEvent("disc-intake", { data: JSON.stringify(snapshot) }));
  }, overview);
  await page.route(reconcileUrl, async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: {
        reconciliation: null,
        requirement: null,
        action: { available: true, expectedInputs: { archiveRecoveryId: recoveryId }, blockingReasons: [] },
      } });
    }
    requests.push(route.request().postData()!);
    if (requests.length === 1) await release.promise;
    return route.fulfill({ status: 201, json: { reconciliation: {
      id: "synthetic-reconciliation-navigation", archiveRecoveryId: recoveryId,
      attemptOrdinal: 1, status: "queued", phase: "queued", updatedAt: "2026-01-01T00:00:00.000Z",
    } } });
  });

  try {
    await page.goto(`/discs/archives/${archive.id}?drive=${disc.opticalDriveId}`);
    const submitted = page.waitForRequest((request) =>
      request.method() === "POST" && request.url().endsWith(`/${recoveryId}/reconciliation`));
    await page.getByRole("button", { name: "Reconcile checkpoint" }).click();
    await submitted;
    const overviewResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/disc-intake");
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    const overview: DiscIntakeOverview = await (await overviewResponse).json();
    const stop = page.getByRole("button", { name: "Stop and keep archive" });
    await expect(stop).toHaveAccessibleDescription("A source request is awaiting confirmation.");
    await expect(stop).toBeDisabled();
    const lateResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/${recoveryId}/reconciliation`));
    release.resolve();
    const accepted = await lateResponse;
    expect(accepted.status()).toBe(201);
    await accepted.finished();
    await expect(stop).toHaveAccessibleDescription("A source request is awaiting confirmation.");

    const original = overview.drives.find(({ id }) => id === disc.opticalDriveId);
    const other = overview.drives.find(({ insertion }) => insertion.state === "inserted" &&
      insertion.archiveRecovery?.controls?.target.id === "browser-damage-recovery-tablet-recovery");
    if (original?.insertion.state !== "inserted" || other?.insertion.state !== "inserted") {
      throw new Error("Expected two inserted Recovery discs");
    }
    const originalInsertion = original.insertion;
    const otherInsertion = other.insertion;
    await page.locator(`[data-drive-id="${other.id}"]`).click();
    await stop.click();
    const review = page.getByRole("dialog", { name: "Stop and keep archive" });
    await expect(review.getByRole("button", { name: "Confirm Stop" })).toBeEnabled();
    await observe({ ...overview, drives: overview.drives.map((drive) => {
      if (drive.id === other.id) return { ...drive, insertion: originalInsertion };
      if (drive.id === original.id) return { ...drive, insertion: otherInsertion };
      return drive;
    }) });
    await expect(review.getByText("The selected drive changed.", { exact: false })).toBeVisible();
    await expect(review.getByRole("button", { name: "Confirm Stop" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await observe(overview);
    await page.locator(`[data-drive-id="${original.id}"]`).click();

    await page.getByRole("link", { name: "Open archive to recover source request" }).click();
    await page.getByRole("button", { name: "Replay original request" }).click();
    await expect(page.getByText("Checkpoint reconciliation accepted.", { exact: false })).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBe(requests[0]);
    await page.getByRole("link", { name: "Back to Disc intake" }).click();
    await expect(stop).toBeEnabled();
  } finally {
    release.resolve();
  }
});

for (const variant of ["desktop", "tablet", "mobile"] as const) {
  test(`reviews, settles and replays Recovery actions on ${variant}`, async ({ page }, info) => {
    test.skip(info.project.name !== (variant === "mobile" ? "narrow-mobile" : "desktop"));
    if (variant === "tablet") await page.setViewportSize({ width: 820, height: 900 });
    test.setTimeout(45_000);
    const { createDataAccess } = await import("@rip-dvd/data-access");
    const access = createDataAccess({ databasePath: resolve(browserData, "rip-dvd.sqlite") });
    const recoveryId = `browser-damage-recovery-${variant}-recovery` as ArchiveRecoveryId;
    try {
      const recovery = access.catalog.findArchiveRecoveryById(recoveryId)!;
      const archive = access.catalog.listOriginalDiscArchives({ ids: [recovery.originalDiscArchiveId] })[0]!;
      const disc = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] })[0]!;
      const detailHref = `/discs/archives/${archive.id}`;
      const carouselHref = `/discs/candidate?drive=${disc.opticalDriveId}`;
      const stopHref = `**/api/archive-recoveries/${recovery.id}/stop`;
      const requests: string[] = [];
      const firstResponseReady = Promise.withResolvers<void>();
      const releaseFirstResponse = Promise.withResolvers<void>();
      await page.route(stopHref, async (route) => {
        requests.push(route.request().postData()!);
        const response = await fetchInstalledRoute(route);
        expect(response.status()).toBe(202);
        if (requests.length === 1) {
          firstResponseReady.resolve();
          if (variant !== "desktop") return route.abort("connectionreset");
          await releaseFirstResponse.promise;
        }
        await route.fulfill({ response });
      });

      const stop = page.getByRole("button", { name: "Stop and keep archive" });
      const dialog = page.getByRole("dialog", { name: "Stop and keep archive" });
      await page.goto(detailHref);
      await stop.click();
      await expect(dialog.getByRole("button", { name: "Keep Recovery as is" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(stop).toBeFocused();

      const overviewResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/disc-intake");
      await page.goto(carouselHref);
      const overview: DiscIntakeOverview = await (await overviewResponse).json();
      await stop.click();
      await expect(dialog.getByRole("button", { name: "Keep Recovery as is" })).toBeFocused();
      await expect(dialog).toContainText(disc.volumeLabel!);
      await expect(dialog).toContainText("Recovery attempt 1");
      await expect(dialog).toContainText("unresolved source");
      await capture(page, `recovery-stop-${variant}`);
      await page.keyboard.press("Escape");
      await expect(stop).toBeFocused();
      await stop.click();

      access.discInspections.clearCurrent({ opticalDriveId: disc.opticalDriveId });
      await expect(dialog.getByText("The selected drive changed.", { exact: false })).toBeVisible();
      await dialog.getByRole("button", { name: "Confirm Stop" }).click();
      const details = page.getByRole("heading", { name: "Original Disc Archive", exact: true });
      if (variant === "desktop") {
        await firstResponseReady.promise;
        await page.getByRole("link", { name: "View original archive" }).click();
        await expect(details).toBeFocused();
        const delivered = page.waitForResponse((response) => response.url().endsWith(`/${recoveryId}/stop`));
        releaseFirstResponse.resolve();
        const response = await delivered;
        expect(response.status()).toBe(202);
        await response.finished();
      }
      await expect(page.getByText("Outcome not yet confirmed.", { exact: false })).toBeVisible();
      if (variant !== "desktop") {
        await expect(page.getByRole("link", { name: "View original archive" })).toHaveAttribute("href", new RegExp(archive.id));
      }
      await page.reload();
      await expect(page.getByText("Outcome not yet confirmed.", { exact: false })).toBeVisible();
      const replayed = page.waitForResponse((response) => response.url().endsWith(`/${recoveryId}/stop`));
      await page.getByRole("button", { name: "Retry original request" }).click();
      expect((await replayed).status()).toBe(202);
      await expect(page.getByText("Waiting for admitted work to settle.", { exact: false })).toBeVisible();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      expect(JSON.parse(requests[0]!)).toMatchObject({ attemptId: recovery.attemptId });
      await expect(page.getByText("The saved archive was kept.", { exact: false })).toHaveCount(0);

      const stopping = access.catalog.findArchiveRecoveryById(recovery.id)!;
      access.archiveRecoveryWork.completeStop({
        archiveRecoveryId: stopping.id, attemptId: stopping.attemptId, stopOperationId: stopping.stopOperationId!,
      });
      await expect(page.getByText("Recovery stopped. The saved archive was kept.")).toBeVisible();
      if (variant !== "desktop") {
        await page.getByRole("link", { name: "View original archive" }).click();
        await expect(details).toBeFocused();
      }
      await expect(page.getByText("Recovery stopped. The saved archive was kept.")).toBeVisible();

      // The installed page uses a synthetic Resume response so this interaction
      // runs on hosts that cannot provide the production Linux storage contract.
      // The CLI and HTTP suites exercise the actual admission and drive evidence.
      const summary = (url: URL) => url.pathname === "/api/operations" &&
        url.searchParams.get("id") === archive.id && url.searchParams.get("view") === "summary";
      const speedMode = variant === "tablet" ? "low" : "normal";
      const responseMode = speedMode === "low" ? "ignored" : "accepted";
      let speedOutcome: "waiting" | "observed" | undefined;
      const resumedAttempt = "synthetic-browser-review-resume-attempt" as ArchiveRecoveryAttemptId;
      const resumedOperation = "synthetic-browser-review-resume-operation";
      function resumable(routeState: NonNullable<OriginalArchiveSummary["recovery"]>["controls"],
        checkpoint: NonNullable<OriginalArchiveSummary["checkpoint"]>) {
        return {
          ...routeState,
          resume: {
            ...routeState.resume, eligible: true, available: true, applicable: true, reason: null, blockingReasons: [],
            expectedInputs: {
              archiveRecoveryId: recovery.id, attemptId: recovery.attemptId,
              checkpointRevision: checkpoint.revision, checkpointDigest: checkpoint.manifestDigest, speedModes: ["normal", "low"] as const,
            },
          },
        };
      }
      const detailResponse = await page.request.get(`http://127.0.0.1:3100/api/operations?${new URLSearchParams({
        id: archive.id, kind: "original-disc-archives", view: "summary",
      })}`);
      const settled: OriginalArchiveSummary = (await detailResponse.json()).item;
      const resumeControls = resumable(settled.recovery!.controls, settled.checkpoint!);
      await page.route("**/api/disc-intake", (route) => route.fulfill({ json: {
        ...overview,
        drives: overview.drives.map((drive) =>
          drive.id === disc.opticalDriveId && drive.insertion.state === "inserted" && drive.insertion.archiveRecovery
            ? { ...drive, insertion: { ...drive.insertion, archiveRecovery: { ...drive.insertion.archiveRecovery, controls: resumeControls } } }
            : drive),
      } }));
      // Hold the event connection open so the synthetic refresh remains current.
      await page.route("**/api/disc-intake/events", () => {});
      await page.goto(carouselHref);
      await page.getByRole("button", { name: "Resume Recovery" }).click();
      const resume = page.getByRole("dialog", { name: "Resume Recovery" });
      await expect(resume.getByRole("button", { name: "Cancel" })).toBeFocused();
      await resume.getByRole("radio", { name: "Normal speed" }).check();
      await page.keyboard.press("ArrowRight");
      await expect(resume.getByRole("radio", { name: "Low speed" })).toBeChecked();
      await expect(page).toHaveURL(carouselHref);

      await page.route(summary, async (route) => {
        const response = await fetchInstalledRoute(route);
        const body: { item: OriginalArchiveSummary } = await response.json();
        const state = body.item.recovery!;
        const controls = state.controls = resumable(state.controls, body.item.checkpoint!);
        const resumed = speedOutcome !== undefined;
        const status = speedOutcome === "observed" ? "running" : "waiting_for_disc";
        controls.resume = { ...controls.resume, eligible: !resumed, available: !resumed, applicable: !resumed, reason: null };
        if (resumed) {
          Object.assign(controls, { status, attemptId: resumedAttempt, attemptOrdinal: 2, resumeOperationId: resumedOperation, speedMode });
          Object.assign(state, { status, recoveryStatus: status, attemptOrdinal: 2 });
        }
        if (speedOutcome === "observed") {
          controls.speedRequestResult = {
            attemptId: resumedAttempt, archiveRecoveryId: recoveryId, discInspectionId: "synthetic-resume-browser-insertion" as DiscInspectionId,
            mode: speedMode, outcome: responseMode, attemptedSpeeds: [speedMode === "low" ? 4 : 0],
            selectedSpeed: speedMode === "low" ? 4 : 0, observedSpeed: 8,
          };
        }
        await route.fulfill({ response, json: body });
      });
      await page.route(`**/api/archive-recoveries/${recovery.id}/resume`, async (route) => {
        expect(route.request().postDataJSON()).toMatchObject({
          attemptId: recovery.attemptId, checkpointRevision: 1, checkpointDigest: expect.stringMatching(/^[0-9a-f]{64}$/), speedMode,
        });
        speedOutcome = "waiting";
        await route.fulfill({ status: 202, json: {
          operation: { id: recoveryId, operationId: resumedOperation, status: "waiting_for_disc" },
          archiveRecovery: { originalDiscArchiveId: archive.id, attemptId: resumedAttempt, attemptOrdinal: 2 },
        } });
      });
      await page.goto(detailHref);
      await page.getByRole("button", { name: "Resume Recovery" }).click();
      await expect(resume.getByRole("button", { name: "Cancel" })).toBeFocused();
      await expect(resume.getByRole("button", { name: "Resume Recovery" })).toBeDisabled();
      await expect(resume.getByRole("radio", { name: "Normal speed" })).not.toBeChecked();
      await expect(resume.getByRole("radio", { name: "Low speed" })).not.toBeChecked();
      await resume.getByRole("radio", { name: speedMode === "low" ? "Low speed" : "Normal speed" }).check();
      await capture(page, `recovery-resume-${variant}`);
      await resume.getByRole("button", { name: "Resume Recovery" }).click();
      await expect(page.getByText("Recovery is waiting for the matching disc. Reinsert it to continue.")).toBeVisible();
      speedOutcome = "observed";
      await expect(page.getByText(`Drive response: ${responseMode}`, { exact: false })).toBeVisible();
      await capture(page, `recovery-drive-response-${variant}`);
    } finally {
      access.close();
    }
  });
}
