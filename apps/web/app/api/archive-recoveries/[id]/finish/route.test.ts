import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support.js";
import { seedDvdDiscVerificationFixture } from "../../../../../../operator-cli/src/dvd-disc-verification.test-support.js";
import { createDvdRecoveryReconciliationInspectionRoute } from "../reconciliation/route.js";
import { createDvdRecoveryFinishRoute } from "./route.js";

it("requires a stopped current checkpoint and replays Finish across public HTTP and JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  try {
    const seeded = await seedDvdDiscVerificationFixture(fixture);
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare("INSERT INTO dvd_recovery_handoffs (original_disc_archive_id, scratch_path) VALUES (?, ?)")
        .run(seeded.archive.id, fixture.originalsLibraryPath);
    } finally {
      sqlite.close();
    }
    const key = "00000000-0000-4000-8000-000000000601";
    const digest = seeded.manifest.manifestDigest;
    const cliArgs = ["archive-recovery", "finish", seeded.recoveryId, "--key", key,
      "--attempt-id", seeded.attemptId, "--checkpoint-digest"];
    const end = () => fixture.run([...cliArgs, digest]);
    const summary = () => fixture.run(["inspect", "original-disc-archives", seeded.archive.id, "--view", "summary"]);

    expect(await end()).toMatchObject({ exitCode: 2, result: { error: { code: "RECOVERY_FINISH_REJECTED" } } });
    const access = fixture.openAccess();
    try {
      const stop = access.archiveRecoveryWork.requestStop({
        mutationKey: "synthetic-stop-for-finish", archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId,
      });
      access.archiveRecoveryWork.completeStop({
        archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId, stopOperationId: stop.stopOperationId!,
      });
      expect(await summary()).toMatchObject({
        exitCode: 0, result: { item: { recovery: {
          availableActions: expect.arrayContaining([expect.objectContaining({ name: "finish", eligible: true })]),
        } } },
      });
      const request = (checkpointDigest: string, mutationKey = key) => createDvdRecoveryFinishRoute(new Request(
        `http://localhost:3000/api/archive-recoveries/${seeded.recoveryId}/finish`,
        {
          method: "POST",
          headers: { "content-type": "application/json", host: "localhost:3000", origin: "http://localhost:3000" },
          body: JSON.stringify({ mutationKey, attemptId: seeded.attemptId, checkpointDigest }),
        },
      ), seeded.recoveryId, () => access, () => "http://localhost:3000");
      const unreviewed = await request("a".repeat(64), "00000000-0000-4000-8000-000000000602");
      expect(unreviewed.status).toBe(409);
      expect(await unreviewed.json()).toMatchObject({
        error: { code: "STALE_RECOVERY_CHECKPOINT", currentIdentities: { checkpoint: { digest } } },
      });
      const result = await end();
      expect(result).toMatchObject({ exitCode: 0, result: {
        status: "requested", archiveRecoveryId: seeded.recoveryId, checkpointDigest: digest,
      } });
      const replay = await request(digest);
      expect(replay.status).toBe(202);
      expect(await replay.json()).toEqual(result.result);
      const stale = await request("a".repeat(64));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
      expect(await summary()).toMatchObject({
        exitCode: 0, result: { item: { recovery: {
          controls: { resume: { eligible: false, blockingReasons: expect.arrayContaining([
            expect.objectContaining({ code: "RECOVERY_FINISHED" }),
          ]) } },
          availableActions: expect.arrayContaining([
            expect.objectContaining({ name: "finish", eligible: false }),
            expect.objectContaining({ name: "reconcile", eligible: false }),
          ]),
        } } },
      });
      const reconciliation = await createDvdRecoveryReconciliationInspectionRoute(seeded.recoveryId, () => access);
      expect(reconciliation.status).toBe(200);
      const reconciliationState = await reconciliation.json();
      expect(reconciliationState).toMatchObject({
        action: { available: false, blockingReasons: [expect.objectContaining({ code: "RECOVERY_FINISHED" })] },
      });
      expect(await fixture.run(["archive-recovery", "inspect-reconciliation", seeded.recoveryId]))
        .toMatchObject({ exitCode: 0, result: reconciliationState });
      const listed = await fixture.run(["inspect", "archive-recoveries", seeded.recoveryId]);
      expect(listed.result).toMatchObject({ item: { publication: { status: "pending", failureCode: null } } });
    } finally {
      access.close();
    }
  } finally {
    fixture.dispose();
  }
});
