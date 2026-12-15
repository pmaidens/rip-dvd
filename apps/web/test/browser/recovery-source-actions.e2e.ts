import type { OriginalArchiveSummary } from "@rip-dvd/application";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const reviewDirectory = process.env.RIP_DVD_RECOVERY_SOURCE_REVIEW_DIR;
test.use({ video: reviewDirectory ? "on" : "retain-on-failure" });

async function capture(page: Page, name: string) {
  if (!reviewDirectory) return;
  mkdirSync(reviewDirectory, { recursive: true });
  await page.screenshot({ path: resolve(reviewDirectory, `${name}.png`), animations: "disabled" });
}

async function savedArchive(page: Page, project: string) {
  const variant = project === "desktop" ? "desktop" : "mobile";
  const recoveryId = `browser-damage-${variant}-recovery`;
  const response = await page.request.get(`http://127.0.0.1:3100/api/operations?kind=archive-recoveries&id=${recoveryId}`);
  expect(response.ok()).toBeTruthy();
  const { item: recovery } = await response.json();
  return {
    recoveryId,
    archiveId: recovery.originalDiscArchiveId as string,
    pageUrl: `/discs/archives/${recovery.originalDiscArchiveId}`,
    apiUrl: `**/api/archive-recoveries/${recoveryId}`,
  };
}

test("reads Recovery source availability on the installed saved archive route", async ({ page }, info) => {
  const archive = await savedArchive(page, info.project.name);
  const time = new Date("2026-01-01T00:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(time.getTime() + 1000);
  const operations = ["verification", "confirmation", "reconciliation"];
  const initialReads = operations.map((operation) => page.waitForResponse(`${archive.apiUrl}/${operation}`));
  await page.goto(archive.pageUrl);
  const responses = await Promise.all(initialReads);
  for (const response of responses) expect(response.ok()).toBeTruthy();
  const [response] = responses;
  const { action } = await response.json();
  const verification = page.getByRole("region", { name: "DVD Disc Verification" });
  const run = verification.getByRole("button", { name: "Run DVD Disc Verification" });
  if (action.available) await expect(run).toBeEnabled();
  else {
    await expect(run).toBeDisabled();
    for (const reason of action.blockingReasons) await expect(verification).toContainText(reason.message);
  }
  await expect(page.getByRole("region", { name: "Checkpoint reconciliation" })).toBeVisible();
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  const reads = operations.map((operation) => page.waitForResponse(`${archive.apiUrl}/${operation}`));
  await refresh.focus();
  await page.keyboard.press("Enter");
  for (const result of await Promise.all(reads)) expect(result.ok()).toBeTruthy();
  await expect(refresh).toBeFocused();
});

test("verifies the reviewed insertion and requires fresh acknowledgement when confirmation evidence changes", async ({ page }, info) => {
  const { recoveryId, archiveId, pageUrl, apiUrl } = await savedArchive(page, info.project.name);
  const digest = "a".repeat(64);
  const firstInspection = "synthetic-recovery-insertion-1";
  const verificationInputs = { archiveRecoveryId: recoveryId, discInspectionId: firstInspection, checkpointRevision: 1, checkpointDigest: digest };
  let status: "queued" | "running" | "completed" | null = null;
  let revision = 1;
  let observedRevision = 1;
  let currentness: "current" | "stale" | "unavailable" = "current";
  let recorded = false;
  const evidence = () => ({
    ...verificationInputs,
    id: `synthetic-verification-${revision}`,
    attemptOrdinal: revision,
    status,
    current: currentness === "current",
    currentness,
    outcome: status === "completed" ? revision === 1 ? "mismatch" : "inconclusive" : null,
    checkpointRevision: revision,
    discInspectionId: `synthetic-recovery-insertion-${revision}`,
    reasons: status === "completed" ? ["DISC_SAMPLE_MISMATCH"] : [],
    findings: status === "completed" ? [{ bandIndex: 0, startLba: 12, sectorCount: 1, outcome: "mismatch" }] : [],
  });
  const preview = () => ({
    ...verificationInputs,
    originalDiscArchiveId: archiveId,
    archiveRecoveryAttemptId: `synthetic-recovery-attempt-${revision}`,
    discInspectionId: evidence().discInspectionId,
    detectedDiscId: `synthetic-detected-disc-${revision}`,
    mediaGeneration: `synthetic-insertion-${revision}`,
    verificationId: evidence().id,
    verificationWorkerExecutionId: "synthetic-verification-worker",
    verificationOutcome: evidence().outcome,
    verificationResultDigest: "b".repeat(64),
    checkpointRevision: revision,
    acknowledgeMixedSource: true,
  });
  await page.route(`${apiUrl}/verification`, async (route) => {
    if (route.request().method() === "POST") {
      const { mutationKey, ...inputs } = route.request().postDataJSON();
      expect(mutationKey).toEqual(expect.any(String));
      expect(inputs).toEqual(verificationInputs);
      status = "queued";
      await route.fulfill({ status: 201, json: { verification: evidence() } });
      return;
    }
    await route.fulfill({ json: {
      verification: status ? evidence() : null,
      action: { available: status === null, blockingReasons: [], expectedInputs: verificationInputs },
    } });
  });
  await page.route(`${apiUrl}/confirmation`, async (route) => {
    const confirmation = { ...preview(), id: "synthetic-confirmation", current: true };
    if (route.request().method() === "POST") {
      const { mutationKey, ...inputs } = route.request().postDataJSON();
      expect(mutationKey).toEqual(expect.any(String));
      expect(inputs).toEqual(preview());
      recorded = true;
      await route.fulfill({ status: 201, json: { confirmation } });
      return;
    }
    const reviewedInsertion = {
      discInspectionId: preview().discInspectionId,
      detectedDiscId: preview().detectedDiscId,
      mediaGeneration: preview().mediaGeneration,
    };
    const preferredInsertion = {
      discInspectionId: "synthetic-preferred-inspection",
      detectedDiscId: "synthetic-preferred-disc",
      mediaGeneration: "synthetic-preferred-insertion",
    };
    const available = status === "completed" && currentness === "current" && !recorded;
    await route.fulfill({ json: {
      archiveRecovery: { attemptOrdinal: revision, attemptId: preview().archiveRecoveryAttemptId },
      checkpoint: currentness === "unavailable" ? null : { revision: observedRevision, digest },
      insertion: currentness === "current" ? reviewedInsertion : preferredInsertion,
      insertionCandidates: [reviewedInsertion, preferredInsertion],
      verification: {
        ...evidence(), verificationResultDigest: preview().verificationResultDigest,
        workerExecutionId: preview().verificationWorkerExecutionId,
      },
      confirmation: recorded ? confirmation : null,
      provenance: { imageUsesConfirmedSource: recorded, confirmations: recorded ? [{ confirmation, recoveredSectorCount: 2 }] : [] },
      action: { available, blockingReasons: [], expectedInputs: available ? preview() : null },
    } });
  });

  const returnContext = "?drive=synthetic-drive&focus=synthetic-previous-row&previousCursor=synthetic-page";
  await page.goto(pageUrl + returnContext);
  const verification = page.getByRole("region", { name: "DVD Disc Verification" });
  await expect(verification.getByRole("link", { name: `Intended Disc Inspection ${firstInspection}` })).toHaveAttribute("href", `/discs/inspections/${firstInspection}${returnContext}`);
  await verification.getByRole("button", { name: "Run DVD Disc Verification" }).click();
  await expect(verification).toContainText("queued · Current insertion and checkpoint");
  status = "running";
  await expect(verification).toContainText("running · Current insertion and checkpoint");
  status = "completed";
  const confirmation = page.getByRole("region", { name: "Operator Disc Confirmation" });
  const open = confirmation.getByRole("button", { name: "Record Operator Disc Confirmation" });
  await expect(verification).toContainText("completed · mismatch");
  await verification.getByText("Verification evidence", { exact: true }).click();
  await expect(verification).toContainText("LBA 12");
  await expect(open).toBeEnabled();
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record Operator Disc Confirmation" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(dialog).toContainText("Recovery attempt 1 · Checkpoint revision 1");
  await expect(dialog).toContainText("DVD Disc Verification recorded a mismatch.");
  await capture(page, `confirmation-review-${info.project.name}`);
  const acknowledge = dialog.getByRole("checkbox", { name: /mixing source bytes/ });
  const submit = dialog.getByRole("button", { name: "Record confirmation" });
  await expect(submit).toBeDisabled();
  await acknowledge.check();
  await expect(submit).toBeEnabled();

  currentness = "stale";
  observedRevision = 2;
  await expect(dialog).toContainText("The archive checkpoint changed.", { timeout: 8_000 });
  await expect(submit).toBeDisabled();
  await expect(acknowledge).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(verification).toContainText("Stale verification");

  currentness = "unavailable";
  await expect(verification).toContainText("Could not validate the current checkpoint");
  await expect(verification).not.toContainText("Stale verification");
  currentness = "current";
  revision = 2;
  await open.click();
  await expect(dialog).toContainText("Recovery attempt 2 · Checkpoint revision 2");
  await expect(dialog).toContainText("DVD Disc Verification was inconclusive.");
  await expect(acknowledge).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await acknowledge.check();
  await submit.click();
  await expect(confirmation).toContainText("Current Operator Disc Confirmation · inconclusive");
  await expect(confirmation).toContainText("Source-Continuity Risk");
  await expect(verification).toContainText("completed · inconclusive");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(overflow).toBe(false);
});

test("replays a lost reconciliation request after reload and shows its recorded result", async ({ page }, info) => {
  const { recoveryId, pageUrl, apiUrl } = await savedArchive(page, info.project.name);
  if (info.project.name === "desktop") await page.setViewportSize({ width: 820, height: 900 });
  const digest = "c".repeat(64);
  const checkpoint = { revision: 2, manifestDigest: digest };
  const original = { id: "synthetic-reconciliation-original", archiveRecoveryId: recoveryId, attemptOrdinal: 1, status: "completed", phase: "completed", outcome: "rolled_forward", updatedAt: "2026-01-01T00:00:01.000Z", evidence: {
    authoritativeCheckpoint: checkpoint, databaseProjectionBefore: { revision: 1 }, databaseProjectionAfter: checkpoint,
    journal: "removed", uncommittedManifest: "absent",
  } };
  const latest = { ...original, id: "synthetic-later-reconciliation", attemptOrdinal: 2, status: "running", phase: "rolling_back", outcome: null, updatedAt: "2026-01-01T00:00:02.000Z", evidence: null };
  const newQueued = {
    ...latest, id: "synthetic-new-reconciliation", attemptOrdinal: 3, status: "queued", phase: "queued",
    updatedAt: "2026-01-01T00:00:03.000Z",
  };
  let record: ((typeof original | typeof latest) & { failureCode?: string }) | null = null;
  let submitted: string | null = null;
  let rateLimited = false;
  let readUnavailable = false;
  let originalRecovered = false;
  await page.route(`${apiUrl}/reconciliation`, async (route) => {
    if (route.request().method() === "POST") {
      if (submitted === null) {
        expect(route.request().postDataJSON()).toEqual({ archiveRecoveryId: recoveryId, mutationKey: expect.any(String) });
        submitted = route.request().postData();
        record = { ...original, status: "queued", phase: "queued", outcome: null, updatedAt: "2026-01-01T00:00:00.000Z", evidence: null };
        await route.abort("failed");
        return;
      }
      if (originalRecovered) {
        expect(route.request().postData()).not.toBe(submitted);
        readUnavailable = true;
        await route.fulfill({ status: 201, json: { reconciliation: newQueued } });
        return;
      }
      expect(route.request().postData()).toBe(submitted);
      if (!rateLimited) {
        rateLimited = true;
        await route.fulfill({ status: 429, body: "Synthetic intermediary rate limit" });
        return;
      }
      readUnavailable = true;
      originalRecovered = true;
      await route.fulfill({ status: 201, json: { reconciliation: original } });
      return;
    }
    if (readUnavailable) {
      await route.fulfill({ status: 503 });
      return;
    }
    await route.fulfill({ json: {
      reconciliation: record,
      requirement: { code: "CONSISTENCY_FAULT", message: "Recovery Stop could not settle the archive." },
      action: { available: record === null || record.status === "failed" || record.status === "completed", expectedInputs: { archiveRecoveryId: recoveryId }, blockingReasons: [] },
    } });
  });

  await page.goto(pageUrl);
  const reconciliation = page.getByRole("region", { name: "Checkpoint reconciliation" });
  await expect(reconciliation).toContainText("Recovery Stop could not settle the archive.");
  const reconcile = reconciliation.getByRole("button", { name: "Reconcile checkpoint" });
  const stop = page.getByRole("button", { name: "Stop and keep archive" });
  await expect(stop).toBeEnabled();
  await reconcile.click();
  await expect(page.getByText("Outcome not yet confirmed", { exact: false })).toBeVisible();
  await expect(stop).toHaveAccessibleDescription("A source request is awaiting confirmation.");
  await expect(stop).toBeDisabled();
  await expect(reconciliation).toContainText("Queued");
  await page.reload();
  await expect(reconciliation).toContainText("Queued");
  await expect(reconcile).toBeDisabled();
  const replay = page.getByRole("button", { name: "Replay original request" });
  await replay.click();
  await expect(page.getByText("Outcome not yet confirmed", { exact: false })).toBeVisible();
  await expect(reconcile).toBeDisabled();
  await replay.click();
  await expect(reconciliation).toContainText("Checkpoint reconciliation is temporarily unavailable.");
  await expect(reconciliation).toContainText("Checkpoint rolled forward");

  record = latest;
  readUnavailable = false;
  await expect(reconciliation).toContainText("Running · Rolling back the interrupted update");
  await expect(reconciliation).toContainText("Checkpoint rolled forward");
  await expect(reconciliation).toContainText("Result of the original request");
  await reconciliation.getByText("Reconciliation evidence", { exact: true }).last().click();
  await expect(reconciliation.getByText(digest, { exact: true })).toBeVisible();
  await capture(page, `reconciliation-${info.project.name}`);

  record = { ...latest, status: "failed", failureCode: "WRITER_NOT_QUIESCENT" };
  await expect(reconciliation).toContainText("Checkpoint fault remains · WRITER_NOT_QUIESCENT");
  await expect(reconciliation).toContainText("Checkpoint rolled forward");
  await reconcile.click();
  await expect(reconciliation).toContainText("Queued");
  await expect(reconciliation).not.toContainText("Checkpoint fault remains");
  await expect(reconciliation).not.toContainText("Result of the original request");

  record = { ...newQueued, status: "completed", phase: "completed", outcome: "rolled_back", evidence: original.evidence };
  readUnavailable = false;
  await expect(reconciliation).toContainText("Checkpoint rolled back");
  await expect(reconcile).toBeEnabled();

  await page.route(`${apiUrl}/stop`, (route) => route.abort("failed"));
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop and keep archive" });
  await dialog.getByRole("button", { name: "Confirm Stop" }).click();
  await expect(page.getByRole("button", { name: "Retry original request" })).toBeVisible();
  await expect(page.getByText("Another Recovery request is awaiting confirmation.", { exact: true })).toBeVisible();
  await expect(reconcile).toBeDisabled();
});


test("finishes Recovery and shows queued publication on the current archive page", async ({ page }, info) => {
  const { archiveId, pageUrl, apiUrl } = await savedArchive(page, info.project.name);
  const query = new URLSearchParams({ kind: "original-disc-archives", id: archiveId, view: "summary" });
  const response = await page.request.get(`http://127.0.0.1:3100/api/operations?${query}`);
  expect(response.ok()).toBeTruthy();
  const { item } = await response.json() as { item: OriginalArchiveSummary };
  const recovery = item.recovery!;
  const inputs = {
    archiveRecoveryId: recovery.id,
    attemptId: recovery.attemptId,
    checkpointDigest: item.checkpoint!.manifestDigest,
  };
  const requests: string[] = [];
  let finished = false;
  await page.route(url => url.pathname === "/api/operations" && url.searchParams.get("id") === archiveId &&
    url.searchParams.get("view") === "summary", route => route.fulfill({ json: {
    item: {
      ...item,
      recovery: {
        ...recovery,
        status: "stopped",
        recoveryStatus: "stopped",
        publication: { status: finished ? "pending" : "recovering", failureCode: null },
        availableActions: [...recovery.availableActions, {
          name: "finish", available: !finished, eligible: !finished,
          expectedInputs: inputs, blockingReasons: [],
        }],
      },
    },
  } }));
  await page.route(`${apiUrl}/finish`, async route => {
    expect(route.request().method()).toBe("POST");
    requests.push(route.request().postData()!);
    finished = true;
    if (requests.length === 1) return route.abort("connectionreset");
    await route.fulfill({ status: 202, json: {
      ...inputs, originalDiscArchiveId: archiveId, status: "requested",
    } });
  });

  await page.goto(pageUrl);
  const publication = page.getByRole("region", { name: "Originals Library publication" });
  const finish = publication.getByRole("button", { name: "Finish and publish with remaining gaps" });
  await expect(finish).toBeEnabled();
  page.once("dialog", dialog => dialog.dismiss());
  await finish.click();
  expect(requests).toHaveLength(0);
  page.once("dialog", dialog => dialog.accept());
  await finish.click();
  const retry = publication.getByRole("button", { name: "Replay original request" });
  await expect(retry).toBeVisible();
  await expect(finish).toBeDisabled();
  await page.reload();
  await retry.click();
  await expect(publication.getByText("Finish accepted.")).toBeVisible();
  await expect(publication.getByText(/^pending$/i)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  expect(JSON.parse(requests[0]!)).toEqual({ ...inputs, mutationKey: expect.any(String) });
  await expect(page).toHaveURL(pageUrl);
});
