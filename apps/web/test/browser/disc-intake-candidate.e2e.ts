import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { DiscIntakeDrive, DiscIntakeOverview } from "@rip-dvd/application";

const intake = "/discs";
const observedAt = "2026-01-08T10:00:08Z";
const startedAt = "2026-01-08T10:00:00Z";
const empty = { state: "empty", observedAt } as const;
const unknown = { state: "unknown" } as const;
const archiving = {
  state: "inserted", observedAt, label: "Synthetic feature disc",
  inspection: { id: "synthetic-insertion", status: "completed", phase: "confirming_media", retryRequested: false, rateBytesPerSecond: null, etaSeconds: null },
  detectedDisc: { id: "synthetic-disc" },
  discRecord: { state: "associated", id: "synthetic-disc-record" },
  archiveRequest: { id: "synthetic-request", status: "running" }, unavailable: [],
  archiveJob: {
    id: "synthetic-job", archiveRequestId: "synthetic-request", discInspectionId: "synthetic-insertion", status: "running", phase: "copying",
    progress: { percent: 38, etaSeconds: 55 },
    timing: { state: "running", elapsedSeconds: 8, startedAt, completedAt: null, observedAt },
  },
  originalDiscArchive: null, archiveRecovery: null, checkpoint: null,
} as const;
const replacement = {
  ...archiving, label: "Synthetic replacement disc",
  inspection: { ...archiving.inspection, id: "synthetic-replacement-insertion", status: "failed" },
  detectedDisc: null, archiveRequest: null, archiveJob: null,
  discRecord: { state: "unresolved", reason: "inspection_not_completed" },
} as const;
const completedJob = {
  ...archiving.archiveJob, status: "completed", progress: null,
  timing: { ...archiving.archiveJob.timing, state: "final", elapsedSeconds: 14, completedAt: "2026-01-08T10:00:14Z" },
} as const;
const terminal = {
  ...archiving, archiveRequest: { ...archiving.archiveRequest, status: "fulfilled" },
  originalDiscArchive: {
    id: "synthetic-archive", initialJob: completedJob, integrity: "incomplete_read",
    sourceContinuityRisk: false, encodingEligibility: { state: "blocked", reasons: ["RECOVERY_ACTIVE"] },
  },
  archiveJob: completedJob,
} as const;

type Presentation = DiscIntakeDrive["presentation"];
function status(code: string, label: string, tone: Presentation["status"]["tone"], active = false, attention = false) {
  return { code, label, tone, active, attention };
}

function presentation(
  primary: Presentation["status"],
  metric: Presentation["metric"] = null,
  ring: Presentation["ring"] = "unfilled",
): Presentation {
  return { status: primary, ring, metric, active: primary.active, attention: primary.attention ? [primary] : [] };
}

const disabled = presentation(status("drive_disabled", "Disabled", "neutral"));
const ready = presentation(status("drive_empty", "Ready for a disc", "neutral"));
const failed = presentation(status("inspection_failed", "Disc Inspection failed", "fault", false, true));
const copying = presentation(status("archiving", "Archiving", "active", true), {
  kind: "archiving", label: "Archiving", percent: 38, processedBytes: 3800, requestedBytes: 10000, unavailableReason: null,
}, "determinate");
const historical = presentation(status("archive_saved", "Archive saved", "saved"), {
  kind: "source_recovered", label: "Source recovered", percent: null, acceptedExtentSectorCount: null,
  unresolvedSectorCount: null, unavailableReason: "no_recovery_evidence",
});
const recoveryQueued = presentation(status("recovery_queued", "Archive saved; Recovery queued", "active"), {
  kind: "source_recovered", label: "Source recovered", percent: 99.9, acceptedExtentSectorCount: 1001,
  unresolvedSectorCount: 1, unavailableReason: null,
}, "determinate");
const sourceWarning = presentation(status("source_continuity_risk", "Recovery complete: source warning", "active", false, true), {
  kind: "source_recovered", label: "Source recovered", percent: 100, acceptedExtentSectorCount: 1001,
  unresolvedSectorCount: 0, unavailableReason: null,
}, "determinate");

function snapshot({
  middle = archiving, enabled = true, connected = true,
  selectedPresentation = middle === empty ? ready : middle === replacement ? failed : middle === terminal ? historical : copying,
  counts = {
    active: enabled && selectedPresentation.active ? 1 : 0,
    saved: enabled && selectedPresentation.metric?.kind === "source_recovered" ? 1 : 0,
    needAttention: enabled && selectedPresentation.attention.length > 0 ? 1 : 0,
  },
}: {
  middle?: unknown; enabled?: boolean; connected?: boolean; selectedPresentation?: Presentation; counts?: DiscIntakeOverview["counts"];
} = {}): DiscIntakeOverview {
  // Fixtures model responses over the wire, including opaque public IDs.
  return { schemaVersion: 1, observedAt, driveOrderRevision: 0, artworkLanguageRevision: 0,
    counts, previousDiscs: { totalCount: 0, listRevision: "synthetic-empty" }, drives: [
    { id: "synthetic-a", name: "Optical Drive (drive 1)", hardwareName: null,
      configuration: { enabled: false }, connection: { state: "disconnected", lastSeenAt: observedAt }, insertion: unknown, presentation: disabled },
    { id: "synthetic-b", name: "Optical Drive (drive 2)", hardwareName: "Synthetic DVD drive",
      configuration: { enabled }, connection: { state: connected ? "connected" : "disconnected", lastSeenAt: observedAt },
      insertion: middle, presentation: enabled ? selectedPresentation : disabled },
    { id: "synthetic-c", name: "Optical Drive (drive 3)", hardwareName: null,
      configuration: { enabled: true }, connection: { state: "connected", lastSeenAt: observedAt }, insertion: empty, presentation: ready },
  ] as DiscIntakeDrive[] };
}

const selector = (page: Page) => page.getByRole("group", { name: "Choose an Optical Drive" });
const chip = (page: Page, index: number) => selector(page).getByRole("button", { name: `Optical Drive (drive ${index})`, exact: false });
const selected = (page: Page, index: number) => page.getByRole("heading", { name: `Optical Drive (drive ${index})`, exact: true });
const next = (page: Page) => page.getByRole("button", { name: "Next Optical Drive", exact: true });
const zoom = (page: Page, width: number) => page.setViewportSize({ width, height: 860 });

async function controlObservations(page: Page, original = snapshot()) {
  let respond = () => Promise.resolve(original);
  let reads = 0;
  await page.route((url) => url.pathname === "/api/disc-intake", async (route) => {
    reads++;
    const body = await respond();
    await route.fulfill({ json: body }).catch(() => {
      // Superseded fetches are aborted before the held fixture can answer.
    });
  });
  await page.addInitScript(() => {
    class SyntheticIntakeSource extends EventTarget {
      close() { /* The test can still deliver a late message to a retired callback. */ }
      constructor() {
        super();
        sources.push(this);
      }
    }
    const sources: SyntheticIntakeSource[] = [];
    Object.assign(window, { syntheticIntakeSources: sources });
    Object.defineProperty(window, "EventSource", { value: SyntheticIntakeSource });
  });
  const dispatch = async (event: string, value: DiscIntakeOverview | null = null, at = -1) => {
    await page.evaluate(({ event, value, at }) => {
      const sources = (window as unknown as { syntheticIntakeSources: EventTarget[] }).syntheticIntakeSources;
      sources.at(at)!.dispatchEvent(value ? new MessageEvent(event, { data: JSON.stringify(value) }) : new Event(event));
    }, { event, value, at });
  };
  return {
    dispatch,
    observe: (value: DiscIntakeOverview, at = -1) => dispatch("disc-intake", value, at),
    respondWith: (next: () => Promise<DiscIntakeOverview>) => { respond = next; },
    reads: () => reads,
    waitForSources: async (count: number) => expect.poll(() => page.evaluate(() =>
      (window as unknown as { syntheticIntakeSources: EventTarget[] }).syntheticIntakeSources.length)).toBe(count),
  };
}

async function capture(page: Page, name: string) {
  const directory = process.env.RIP_DVD_DISC_INTAKE_REVIEW_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, animations: "disabled" });
}

test("opens the carousel directly and from primary navigation", async ({ page }, info) => {
  await page.goto("/discs");
  const heading = page.getByRole("heading", { name: "Disc intake", exact: true });
  await expect(heading).toBeVisible();
  await expect(page.getByText("Current observations")).toBeVisible();

  await page.goto("/catalog");
  const navigation = page.getByRole("navigation", { name: "Primary navigation" });
  await navigation.getByRole("link", { name: "Disc intake", exact: true }).click();
  await expect(page).toHaveURL("/discs");
  await expect(heading).toBeVisible();

  if (info.project.name === "desktop") {
    await page.getByRole("link", { name: "Archive activity" }).click();
    await expect(page.getByRole("heading", { name: "Archive activity", exact: true })).toBeVisible();
    await capture(page, "archive-activity-desktop");
    await page.getByRole("link", { name: "Back to Disc intake", exact: true }).click();
    await expect(page).toHaveURL("/discs");
  }
});

test("redirects a bookmarked candidate link with its selected drive", async ({ page }) => {
  await controlObservations(page);
  await page.goto("/discs/candidate?drive=synthetic-c");
  await expect(page).toHaveURL("/discs?drive=synthetic-c");
  await expect(selected(page, 3)).toBeVisible();
});

test("selects directly and wraps with accessible controls at desktop, tablet and phone widths", async ({ page }, info) => {
  const desktop = info.project.name === "desktop";
  await controlObservations(page);
  await page.goto(intake);
  await expect(selected(page, 2)).toBeVisible();
  const historyLength = await page.evaluate(() => window.history.length);

  for (const width of desktop ? [1440, 820] : [390]) {
    await zoom(page, width);
    await chip(page, 2).click();
    await expect(chip(page, 2)).toHaveAttribute("aria-pressed", "true");
    if (width === 1440) await capture(page, "disc-intake-desktop-archiving");
    await chip(page, 1).focus();
    await expect(chip(page, 1)).toHaveAccessibleName(/Optical Drive \(drive 1\).*Disabled/);
    await chip(page, 1).press("ArrowLeft");
    await expect(chip(page, 3)).toBeFocused();
    await expect(selected(page, 3)).toBeVisible();
    await next(page).click();
    await expect(selected(page, 1)).toBeVisible();
    await expect(next(page)).toBeFocused();
    await page.getByRole("button", { name: "Show Optical Drive (drive 2)" }).click();
    await expect(selected(page, 2)).toBeVisible();
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await refresh.press("ArrowRight");
    await expect(selected(page, 2)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await expect(page).toHaveURL(/drive=synthetic-b/);
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);
  if (!desktop) {
    await page.addStyleTag({ content: "html { font-size: 125%; }" });
    await next(page).click();
    await expect(selected(page, 3)).toBeVisible();
    await chip(page, 2).click();
    await expect(selected(page, 2)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  }
});

test("shows the observed DVD label or Unidentified disc while keeping the insertion status visible", async ({ page }, info) => {
  const backend = await controlObservations(page);
  await page.goto(intake);
  await backend.waitForSources(1);
  await expect(page.getByRole("heading", { name: "Synthetic feature disc", exact: true })).toBeVisible();
  if (info.project.name === "desktop") await capture(page, "dvd-observed-label-desktop");

  await backend.observe(snapshot({
    middle: { ...replacement, label: null, inspection: {
      ...replacement.inspection, status: "running", phase: "reading_metadata",
    } },
    selectedPresentation: presentation(status("inspecting", "Inspecting disc", "active", true), null, "indeterminate"),
  }));
  await expect(page.getByRole("heading", { name: "Unidentified disc", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Inspecting disc" })).toBeVisible();
  if (info.project.name === "narrow-mobile") await capture(page, "unidentified-dvd-phone");
});

test("keeps selection and focus through empty, replacement, disconnection, refresh and browser history", async ({ page }, info) => {
  const backend = await controlObservations(page);
  await page.goto(`${intake}?drive=synthetic-b`);
  await backend.waitForSources(1);
  await chip(page, 2).focus();
  await backend.observe(snapshot({ middle: empty }));
  await expect(page.getByRole("status").filter({ hasText: "Ready for a disc" })).toBeVisible();
  await expect(page.getByText("No disc inserted", { exact: true })).toBeVisible();
  await backend.observe(snapshot({ middle: replacement }));
  await expect(page.getByRole("heading", { name: "Synthetic replacement disc" })).toBeVisible();
  await expect(page.getByRole("status", { name: "Disc intake totals" })).toHaveText("0 active · 0 saved · 1 need attention");
  await expect(chip(page, 2)).toBeFocused();
  if (info.project.name === "narrow-mobile") await capture(page, "disc-intake-phone-inspection-failure");
  if (info.project.name === "desktop") {
    await zoom(page, 820);
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture(page, "disc-intake-tablet-replacement");
  }
  const disconnected = snapshot({ middle: unknown, enabled: false, connected: false });
  await backend.observe(disconnected);
  await expect(chip(page, 2)).toBeFocused();
  await expect(selected(page, 2)).toBeVisible();
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  backend.respondWith(async () => disconnected);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Current observations")).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeFocused();

  await chip(page, 2).focus();
  await page.getByRole("link", { name: "Archive activity" }).click();
  await expect(page).toHaveURL("/discs/activity");
  await expect(page.getByRole("heading", { name: "Archive activity", exact: true })).toBeVisible();
  await page.goBack();
  await expect(selected(page, 2)).toBeVisible();
  await expect(chip(page, 2)).toBeFocused();
  await page.goForward();
  await expect(page).toHaveURL("/discs/activity");
});

test("returns focus to the drive heading when a replacement changes a focused workflow target", async ({ page }) => {
  function savedDisc(label: string, suffix: string) {
    const discRecordId = `synthetic-disc-record-${suffix}`;
    return snapshot({ middle: {
      ...terminal, label,
      discRecord: { state: "associated", id: discRecordId },
      cataloging: { discRecordId, actions: { view: true } },
      originalDiscArchive: { ...terminal.originalDiscArchive, id: `synthetic-archive-${suffix}` },
    }, selectedPresentation: historical });
  }
  const first = savedDisc("Synthetic first saved disc", "first");
  const second = savedDisc("Synthetic second saved disc", "second");
  const backend = await controlObservations(page, first);
  await page.goto(`${intake}?drive=synthetic-b`);
  await backend.waitForSources(1);
  const catalog = page.getByRole("link", { name: "View Disc Catalog", exact: true });
  const archive = page.getByRole("link", { name: "Review archive", exact: true });
  await expect(catalog).toHaveAttribute("href", "/catalog/discs/synthetic-disc-record-first?drive=synthetic-b");
  await catalog.focus();
  await backend.observe(second);
  await expect(catalog).toHaveAttribute("href", "/catalog/discs/synthetic-disc-record-second?drive=synthetic-b");
  await expect(selected(page, 2)).toBeFocused();
  await expect(archive).toHaveAttribute("href", "/discs/archives/synthetic-archive-second/review?drive=synthetic-b&from=intake");
  await archive.focus();
  await backend.observe(first);
  await expect(archive).toHaveAttribute("href", "/discs/archives/synthetic-archive-first/review?drive=synthetic-b&from=intake");
  await expect(selected(page, 2)).toBeFocused();
});

test("uses the return link drive and focus even when the router keeps an older query", async ({ page }) => {
  await controlObservations(page);
  const request = page.getByRole("link", { name: "View Archive Request" });
  const focus = new URLSearchParams({ focus: "archive:synthetic-request", drive: "synthetic-b" });

  await page.goto(`${intake}?drive=synthetic-a#${focus}`);
  await expect(request).toBeFocused();
  await expect(page).toHaveURL(`${intake}?drive=synthetic-b`);

  await page.goto(`${intake}?${focus}`);
  await expect(request).toBeFocused();
  await expect(page).toHaveURL(`${intake}?drive=synthetic-b`);
});

test("honors explicit links over per-tab memory and handles absent, single and zero drives", async ({ page, context }) => {
  const backend = await controlObservations(page);
  await page.goto(intake);
  await chip(page, 3).click();
  const otherTab = await context.newPage();
  await controlObservations(otherTab);
  await otherTab.goto(intake);
  await expect(selected(otherTab, 3)).toBeVisible();
  await otherTab.goto(`${intake}?drive=synthetic-a`);
  await expect(selected(otherTab, 1)).toBeVisible();
  await page.goto(intake);
  await expect(selected(page, 3)).toBeVisible();
  await page.goto(`${intake}?drive=synthetic-missing`);
  await expect(page.getByText(/selected Optical Drive is unavailable/)).toBeVisible();
  await chip(page, 2).click();
  await expect(selected(page, 2)).toBeVisible();
  const fallback = snapshot({ enabled: false });
  fallback.drives = fallback.drives.map((drive) => ({ ...drive, configuration: { enabled: false } }));
  backend.respondWith(async () => fallback);
  await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
  await page.goto(intake);
  await expect(selected(page, 1)).toBeVisible();
  backend.respondWith(async () => ({ ...fallback, drives: [fallback.drives[0]!] }));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(next(page)).toHaveCount(0);
  backend.respondWith(async () => ({ ...fallback, drives: [] }));
  await page.goto(intake);
  await expect(page.getByText("No Optical Drives registered.")).toBeVisible();
  await expect(selector(page)).toHaveCount(0);
});

test("retires old observations and keeps progress frozen until fresh facts arrive", async ({ page }) => {
  const backend = await controlObservations(page);
  await page.goto(intake);
  await backend.waitForSources(1);
  await expect(page.getByText("38% of copy processed")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "38% of copy processed" })).toHaveCount(0);
  await expect(page.getByText("Estimated time remaining 55s")).toBeVisible();
  await backend.dispatch("error");
  await expect(page.getByText("Last known.", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Estimated time remaining 55s")).toHaveCount(0);
  await expect(page.getByText("Provisional, job status unconfirmed")).toBeVisible();
  await expect(page.getByText("38% of copy processed")).toBeVisible();
  const retryConnection = page.getByRole("button", { name: "Retry connection", exact: true });
  await retryConnection.focus();
  await backend.waitForSources(2);
  await backend.dispatch("open");
  await backend.observe(snapshot({ middle: replacement }), 0);
  await expect(page.getByText("38% of copy processed")).toBeVisible();
  await expect(page.getByText("Current observations")).toHaveCount(0);
  await expect(retryConnection).toBeFocused();
  await backend.dispatch("error");
  await backend.waitForSources(3);
  await expect(retryConnection).toBeFocused();

  let release = () => {};
  const held = new Promise<DiscIntakeOverview>((resolve) => { release = () => resolve(snapshot({ middle: replacement })); });
  backend.respondWith(() => held);
  await retryConnection.click();
  await expect.poll(backend.reads).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect.poll(backend.reads).toBe(3);
  // The third request captured the held response too. A manual Refresh
  // supersedes both before it supplies the terminal observation.
  backend.respondWith(async () => snapshot({ middle: terminal }));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Final duration: 14s", { exact: true })).toBeVisible();
  release();
  await backend.waitForSources(4);
  await backend.observe(snapshot({ middle: replacement }), 2);
  await expect(page.getByText("Final duration: 14s", { exact: true })).toBeVisible();
  await expect(page.getByText("Provisional, job status unconfirmed")).toHaveCount(0);
  await expect(page.getByText("38% of copy processed")).toHaveCount(0);

  await backend.observe(snapshot({ middle: {
    ...terminal, archiveJob: null, archiveRequest: { id: "synthetic-rearchive", status: "pending" },
  }, selectedPresentation: presentation(status("archive_queued", "Waiting to archive", "active"), historical.metric) }));
  await expect(page.getByRole("status").filter({ hasText: "Waiting to archive" })).toBeVisible();
  await expect(page.getByText("Original Disc Archive saved", { exact: true })).toBeVisible();
  await expect(page.getByText("Final duration: 14s", { exact: true })).toBeVisible();

  await backend.observe(snapshot({ middle: {
    ...replacement,
    inspection: { ...replacement.inspection, status: "running", phase: "hashing_content", rateBytesPerSecond: 640 },
  }, selectedPresentation: presentation(status("inspecting", "Inspecting disc", "active", true), null, "indeterminate") }));
  await expect(page.getByText("Read rate 640 B/s")).toBeVisible();
  await backend.dispatch("error");
  await expect(page.getByText("Read rate 640 B/s")).toHaveCount(0);
});

test("shares accessible status with the ring and switches metrics when saving is durable", async ({ page }, info) => {
  const backend = await controlObservations(page);
  await page.goto(intake);
  await backend.waitForSources(1);
  const totals = page.getByLabel("Disc intake totals");
  const ring = page.locator('[data-inserted="true"][data-ring]');
  await expect(page.getByRole("progressbar", { name: "Archiving" })).toHaveAttribute("aria-valuenow", "38");
  await expect(totals).toHaveText("1 active · 0 saved · 0 need attention");

  const preparing = presentation(status("archive_preparing", "Preparing archive", "active", true), {
    kind: "archiving", label: "Archiving", percent: null, processedBytes: null, requestedBytes: null,
    unavailableReason: "copy_extent_unavailable",
  }, "indeterminate");
  await backend.observe(snapshot({ selectedPresentation: preparing }));
  await expect(page.getByRole("progressbar", { name: "Archiving" })).not.toHaveAttribute("aria-valuenow");
  await expect(ring).toHaveAttribute("data-ring", "indeterminate");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await ring.evaluate((node) => getComputedStyle(node, "::before").animationName)).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await backend.dispatch("error");
  await expect(page.getByRole("progressbar", { name: "Last known Archiving" })).toBeAttached();
  expect(await ring.evaluate((node) => getComputedStyle(node, "::before").animationPlayState)).toBe("paused");
  await expect(totals).toHaveText("Last known. 1 active · 0 saved · 0 need attention");
  await backend.waitForSources(2);

  await backend.observe(snapshot({ middle: terminal, selectedPresentation: recoveryQueued, counts: { active: 0, saved: 1, needAttention: 0 } }));
  await expect(chip(page, 2)).toHaveAccessibleName(/Archive saved; Recovery queued/);
  await expect(page.getByRole("status").filter({ hasText: "Archive saved; Recovery queued" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Source recovered" })).toHaveAttribute("aria-valuetext", "Source recovered 99.9%");
  await expect(ring).toHaveAttribute("data-tone", "active");
  await expect(totals).toHaveText("0 active · 1 saved · 0 need attention");
  await capture(page, `disc-intake-${info.project.name}-recovery-queued`);

  await backend.observe(snapshot({
    middle: { ...terminal, originalDiscArchive: { ...terminal.originalDiscArchive, sourceContinuityRisk: true } },
    selectedPresentation: sourceWarning, counts: { active: 0, saved: 1, needAttention: 1 },
  }));
  await expect(chip(page, 2)).toHaveAccessibleName(/Recovery complete: source warning/);
  await expect(page.getByRole("status").filter({ hasText: "Recovery complete: source warning" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Source recovered" })).toHaveAttribute("aria-valuenow", "100");
  await expect(ring).toHaveAttribute("data-tone", "active");
  await page.getByText("Saved archive details").click();
  await expect(page.getByText("Source-Continuity Risk", { exact: true })).toBeVisible();
  await expect(page.getByText("Archive Integrity", { exact: true })).toBeVisible();
  await expect(page.getByText("Encoding eligibility", { exact: true })).toBeVisible();
  await capture(page, `disc-intake-${info.project.name}-recovery-source-warning`);

  await backend.observe(snapshot({ middle: terminal, counts: null }));
  await expect(page.getByText("Read completeness unavailable")).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(totals).toHaveText("Last known. 0 active · 1 saved · 1 need attention");
});

test("swipes between drives while leaving vertical touch scrolling to the browser", async ({ browser }, info) => {
  test.skip(info.project.name !== "narrow-mobile", "Touch gesture coverage runs at phone width");
  const directory = process.env.RIP_DVD_DISC_INTAKE_REVIEW_DIR;
  const context = await browser.newContext({
    baseURL: info.project.use.baseURL,
    viewport: { width: 390, height: 470 },
    hasTouch: true, isMobile: true, reducedMotion: "reduce",
    ...(directory ? { recordVideo: { dir: info.outputPath("recording"), size: { width: 390, height: 470 } } } : {}),
  });
  const page = await context.newPage();
  try {
    const backend = await controlObservations(page);
    await page.goto(intake);
    await backend.waitForSources(1);
    const media = page.getByRole("region", { name: "Optical Drives" }).locator('[data-inserted="true"]').first();
    await media.scrollIntoViewIfNeeded();
    const box = (await media.boundingBox())!;
    const session = await context.newCDPSession(page);
    const gesture = async (startX: number, startY: number, dx: number, dy: number) => {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: startX, y: startY }] });
      for (let step = 1; step <= 8; step++) {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove", touchPoints: [{ x: startX + dx * step / 8, y: startY + dy * step / 8 }],
        });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const initialScroll = await page.evaluate(() => window.scrollY);
    await page.evaluate((startingScroll) => {
      // The next gesture must start after Chromium finishes native touch scrolling.
      const settled = new Promise<void>((resolve) => {
        const onScrollEnd = () => {
          if (window.scrollY <= startingScroll) return;
          document.removeEventListener("scrollend", onScrollEnd);
          resolve();
        };
        document.addEventListener("scrollend", onScrollEnd);
      });
      Object.assign(window, { syntheticSwipeScrollSettled: settled });
    }, initialScroll);
    await gesture(x, y, 0, -95);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(initialScroll);
    await page.evaluate(() => (window as unknown as { syntheticSwipeScrollSettled: Promise<void> }).syntheticSwipeScrollSettled);
    await expect(selected(page, 2)).toBeVisible();
    await media.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
    const scrolledBox = (await media.boundingBox())!;
    const header = (await page.getByRole("banner").boundingBox())!;
    const visibleTop = Math.max(scrolledBox.y, header.y + header.height);
    const visibleBottom = Math.min(scrolledBox.y + scrolledBox.height, page.viewportSize()!.height);
    expect(visibleBottom).toBeGreaterThan(visibleTop);
    await gesture(scrolledBox.x + scrolledBox.width / 2, (visibleTop + visibleBottom) / 2, -68, 0);
    await expect(selected(page, 3)).toBeVisible();
    await expect(page.getByRole("button", { name: "Show Optical Drive (drive 1)" }))
      .toHaveCSS("transition-duration", "0s");
  } finally {
    await context.close();
  }
  const video = page.video();
  if (directory && video) {
    mkdirSync(directory, { recursive: true });
    await video.saveAs(join(directory, "disc-intake-phone-touch.webm"));
  }
});

test("keeps Previous discs reachable without drives and returns focus when a paged row leaves", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const access = createDataAccess({ databasePath: resolve("test-results/catalog-review-browser-data/rip-dvd.sqlite") });
  const inspectionId = (() => {
    try {
      const variant = `${info.project.name}-${info.retry}`;
      const drive = access.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-previous-${variant}`, isEnabled: true, isPresent: true });
      const { claim, inspection } = access.discInspections.beginOrResume({
        opticalDriveId: drive.id, mediaGeneration: `synthetic-previous-${variant}`, mediaCapacityBytes: null,
      });
      access.discInspections.record(claim!, { type: "fail", reasonCode: "drive_not_ready" });
      return inspection.id;
    } finally {
      access.close();
    }
  })();
  const entries = Array.from({ length: 6 }, (_, index) => ({
    target: index === 5 ? { kind: "disc-inspections", id: inspectionId }
      : { kind: "archive-requests", id: `synthetic-request-${index + 1}` },
    label: `Synthetic retained disc ${index + 1}`,
    reason: index === 5 ? { code: "inspection_failed", label: "Disc Inspection failed" }
      : { code: "archive_waiting_for_disc", label: "Waiting for disc" },
    attention: true,
  }));
  let totalCount = 6;
  let listRevision = "synthetic-list-six";
  let currentRows = entries;
  let failNextPage = false;
  let holdNextPage: Promise<void> | undefined;
  const observation = () => ({
    ...snapshot({ counts: { active: 0, saved: 0, needAttention: totalCount } }),
    drives: [], previousDiscs: { totalCount, listRevision },
  });
  const transport = await controlObservations(page, observation());
  transport.respondWith(async () => observation());
  await page.route("**/api/disc-intake/previous**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    const second = cursor === "older-page";
    if (second && holdNextPage) await holdNextPage;
    if (second && (failNextPage || totalCount !== 6)) {
      failNextPage = false;
      await route.fulfill({ status: 409, json: { error: { code: "PREVIOUS_DISCS_LIST_CHANGED", listRevision } } });
      return;
    }
    await route.fulfill({ json: {
      schemaVersion: 1, totalCount, listRevision,
      items: second ? currentRows.slice(5) : currentRows.slice(0, 5),
      previousCursor: second ? "first-page" : null,
      nextCursor: !second && totalCount > 5 ? "older-page" : null,
    } });
  });
  await page.goto(intake);
  const heading = page.getByRole("heading", { name: /Previous discs/ });
  const disclosure = page.getByRole("button", { name: /Previous discs/ });
  const pagedLink = page.getByRole("link", { name: "View details for Synthetic retained disc 6" });
  await expect(page.getByText("No Optical Drives registered", { exact: false })).toBeVisible();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(pagedLink).toBeHidden();
  await disclosure.press("Enter");
  await expect(page.getByRole("link", { name: /View details for Synthetic retained disc/ })).toHaveCount(5);
  await capture(page, `previous-discs-${info.project.name}`);
  if (info.project.name === "desktop") {
    await zoom(page, 820);
    await capture(page, "previous-discs-tablet");
    await zoom(page, 1440);
  }

  failNextPage = true;
  const changed = page.waitForResponse((response) => response.url().includes("cursor=older-page") && response.status() === 409);
  const nextPage = page.getByRole("button", { name: "Next", exact: true });
  await nextPage.click();
  await changed;
  await expect(nextPage).toBeEnabled();
  await nextPage.click();
  await expect(pagedLink).toBeVisible();
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(page.getByRole("link", { name: /View details for Synthetic retained disc/ })).toHaveCount(5);
  await nextPage.click();
  await pagedLink.click();
  const inspectionHeading = page.getByRole("heading", { name: "Disc Inspection", exact: true });
  await expect(inspectionHeading).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/discs/inspections/${inspectionId}\\?`));

  await page.getByRole("link", { name: "View report for attempt 1" }).click();
  await expect(page.getByRole("heading", { name: "Attempt report" })).toBeFocused();
  await page.getByRole("link", { name: "Back to Disc intake" }).click();
  await expect(pagedLink).toBeFocused();

  await pagedLink.click();
  await expect(inspectionHeading).toBeFocused();
  let releasePage!: () => void;
  holdNextPage = new Promise<void>((resolve) => { releasePage = resolve; });
  const returning = page.waitForRequest((request) => request.url().includes("cursor=older-page"));
  await page.goBack();
  await returning;
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.focus();
  await page.keyboard.press("Shift");
  releasePage();
  holdNextPage = undefined;
  await expect(pagedLink).toBeVisible();
  await expect(refresh).toBeFocused();
  await pagedLink.focus();
  await expect(page.getByText("Current observations")).toBeVisible();
  currentRows = entries.slice(0, 5);
  totalCount = 5;
  listRevision = "synthetic-list-five";
  await transport.observe(observation());
  await expect(pagedLink).toBeHidden();
  await expect(heading).toBeFocused();
  const remaining = page.getByRole("link", { name: "View details for Synthetic retained disc 1" });
  await remaining.focus();
  currentRows = [];
  totalCount = 0;
  listRevision = "synthetic-empty";
  await transport.observe(observation());
  await expect(disclosure).toBeHidden();
  await expect(page.getByRole("heading", { name: "Disc intake", exact: true })).toBeFocused();
});

test("shows the terminal Last outcome while empty and removes it when a replacement arrives", async ({ page }, info) => {
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const access = createDataAccess({ databasePath: resolve("test-results/catalog-review-browser-data/rip-dvd.sqlite") });
  const [attempt] = access.archiveJobs.list(["failed"]);
  access.close();
  expect(attempt).toBeDefined();
  const { id: attemptId, archiveRequestId: requestId } = attempt!;
  const observed = snapshot({ middle: empty });
  observed.drives[1] = { ...observed.drives[1]!, insertion: empty, lastOutcome: {
    label: "Synthetic prior disc", status: "Archive failed", completedAt: observedAt, attemptId,
    target: { kind: "archive-requests", id: requestId }, artwork: null,
  } };
  const transport = await controlObservations(page, observed);
  await page.goto(intake);
  const outcome = page.getByRole("region", { name: "Last outcome" });
  await expect(outcome.getByText("Synthetic prior disc")).toBeVisible();
  await expect(outcome.locator("time")).toHaveAttribute("datetime", observedAt);
  await expect(page.getByText("No disc inserted", { exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await capture(page, `last-outcome-${info.project.name}`);
  if (info.project.name === "desktop") {
    await zoom(page, 820);
    await capture(page, "last-outcome-tablet");
  }

  const link = outcome.getByRole("link", { name: "View details" });
  await link.click();
  await expect(page.getByRole("heading", { name: "Attempt report", exact: true })).toBeFocused();
  await expect(page.getByLabel("Selectable report text")).toContainText(attemptId);
  await page.getByRole("link", { name: "Back to Disc intake" }).click();
  await expect(link).toBeFocused();
  await transport.dispatch("error");
  await expect(outcome).toBeHidden();
  await expect(selected(page, 2)).toBeFocused();
  await page.getByRole("button", { name: "Retry connection" }).click();
  await expect(link).toBeVisible();
  await link.focus();
  await transport.observe(snapshot({ middle: replacement }));
  await expect(outcome).toBeHidden();
  await expect(selected(page, 2)).toBeFocused();
  await expect(chip(page, 2)).toHaveAttribute("aria-pressed", "true");
});
