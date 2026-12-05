import { spawnSync } from "node:child_process";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createApplicationOperations, type DiscIntakeOverview } from "@rip-dvd/application";

import { seedDvdDiscVerificationFixture } from "./dvd-disc-verification.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

const fixtures: ReturnType<typeof createOperatorWorkflowFixture>[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

function invokeInNewProcess(
  fixture: ReturnType<typeof createOperatorWorkflowFixture>,
  args: readonly string[],
) {
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      RIP_DVD_DATABASE_PATH: fixture.databasePath,
      RIP_DVD_MEDIA_LIBRARY_PATH: fixture.mediaLibraryPath,
      RIP_DVD_ORIGINALS_LIBRARY_PATH: fixture.originalsLibraryPath,
    },
  });
  return {
    exitCode: result.status,
    result: JSON.parse(result.stdout) as unknown,
  };
}

it("exposes the same guarded controls in intake and saved archive details and observes Stop settlement", async () => {
  const fixture = createOperatorWorkflowFixture();
  fixtures.push(fixture);
  const seeded = await seedDvdDiscVerificationFixture(fixture);
  const summary = () => fixture.run(["inspect", "original-disc-archives", seeded.archive.id, "--view", "summary"]);
  const target = { kind: "archive-recoveries", id: seeded.recoveryId, originalDiscArchiveId: seeded.archive.id };
  const stopAction = {
    name: "stop", target, eligible: true,
    expectedInputs: { archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId },
  };
  const overview = await fixture.run(["disc-intake", "overview"]);
  expect(overview.exitCode).toBe(0);
  expect((overview.result as DiscIntakeOverview).drives.find(({ id }) => id === seeded.verificationDrive.id))
    .toMatchObject({ insertion: { archiveRecovery: { controls: { stop: stopAction } } } });
  expect(await summary()).toMatchObject({ exitCode: 0, result: { item: {
    recovery: { controls: { stop: stopAction } },
  } } });

  const args = ["archive-recovery", "stop", seeded.recoveryId, "--key", "synthetic-intake-stop", "--attempt-id", seeded.attemptId];
  const admission = await fixture.run(args);
  expect(admission).toMatchObject({ exitCode: 0, result: { operation: { status: "stopping", operationId: expect.any(String) } } });
  const access = fixture.openAccess();
  try {
    const pending = access.catalog.findArchiveRecoveryById(seeded.recoveryId)!;
    const stopOperationId = pending.stopOperationId!;
    expect(await summary()).toMatchObject({ result: { item: { recovery: { controls: {
      status: "stopping", stopOperationId, stop: { eligible: false },
    } } } } });
    access.archiveRecoveryWork.completeStop({
      archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId, stopOperationId,
    });
    expect(await summary()).toMatchObject({ result: { item: { recovery: { controls: {
      status: "stopped", stopOperationId, resume: {
        target, eligible: true, expectedInputs: {
          archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId,
          checkpointRevision: seeded.pointer.currentManifestRevision,
          checkpointDigest: seeded.pointer.currentManifestDigest,
          speedModes: ["normal", "low"],
        },
      },
    } } } } });
    const checkpoint = join(seeded.directory, "checkpoint.json");
    renameSync(checkpoint, `${checkpoint}.absent`);
    const unavailable = {
      eligible: false, expectedInputs: null,
      blockingReasons: [{ code: "CONSISTENCY_FAULT", message: expect.any(String) }],
    };
    const changed = await fixture.run(["disc-intake", "overview"]);
    expect(changed.exitCode).toBe(0);
    expect((changed.result as DiscIntakeOverview).drives.find(({ id }) => id === seeded.verificationDrive.id))
      .toMatchObject({ insertion: { archiveRecovery: { controls: { resume: unavailable } } } });
    expect(await summary()).toMatchObject({ result: { item: { recovery: { controls: { resume: unavailable } } } } });
    expect(invokeInNewProcess(fixture, args)).toEqual({ exitCode: 0, result: admission.result });
  } finally {
    access.close();
  }
});

it("replays a lost Stop response after process restart and attempt rotation", async () => {
  const fixture = createOperatorWorkflowFixture();
  fixtures.push(fixture);
  const seeded = await seedDvdDiscVerificationFixture(fixture);
  const mutationKey = "00000000-0000-4000-8000-000000000456";
  const args = [
    "archive-recovery",
    "stop",
    seeded.recoveryId,
    "--key",
    mutationKey,
    "--attempt-id",
    seeded.attemptId,
  ];
  const access = fixture.openAccess();
  const committed = createApplicationOperations(access).stopDvdRecovery({
    mutationKey,
    archiveRecoveryId: seeded.recoveryId,
    attemptId: seeded.attemptId,
  });
  access.close();
  const expected = JSON.parse(JSON.stringify(committed));

  expect(invokeInNewProcess(fixture, args)).toEqual({
    exitCode: 0,
    result: expected,
  });

  const database = new DatabaseSync(fixture.databasePath);
  database.prepare(`DELETE FROM archive_recovery_work
    WHERE archive_recovery_id = ?`).run(seeded.recoveryId);
  database.prepare(`UPDATE archive_recoveries SET
    attempt_id = ?, attempt_ordinal = 2, status = 'eligible',
    stop_operation_id = NULL, stop_requested_at = NULL, stopped_at = NULL,
    fault_code = NULL, updated_at = updated_at + 1
    WHERE id = ?`).run("synthetic-next-recovery-attempt", seeded.recoveryId);
  database.close();

  expect(invokeInNewProcess(fixture, args)).toEqual({
    exitCode: 0,
    result: expected,
  });
  expect(invokeInNewProcess(fixture, [
    ...args.slice(0, -1),
    "synthetic-next-recovery-attempt",
  ])).toMatchObject({
    exitCode: 2,
    result: { error: { code: "MUTATION_KEY_CONFLICT" } },
  });
  expect(invokeInNewProcess(fixture, [
    ...args.slice(0, 3),
    "--key",
    "00000000-0000-4000-8000-000000000457",
    "--attempt-id",
    seeded.attemptId,
  ])).toMatchObject({
    exitCode: 2,
    result: {
      error: {
        code: "STALE_RECOVERY_ATTEMPT",
        currentIdentities: {
          archiveRecoveryId: seeded.recoveryId,
          attemptId: "synthetic-next-recovery-attempt",
        },
      },
    },
  });
}, 20_000);
