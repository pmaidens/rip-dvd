import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const roles = ["web", "archive-worker", "encode-worker", "notification-worker"];
const readinessLog = {
  "archive-worker": "Archive worker ready",
  "encode-worker": "Encode worker ready",
  "notification-worker": "Notification dispatcher started",
};
const database = "/data/rip-dvd.sqlite";
const prefix = `rip-dvd-cutover-${randomUUID()}`;
const volumes = [];
const fixture = readFileSync(new URL("./validation/offline-cutover-fixture.mjs", import.meta.url), "utf8");
const ownershipProbe = readFileSync(new URL("./validation/offline-cutover-ownership.mjs", import.meta.url), "utf8");
const artworkFixtures = new URL("../apps/web/test/browser/fixtures/", import.meta.url);
const providerRoot = "/data/synthetic-artwork-provider";

function docker(args, { input, expectedStatus = 0 } = {}) {
  const { status, signal, error, stdout, stderr } = spawnSync("docker", args, {
    encoding: "utf8", input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (error || status !== expectedStatus) {
    const reason = error?.message ?? `exited with ${signal ?? status} (expected ${expectedStatus})`;
    throw new Error(`docker ${args[0]} ${reason}\n${stderr}\n${stdout}`, { cause: error });
  }
  return { stdout, stderr };
}

function loadRelease(revision) {
  assert.match(revision, /^[0-9a-f]{40}$/u, "Supply full release commit IDs.");
  const images = {};
  for (const role of [...roles, "operator-cli", "deployment-tools"]) {
    const { stdout } = docker(["image", "inspect", `rip-dvd-cutover-${role}:${revision}`]);
    const [image] = JSON.parse(stdout);
    assert.equal(image.Config.Labels?.["org.opencontainers.image.revision"], revision, role);
    images[role] = image.Id;
  }
  return images;
}

function volume(purpose) {
  const name = `${prefix}-${purpose}`;
  docker(["volume", "create", "--label", `rip-dvd.cutover=${prefix}`, name]);
  volumes.push(name);
  return name;
}

function mount(volumeName, target, readOnly = false) {
  return ["--mount", `type=volume,src=${volumeName},dst=${target}${readOnly ? ",readonly" : ""}`];
}

function containerArgs(role, data, libraries, { writeLibraries = false, backupMount = [], artwork = false } = {}) {
  const priority = role === "archive-worker" ? [10, 2, 7] : role === "encode-worker" ? [19, 3, 0] : null;
  const priorityEnvironment = priority ? ["NICE_LEVEL", "IONICE_CLASS", "IONICE_LEVEL"].flatMap(
    (name, index) => ["--env", `RIP_DVD_WORKER_${name}=${priority[index]}`]) : [];
  return [
    "--label", `rip-dvd.cutover=${prefix}`, "--network", "none", "--pull", "never",
    "--env", `RIP_DVD_DATABASE_PATH=${database}`,
    "--env", "RIP_DVD_ORIGINALS_LIBRARY_PATH=/media/originals",
    "--env", "RIP_DVD_MEDIA_LIBRARY_PATH=/media/movies",
    "--env", "RIP_DVD_ARCHIVE_DEVICE_PATH=/dev/null",
    "--env", "RIP_DVD_WEB_TRUSTED_ORIGIN=http://127.0.0.1:3000",
    ...(artwork ? ["--env", "TMDB_API_TOKEN=synthetic-upgrade-token", "--env", "TMDB_ARTWORK_PERMISSION=true",
      "--env", "TMDB_ARTWORK_COMPOSITION_PERMISSION=true",
      "--env", `RIP_DVD_TEST_ARTWORK_PROVIDER_STATE=${providerRoot}/state`,
      "--env", `NODE_OPTIONS=--import=${providerRoot}/artwork-upgrade-provider.mjs`] : []),
    ...priorityEnvironment,
    ...mount(data, "/data"), ...backupMount,
    ...mount(libraries.originals, "/media/originals", !(writeLibraries || role === "archive-worker")),
    ...mount(libraries.movies, "/media/movies", !(writeLibraries || role === "encode-worker")),
  ];
}

function tools(images, data, libraries, executable, args, options = {}) {
  return docker(["run", "--rm", "-i", ...containerArgs("deployment-tools", data, libraries, options),
    "--entrypoint", executable, images["deployment-tools"], ...args], options).stdout.trim();
}

function ownFixtureVolumeRoots(images, data, libraries, writeLibraries = false) {
  docker(["run", "--rm", ...containerArgs("deployment-tools", data, libraries, { writeLibraries }),
    "--user", "0:0", "--entrypoint", "chown", images["deployment-tools"], "1000:1000", "/data",
    ...(writeLibraries ? ["/media/originals", "/media/movies"] : [])]);
}

function cli(images, data, libraries, args, { expectedStatus = 0, artwork = false } = {}) {
  const { stdout } = docker(["run", "--rm", ...containerArgs("operator-cli", data, libraries, { artwork }),
    images["operator-cli"], ...args], { expectedStatus });
  return JSON.parse(stdout);
}

function interruptCli(images, data, libraries, args) {
  // The CLI emits success after the operation returns and its connection closes.
  // Kill the process before the first stdout write can deliver that response.
  const preload = `import { writeSync } from "node:fs";
    process.stdout.write = (text) => {
      if (JSON.parse(text).error) process.exit(2);
      writeSync(2, "Synthetic fault before CLI stdout\\n");
      process.kill(process.pid, "SIGKILL");
    };`;
  const { stdout, stderr } = docker(["run", "--rm", "--init", ...containerArgs("operator-cli", data, libraries),
    "--env", `NODE_OPTIONS=--import=data:text/javascript,${encodeURIComponent(preload)}`,
    images["operator-cli"], ...args], { expectedStatus: 137 });
  assert.equal(stdout, "", "The interrupted client received a response.");
  assert.match(stderr, /Synthetic fault before CLI stdout/u);
}

function inspect(id) {
  const [result] = JSON.parse(docker(["container", "inspect", id]).stdout);
  return result;
}

function webJson(web, path, { body, status = 200, digest = false } = {}) {
  const source = `import { createHash } from "node:crypto";
  const [path, status, digest, body] = process.argv.slice(1);
  const response = await fetch(new URL(path, "http://127.0.0.1:3000"), {
    signal: AbortSignal.timeout(3000), ...(body && {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3000" }, body,
    }),
  });
  if (response.status !== Number(status)) throw new Error("HTTP " + response.status);
  const result = digest === "true" ? JSON.stringify({
    contentType: response.headers.get("content-type"),
    sha256: createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex"),
  }) : await response.text();
  process.stdout.write(result);`;
  return JSON.parse(docker(["exec", web, "node", "--input-type=module", "-e", source,
    path, String(status), String(digest), ...(body ? [JSON.stringify(body)] : [])]).stdout);
}

async function waitForReady(container, ready) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && inspect(container).State.Running) {
    if (ready()) return;
    await delay(500);
  }
  const { stdout, stderr } = docker(["logs", container]);
  throw new Error(`Service failed to become ready.\n${stdout}\n${stderr}`);
}

async function start(images, stack, libraries, services = roles) {
  for (const role of services) {
    const { stdout } = docker(["run", "--detach",
      ...containerArgs(role, stack.data, libraries, { artwork: role === "web" && stack.artwork }), images[role]]);
    const id = stdout.trim();
    stack.running[role] = id;
    const service = inspect(id);
    assert.equal(service.Image, images[role]);
    assert.equal(service.Mounts.find(({ Destination }) => Destination === "/data")?.Name, stack.data);
    if (role === "web") {
      await waitForReady(id, () => {
        try {
          return webJson(id, "/api/health").status === "ok";
        } catch {
          return false;
        }
      });
    } else {
      await waitForReady(id, () => {
        const { stdout: logs, stderr } = docker(["logs", id]);
        if (!(logs + stderr).includes(readinessLog[role])) return false;
        // The worker logs before opening SQLite. Check the actual process's
        // descriptors before treating the ready message as startup evidence.
        const { stdout: descriptors } = docker(["exec", id, "sh", "-c",
          'for fd in /proc/1/fd/*; do readlink "$fd" || :; done']);
        return descriptors.split("\n").includes(database);
      });
    }
  }
}

function readActiveWork(stack) {
  return webJson(stack.running.web, "/api/deployment-readiness").activeWork;
}

function assertSettled(stack) {
  assert.deepEqual(readActiveWork(stack), [], "Deployment Readiness still reports unsettled work.");
}

function inspectOwnership(stack, archiveId) {
  return JSON.parse(docker(["exec", stack.running["archive-worker"], "node", "--input-type=module", "-e",
    ownershipProbe, "--", "report", archiveId]).stdout);
}

function assertInactiveOwnership(stack, archiveId) {
  const { writer, workerClaim, stableRead } = inspectOwnership(stack, archiveId);
  assert.equal(writer.state, "inactive", "Archive Image Ownership writer has not settled.");
  assert.equal(workerClaim.state, "none");
  assert.equal(stableRead.available, true);
}

async function settleImageWriter(images, stack, libraries, archiveId) {
  const { stdout } = docker(["run", "--detach",
    ...containerArgs("archive-worker", stack.data, libraries, { writeLibraries: true }),
    "--entrypoint", "node", images["archive-worker"], "--input-type=module", "-e", ownershipProbe, "--", "hold", archiveId]);
  const holder = stdout.trim();
  await waitForReady(holder, () => docker(["logs", holder]).stdout.includes("Synthetic source and file helper ready"));
  assert.equal(inspectOwnership(stack, archiveId).workerClaim.state, "active");
  assert.throws(() => assertInactiveOwnership(stack, archiveId), /Archive Image Ownership writer has not settled/u);
  docker(["stop", "--timeout", "10", holder]);
  assert.equal(inspect(holder).State.ExitCode, 0);
  docker(["container", "rm", holder]);
  assertInactiveOwnership(stack, archiveId);
}

function assertOffline(...volumeNames) {
  for (const name of volumeNames) {
    assert.equal(docker(["ps", "-aq", "--filter", `volume=${name}`]).stdout.trim(), "",
      `A container still has access to ${name}.`);
  }
}

async function stop(images, stack, libraries) {
  assertSettled(stack);
  const readClaims = () => readSql(images, stack.data, libraries, database, `
    SELECT id FROM archive_recoveries WHERE status IN ('running', 'stopping')
    UNION ALL SELECT archive_recovery_id FROM archive_recovery_work
    UNION ALL SELECT id FROM dvd_disc_verifications WHERE status IN ('queued', 'running')
    UNION ALL SELECT id FROM encode_jobs
      WHERE partial_cleanup_claim_token IS NOT NULL OR publication_pending OR publication_completion_pending
    UNION ALL SELECT id FROM disc_identification_lookups WHERE is_current = 1 AND state IN ('pending', 'searching')
    UNION ALL SELECT id FROM notification_deliveries WHERE status IN ('queued', 'retrying') OR claim_token IS NOT NULL
  `);
  if (stack.running["notification-worker"]) {
    await waitForReady(stack.running["notification-worker"], () => readClaims().length === 0);
  } else {
    assert.deepEqual(readClaims(), []);
  }
  assertSettled(stack);
  const ids = Object.values(stack.running);
  for (const id of ids) assert.equal(inspect(id).State.Running, true, "A runtime exited before the planned shutdown.");
  docker(["stop", "--timeout", "10", ...ids]);
  for (const [role, id] of Object.entries(stack.running)) {
    const { State: state } = inspect(id);
    assert.equal(state.Running, false);
    assert.equal(state.OOMKilled, false);
    assert.ok(state.ExitCode === 0 || (role === "web" && state.ExitCode === 143),
      `${role} did not stop cleanly (exit ${state.ExitCode}).`);
  }
  // Stopping the namespaces closes inherited helper handles. Removing the
  // containers revokes their attachments before the next release uses the data.
  docker(["container", "rm", ...ids]);
  assertOffline(stack.data, libraries.originals, libraries.movies);
  stack.running = {};
}

function readSql(images, data, libraries, file, statement, options) {
  return JSON.parse(tools(images, data, libraries, "sqlite3",
    ["-batch", "-bail", "-readonly", "-json", file, statement], options) || "[]");
}

function verifyDatabase(images, data, libraries, file = database, options) {
  assert.deepEqual(readSql(images, data, libraries, file, "PRAGMA integrity_check", options), [{ integrity_check: "ok" }]);
  assert.deepEqual(readSql(images, data, libraries, file, "PRAGMA foreign_key_check", options), []);
}

function backup(images, data, libraries, purpose) {
  assertOffline(data, libraries.originals, libraries.movies);
  const store = volume(purpose);
  const options = { backupMount: mount(store, "/backups") };
  docker(["run", "--rm", ...containerArgs("deployment-tools", data, libraries, options),
    "--user", "0:0", "--entrypoint", "chown", images["deployment-tools"], "1000:1000", "/backups"]);
  const output = tools(images, data, libraries, "sh", ["scripts/backup-sqlite.sh"], options);
  const file = output.match(/^SQLite backup written to (\/backups\/rip-dvd-[0-9TZ]+-[0-9a-f]{16}\.sqlite)$/mu)?.[1];
  assert.ok(file, "The maintenance image did not report a backup.");
  assert.equal(tools(images, data, libraries, "stat", ["-c", "%a", file], options), "600");
  verifyDatabase(images, data, libraries, immutableBackup(file), options);
  return { store, file };
}

function immutableBackup(file) {
  // SQLite's backup preserves the WAL header. The verified backup is a single
  // immutable file and needs no shared-memory sidecar, even on a read-only mount.
  return `file:${file}?immutable=1`;
}

function restore(images, data, libraries, snapshot) {
  assertOffline(data, libraries.originals, libraries.movies);
  const options = { backupMount: mount(snapshot.store, "/backups", true) };
  const source = immutableBackup(snapshot.file);
  verifyDatabase(images, data, libraries, source, options);
  const staged = "/data/restored.sqlite";
  tools(images, data, libraries, "sqlite3", ["-batch", "-bail", staged, `.restore ${source}`,
    "PRAGMA journal_mode=DELETE"], options);
  verifyDatabase(images, data, libraries, staged);
  // Replace only the SQLite file set. Original Disc Archives and the
  // inode-bound ownership namespace beside the database stay in place.
  tools(images, data, libraries, "sh", ["-ec", `
    if [ -e "$1" ]; then
      mkdir /data/rejected-database
      for suffix in '' -wal -shm -journal; do
        if [ -e "$1$suffix" ]; then mv "$1$suffix" /data/rejected-database/; fi
      done
    fi
    mv "$2" "$1"
  `, "restore", database, staged]);
  verifyDatabase(images, data, libraries);
}

function libraryDigests(images, data, libraries) {
  return tools(images, data, libraries, "sh", ["-ec", "sha256sum /media/originals/*.iso /media/movies/*.mkv"]);
}

function legacyRows(images, data, libraries) {
  const tables = ["original_disc_archives", "disc_selections", "media_items", "archive_jobs", "archive_requests",
    "encode_jobs", "encode_claim_snapshots", "encode_output_validations"].map((table) =>
    [table, readSql(images, data, libraries, database, `SELECT * FROM ${table} ORDER BY id`)]);
  const rows = Object.fromEntries(tables);
  rows.encode_jobs = rows.encode_jobs.map(({ catalog_binding: binding = null, requeue_generation: generation = 0, ...row }) => {
    // Both columns were added after the prior release. Historical jobs keep their original inputs.
    assert.equal(binding, null);
    assert.equal(generation, 0);
    return row;
  });
  return rows;
}

function stage(candidate, stack, libraries, { interrupt = false } = {}) {
  assertOffline(stack.data, libraries.originals, libraries.movies);
  tools(candidate, stack.data, libraries, "node", ["scripts/migrate-database.mjs"]);
  const plan = cli(candidate, stack.data, libraries, ["legacy-catalog-migration", "plan"]);
  assert.ok(plan.units.length > 0 && plan.units.every((unit) => !unit.applied));
  for (const [index, unit] of plan.units.entries()) {
    const args = ["legacy-catalog-migration", "apply", "--json", JSON.stringify(unit)];
    if (interrupt && index === 0) interruptCli(candidate, stack.data, libraries, args);
    assert.equal(cli(candidate, stack.data, libraries, args).unit.applied, true);
  }
  assert.deepEqual(cli(candidate, stack.data, libraries, ["legacy-catalog-migration", "plan"]).units,
    plan.units.map((unit) => ({ ...unit, applied: true })));
  return plan;
}

function verifyCandidate(candidate, stack, libraries, plan, baseline, ids) {
  assertOffline(stack.data, libraries.originals, libraries.movies);
  verifyDatabase(candidate, stack.data, libraries);
  assert.deepEqual(legacyRows(candidate, stack.data, libraries), baseline.rows);
  assert.equal(libraryDigests(candidate, stack.data, libraries), baseline.digests);
  const selections = plan.units.flatMap((unit) => unit.selections);
  assert.equal(selections.length, 5);
  const linked = selections.find((selection) => selection.selectionId === ids.selectionId);
  assert.equal(linked?.status, "linked", "Expected the proved legacy selection to be linked.");
  const { titleNumber, chapterStart, chapterEnd, effectiveAngle } = linked.playback;
  assert.deepEqual([titleNumber, chapterStart, chapterEnd, effectiveAngle], [1, 1, 1, 1]);
  for (const [id, reason] of [[ids.unprovedId, "unproved_main_feature"], [ids.tvSelectionId, "conflicting_mapping"],
    [ids.tvConflictId, "conflicting_mapping"], [ids.historicalSelectionId, "incomparable_fingerprint"]]) {
    const unresolved = selections.find(({ selectionId }) => selectionId === id);
    assert.equal(unresolved?.status, "unresolved");
    assert.equal(unresolved.reason, reason);
  }
  const links = readSql(candidate, stack.data, libraries, database, `
    SELECT selection_id, catalog_revision_id, outcome, catalogs.draft_revision,
           catalogs.completed_revision_id, dispositions.value AS disposition
    FROM legacy_catalog_selection_links AS links
    LEFT JOIN disc_catalog_revisions AS revisions ON revisions.id = links.catalog_revision_id
    LEFT JOIN disc_catalogs AS catalogs ON catalogs.disc_record_id = revisions.disc_record_id
    LEFT JOIN disc_catalog_dispositions AS dispositions ON dispositions.revision_id = revisions.id
  `);
  assert.equal(links.length, selections.length);
  for (const selection of selections) {
    const link = links.find(({ selection_id }) => selection_id === selection.selectionId);
    assert.ok(link, "The staged legacy selection link is missing.");
    assert.deepEqual(JSON.parse(link.outcome), selection);
    if (selection.status === "linked") {
      assert.ok(link.catalog_revision_id);
      assert.equal(link.catalog_revision_id, link.draft_revision);
      assert.equal(link.completed_revision_id, null);
      const disposition = JSON.parse(link.disposition);
      assert.equal(disposition.action, "map");
      assert.equal(disposition.mediaItemId, selection.mediaItemId);
      assert.equal(disposition.mappingId, selection.mappingId);
      assert.equal(disposition.source.kind, "chapter_range");
      assert.equal(disposition.source.layoutTitleId, ids.featureLayoutTitleId);
      assert.equal(disposition.source.chapterStart, chapterStart);
      assert.equal(disposition.source.chapterEnd, chapterEnd);
    } else {
      assert.equal(link.catalog_revision_id, null);
    }
  }
  tools(candidate, stack.data, libraries, "sh", ["-ec",
    'test -w /data; test ! -e /data/artwork/v1; : > /data/.synthetic-cutover-candidate']);
}

function receipts(images, data, libraries, key, file = database, options) {
  // The caller supplies either of the two fixed synthetic keys below.
  return readSql(images, data, libraries, file,
    `SELECT outcome FROM mutation_invocations WHERE key = '${key}' AND operation = 'disc_catalog.save'`, options);
}

async function repairForward(candidate, stack, libraries, fixtureIds, index, baseline) {
  const discId = fixtureIds.catalogIds[index];
  const lostResponse = index === 1;
  const key = lostResponse ? "synthetic-lost-response" : "synthetic-known-write";
  const show = ["disc-catalog", "show", discId];
  const suggestion = cli(candidate, stack.data, libraries, ["disc-catalog", "suggest", discId]);
  assert.equal(suggestion.status, "proposed");
  const args = ["disc-catalog", "save-movie", discId, "--key", key, "--json", JSON.stringify(suggestion.acceptance)];
  let response;
  if (lostResponse) {
    interruptCli(candidate, stack.data, libraries, args);
  } else {
    response = cli(candidate, stack.data, libraries, args);
    assert.equal(response.state, "completed");
  }
  // Stop and preserve the current state before inspecting the ambiguous write.
  await stop(candidate, stack, libraries);
  const preserved = backup(candidate, stack.data, libraries, key);
  assert.equal(libraryDigests(candidate, stack.data, libraries), baseline.digests);
  const [receipt, ...duplicates] = receipts(candidate, stack.data, libraries, key, immutableBackup(preserved.file), {
    backupMount: mount(preserved.store, "/backups", true),
  });
  assert.ok(receipt);
  assert.deepEqual(duplicates, []);
  const outcome = JSON.parse(receipt.outcome);
  assert.ok(outcome.completed?.id);

  await start(candidate, stack, libraries);
  assertInactiveOwnership(stack, fixtureIds.archiveId);
  const afterRestart = cli(candidate, stack.data, libraries, show);
  assert.equal(afterRestart.completedRevisionId, outcome.completed.id);
  assert.deepEqual(webJson(stack.running.web, `/api/disc-catalogs/${discId}`), afterRestart);
  const history = ["disc-catalog", "history", discId];
  const beforeReplay = cli(candidate, stack.data, libraries, history);
  assert.equal(beforeReplay.count, 1);
  assert.equal(beforeReplay.items[0].id, outcome.completed.id);
  const replay = cli(candidate, stack.data, libraries, args);
  for (const [name, value] of Object.entries(outcome)) assert.deepEqual(replay[name], value, name);
  if (response) assert.deepEqual(replay, response);
  assert.deepEqual(cli(candidate, stack.data, libraries, args), replay);
  assert.deepEqual(cli(candidate, stack.data, libraries, history), beforeReplay);
  console.log(lostResponse
    ? "Repaired forward after losing the post-commit response. Exact replay returned the retained outcome once."
    : "Repaired forward after an acknowledged write. The revision and receipt survived restart.");
}

async function verifyArtwork(candidate, stack, libraries, recordId) {
  const { data } = stack;
  const run = (...args) => cli(candidate, data, libraries, args, { artwork: true });
  const shell = (command, args = [], input) => tools(candidate, data, libraries, "sh",
    ["-ec", command, "synthetic-artwork", ...args], { input });
  const state = (value) => shell('printf %s "$1" > "$2/state"', [value, providerRoot]);
  const poster = "synthetic-tern-season.png";
  shell('mkdir "$1"', [providerRoot]);
  for (const file of ["artwork-upgrade-provider.mjs", poster, "synthetic-tern-logo.png"]) {
    shell('cat > "$1/$2"', [providerRoot, file], readFileSync(new URL(file, artworkFixtures)));
  }
  state("original");
  stack.artwork = true;
  await start(candidate, stack, libraries);
  const search = run("disc-identification", "search", recordId, "--query", "Synthetic Artwork Feature", "--source", "local");
  const match = search.local.candidates.find(({ title }) => title === "Synthetic Artwork Feature");
  assert.ok(match);
  run("disc-identification", "save", recordId, "--key", "synthetic-artwork-identify", "--json",
    JSON.stringify({ expectedDecisionRevision: 0, candidate: match.selection }));
  const options = run("artwork", "options", recordId);
  assert.equal(options.options.length, 1);
  const { media } = options.options[0];
  assert.match(media.versionId, /^[a-f0-9]{64}$/u);
  assert.equal(media.url, `/api/artwork/media/${media.versionId}`);
  const pin = run("artwork", "select", recordId, "--key", "synthetic-artwork-pin", "--json", JSON.stringify({
    expectedSubjectRevision: options.subjectRevision, expectedArtworkRevision: options.artworkRevision, versionId: media.versionId,
  })).choice;
  assert.deepEqual(pin, { kind: "poster", versionId: media.versionId });
  const expectedMedia = { contentType: "image/png", sha256: createHash("sha256")
    .update(readFileSync(new URL(poster, artworkFixtures))).digest("hex") };
  state("offline");
  await stop(candidate, stack, libraries);
  await start(candidate, stack, libraries);
  assert.deepEqual(run("artwork", "show", recordId).choice, pin);
  assert.deepEqual(webJson(stack.running.web, media.url, { digest: true }), expectedMedia);
  await stop(candidate, stack, libraries);

  shell('rm "$1"', [`/data/artwork/v1/${media.versionId.slice(0, 2)}/${media.versionId}`]);
  const { detectedDiscId, inspectionId } = JSON.parse(tools(candidate, data, libraries, "node",
    ["--input-type=module", "-", "intake"], { input: fixture }));
  // Keep the synthetic drive visible while the Archive Worker is stopped.
  await start(candidate, stack, libraries, ["web"]);
  const fallback = run("artwork", "options", recordId);
  assert.equal(fallback.discovery.state, "provider_unavailable");
  assert.equal(fallback.fallbackReason, "missing_file");
  assert.deepEqual(fallback.choice, pin);
  assert.deepEqual(webJson(stack.running.web, `/api/artwork/${recordId}?view=options`), fallback);
  webJson(stack.running.web, media.url, { status: 404, digest: true });
  const inspection = new URLSearchParams({ kind: "disc-inspections", id: inspectionId, view: "summary" });
  assert.equal(webJson(stack.running.web, `/api/operations?${inspection}`).item.status, "completed");
  const { archiveRequest } = run("submit-archive-request", "--detected-disc-id", detectedDiscId,
    "--key", "synthetic-artwork-outage-archive", "--json", JSON.stringify({ inspectionId, previousRequestId: null }));
  assert.equal(archiveRequest.status, "pending");
  run("cancel-archive-request", "--archive-request-id", archiveRequest.id, "--key", "synthetic-artwork-outage-cancel");
  state("changed");
  const changed = run("artwork", "options", recordId);
  assert.equal(changed.restoration.state, "different_bytes");
  assert.deepEqual(changed.choice, pin);
  webJson(stack.running.web, media.url, { status: 404, digest: true });
  state("original");
  const restored = run("artwork", "show", recordId);
  assert.equal(restored.restoration.state, "restored");
  assert.deepEqual(restored.choice, pin);
  state("offline");
  assert.deepEqual(webJson(stack.running.web, media.url, { digest: true }), expectedMedia);
  await stop(candidate, stack, libraries);
  console.log("Verified pinned artwork after restart, outage, missing bytes and digest-matched restoration with ordinary intake.");
}

async function rehearse(prior, candidate) {
  const libraries = { originals: volume("originals"), movies: volume("movies") };
  const legacy = { data: volume("legacy"), running: {} };
  // Fresh named volumes are initialized as root, then all operations run as the image user.
  ownFixtureVolumeRoots(prior, legacy.data, libraries, true);
  const ids = JSON.parse(tools(prior, legacy.data, libraries, "node", ["--input-type=module"],
    { input: fixture, writeLibraries: true }));
  await start(prior, legacy, libraries, ["web"]);
  assert.ok(readActiveWork(legacy).some((item) => item.id === ids.queuedJobId && item.status === "queued"));
  assert.throws(() => assertSettled(legacy), /unsettled work/u);
  cli(prior, legacy.data, libraries, ["encode-cancel", "--key", "synthetic-settle-encode", "--encode-job-id", ids.queuedJobId]);
  await start(prior, legacy, libraries, roles.slice(1));
  await settleImageWriter(prior, legacy, libraries, ids.archiveId);
  assertSettled(legacy);
  const legacyReview = ["catalog-review", "show", ids.archiveId];
  const review = cli(prior, legacy.data, libraries, legacyReview);
  cli(prior, legacy.data, libraries, ["archiving-settings", "set", "--key", "synthetic-restore-setting", "--enabled", "true"]);
  const settings = cli(prior, legacy.data, libraries, ["archiving-settings", "get"]);
  assert.equal(settings.automaticallyArchiveInsertedDvds, true);
  const legacyJob = ["inspect", "encode-jobs", ids.publishedJobId];
  const job = cli(prior, legacy.data, libraries, legacyJob).item;
  await stop(prior, legacy, libraries);
  const snapshot = backup(prior, legacy.data, libraries, "legacy-backup");
  const baseline = { rows: legacyRows(prior, legacy.data, libraries), digests: libraryDigests(prior, legacy.data, libraries) };
  console.log("Settled legacy work, stopped every runtime and verified the mode-0600 backup.");

  const failedPlan = stage(candidate, legacy, libraries);
  assert.throws(() => verifyCandidate(candidate, legacy, libraries, failedPlan, baseline,
    { ...ids, selectionId: "synthetic-missing-selection" }),
    /Expected the proved legacy selection to be linked/u);
  restore(prior, legacy.data, libraries, snapshot);
  assert.deepEqual(legacyRows(prior, legacy.data, libraries), baseline.rows);
  await start(prior, legacy, libraries);
  assertInactiveOwnership(legacy, ids.archiveId);
  assert.deepEqual(cli(prior, legacy.data, libraries, legacyReview), review);
  assert.deepEqual(cli(prior, legacy.data, libraries, ["archiving-settings", "get"]), settings);
  assert.deepEqual(cli(prior, legacy.data, libraries, legacyJob).item, job);
  assert.equal(libraryDigests(prior, legacy.data, libraries), baseline.digests);
  await stop(prior, legacy, libraries);
  console.log("Candidate migration passed. Injected offline verification failed. No-go restored the matched prior release.");

  const priorCopy = volume("prior-copy");
  ownFixtureVolumeRoots(prior, priorCopy, libraries);
  restore(prior, priorCopy, libraries, snapshot);
  const live = { data: legacy.data, running: {} };
  const plan = stage(candidate, live, libraries, { interrupt: true });
  assert.deepEqual(plan, failedPlan, "The dry run changed on a fresh copy of the same backup.");
  verifyCandidate(candidate, live, libraries, plan, baseline, ids);
  console.log("Candidate migration and offline verification passed. Go starts the matched replacement release.");
  await start(candidate, live, libraries);
  assertInactiveOwnership(live, ids.archiveId);
  assertSettled(live);
  const liveHolders = docker(["ps", "-aq", "--no-trunc", "--filter", `volume=${live.data}`]).stdout.trim().split("\n");
  assert.deepEqual(liveHolders.sort(), Object.values(live.running).sort());
  assert.deepEqual(cli(prior, priorCopy, libraries, legacyReview), review);
  docker(["run", "--rm", ...containerArgs("operator-cli", priorCopy, libraries),
    "--entrypoint", "sh", prior["operator-cli"], "-ec", "test -f /data/rip-dvd.sqlite; test ! -e /data/.synthetic-cutover-candidate"]);
  docker(["exec", live.running.web, "test", "-f", "/data/.synthetic-cutover-candidate"]);
  const history = cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "legacy-selections", "--history-id", ids.selectionId]);
  assert.equal(history.count, 1);
  assert.equal(history.items[0].migration?.status, "linked");
  assert.deepEqual(webJson(live.running.web,
    `/api/archive-reviews/${ids.archiveId}/history?collection=legacy-selections&historyId=${ids.selectionId}`), history);
  const forecast = plan.units.flatMap((unit) => unit.eligibility).find(({ archiveId }) => archiveId === ids.archiveId);
  assert.equal(forecast?.replacement, "cataloging_incomplete");
  const showReview = ["archive-review", "show", ids.archiveId];
  const reviewPath = `/api/archive-reviews/${ids.archiveId}`;
  const archiveReview = cli(candidate, live.data, libraries, showReview);
  assert.deepEqual(archiveReview.encodingReadiness, forecast.readiness);
  assert.deepEqual(webJson(live.running.web, reviewPath), archiveReview);
  for (const historyGroup of ["not_encoded", "re_encode"]) {
    const queue = cli(candidate, live.data, libraries, ["encode-queue", "--history-group", historyGroup,
      "--encoding-profile-id", job.encodingProfileId]);
    assert.deepEqual(queue.selections, []);
    const queueQuery = new URLSearchParams({ historyGroup, encodingProfileId: job.encodingProfileId });
    assert.deepEqual(webJson(live.running.web, `/api/encode-jobs?${queueQuery}`), queue);
  }
  const legacyMutation = cli(candidate, live.data, libraries,
    ["catalog-review", "archive-only", ids.archiveId, "--key", "synthetic-retired-cli-review"], { expectedStatus: 2 });
  assert.equal(legacyMutation.error?.code, "LEGACY_COMMAND_RETIRED");
  const retiredReview = webJson(live.running.web, `/api/catalog-reviews/${ids.archiveId}`, {
    body: { action: "archive_only", mutationKey: "synthetic-retired-http-review" }, status: 410,
  });
  assert.equal(retiredReview.error?.code, "LEGACY_CATALOG_REVIEW_RETIRED");
  const { draftRevisionId } = archiveReview.cataloging;
  assert.ok(draftRevisionId);
  const staleInput = { bindingId: ids.selectionId, completedRevisionId: draftRevisionId,
    encodingProfileId: job.encodingProfileId, outputPath: "/media/movies/synthetic-stale-binding.mkv" };
  const staleCli = cli(candidate, live.data, libraries, ["encode-enqueue", "--key", "synthetic-stale-cli-binding",
    "--binding-id", staleInput.bindingId, "--completed-revision-id", staleInput.completedRevisionId,
    "--encoding-profile-id", staleInput.encodingProfileId, "--output-path", staleInput.outputPath], { expectedStatus: 2 });
  assert.equal(staleCli.error?.code, "STALE_ENCODE_BINDING");
  const staleHttp = webJson(live.running.web, "/api/encode-jobs", {
    body: { ...staleInput, mutationKey: "synthetic-stale-http-binding" }, status: 409,
  });
  assert.equal(staleHttp.error?.code, staleCli.error.code);
  assert.deepEqual(cli(candidate, live.data, libraries, showReview), archiveReview);
  assert.deepEqual(legacyRows(candidate, live.data, libraries), baseline.rows);
  const jobHistory = cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]);
  assert.equal(jobHistory.count, 1);
  const jobHistoryPath = `/api/archive-reviews/${ids.archiveId}/history?collection=encode-jobs&historyId=${ids.publishedJobId}`;
  assert.deepEqual(webJson(live.running.web, jobHistoryPath), jobHistory);

  await repairForward(candidate, live, libraries, ids, 0, baseline);
  await repairForward(candidate, live, libraries, ids, 1, baseline);
  assert.deepEqual(cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]), jobHistory);
  assert.deepEqual(webJson(live.running.web, jobHistoryPath), jobHistory);
  await stop(candidate, live, libraries);
  await verifyArtwork(candidate, live, libraries, ids.artworkRecordId);
  assert.equal(libraryDigests(candidate, live.data, libraries), baseline.digests);
}

const revisions = process.argv.slice(2);
assert.equal(revisions.length, 2, "Usage: node scripts/smoke-offline-cutover.mjs PRIOR_COMMIT REPLACEMENT_COMMIT");
assert.notEqual(revisions[0], revisions[1], "Use distinct prior and replacement releases.");
try {
  const [prior, candidate] = revisions.map(loadRelease);
  console.log(`Prior release ${revisions[0]}. Candidate release ${revisions[1]}.`);
  console.log(`Disposable Docker resource label rip-dvd.cutover=${prefix}`);
  await rehearse(prior, candidate);
} finally {
  if (volumes.length > 0) {
    const ids = docker(["ps", "-aq", "--filter", `label=rip-dvd.cutover=${prefix}`]).stdout.trim();
    if (ids) docker(["container", "rm", "--force", ...ids.split("\n")]);
    docker(["volume", "rm", ...volumes]);
  }
}
