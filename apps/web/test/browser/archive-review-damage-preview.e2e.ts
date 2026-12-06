import { expect, test, type APIResponse, type Page, type Route } from "@playwright/test";

function fixtureVariant(projectName: string) {
  return projectName === "desktop" ? "desktop" : "mobile";
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const result = await page.evaluate(() => {
    const root = document.documentElement;
    const viewportWidth = root.clientWidth;
    const offenders = [...document.querySelectorAll<HTMLElement>("body *")]
      .map((element) => ({
        element,
        rectangle: element.getBoundingClientRect(),
      }))
      .filter(({ rectangle }) =>
        rectangle.right > viewportWidth + 1 || rectangle.left < -1
      )
      .slice(0, 8)
      .map(({ element, rectangle }) => ({
        tag: element.tagName.toLowerCase(),
        className: element.className,
        text: element.textContent?.trim().slice(0, 80),
        left: rectangle.left,
        right: rectangle.right,
      }));
    return {
      clientWidth: viewportWidth,
      scrollWidth: root.scrollWidth,
      offenders,
    };
  });
  expect(
    result.scrollWidth,
    `Horizontal overflow: ${JSON.stringify(result.offenders)}`,
  ).toBeLessThanOrEqual(result.clientWidth);
}

async function fetchFromBrowserServer(route: Route): Promise<APIResponse> {
  const endpoint = new URL(route.request().url());
  const browserHost = endpoint.host;
  endpoint.hostname = "127.0.0.1";
  return route.fetch({
    url: endpoint.href,
    headers: { ...route.request().headers(), host: browserHost },
  });
}

async function openArchiveReview(page: Page, discLabel: string): Promise<string> {
  await page.goto(`/discs/archives?${new URLSearchParams({ query: discLabel })}`);
  await page.getByRole("link", { name: discLabel, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Archive Review", exact: true })).toBeVisible();
  return new URL(page.url()).pathname.split("/")[3]!;
}

test("Damage Preview reviews selections and requests a planned active Recovery pause", async ({ page }, testInfo) => {
  await openArchiveReview(page, `CATALOG_BROWSER_DAMAGE_${fixtureVariant(testInfo.project.name).toUpperCase()}`);
  const preview = page.getByRole("region", { name: "Damage Preview", exact: true });
  await expect(preview.getByRole("button", { name: "Generate Damage Preview" })).toBeDisabled();
  await preview.getByRole("button", { name: "Review preview availability" }).click();
  await expect(preview.getByLabel("Identified title")).toBeVisible();
  await preview.getByLabel("Interval 1:", { exact: false }).check();
  await preview.getByLabel("Playback range end in seconds").fill("180");
  await preview.getByLabel("Audio stream IDs, separated by commas").fill("128");
  await preview.getByRole("button", { name: "Review preview selections" }).click();
  await expect(preview.getByRole("heading", { name: "Reviewed preview" })).toBeVisible();
  await expect(preview.getByText("Estimated duration: 13 s. Estimated storage: unknown.")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Generate Damage Preview" })).toBeEnabled();
  await preview.getByRole("button", { name: "Generate Damage Preview" }).click();
  const request = preview.getByLabel("Damage Preview request", { exact: true });
  await expect(request.getByText(/Generation: waiting_for_checkpoint_or_ownership/)).toBeVisible();
  await expect(request.getByText(/Planned Recovery pause: waiting/)).toBeVisible();
  await preview.getByRole("button", { name: "Cancel preview request" }).click();
  await expect(request.getByText(/Generation: cancelled/)).toBeVisible();
  await expect(request.getByText("Reviewed checkpoint verification: not verified.")).toBeVisible();
  const originalRequestId = await preview.getByLabel("Damage Preview request identity").inputValue();
  await preview.getByRole("button", { name: "Review recreation", exact: true }).click();
  const recreation = preview.getByLabel("Damage Preview recreation", { exact: true });
  await expect(recreation.getByText(/Exact recreation: available/)).toBeVisible();
  await expect(recreation.getByText(/byte-identical output or watchability/)).toBeVisible();
  await recreation.getByRole("button", { name: "Request exact recreation" }).click();
  await expect(preview.getByLabel("Damage Preview request identity")).not.toHaveValue(originalRequestId);
  await expect(request.getByText(`Recreated from request ${originalRequestId}. Mode: exact. Generation comparison: pending.`)).toBeVisible();
  await expect(request.getByText(/Generation: waiting_for_checkpoint_or_ownership/)).toBeVisible();
  await preview.getByRole("button", { name: "Cancel preview request" }).click();
  await expect(request.getByText(/Generation: cancelled/)).toBeVisible();
  await preview.getByRole("button", { name: "Review recreation", exact: true }).click();
  await preview.getByLabel("Context before in seconds").fill("1.001");
  await expect(preview.getByRole("heading", { name: "Reviewed preview" })).toHaveCount(0);
  await preview.getByRole("button", { name: "Review preview selections" }).click();
  await expect(preview.getByText("Estimated duration: 9.001 s. Estimated storage: unknown.")).toBeVisible();
  await expect(preview.getByLabel("Damage Preview recreation", { exact: true }).getByText(/Exact recreation: unavailable/)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Request exact recreation" })).toBeDisabled();
  await expect(preview.getByRole("button", { name: "Request linked current-revision sample" })).toBeEnabled();
  await preview.getByRole("button", { name: "Request linked current-revision sample" }).click();
  await expect(request.getByText(/Mode: current_revision/)).toBeVisible();
  await preview.getByRole("button", { name: "Cancel preview request" }).click();
  await preview.getByLabel("Interval 2:", { exact: false }).check();
  await preview.getByRole("button", { name: "Review preview selections" }).click();
  await expect(preview.getByText("Estimated duration: unknown. Estimated storage: unknown.")).toBeVisible();
  await expect(preview.getByText(/COARSE_SAMPLING_WINDOW_REQUIRED:/)).toBeVisible();
  await expectNoPageOverflow(page);
});

test("Damage Preview requests, waits for and cancels reviewed work with visible provenance", async ({ page }, testInfo) => {
  let cancelled = false;
  let archiveId = "";
  const requestId = "11111111-2222-4333-8444-555555555555";
  const state = () => ({ schemaVersion: 1, id: requestId, originalDiscArchiveId: archiveId, status: cancelled ? "cancelled" : "queued", generationStatus: cancelled ? "cancelled" : "queued", outdated: false, outdatedReasons: [], reason: null, cancellationRequested: cancelled, progress: { completedClips: 0, totalClips: 1, percent: null }, artifacts: [], media: { state: "not_generated", token: "synthetic-media-token", retention: null, removal: null, deletion: { available: false, reasons: [] }, cleanup: { available: false, reasons: [] } }, provenance: { checkpoint: { manifestRevision: 1 } }, warning: "Failed, empty or partial media never means no damage." });
  await page.route("**/api/damage-previews/*/availability", async (route) => {
    // Node requests do not inherit Chromium's test-host resolver rule.
    const response = await fetchFromBrowserServer(route);
    expect(response.ok()).toBe(true);
    const body = await response.json();
    if (route.request().method() === "POST") { body.available = true; body.blockingReasons = []; }
    await route.fulfill({ response, json: body });
  });
  await page.route(/\/api\/damage-previews\/[^/]+(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "DELETE") cancelled = true;
    await route.fulfill({ json: state() });
  });
  archiveId = await openArchiveReview(page, `CATALOG_BROWSER_DAMAGE_${fixtureVariant(testInfo.project.name).toUpperCase()}`);
  const preview = page.getByRole("region", { name: "Damage Preview", exact: true });
  await preview.getByRole("button", { name: "Review preview availability" }).click();
  await preview.getByLabel("Interval 1:", { exact: false }).check();
  await preview.getByLabel("Playback range end in seconds").fill("180");
  await preview.getByRole("button", { name: "Review preview selections" }).click();
  await preview.getByRole("button", { name: "Generate Damage Preview" }).click();
  await expect(preview.getByLabel("Damage Preview request identity")).toHaveValue(requestId);
  await expect(preview.getByText(/Status: queued/)).toBeVisible();
  await preview.getByRole("button", { name: "Wait for preview", exact: true }).click();
  await preview.getByRole("button", { name: "Cancel preview request" }).click();
  await expect(preview.getByText(/Status: cancelled/)).toBeVisible();
  await expect(preview.getByText("Failed, empty or partial media never means no damage.")).toBeVisible();
  await preview.getByText("Preview provenance").click();
  await expect(preview.locator("pre")).toContainText('"manifestRevision": 1');
});


test("Damage Preview media deletion keeps provenance and coverage visible", async ({ page }, testInfo) => {
  const requestId = "11111111-2222-4333-8444-666666666666";
  let archiveId = "";
  let requested = false;
  let deleted = false;
  const state = () => ({
    schemaVersion: 1, id: requestId, originalDiscArchiveId: archiveId, status: "partial", generationStatus: "partial", outdated: false, outdatedReasons: [],
    reason: { code: "SYNTHETIC_INTERRUPTION", message: "Generation was interrupted." }, progress: { completedClips: 1, totalClips: 2, percent: null },
    media: { state: deleted ? "removed" : requested ? "removing" : "retained", token: deleted ? "synthetic-removed-token" : "synthetic-retained-token", retention: null,
      removal: requested ? { requestId: "synthetic-removal-request", cause: "explicit_deletion", state: deleted ? "complete" : "pending" } : null, deletion: { available: !requested, reasons: [] } },
    artifacts: [{ identity: `damage-preview-v1.${requestId}.0`, sizeBytes: 128, coverage: { startMilliseconds: 1000, endMilliseconds: 6000 },
      media: { state: deleted ? "removed" : requested ? "removing" : "retained", reasonCode: deleted ? "DAMAGE_PREVIEW_MEDIA_DELETED" : requested ? "DAMAGE_PREVIEW_MEDIA_REMOVING" : null } }],
    provenance: { checkpoint: { manifestRevision: 1 }, streams: { audio: [128], subtitles: [] } },
    warning: "Partial media never means no damage.",
  });
  await page.route(/\/api\/damage-previews\/[^/]+(?:\/media)?$/, async (route) => {
    if (route.request().method() === "DELETE") {
      expect(route.request().postDataJSON()).toMatchObject({ mediaToken: "synthetic-retained-token", mutationKey: expect.any(String) });
      requested = true;
      await route.fulfill({ status: 202, json: state() });
      return;
    }
    if (requested) deleted = true;
    await route.fulfill({ json: state() });
  });
  archiveId = await openArchiveReview(page, `CATALOG_BROWSER_DAMAGE_${fixtureVariant(testInfo.project.name).toUpperCase()}`);
  const preview = page.getByRole("region", { name: "Damage Preview", exact: true });
  await preview.getByLabel("Damage Preview request identity").fill(requestId);
  await preview.getByRole("button", { name: "Refresh preview status" }).click();
  await expect(preview.getByRole("link", { name: /Download canonical MKV/ })).toBeVisible();
  await preview.getByRole("button", { name: "Delete preview media" }).click();
  await expect(preview.getByText(/Removal: explicit_deletion, pending/)).toBeVisible();
  await expect(preview.getByText(/Removal is queued for the Encode worker/)).toBeVisible();
  await preview.getByRole("button", { name: "Refresh preview status" }).click();
  await expect(preview.getByText(/Removal: explicit_deletion, complete/)).toBeVisible();
  await expect(preview.getByRole("link", { name: /Download canonical MKV/ })).toHaveCount(0);
  await expect(preview.getByText(/Actual coverage: 1 s to 6 s/)).toBeVisible();
  await expect(preview.getByText(/Generation was interrupted/)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Delete preview media" })).toBeDisabled();
  await preview.getByText("Preview provenance").click();
  await expect(preview.locator("pre")).toContainText('"manifestRevision": 1');
});

test("historical recreation refreshes already loaded current title and profile choices", async ({ page }, testInfo) => {
  const requestId = "11111111-2222-4333-8444-777777777777";
  let currentChoices: import("@rip-dvd/application").DamagePreviewAvailability | undefined;
  let proposedPreflight: import("@rip-dvd/application").DamagePreviewAvailability | undefined;
  let submittedCurrentSelection = false;
  await page.route("**/api/damage-previews/*/availability", async (route) => {
    const response = await fetchFromBrowserServer(route);
    const body = await response.json();
    if (route.request().method() === "GET") {
      currentChoices = { ...body, current: { ...body.current, assessmentIdentity: "synthetic-current-assessment" },
        titles: [{ ...body.titles[0], observationId: "synthetic-current-observation" }],
        encodingProfiles: [{ ...body.encodingProfiles[0], id: "synthetic-current-profile", displayName: "Synthetic current profile", version: 2 }] };
    } else {
      expect(route.request().postDataJSON()).toMatchObject({ titleIdentityObservationId: "synthetic-current-observation", assessmentIdentity: "synthetic-current-assessment", encodingProfileId: "synthetic-current-profile" });
      submittedCurrentSelection = true;
      body.available = true; body.blockingReasons = []; proposedPreflight = body;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/damage-previews/*/recreate", async (route) => {
    if (!currentChoices) throw new Error("Load initial preview choices before recreation review.");
    await route.fulfill({ json: { sourceRequestId: requestId, recreationToken: "synthetic-current-recreation", exact: { available: false, reasons: [{ code: "DAMAGE_PREVIEW_OLD_SOURCE_UNAVAILABLE", message: "The old source bytes are unavailable." }] }, differences: [{ field: "checkpoint", before: { manifestRevision: 1 }, after: { manifestRevision: 2 } }], preflight: route.request().method() === "POST" ? proposedPreflight : currentChoices, warning: "Exact inputs do not promise byte-identical output or watchability." } });
  });
  const archiveId = await openArchiveReview(page, `CATALOG_BROWSER_DAMAGE_${fixtureVariant(testInfo.project.name).toUpperCase()}`);
  const preview = page.getByRole("region", { name: "Damage Preview", exact: true });
  await preview.getByRole("button", { name: "Review preview availability" }).click();
  await page.route(`**/api/damage-previews/${requestId}`, (route) => route.fulfill({ json: {
    schemaVersion: 1, id: requestId, originalDiscArchiveId: archiveId, status: "cancelled",
    generationStatus: "cancelled", outdated: false, outdatedReasons: [], reason: null,
    progress: { completedClips: 0, totalClips: 1, percent: null }, artifacts: [],
    media: { state: "not_generated", deletion: { available: false, reasons: [] } },
    provenance: { checkpoint: { manifestRevision: 1 } }, warning: "Partial media never means no damage.",
  } }));
  await preview.getByLabel("Damage Preview request identity").fill(requestId);
  await preview.getByRole("button", { name: "Refresh preview status" }).click();
  await preview.getByRole("button", { name: "Review recreation", exact: true }).click();
  await expect(preview.getByLabel("Identified title")).toHaveValue("");
  await preview.getByLabel("Identified title").selectOption("synthetic-current-observation");
  await expect(preview.getByLabel("Intended Encoding Profile")).toHaveValue("synthetic-current-profile");
  await expect(preview.getByLabel("Intended Encoding Profile")).toContainText("Synthetic current profile, version 2");
  await preview.getByLabel("Interval 1:", { exact: false }).check();
  await preview.getByLabel("Playback range end in seconds").fill("180");
  await preview.getByRole("button", { name: "Review preview selections" }).click();
  await expect.poll(() => submittedCurrentSelection).toBe(true);
  await expect(preview.getByRole("button", { name: "Request linked current-revision sample" })).toBeEnabled();
  await expect(preview.getByRole("button", { name: "Refresh preview availability" })).toBeVisible();
  await preview.getByRole("button", { name: "Refresh preview availability" }).click();
  await expect(preview.getByLabel("Damage Preview recreation", { exact: true })).toContainText(`Original request ${requestId}`);
  await expect(preview.getByRole("button", { name: "Request linked current-revision sample" })).toBeDisabled();
  await expectNoPageOverflow(page);
});
