import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { seedCommittedArchiveEvidence } from "../../../../../../operator-cli/src/archive-evidence.test-support.js";
import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support.js";
import { seedDvdDiscVerificationFixture } from "../../../../../../operator-cli/src/dvd-disc-verification.test-support.js";
import { readArchiveReviewRoute } from "../../../archive-reviews/http.js";
import { createPreviousDiscsRoute } from "../../../disc-intake/previous/route.js";
import { createDiscIntakeRoute } from "../../../disc-intake/route.js";
import { createOperationsResponse } from "../../../operations/route.js";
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
      const httpSummary = async () => {
        const response = await createOperationsResponse(access, new Request(
          `http://localhost:3000/api/operations?kind=original-disc-archives&id=${seeded.archive.id}&view=summary`,
        ));
        expect(response.status).toBe(200);
        return await response.json();
      };
      const stop = access.archiveRecoveryWork.requestStop({
        mutationKey: "synthetic-stop-for-finish", archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId,
      });
      access.archiveRecoveryWork.completeStop({
        archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId, stopOperationId: stop.stopOperationId!,
      });
      const stopped = { item: { recovery: {
        publication: { status: "recovering", failureCode: null },
        availableActions: expect.arrayContaining([expect.objectContaining({
          name: "finish", eligible: true, expectedInputs: {
            archiveRecoveryId: seeded.recoveryId, attemptId: seeded.attemptId, checkpointDigest: digest,
          },
        })]),
      } } };
      expect(await summary()).toMatchObject({ exitCode: 0, result: stopped });
      expect(await httpSummary()).toMatchObject(stopped);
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
      const pending = { item: { recovery: {
          publication: { status: "pending", failureCode: null },
          controls: { resume: { eligible: false, blockingReasons: expect.arrayContaining([
            expect.objectContaining({ code: "RECOVERY_FINISHED" }),
          ]) } },
          availableActions: expect.arrayContaining([
            expect.objectContaining({ name: "finish", eligible: false }),
            expect.objectContaining({ name: "reconcile", eligible: false }),
          ]),
      } } };
      expect(await summary()).toMatchObject({ exitCode: 0, result: pending });
      expect(await httpSummary()).toMatchObject(pending);
      const intake = { drives: expect.arrayContaining([expect.objectContaining({
        insertion: expect.objectContaining({
          originalDiscArchive: expect.objectContaining({ id: seeded.archive.id, publication: pending.item.recovery.publication }),
        }),
        presentation: expect.objectContaining({ status: expect.objectContaining({ code: "archive_publication_pending" }) }),
      })]) };
      expect(await fixture.run(["disc-intake", "overview"])).toMatchObject({ exitCode: 0, result: intake });
      expect(await (await createDiscIntakeRoute(() => access)).json()).toMatchObject(intake);
      const review = { archive: { id: seeded.archive.id, publication: pending.item.recovery.publication } };
      expect(await fixture.run(["archive-review", "show", seeded.archive.id])).toMatchObject({ exitCode: 0, result: review });
      const reviewResponse = await readArchiveReviewRoute(
        new Request(`http://localhost:3000/api/archive-reviews/${seeded.archive.id}`),
        { view: "show", id: seeded.archive.id }, () => access, () => fixture.originalsLibraryPath,
      );
      expect(reviewResponse.status).toBe(200);
      expect(await reviewResponse.json()).toMatchObject(review);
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

it("keeps a clean DVD in Previous discs until its publication and cleanup finish", async () => {
  const fixture = createOperatorWorkflowFixture();
  try {
    const { archive } = await seedCommittedArchiveEvidence(fixture, [], false, true);
    const database = new DatabaseSync(fixture.databasePath);
    try {
      database.prepare("UPDATE archive_recoveries SET status = 'completed' WHERE original_disc_archive_id = ?").run(archive.id);
      database.prepare("INSERT INTO dvd_recovery_handoffs (original_disc_archive_id, scratch_path) VALUES (?, ?)")
        .run(archive.id, fixture.originalsLibraryPath);
    } finally {
      database.close();
    }
    const access = fixture.openAccess();
    try {
      for (const inspection of access.discInspections.list({ currentOnly: true })) {
        access.discInspections.clearCurrent({ opticalDriveId: inspection.opticalDriveId });
      }
      const request = new Request("http://localhost:3000/api/disc-intake/previous");
      const assertPrevious = async (status: { code: string; attention: boolean } | null) => {
        const httpResponse = await createPreviousDiscsRoute(request, () => access);
        expect(httpResponse.status).toBe(200);
        const http = await httpResponse.json() as { items: { target: { id: string } }[] };
        const command = await fixture.run(["disc-intake", "previous"]);
        expect(command).toMatchObject({ exitCode: 0, result: http });
        const item = http.items.find(({ target }) => target.id === archive.id);
        if (status === null) expect(item).toBeUndefined();
        else expect(item).toMatchObject({
          target: { kind: "original-disc-archives", id: archive.id },
          reason: { code: status.code }, attention: status.attention,
        });
      };
      await assertPrevious({ code: "archive_publication_pending", attention: false });
      access.dvdRecoveryHandoffs.recordFailure(archive.id, "DVD_HANDOFF_RETRY_REQUIRED");
      await assertPrevious({ code: "archive_publication_retry", attention: true });
      const bindingDigest = "b".repeat(64);
      access.dvdRecoveryHandoffs.commit({
        id: archive.id, archivePath: archive.archivePath, checkpointDigest: access.catalog.findDvdArchiveEvidenceHeader(archive.id)!.currentManifestDigest,
        bindingDigest,
      });
      await assertPrevious({ code: "archive_publication_cleanup", attention: false });
      access.dvdRecoveryHandoffs.completeCleanup(archive.id, bindingDigest);
      await assertPrevious(null);
    } finally {
      access.close();
    }
  } finally {
    fixture.dispose();
  }
});
