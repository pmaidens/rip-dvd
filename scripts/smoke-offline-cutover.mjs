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

function docker(args, { input, expectedStatus = 0 } = {}) {
  const { status, signal, error, stdout, stderr } = spawnSync("docker", args, {
    encoding: "utf8", input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (error || status !== expectedStatus) {
    throw new Error(`docker ${args[0]} exited with ${signal ?? status} (expected ${expectedStatus})\n${stderr}\n${stdout}`, { cause: error });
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
  return [
    "--label", `rip-dvd.cutover=${prefix}`, "--network", "none", "--pull", "never",
    "--env", `RIP_DVD_DATABASE_PATH=${database}`,
    "--env", "RIP_DVD_ARCHIVE_DEVICE_PATH=/dev/null",
    "--env", "RIP_DVD_WEB_TRUSTED_ORIGIN=http://127.0.0.1:3000",
    ...mount(data, "/data"), ...backupMount,
    ...mount(libraries.originals, "/media/originals", !(writeLibraries || role === "archive-worker")),
    ...mount(libraries.movies, "/media/movies", !(writeLibraries || role === "encode-worker")),
  ];
}

function tools(images, data, libraries, executable, args, options = {}) {
  return docker(["run", "--rm", "-i", ...containerArgs("deployment-tools", data, libraries, options),
    "--entrypoint", executable, images["deployment-tools"], ...args], options).stdout.trim();
}

function cli(images, data, libraries, args) {
  const { stdout } = docker(["run", "--rm", ...containerArgs("operator-cli", data, libraries),
    images["operator-cli"], ...args]);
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
  const { stdout, stderr } = docker(["run", "--rm", ...containerArgs("operator-cli", data, libraries),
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
        return (logs + stderr).includes(readinessLog[role]);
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

function assertOffline(...volumeNames) {
  for (const name of volumeNames) {
    assert.equal(docker(["ps", "-q", "--filter", `volume=${name}`]).stdout.trim(), "",
      `A running container still has access to ${name}.`);
  }
}

function stop(stack, libraries) {
  assertSettled(stack);
  const ids = Object.values(stack.running);
  docker(["stop", "--timeout", "10", ...ids]);
  for (const [role, id] of Object.entries(stack.running)) {
    const { State: state } = inspect(id);
    assert.equal(state.Running, false);
    assert.equal(state.OOMKilled, false);
    assert.ok(state.ExitCode === 0 || (role === "web" && state.ExitCode === 143),
      `${role} did not stop cleanly (exit ${state.ExitCode}).`);
  }
  // These private volumes are the only access to the file set. The stopped
  // container PID namespaces also ended any inherited helpers and open handles.
  assertOffline(stack.data, libraries.originals, libraries.movies);
  stack.running = {};
  return ids;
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
  assert.deepEqual(readSql(images, data, libraries, database, `
    SELECT id FROM encode_jobs
    WHERE partial_cleanup_claim_token IS NOT NULL OR publication_pending OR publication_completion_pending
  `), [], "Encode output writers or their cleanup have not settled.");
  const store = volume(purpose);
  const options = { backupMount: mount(store, "/backups") };
  docker(["run", "--rm", ...containerArgs("deployment-tools", data, libraries, options),
    "--user", "0:0", "--entrypoint", "chown", images["deployment-tools"], "1000:1000", "/backups"]);
  const output = tools(images, data, libraries, "sh", ["scripts/backup-sqlite.sh"], options);
  const file = output.match(/^SQLite backup written to (\/backups\/rip-dvd-[0-9TZ]+-[0-9a-f]{16}\.sqlite)$/mu)?.[1];
  assert.ok(file, "The maintenance image did not report a backup.");
  assert.equal(tools(images, data, libraries, "stat", ["-c", "%a", file], options), "600");
  verifyDatabase(images, data, libraries, file, options);
  return { store, file };
}

function restore(images, data, libraries, snapshot) {
  assertOffline(data, libraries.originals, libraries.movies);
  const options = { backupMount: mount(snapshot.store, "/backups", true) };
  verifyDatabase(images, data, libraries, snapshot.file, options);
  tools(images, data, libraries, "sh", ["-ec", 'test ! -e "$1"; sqlite3 -batch -bail "$1" ".restore $2"',
    "restore", database, snapshot.file], options);
  verifyDatabase(images, data, libraries);
}

function libraryDigests(images, data, libraries) {
  return tools(images, data, libraries, "sha256sum", mediaPaths);
}

function legacyRows(images, data, libraries) {
  return ["original_disc_archives", "disc_selections", "media_items", "archive_jobs", "archive_requests",
    "encode_jobs", "encode_claim_snapshots", "encode_output_validations"].map((table) =>
    readSql(images, data, libraries, database, `SELECT * FROM ${table} ORDER BY id`));
}

function stage(candidate, stack, libraries, snapshot, { interrupt = false } = {}) {
  restore(candidate, stack.data, libraries, snapshot);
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

function verifyCandidate(candidate, stack, libraries, plan, baseline, selectionId, unprovedId) {
  assertOffline(stack.data, libraries.originals, libraries.movies);
  verifyDatabase(candidate, stack.data, libraries);
  assert.deepEqual(legacyRows(candidate, stack.data, libraries), baseline.rows);
  assert.equal(libraryDigests(candidate, stack.data, libraries), baseline.digests);
  tools(candidate, stack.data, libraries, "sh", ["-ec",
    'test -w /data; test ! -e /data/artwork/v1; : > /data/.synthetic-cutover-candidate']);
  const selections = plan.units.flatMap((unit) => unit.selections);
  assert.equal(selections.length, 2);
  const linked = selections.find((selection) => selection.selectionId === selectionId);
  assert.equal(linked?.status, "linked", "Expected the proved legacy selection to be linked.");
  const { titleNumber, chapterStart, chapterEnd, effectiveAngle } = linked.playback;
  assert.deepEqual([titleNumber, chapterStart, chapterEnd, effectiveAngle], [1, 1, 1, 1]);
  assert.equal(selections.find((selection) => selection.selectionId === unprovedId)?.reason, "unproved_main_feature");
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
  stop(stack, libraries);
  const preserved = backup(candidate, stack.data, libraries, key);
  assert.equal(libraryDigests(candidate, stack.data, libraries), baseline.digests);
  const [receipt, ...duplicates] = receipts(candidate, stack.data, libraries, key, preserved.file, {
    backupMount: mount(preserved.store, "/backups", true),
  });
  assert.ok(receipt);
  assert.deepEqual(duplicates, []);
  const outcome = JSON.parse(receipt.outcome);
  assert.ok(outcome.completed?.id);

  await start(candidate, stack, libraries);
  const afterRestart = cli(candidate, stack.data, libraries, show);
  assert.equal(afterRestart.completed?.id, outcome.completed.id);
  assert.deepEqual(webJson(stack.running.web, `/api/disc-catalogs/${discId}`), afterRestart);
  const history = ["disc-catalog", "history", discId];
  const beforeReplay = cli(candidate, stack.data, libraries, history);
  assert.equal(beforeReplay.count, 1);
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
    "--user", "0:0", "--entrypoint", "chown", prior["deployment-tools"], "1000:1000", "/media/originals", "/media/movies"]);
  const ids = JSON.parse(tools(prior, legacy.data, libraries, "node", ["--input-type=module"],
    { input: fixture, writeLibraries: true }));
  await start(prior, legacy, libraries, ["web"]);
  assert.ok(readActiveWork(legacy).some((item) => item.id === ids.queuedJobId && item.status === "queued"));
  assert.throws(() => assertSettled(legacy), /unsettled work/u);
  cli(prior, legacy.data, libraries, ["encode-cancel", "--key", "synthetic-settle-encode", "--encode-job-id", ids.queuedJobId]);
  await start(prior, legacy, libraries, roles.slice(1));
  assertSettled(legacy);
  const legacyReview = ["catalog-review", "show", ids.archiveId];
  const review = cli(prior, legacy.data, libraries, legacyReview);
  const settings = cli(prior, legacy.data, libraries, ["archiving-settings", "get"]);
  const priorContainers = stop(legacy, libraries);
  const snapshot = backup(prior, legacy.data, libraries, "legacy-backup");
  const baseline = { rows: legacyRows(prior, legacy.data, libraries), digests: libraryDigests(prior, legacy.data, libraries) };
  console.log("Settled legacy work, stopped every runtime and verified the mode-0600 backup.");

  const rejected = { data: volume("rejected"), running: {} };
  const failedPlan = stage(candidate, rejected, libraries, snapshot);
  assert.throws(() => verifyCandidate(candidate, rejected, libraries, failedPlan, baseline, "synthetic-missing-selection", ids.unprovedId),
    /Expected the proved legacy selection to be linked/u);
  assertOffline(rejected.data);
  const restored = { data: volume("restored"), running: {} };
  restore(prior, restored.data, libraries, snapshot);
  assert.deepEqual(legacyRows(prior, restored.data, libraries), baseline.rows);
  await start(prior, restored, libraries);
  assert.deepEqual(cli(prior, restored.data, libraries, legacyReview), review);
  assert.deepEqual(cli(prior, restored.data, libraries, ["archiving-settings", "get"]), settings);
  assert.equal(libraryDigests(prior, restored.data, libraries), baseline.digests);
  priorContainers.push(...stop(restored, libraries));
  console.log("No-go after offline verification failed. The matched prior release read the restored backup.");

  const live = { data: volume("candidate"), running: {} };
  const plan = stage(candidate, live, libraries, snapshot, { interrupt: true });
  assert.deepEqual(plan, failedPlan, "The dry run changed on a fresh copy of the same backup.");
  verifyCandidate(candidate, live, libraries, plan, baseline, ids.selectionId, ids.unprovedId);
  console.log("Go after offline verification passed. Starting the matched replacement release.");
  await start(candidate, live, libraries);
  assertSettled(live);
  const liveHolders = docker(["ps", "-q", "--no-trunc", "--filter", `volume=${live.data}`]).stdout.trim().split("\n");
  assert.deepEqual(liveHolders.sort(), Object.values(live.running).sort());
  for (const id of priorContainers) {
    assert.ok(inspect(id).Mounts.every(({ Name }) => Name !== live.data), "A prior runtime can mount the live database.");
  }
  docker(["run", "--rm", ...containerArgs("operator-cli", restored.data, libraries),
    "--entrypoint", "sh", prior["operator-cli"], "-ec", "test -f /data/rip-dvd.sqlite; test ! -e /data/.synthetic-cutover-candidate"]);
  docker(["exec", live.running.web, "test", "-f", "/data/.synthetic-cutover-candidate"]);
  const history = cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "legacy-selections", "--history-id", ids.selectionId]);
  assert.equal(history.count, 1);
  assert.deepEqual(webJson(live.running.web,
    `/api/archive-reviews/${ids.archiveId}/history?collection=legacy-selections&historyId=${ids.selectionId}`), history);
  const jobHistory = cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]);
  assert.equal(jobHistory.count, 1);

  await repairForward(candidate, live, libraries, ids, 0, baseline);
  await repairForward(candidate, live, libraries, ids, 1, baseline);
  assert.deepEqual(cli(candidate, live.data, libraries, ["archive-review", "history", ids.archiveId,
    "--collection", "encode-jobs", "--history-id", ids.publishedJobId]), jobHistory);
  stop(live, libraries);
  assert.equal(libraryDigests(candidate, live.data, libraries), baseline.digests);
}

const revisions = process.argv.slice(2);
assert.equal(revisions.length, 2, "Usage: node scripts/smoke-offline-cutover.mjs PRIOR_COMMIT REPLACEMENT_COMMIT");
assert.notEqual(revisions[0], revisions[1], "Use distinct prior and replacement releases.");
try {
  await rehearse(...revisions.map(loadRelease));
} finally {
  if (volumes.length > 0) {
    const ids = docker(["ps", "-aq", "--filter", `label=rip-dvd.cutover=${prefix}`]).stdout.trim();
    if (ids) docker(["container", "rm", "--force", ...ids.split("\n")]);
    docker(["volume", "rm", ...volumes]);
  }
}
