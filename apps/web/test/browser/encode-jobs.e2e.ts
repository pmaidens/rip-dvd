import { expect, type Locator, type Page, test } from "@playwright/test";

function fixtureVariant(projectName: string): "desktop" | "mobile" {
  return projectName === "desktop" ? "desktop" : "mobile";
}

async function tabTo(page: Page, target: Locator, limit = 300): Promise<void> {
  await expect(target).toBeVisible();
  for (let index = 0; index < limit; index += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error("Keyboard focus did not reach the Queue Encode Jobs control");
}

async function expectVisibleKeyboardFocus(target: Locator): Promise<void> {
  await expect(target).toBeFocused();
  const focusStyle = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outlineStyle: style.outlineStyle,
      outlineWidth: Number.parseFloat(style.outlineWidth),
    };
  });
  expect(focusStyle.outlineStyle).not.toBe("none");
  expect(focusStyle.outlineWidth).toBeGreaterThan(0);
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const result = await page.evaluate(() => {
    const root = document.documentElement;
    return {
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
    };
  });
  expect(result.scrollWidth).toBeLessThanOrEqual(result.clientWidth);
}

for (const scenario of ["historical", "recorded", "validation_failed"] as const) {
const recordedSource = scenario !== "historical";
const validationFailed = scenario === "validation_failed";
test(`inspects and explicitly acknowledges a canonical Encode Output, scenario=${scenario}`, async ({
  page,
}, testInfo) => {
  const variant = fixtureVariant(testInfo.project.name);
  const acknowledgements: unknown[] = [];
  const keepPreflightRequests: string[] = [];
  const keepDecisions: unknown[] = [];
  if (validationFailed) await page.route(/\/api\/dashboard(?:\/events)?(?:\?|$)/, async (route) => {
    const backendUrl = new URL(route.request().url());
    const isEventStream = backendUrl.pathname.endsWith("/events");
    backendUrl.hostname = "127.0.0.1";
    backendUrl.pathname = "/api/dashboard";
    const response = await route.fetch({ url: backendUrl.toString() });
    const body = await response.json();
    body.encodeJobs.items = body.encodeJobs.items.map((job: { encodeOutputArtifacts?: { identity: string; state: string }[] }) => ({
      ...job, encodeOutputArtifacts: job.encodeOutputArtifacts?.map((artifact) => ({
        identity: artifact.identity.replace(".published.", ".failed."), state: "validation_failed",
      })),
    }));
    if (isEventStream) {
      await route.fulfill({ contentType: "text/event-stream", body: `id: ${body.generatedAt}\nevent: dashboard\ndata: ${JSON.stringify(body)}\n\n` });
    } else await route.fulfill({ response, json: body });
  });
  await page.route("**/api/encode-outputs/*", async (route) => {
    const artifactIdentity = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (route.request().method() === "POST") {
      acknowledgements.push(route.request().postDataJSON());
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({
        schemaVersion: 1, receipt: {
          id: "synthetic-browser-inspection-receipt", artifactIdentity,
          generationIdentity: "synthetic-browser-output-generation",
          acknowledgedAt: "2026-09-01T12:30:00.000Z", evidence: { provenance: { sourceSnapshotAvailability: "not_recorded" } },
        },
      }) });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: 1,
        operatorInspection: {
          generationIdentity: "synthetic-browser-output-generation", reviewToken: "a".repeat(64),
          status: "not_acknowledged", acknowledgement: { eligible: true, reasonCode: null },
          receipts: [], history: [], historyNextOffset: null,
        },
        artifact: {
          identity: artifactIdentity,
          type: "canonical_encode_output",
          state: validationFailed ? "validation_failed" : "published",
          encodeJob: {
            id: "synthetic-browser-encode-job",
            status: validationFailed ? "failed" : "completed",
            completedAt: "2026-09-01T12:00:00.000Z",
          },
          validation: {
            result: validationFailed ? "failed" : "unknown",
            ...(validationFailed ? { recordedResult: "failed", failure: { diagnostic: "Synthetic output duration failure", evidence: { kind: "duration", expectedSeconds: 500, observedSeconds: 10 } } } : {}),
            recordIdentity: recordedSource ? "synthetic-browser-validation-record" : null,
            checks: recordedSource ? { policyVersion: "encode-output-validation-v1" } : null,
            identity: null,
            evidence: null,
            evidenceAvailability: "not_recorded",
            appliesToObservedFile: null,
          },
          provenance: {
            encodeJobId: "synthetic-browser-encode-job",
            discSelectionId: "synthetic-browser-selection",
            originalDiscArchiveId: "synthetic-browser-archive",
            encodingProfileId: "synthetic-browser-profile",
            retainedOutputId: null,
            sourceSnapshot: recordedSource ? { id: "synthetic-browser-source-claim", source: { assessment: { items: [] } } } : null,
            sourceSnapshotAvailability: recordedSource ? "recorded" : "not_recorded",
          },
          sourceDamage: { knownSourceDamage: recordedSource ? true : null, unknownImpact: true, sourceContinuityRisk: null, watchability: "not_assessed" },
          file: {
            status: "available",
            identity: "synthetic-browser-file-identity",
            sizeBytes: 2_048,
            modifiedAt: "2026-09-01T12:00:00.000Z",
            completeness: "unknown",
            identityContinuity: "verified",
          },
          inspectability: {
            status: "inspected",
            reasonCode: null,
            reason: null,
          },
          media: {
            durationSeconds: 5_400,
            streams: [{
              index: 0,
              kind: "video",
              codecName: "h264",
              language: null,
              title: null,
              default: true,
              forced: false,
            }],
            playability: "not_assessed",
          },
          availableActions: [{
            name: "export",
            eligible: false,
            reason: "Canonical Encode Output export is not available.",
          }],
        },
      }),
    });
  });
  if (validationFailed) await page.route("**/api/encode-outputs/*/keep-preflight*", async (route) => {
    expect(route.request().method()).toBe("GET");
    const url = new URL(route.request().url());
    keepPreflightRequests.push(url.search);
    const stale = url.searchParams.has("preview-token");
    await route.fulfill({ json: {
      schemaVersion: 1,
      artifact: {
        identity: decodeURIComponent(url.pathname.split("/").at(-2)!),
        validation: { failure: { reasonCode: "output_validation_failed", evidence: { kind: "duration", expectedSeconds: 500, observedSeconds: 10 } } },
        file: { completeness: "complete" },
        provenance: { sourceSnapshot: { id: "synthetic-browser-source-claim" } },
        inspectability: { status: "unknown", reason: "Synthetic media probe unavailable" },
      },
      current: { validationIdentity: "synthetic-browser-validation-record", fileIdentity: "synthetic-browser-file-identity",
        fileRevision: "synthetic-browser-file-revision", authorityRevision: "synthetic-browser-authority",
        destinationRevision: "synthetic-browser-destination", sourceSnapshotIdentity: "synthetic-browser-source-claim" },
      completeWrite: { status: "verified", sha256: "a".repeat(64), recordedFileIdentity: "synthetic-browser-file-identity" },
      normalDestination: { status: "present", fileIdentity: "synthetic-browser-normal-file", normalOutput: { artifactIdentity: "synthetic-browser-normal-output" } },
      requiredAcknowledgement: { acknowledged: true, message: "I acknowledge the exact failed output and its failure evidence." },
      eligible: !stale,
      blockers: stale ? [{ code: "OUTPUT_IDENTITY_CHANGED", message: "The reviewed output changed." }] : [],
      previewToken: stale ? null : `encode-output-keep-preview-v1.${"b".repeat(64)}`,
      review: { status: stale ? "stale" : "not_supplied", reasonCode: stale ? "KEEP_PREFLIGHT_STALE" : null },
    } });
  });

  if (validationFailed) await page.route("**/api/encode-outputs/*/keep", async (route) => {
    expect(route.request().method()).toBe("POST");
    keepDecisions.push(route.request().postDataJSON());
    await route.fulfill({ json: { schemaVersion: 1, kept: { keptAt: "2020-01-01T00:00:00.000Z" } } });
  });

  await page.goto("/encoding");
  await page.getByRole("button", { name: /Completed \d+/ }).click();
  const outputCard = page.getByRole("article").filter({
    hasText: `Queue completed ${variant}`,
  });
  await outputCard.getByRole("button", { name: validationFailed ? "Inspect failed output 1" : "Inspect output" }).click();

  const inspection = outputCard.getByRole("region", {
    name: /Encode Output encode-output-v1\./,
  });
  await expect(inspection).toContainText("Media metadata inspected");
  await expect(inspection).toContainText(validationFailed ? "Validation resultFailed" : "Validation resultUnknown");
  if (validationFailed) {
    await expect(inspection).toContainText("Artifact stateValidation Failed");
    await expect(inspection).toContainText("Synthetic output duration failure");
    await expect(inspection).toContainText("It does not assert validation success, watchability, damage-interval playback, or a Keep decision.");
    expect(keepPreflightRequests).toEqual([]);
    await inspection.getByRole("button", { name: "Preview Keep", exact: true }).click();
    const preflight = inspection.getByRole("region", { name: "Keep preflight", exact: true });
    await expect(preflight).toContainText("Complete stable output available for a Keep decision.");
    await expect(preflight).toContainText("synthetic-browser-validation-record");
    await expect(preflight).toContainText("synthetic-browser-source-claim");
    await expect(preflight).toContainText("synthetic-browser-normal-output");
    await expect(preflight).toContainText("Synthetic media probe unavailable");
    await expect(preflight).toContainText("Complete-write proofVerified");
    await expect(preflight).toContainText("a".repeat(64));
    await expect(preflight).toContainText("I acknowledge the exact failed output and its failure evidence.");
    await expect(preflight.getByRole("checkbox")).not.toBeChecked();
    await expect(preflight.getByRole("button", { name: "Keep failed output", exact: true })).toBeDisabled();
    await preflight.getByRole("button", { name: "Refresh Keep preflight" }).click();
    await expect(preflight).toContainText("The earlier Keep preview is stale.");
    await expect(preflight).toContainText("OUTPUT_IDENTITY_CHANGED");
    await expect(preflight).toContainText("Keep is unavailable for the current evidence.");
    expect(keepPreflightRequests).toEqual(["", `?preview-token=encode-output-keep-preview-v1.${"b".repeat(64)}`]);
    await expect(preflight.getByRole("checkbox")).toHaveCount(0);
    expect(keepDecisions).toEqual([]);
    await preflight.getByRole("button", { name: "Refresh Keep preflight" }).click();
    await preflight.getByRole("checkbox").check();
    const keepButton = preflight.getByRole("button", { name: "Keep failed output", exact: true });
    await keepButton.focus();
    await page.keyboard.press("Enter");
    await expect(preflight).toContainText("Failed output kept separately");
    await expect(preflight).toContainText("The Encode Job remains failed.");
    expect(keepDecisions).toEqual([{ validationIdentity: "synthetic-browser-validation-record",
      previewToken: `encode-output-keep-preview-v1.${"b".repeat(64)}`, acknowledged: true, mutationKey: expect.any(String) }]);
    await expect(keepButton).toHaveCount(0);
  }
  await expect(inspection).toContainText("Validation identityNot recorded");
  await expect(inspection).toContainText("Validation evidenceNot Recorded");
  await expect(inspection).toContainText(
    "Provenance Original Disc Archivesynthetic-browser-archive",
  );
  await expect(inspection).toContainText(recordedSource ? "Source snapshotRecorded" : "Source snapshotNot Recorded");
  await expect(inspection).toContainText(recordedSource ? "Source damageKnown source damage" : "Source damageUnknown");
  await expect(inspection).toContainText("Unknown impact");
  if (recordedSource) {
    await expect(inspection).toContainText("synthetic-browser-source-claim");
    await expect(inspection).toContainText("synthetic-browser-validation-record");
  }
  await expect(inspection).toContainText("1h 30m 0s");
  await expect(inspection).toContainText("synthetic-browser-file-identity");
  await expect(inspection).toContainText("Stream 0 · Video · h264");
  await expect(inspection).toContainText("default yes · forced no");
  await expect(inspection).toContainText(
    "Playability is not assessed by this inspection.",
  );
  await expect(inspection).toContainText("ExportUnavailable");
  expect(acknowledgements).toEqual([]);
  const acknowledge = inspection.getByRole("button", { name: "Record inspection acknowledgement" });
  await expect(acknowledge).toBeDisabled();
  await inspection.getByRole("checkbox", { name: /I have inspected this output generation/ }).check();
  await acknowledge.click();
  await expect(inspection).toContainText("Acknowledgement recorded for this generation.");
  expect(acknowledgements).toEqual([{ acknowledged: true, reviewToken: "a".repeat(64), mutationKey: expect.any(String) }]);
  await inspection.getByText("Inspection acknowledgement history", { exact: true }).click();
  await expect(inspection).toContainText("synthetic-browser-inspection-receipt");
  await expectNoPageOverflow(page);
});

}

test("queues a mixed worklist after resolving a new shared profile", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const variant = fixtureVariant(testInfo.project.name);
  await page.goto("/encoding");
  await page.getByRole("tab", { name: "Queue new jobs" }).click();

  const manager = page.getByRole("region", { name: "Queue Encode Jobs" });
  const notEncoded = manager.getByRole("button", { name: /Not encoded \d+/ });
  const reEncode = manager.getByRole("button", { name: /Re-encode \d+/ });
  await expect(notEncoded).toHaveAttribute("aria-pressed", "true");

  const profile = manager.getByRole("combobox", {
    name: "Worklist Encoding Profile",
  });
  await tabTo(page, profile);
  await expectVisibleKeyboardFocus(profile);
  await profile.selectOption({
    label: `Queue browser profile ${variant} · Version 1`,
  });

  const search = manager.getByRole("searchbox", {
    name: "Search reviewed Disc Selections",
  });
  const checkSelection = async (title: string, source: string) => {
    await search.fill(title);
    await search.press("Enter");
    const checkbox = manager.getByRole("checkbox", {
      name: `Select ${title} (2026) · ${source}`,
    });
    await expect(checkbox).toBeVisible();
    await checkbox.check();
    return checkbox;
  };

  await search.fill(`Queue new ${variant}`);
  await search.press("Enter");
  const newSelection = manager.getByRole("checkbox", {
    name: `Select Queue new ${variant} (2026) · DVD title 1`,
  });
  await tabTo(page, newSelection);
  await expectVisibleKeyboardFocus(newSelection);
  await page.keyboard.press("Space");
  await expect(newSelection).toBeChecked();
  await checkSelection(`Queue failed ${variant}`, "DVD title 1");
  await checkSelection(`Queue second ${variant}`, "DVD title 1");
  await checkSelection(`Queue conflict ${variant}`, "DVD title 2");

  await tabTo(page, reEncode);
  await expectVisibleKeyboardFocus(reEncode);
  await page.keyboard.press("Enter");
  await expect(reEncode).toHaveAttribute("aria-pressed", "true");
  await checkSelection(`Queue completed ${variant}`, "DVD title 1");
  await expect(manager.getByText("5 selected", { exact: true }).first())
    .toBeVisible();

  await manager.getByRole("button", { name: /Add selected to worklist/ })
    .click();
  const row = (title: string) => manager.getByRole("textbox", {
    name: `Final output path for ${title}`,
  }).locator("xpath=ancestor::tr");
  const newRow = row(`Queue new ${variant}`);
  const failedRow = row(`Queue failed ${variant}`);
  const secondRow = row(`Queue second ${variant}`);
  const conflictRow = row(`Queue conflict ${variant}`);
  const completedRow = row(`Queue completed ${variant}`);
  await expect(newRow).toContainText("New Encode Job");
  await expect(failedRow).toContainText("Retry");
  await expect(completedRow).toContainText("Re-encode");
  await expect(manager.getByRole("button", { name: "Queue 5 Encode Jobs" }))
    .toBeEnabled();

  const outputPath = (targetRow: Locator, title: string) =>
    targetRow.getByRole("textbox", {
      name: `Final output path for ${title}`,
    });
  const newOutput = outputPath(newRow, `Queue new ${variant}`);
  const failedOutput = outputPath(failedRow, `Queue failed ${variant}`);
  const completedOutput = outputPath(
    completedRow,
    `Queue completed ${variant}`,
  );
  const conflictOutput = outputPath(conflictRow, `Queue conflict ${variant}`);
  await expect(newOutput).toBeEditable();
  await expect(failedOutput).toHaveAttribute("readonly", "");
  await expect(completedOutput).toHaveAttribute("readonly", "");
  await expect(failedRow).toContainText(
    "The existing logical Encode Job retains this output reservation.",
  );
  const completedAuthoritativePath = await completedOutput.inputValue();
  const preservedConflictPath = (await conflictOutput.inputValue()).replace(
    /\.mkv$/,
    ` operator choice ${variant}.mkv`,
  );
  await conflictOutput.fill(preservedConflictPath);

  const resolutionResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/encode-jobs" &&
      url.searchParams.get("encodingProfileId") !== null &&
      url.searchParams.getAll("resolveBindingId").length === 5 &&
      url.searchParams.getAll("resolveCompletedRevisionId").length === 5;
  });
  await profile.selectOption({
    label: `Queue alternate profile ${variant} · Version 1`,
  });
  expect((await resolutionResponse).status()).toBe(200);

  await expect(newRow).toContainText("Retry");
  await expect(newOutput).toHaveAttribute("readonly", "");
  await expect(newOutput).toHaveValue(
    new RegExp(`Queue new ${variant} alternate authoritative\\.mkv$`),
  );
  await expect(failedRow).toContainText("New Encode Job");
  await expect(failedOutput).toBeEditable();
  await expect(completedRow).toContainText("New Encode Job");
  await expect(completedOutput).toBeEditable();
  await expect(completedRow).toContainText(
    "It cannot replace another logical job's final output.",
  );
  await expect(secondRow).toContainText("Already queued");
  await expect(outputPath(secondRow, `Queue second ${variant}`))
    .toHaveAttribute("readonly", "");
  await expect(conflictOutput).toHaveValue(preservedConflictPath);
  await expect(manager.getByRole("button", { name: "Queue 4 Encode Jobs" }))
    .toBeEnabled();

  await conflictOutput.fill(completedAuthoritativePath);
  const mutations: Array<{
    action: string | null;
    method: string;
    status: number;
  }> = [];
  page.on("response", (response) => {
    const method = response.request().method();
    if (
      response.url().endsWith("/api/encode-jobs") &&
      (method === "POST" || method === "PATCH")
    ) {
      const body = response.request().postDataJSON() as { action?: unknown; bindingId?: unknown; completedRevisionId?: unknown };
      if (body.action !== "preview_requeue") {
        expect(body).toMatchObject({ bindingId: expect.any(String), completedRevisionId: expect.any(String) });
      }
      mutations.push({
        action: typeof body.action === "string" ? body.action : null,
        method,
        status: response.status(),
      });
    }
  });

  const queueMixed = manager.getByRole("button", {
    name: "Queue 4 Encode Jobs",
  });
  await tabTo(page, queueMixed);
  await expectVisibleKeyboardFocus(queueMixed);
  await page.keyboard.press("Enter");
  await expect(manager.getByRole("status")).toContainText(
    "2 new jobs queued. 1 retry or re-encode queued. 1 row unavailable. 1 failed.",
  );
  expect(mutations).toEqual([
    { action: "preview_requeue", method: "PATCH", status: 200 },
    { action: "requeue", method: "PATCH", status: 200 },
    { action: null, method: "POST", status: 200 },
    { action: null, method: "POST", status: 409 },
    { action: null, method: "POST", status: 200 },
  ]);
  await expect(newRow).toContainText("Queued");
  await expect(failedRow).toContainText("Queued");
  await expect(completedRow).toContainText("Queued");
  await expect(conflictRow).toContainText("Failed");
  await expect(conflictRow).toContainText("Encode Job output is already assigned");

  await notEncoded.click();
  await expect(notEncoded).toHaveAttribute("aria-pressed", "true");
  await checkSelection(`Queue filler ${variant} 000`, "DVD title 1");
  await manager.getByRole("button", { name: /Add selected to worklist/ })
    .click();
  const laterRow = row(`Queue filler ${variant} 000`);
  await expect(laterRow).toContainText("Ready");

  await conflictOutput.fill(preservedConflictPath);
  await manager.getByRole("button", { name: "Retry 1 failed Encode Job" })
    .click();
  await expect(manager.getByRole("status")).toContainText(
    "1 new job queued. 0 retries or re-encodes queued. 1 row unavailable. 0 failed.",
  );
  expect(mutations.at(-1)).toEqual({
    action: null,
    method: "POST",
    status: 200,
  });
  await expect(conflictRow).toContainText("Queued");
  await expect(laterRow).toContainText("Ready");

  await manager.getByRole("button", { name: "Queue 1 Encode Job" }).click();
  await expect(manager.getByRole("status")).toContainText(
    "1 new job queued. 0 retries or re-encodes queued. 1 row unavailable. 0 failed.",
  );
  await expect(laterRow).toContainText("Queued");
  expect(mutations).toHaveLength(7);
  await expect(manager.getByRole("button", { name: "Queue 0 Encode Jobs" }))
    .toBeDisabled();
  await expectNoPageOverflow(page);
});

test("reviews source blockers and refreshed identities without admitting encode work", async ({ page }) => {
  let refreshed = false;
  await page.route("**/api/encode-readiness?*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("archiveId")) {
      await route.fulfill({ json: { archives: [{ id: "synthetic-readiness-archive", label: "Synthetic long archive label ".repeat(30) }],
        page: { offset: 0, limit: 50, hasNext: false } } });
      return;
    }
    await route.fulfill({ json: {
      schemaVersion: 1, applicable: true, evidenceFormat: "dvd-recovery-evidence-v1",
      sourceReady: refreshed, admissionAvailable: false, recordedIntegrity: "clean_read",
      current: { originalDiscArchiveId: "synthetic-readiness-archive", checkpoint: { revision: refreshed ? 2 : 1 },
        recovery: { state: refreshed ? "completed" : "paused" }, assessmentIdentity: "synthetic-assessment" },
      assessment: { state: "current" },
      blockingReasons: refreshed ? [] : [
        { code: "ACCEPTANCE_REQUIRED", message: "Current acceptance is required.", details: {} },
        { code: "RECOVERY_PAUSED", message: "Recovery must stop or complete.", details: {} },
      ],
      selections: [{ discSelectionId: "synthetic-readiness-selection", selectionIdentity: "synthetic-selection-identity",
        titleIdentityId: "synthetic-title-identity", titleIdentityObservationId: "synthetic-title-observation",
        resolvedSource: { angleNumber: 1, chapterStart: 1, chapterEnd: 4 },
        assessment: { impact: "clean", sourceContinuityRisk: !refreshed },
        acceptanceRequired: !refreshed, acceptanceSatisfied: refreshed }],
    } });
  });
  await page.goto("/encoding");
  await page.getByRole("tab", { name: "Queue new jobs" }).click();
  const panel = page.getByRole("region", { name: "Source readiness" });
  await panel.getByLabel("Original Disc Archive").selectOption("synthetic-readiness-archive");
  await expect(panel.getByRole("status")).toHaveText("Source blocked. Encode admission is closed.");
  await expect(panel.locator("ol li")).toHaveText([
    "ACCEPTANCE_REQUIRED: Current acceptance is required.",
    "RECOVERY_PAUSED: Recovery must stop or complete.",
  ]);
  await expect(panel.getByText(/Source-continuity risk: present/)).toBeVisible();
  await panel.getByText("Current evidence identities", { exact: true }).click();
  await expect(panel.locator("pre").first()).toContainText('"revision": 1');
  refreshed = true;
  await panel.getByRole("button", { name: "Refresh readiness" }).click();
  await expect(panel.getByRole("status")).toHaveText("Source ready. Encode admission is closed.");
  await expect(panel.locator("pre").first()).toContainText('"revision": 2');
  await expectNoPageOverflow(page);
});

test("retains readiness failures when a later archive-list refresh succeeds", async ({ page }) => {
  let failReadiness = false;
  let delayedListRequested = false;
  let releaseList!: () => void;
  const listRelease = new Promise<void>((resolve) => { releaseList = resolve; });
  await page.route("**/api/encode-readiness?*", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("archiveId")) {
      if (failReadiness) { delayedListRequested = true; await listRelease; }
      await route.fulfill({ json: { archives: [{ id: "synthetic-error-archive", label: "Synthetic error disc" }],
        page: { offset: 0, limit: 50, hasNext: false } } });
    } else if (failReadiness) {
      await route.fulfill({ status: 503, json: { error: { code: "ENCODING_READINESS_UNAVAILABLE" } } });
    } else {
      await route.fulfill({ json: { applicable: false, message: "Historical readiness example." } });
    }
  });
  await page.goto("/encoding");
  await page.getByRole("tab", { name: "Queue new jobs" }).click();
  const panel = page.getByRole("region", { name: "Source readiness" });
  await panel.getByLabel("Original Disc Archive").selectOption("synthetic-error-archive");
  await expect(panel.getByText("Historical readiness example.")).toBeVisible();
  failReadiness = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => delayedListRequested).toBe(true);
  await expect(panel.getByRole("alert")).toHaveText("Encoding readiness is unavailable. Refresh to try again.");
  releaseList();
  await expect(panel.getByRole("alert")).toHaveText("Encoding readiness is unavailable. Refresh to try again.");
  await expect(panel.getByText("Loading readiness...")).toHaveCount(0);
});
