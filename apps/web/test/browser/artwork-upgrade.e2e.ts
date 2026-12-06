import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { ArtworkOptions } from "@rip-dvd/application";

import { inspectDvd } from "./disc-inspection-fixture";

const exec = promisify(execFile);
const origin = "http://127.0.0.1:3104";
const legacySchema = "20261205202335_disc-identification-candidate-signing";
const title = "The Synthetic Observatory";
const posterBytes = readFileSync(resolve("test/browser/fixtures/synthetic-tern-season.png"));

function assertEmptyCache(root: string) {
  expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
}

test("shares a pinned artwork version across upgrade, restart and a database-only restore", async ({ page }) => {
  test.setTimeout(90_000);
  const { createDataAccess } = await import("@rip-dvd/data-access");
  const root = mkdtempSync(join(tmpdir(), "rip-dvd-artwork-upgrade-"));
  const originals = join(root, "originals");
  const archivedFile = join(originals, "synthetic-original.iso");
  const archivedBytes = Buffer.from("synthetic original disc bytes");
  const providerStatePath = join(root, "provider-state");
  const backupPath = join(root, "catalog-backup.sqlite");
  const env = {
    ...process.env,
    RIP_DVD_DATABASE_PATH: join(root, "data", "rip-dvd.sqlite"),
    RIP_DVD_MEDIA_LIBRARY_PATH: join(root, "movies"),
    RIP_DVD_ORIGINALS_LIBRARY_PATH: originals,
    RIP_DVD_WEB_TRUSTED_ORIGIN: origin,
    RIP_DVD_TEST_ARTWORK_PROVIDER_STATE: providerStatePath,
    RIP_DVD_TEST_IDENTIFICATION_PROVIDER: "",
    TMDB_API_KEY: "",
    TMDB_API_TOKEN: "synthetic-upgrade-token",
    TMDB_ARTWORK_PERMISSION: "true",
    TMDB_ARTWORK_COMPOSITION_PERMISSION: "true",
  };
  const provider = ["--import", resolve("test/browser/fixtures/artwork-upgrade-provider.mjs")];
  const cacheRoot = () => join(dirname(env.RIP_DVD_DATABASE_PATH), "artwork");
  const openAccess = () => createDataAccess({
    databasePath: env.RIP_DVD_DATABASE_PATH,
    originalsLibraryPath: originals,
    mediaLibraryPath: env.RIP_DVD_MEDIA_LIBRARY_PATH,
  });
  const cli = async (...args: string[]) => JSON.parse((await exec(
    process.execPath, [...provider, resolve("../operator-cli/dist/entry.js"), ...args], { env, timeout: 15_000 },
  )).stdout);
  // Exercise the shared application operation from its own process and config.
  const runArtwork = async (id: string): Promise<ArtworkOptions> => JSON.parse((await exec(
    process.execPath, [...provider, "--input-type=module", "-e", `
      import { createApplicationOperations } from "@rip-dvd/application";
      import { loadConfig } from "@rip-dvd/config";
      import { createDataAccess } from "@rip-dvd/data-access";
      const access = createDataAccess(loadConfig());
      try {
        const options = await createApplicationOperations(access).readArtworkOptions(process.argv[1]);
        process.stdout.write(JSON.stringify(options));
      } finally {
        access.close();
      }
    `, id], { env, timeout: 15_000 },
  )).stdout);

  let web: ChildProcess | undefined;
  async function startWeb(driveId: string) {
    web = spawn(process.execPath, [...provider, "test/browser/start-catalog-review-server.mjs"], {
      env: { ...env, HOSTNAME: "127.0.0.1", PORT: new URL(origin).port },
      stdio: "inherit",
    });
    await expect.poll(async () => {
      if (web?.exitCode !== null) return [];
      const response = await fetch(`${origin}/api/disc-intake`, { signal: AbortSignal.timeout(2_000) })
        .catch(() => null);
      if (!response?.ok) return [];
      const overview = await response.json();
      return overview.drives;
    }, {
      message: "installed web app is ready with the rehearsal database",
      timeout: 15_000,
    }).toContainEqual(expect.objectContaining({ id: driveId }));
  }
  async function stopWeb() {
    const server = web;
    web = undefined;
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    const killIfStuck = setTimeout(() => server.kill("SIGKILL"), 5_000);
    try {
      server.kill("SIGTERM");
      await exited;
    } finally {
      clearTimeout(killIfStuck);
    }
  }

  try {
    mkdirSync(originals);
    writeFileSync(archivedFile, archivedBytes);
    writeFileSync(providerStatePath, "original");
    const migrations = resolve("../../packages/data-access/drizzle");
    const legacyMigrations = join(root, "legacy-migrations");
    for (const name of readdirSync(migrations).filter((name) => /^\d/u.test(name) && name <= legacySchema)) {
      mkdirSync(join(legacyMigrations, name), { recursive: true });
      copyFileSync(join(migrations, name, "migration.sql"), join(legacyMigrations, name, "migration.sql"));
    }
    const legacy = createDataAccess({ databasePath: env.RIP_DVD_DATABASE_PATH, migrationsFolder: legacyMigrations });
    const drive = (() => {
      try {
        legacy.catalog.createMediaItem({ kind: "movie", title, tmdbIdentity: { mediaType: "movie", tmdbId: 625 } });
        return legacy.catalog.upsertOpticalDrive({
          devicePath: "/dev/synthetic-artwork-upgrade", displayName: "Synthetic upgrade drive",
          isEnabled: true, isPresent: true,
        });
      } finally {
        legacy.close();
      }
    })();

    await exec(process.execPath, [resolve("../../scripts/migrate-database.mjs")], { env, timeout: 15_000 });
    assertEmptyCache(cacheRoot());
    await startWeb(drive.id);
    assertEmptyCache(cacheRoot());

    const access = openAccess();
    const { inspection } = await inspectDvd(access, drive.id, "SYNTHETIC OBSERVATORY", 3210)
      .finally(() => access.close());
    const recordId = inspection.discRecordId!;
    const search = await cli("disc-identification", "search", recordId, "--query", title, "--source", "local");
    expect(search.local.candidates).toHaveLength(1);
    await cli("disc-identification", "save", recordId, "--key", "synthetic-upgrade-identification", "--json",
      JSON.stringify({ expectedDecisionRevision: 0, candidate: search.local.candidates[0].selection }));
    assertEmptyCache(cacheRoot());

    const initial = await runArtwork(recordId);
    expect(initial).toMatchObject({ discovery: { state: "checked" }, choice: { kind: "default" } });
    expect(initial.options).toHaveLength(1);
    const { media } = initial.options[0]!;
    expect(media.versionId).toMatch(/^[a-f0-9]{64}$/);
    expect(media.url).toBe(`/api/artwork/media/${media.versionId}`);
    const versionFile = () => join(cacheRoot(), "v1", media.versionId.slice(0, 2), media.versionId);
    expect(readFileSync(versionFile())).toEqual(posterBytes);
    expect(readdirSync(originals)).toEqual(["synthetic-original.iso"]);
    expect(readFileSync(archivedFile)).toEqual(archivedBytes);

    const webOptions = async () => {
      const response = await page.request.get(`${origin}/api/artwork/${recordId}?view=options`);
      await expect(response).toBeOK();
      return await response.json() as ArtworkOptions;
    };
    const cliOptions = () => cli("artwork", "options", recordId);
    const mediaRequest = () => page.request.get(new URL(media.url, origin).href);
    async function expectOriginalBytes() {
      const response = await mediaRequest();
      await expect(response).toBeOK();
      expect(response.headers()["content-type"]).toBe("image/png");
      expect(response.headers()["cache-control"]).toBe("no-store");
      expect(await response.body()).toEqual(posterBytes);
    }

    // Force a real failed discovery before observing the runner's published version from either adapter.
    writeFileSync(providerStatePath, "offline");
    const cached = await webOptions();
    expect(cached).toMatchObject({ discovery: { state: "provider_unavailable" }, options: [{ media }] });
    expect(await cliOptions()).toEqual({ ...cached, schemaVersion: 1 });
    const pinned = { kind: "poster", versionId: media.versionId };
    expect(await cli("artwork", "select", recordId, "--key", "synthetic-upgrade-pin", "--json", JSON.stringify({
      expectedSubjectRevision: cached.subjectRevision, expectedArtworkRevision: cached.artworkRevision, versionId: media.versionId,
    }))).toMatchObject({ artworkRevision: 1, choice: pinned });
    await expectOriginalBytes();

    await stopWeb();
    const source = new DatabaseSync(env.RIP_DVD_DATABASE_PATH, { readOnly: true });
    try {
      await backup(source, backupPath);
    } finally {
      source.close();
    }
    await startWeb(drive.id);
    const offline = await webOptions();
    expect(offline).toMatchObject({
      choice: pinned, artworkRevision: 1, discovery: { state: "provider_unavailable" },
      poster: { state: "available", media }, fallbackReason: null,
    });
    expect(await cliOptions()).toEqual({ ...offline, schemaVersion: 1 });
    expect(await runArtwork(recordId)).toEqual(offline);
    await expectOriginalBytes();

    const intakeUrl = `${origin}/discs/candidate?drive=${drive.id}`;
    await page.goto(intakeUrl);
    const discFace = page.locator('[class*="swipeArea"] [data-inserted="true"]');
    await expect(discFace.locator("img")).toHaveAttribute("src", media.url);
    await page.getByRole("link", { name: "TMDB Credits" }).click();
    await expect(page.getByRole("heading", { name: "Credits", exact: true })).toBeFocused();
    await expect(page.getByRole("img", { name: "The Movie Database (TMDB)" })).toHaveAttribute("src", "/credits/tmdb.svg");
    await expect(page.getByText("This product uses the TMDB API but is not endorsed or certified by TMDB.")).toBeVisible();

    rmSync(versionFile());
    expect((await mediaRequest()).status()).toBe(404);
    const missing = { choice: pinned, artworkRevision: 1, fallbackReason: "missing_file",
      poster: { state: "missing_file" }, rendered: { posterVersionId: null } };
    expect(await webOptions()).toMatchObject(missing);

    // Restore a real SQLite backup onto an application volume whose artwork files predate the pin.
    await page.goto("about:blank");
    await stopWeb();
    env.RIP_DVD_DATABASE_PATH = join(root, "restored-data", "rip-dvd.sqlite");
    mkdirSync(dirname(env.RIP_DVD_DATABASE_PATH));
    copyFileSync(backupPath, env.RIP_DVD_DATABASE_PATH);
    assertEmptyCache(cacheRoot());
    await startWeb(drive.id);
    expect(await cliOptions()).toMatchObject(missing);
    expect((await mediaRequest()).status()).toBe(404);
    await page.goto(intakeUrl);
    await expect(discFace.locator("img")).toHaveCount(0);
    await expect(discFace).toContainText(title);
    await page.getByRole("button", { name: "Change artwork", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Change artwork" });
    await expect(editor.getByText("Pinned poster", { exact: true })).toBeVisible();
    await expect(editor.getByText("Local disc and title", { exact: true })).toBeVisible();
    await expect(editor.getByText("The exact poster file is unavailable.", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Close", exact: true }).click();

    const restored = openAccess();
    try {
      const spare = restored.catalog.upsertOpticalDrive({
        devicePath: "/dev/synthetic-artwork-spare", isEnabled: true, isPresent: true,
      });
      const fresh = await inspectDvd(restored, spare.id, "SYNTHETIC SPARE DISC", 3220);
      expect(await cli("inspect", "disc-inspections", fresh.inspection.id)).toMatchObject({
        item: { id: fresh.inspection.id, status: "completed" },
      });
      await page.getByRole("button", { name: "Request archive", exact: true }).click();
      await expect(page.getByText("Archive Request accepted.", { exact: false })).toBeVisible();
      const claim = restored.archiveJobs.startForInspection(inspection.id, "synthetic-upgrade-archive-worker")!;
      restored.archiveJobs.updateProgress(claim, {
        phase: "copying", progressPercent: 25, copyExtent: { processedBytes: 1024, requestedBytes: 4096 },
      });
      await expect(page.getByRole("progressbar", { name: "Archiving" })).toHaveAttribute("aria-valuenow", "25");
      await expect(discFace.locator("img")).toHaveCount(0);
    } finally {
      restored.close();
    }
    await page.goto("about:blank");

    writeFileSync(providerStatePath, "changed");
    const changed: ArtworkOptions = await cliOptions();
    expect(changed).toMatchObject({ ...missing, discovery: { state: "checked" }, restoration: { state: "different_bytes" } });
    expect(changed.options).toHaveLength(1);
    expect(changed.options[0]!.media.versionId).not.toBe(media.versionId);
    expect((await mediaRequest()).status()).toBe(404);
    expect(existsSync(versionFile())).toBe(false);

    writeFileSync(providerStatePath, "original");
    env.TMDB_ARTWORK_PERMISSION = "false";
    const showArtwork = () => cli("artwork", "show", recordId);
    expect(await showArtwork()).toMatchObject({
      choice: pinned, artworkRevision: 1, fallbackReason: "permission_unavailable",
    });
    expect(existsSync(versionFile())).toBe(false);
    expect((await mediaRequest()).status()).toBe(404);

    env.TMDB_ARTWORK_PERMISSION = "true";
    expect(await showArtwork()).toMatchObject({ choice: pinned, artworkRevision: 1,
      restoration: { state: "restored" }, poster: { state: "available", media }, fallbackReason: null });
    writeFileSync(providerStatePath, "offline");
    await expectOriginalBytes();
    expect(readFileSync(versionFile())).toEqual(posterBytes);
    expect(readdirSync(originals)).toEqual(["synthetic-original.iso"]);
    expect(readFileSync(archivedFile)).toEqual(archivedBytes);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await stopWeb();
    rmSync(root, { force: true, recursive: true });
  }
});
