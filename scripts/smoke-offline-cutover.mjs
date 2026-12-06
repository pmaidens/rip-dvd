import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const roles = ["web", "archive-worker", "encode-worker", "notification-worker"];
const readinessLog = {
  "archive-worker": "Archive worker ready",
  "encode-worker": "Encode worker ready",
  "notification-worker": "Notification dispatcher started",
};
const database = "/data/rip-dvd.sqlite";
const mediaPaths = ["/media/originals/synthetic-feature.iso", "/media/movies/synthetic-published.mkv"];
const prefix = `rip-dvd-cutover-${randomUUID()}`;
const volumes = [];
const fixture = readFileSync(new URL("./validation/offline-cutover-fixture.mjs", import.meta.url), "utf8");
const ownershipProbe = readFileSync(new URL("./validation/offline-cutover-ownership.mjs", import.meta.url), "utf8");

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

function containerArgs(role, data, libraries, { writeLibraries = false, backupMount = [] } = {}) {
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

function cli(images, data, libraries, args, expectedStatus = 0) {
  const { stdout } = docker(["run", "--rm", ...containerArgs("operator-cli", data, libraries),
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

function webJson(web, path) {
  const source = `const response = await fetch(new URL(process.argv[1], "http://127.0.0.1:3000"), {
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  process.stdout.write(await response.text());`;
  return JSON.parse(docker(["exec", web, "node", "--input-type=module", "-e", source, path]).stdout);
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
      ...containerArgs(role, stack.data, libraries), images[role]]);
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
  await waitForReady(stack.running["notification-worker"], () => readClaims().length === 0);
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
  return tools(images, data, libraries, "sha256sum", mediaPaths);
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

function verifyCandidate(candidate, stack, libraries, plan, baseline, { selectionId, unprovedId, featureLayoutTitleId }) {
  assertOffline(stack.data, libraries.originals, libraries.movies);
  verifyDatabase(candidate, stack.data, libraries);
  assert.deepEqual(legacyRows(candidate, stack.data, libraries), baseline.rows);
  assert.equal(libraryDigests(candidate, stack.data, libraries), baseline.digests);
  const selections = plan.units.flatMap((unit) => unit.selections);
  assert.equal(selections.length, 2);
  const linked = selections.find((selection) => selection.selectionId === selectionId);
  assert.equal(linked?.status, "linked", "Expected the proved legacy selection to be linked.");
  const { titleNumber, chapterStart, chapterEnd, effectiveAngle } = linked.playback;
  assert.deepEqual([titleNumber, chapterStart, chapterEnd, effectiveAngle], [1, 1, 1, 1]);
  assert.equal(selections.find((selection) => selection.selectionId === unprovedId)?.reason, "unproved_main_feature");
  const links = readSql(candidate, stack.data, libraries, database, `
    SELECT selection_id, catalog_revision_id, outcome, catalogs.draft_revision,
           catalogs.completed_revision_id, dispositions.value AS disposition
    FROM legacy_catalog_selection_links AS links
    LEFT JOIN disc_catalog_revisions AS revisions ON revisions.id = links.catalog_revision_id
    LEFT JOIN disc_catalogs AS catalogs ON catalogs.disc_record_id = revisions.disc_record_id
    LEFT JOIN disc_catalog_dispositions AS dispositions ON dispositions.revision_id = revisions.id
  `);
  assert.equal(links.length, 2);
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
      assert.equal(disposition.source.layoutTitleId, featureLayoutTitleId);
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

async function rehearse(prior, candidate) {
  const libraries = { originals: volume("originals"), movies: volume("movies") };
  const legacy = { data: volume("legacy"), running: {} };
  // Fresh named volumes are initialized as root, then all operations run as the image user.
  docker(["run", "--rm", ...containerArgs("deployment-tools", legacy.data, libraries, { writeLibraries: true }),
    "--user", "0:0", "--entrypoint", "chown", prior["deployment-tools"], "1000:1000", "/data", "/media/originals", "/media/movies"]);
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
  const archiveReview = cli(candidate, live.data, libraries, ["archive-review", "show", ids.archiveId]);
  assert.deepEqual(archiveReview.encodingReadiness, forecast.readiness);
  const queue = cli(candidate, live.data, libraries, ["encode-queue", "--encoding-profile-id", job.encodingProfileId]);
  assert.deepEqual(queue.selections, []);
  const legacyMutation = cli(candidate, live.data, libraries,
    ["catalog-review", "archive-only", ids.archiveId, "--key", "synthetic-retired-review"], 2);
  assert.equal(legacyMutation.error?.code, "LEGACY_COMMAND_RETIRED");
  assert.deepEqual(cli(candidate, live.data, libraries, ["archive-review", "show", ids.archiveId]), archiveReview);
  const jobHistory = cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]);
  assert.equal(jobHistory.count, 1);

  await repairForward(candidate, live, libraries, ids, 0, baseline);
  await repairForward(candidate, live, libraries, ids, 1, baseline);
  assert.deepEqual(cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]), jobHistory);
  await stop(candidate, live, libraries);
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
