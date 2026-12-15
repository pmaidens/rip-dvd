import { ARCHIVE_JOB_LEASE_DURATION_MS, type DataAccess, type DvdRecoveryHandoff, type RunningArchiveJob, type ArchiveJobId, type OriginalDiscArchiveId } from "@rip-dvd/data-access";
import { defaultArchiveImageOwnership, type inspectLinuxStorage, type ArchiveImageOwnership } from "@rip-dvd/worker-runtime";

import type { DvdCopyRunner } from "./dvd-archiver.js";
import { runDurableWorkPoller } from "./durable-work-poller.js";
import { reconcileDvdInitialArchiveForArchiveJob } from "./dvd-initial-save.js";
import { defaultDvdRescueWorkspaceLock } from "./dvd-rescue-workspace-lock.js";
import { publishDvdRecoveryHandoff, type DvdRecoveryHandoffFaultPoint } from "./dvd-recovery-handoff.js";
import {
  cleanupDvdRecoveryScratch, DvdScratchFault,
  dvdScratchInitialImagePath, dvdScratchInitialImageExists, dvdScratchInitialIntentExists,
  pinDvdRecoveryScratch, readDvdScratchJob, releaseEmptyDvdScratchReservation,
  requireDvdRecoveryScratch,
} from "./dvd-recovery-scratch.js";

type HandoffWorkerInput = {
  access: DataAccess;
  scratchPath: string;
  originalsLibraryPath: string;
  signal: AbortSignal;
  archiveImageOwnership?: ArchiveImageOwnership;
  inspectDestination?: typeof inspectLinuxStorage;
  assertScratch?(archiveId: string): void;
  fault?(point: DvdRecoveryHandoffFaultPoint): void | Promise<void>;
};

export async function handoffSettledDvdRecovery(input: HandoffWorkerInput, handoff: DvdRecoveryHandoff) {
  const archiveId = handoff.originalDiscArchiveId;
  const ready = (current: DvdRecoveryHandoff) => {
    const recovery = input.access.catalog.findArchiveRecovery(archiveId);
    if (recovery === null || recovery.work !== null) return null;
    return recovery.status === "completed" ||
      (recovery.status === "stopped" && current.finishKey !== null) ? recovery : null;
  };
  if (handoff.cleanupComplete || ready(handoff) === null) return;
  if (handoff.scratchPath !== input.scratchPath) throw new Error("DVD recovery scratch mount changed.");
  const ownership = input.archiveImageOwnership ?? defaultArchiveImageOwnership;
  const archive = input.access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0];
  if (!archive) throw new Error("Missing staged DVD archive.");
  const assertScratch = () => input.assertScratch?.(archiveId);
  assertScratch();

  await ownership.withWriter({
    archiveId,
    imagePath: handoff.bindingDigest === null ? archive.archivePath : null,
    originalsLibraryPath: input.scratchPath,
    signal: input.signal,
    task: async handle => {
      assertScratch();
      const current = input.access.dvdRecoveryHandoffs.find(archiveId);
      if (!current || current.cleanupComplete || current.bindingDigest !== handoff.bindingDigest) return;
      const recovery = ready(current);
      if (recovery === null) return;
      const latestReconciliation = input.access.dvdRecoveryReconciliations.findLatestForRecovery(recovery.id);
      if (latestReconciliation !== null && latestReconciliation.status !== "completed") {
        throw new Error("DVD recovery checkpoint requires reconciliation.");
      }
      const header = input.access.catalog.findDvdArchiveEvidenceHeader(archiveId);
      if (header === null ||
          (recovery.status === "completed" && header.unrecoveredSourceRanges.length !== 0) ||
          (current.finishKey !== null &&
            (header.currentManifestDigest !== current.finishCheckpointDigest || recovery.attemptId !== current.finishAttemptId))) {
        throw new Error("DVD recovery checkpoint changed before publication.");
      }
      let committedBindingDigest: string;
      const assertOwned = () => {
        handle.signal.throwIfAborted();
        handle.assertOwned();
      };
      await publishDvdRecoveryHandoff({
        ...input, archive, header, jobs: input.access.archiveJobs.listForArchive(archiveId),
        assertImageOwnership: assertOwned, assertScratch,
        committedBindingDigest: current.bindingDigest,
        commit(archivePath, bindingDigest) {
          input.access.dvdRecoveryHandoffs.commit({
            id: archiveId, checkpointDigest: header.currentManifestDigest, archivePath, bindingDigest,
          });
          committedBindingDigest = bindingDigest;
        },
        async cleanupSource(binding) {
          await cleanupDvdRecoveryScratch({
            root: input.scratchPath, archiveId, jobId: header.sourceArchiveJobId,
            sourceImage: binding.sourceImage, sizeBytes: binding.sizeBytes, assertOwned, assertScratch,
          });
          input.access.dvdRecoveryHandoffs.completeCleanup(archiveId, committedBindingDigest);
        },
      });
    },
  });
}

export async function pollDvdRecoveryHandoffs(input: HandoffWorkerInput & {
  runner: DvdCopyRunner;
  workerId: string;
  requireScratch?: typeof requireDvdRecoveryScratch;
}) {
  const { root, assertMounted } = await pinDvdRecoveryScratch(input.scratchPath, input.requireScratch);
  const pending = input.access.dvdRecoveryHandoffs.listRetained();
  if (pending.length === 0) {
    const active = await readDvdScratchJob(root);
    if (active === null) return false;
    const jobId = active.jobId as ArchiveJobId;
    const assertScratch = () => assertMounted(`dvd-${jobId}`);
    assertScratch();
    const claim = input.access.archiveJobs.find(jobId);
    if (claim === null || claim.status === "aborted") {
      return releaseEmptyDvdScratchReservation(root, jobId, () => {
        const current = input.access.archiveJobs.find(jobId);
        return current === null || current.status === "aborted";
      }, assertScratch);
    }
    if (claim.status !== "running" || claim.evidenceFormat !== "dvd-recovery-evidence-v1") {
      throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    }
    const outputPath = dvdScratchInitialImagePath(root, active.jobId);
    const runningClaim = claim as RunningArchiveJob;
    if (input.access.archiveJobs.isCancellationRequested(runningClaim)) {
      const ownership = input.archiveImageOwnership ?? defaultArchiveImageOwnership;
      await ownership.withInitialPublicationWriter({
        archiveId: `dvd-${jobId}` as OriginalDiscArchiveId,
        originalsLibraryPath: root, imagePath: outputPath, signal: input.signal,
        task: async handle => input.runner.withDeviceInactive(active.devicePath, () => {
          handle.assertOwned();
          assertScratch();
          if (input.runner.isActive(active.devicePath, outputPath)) {
            throw new Error("The cancelled DVD copy is still active.");
          }
          const expired = Date.now() - claim.updatedAt.getTime() >= ARCHIVE_JOB_LEASE_DURATION_MS;
          if (expired) input.access.archiveJobs.finalizeExpiredCancellation(runningClaim);
          else input.access.archiveJobs.abort(runningClaim, "Cancelled DVD initial copy");
        }),
      });
      return true;
    }
    if (!await dvdScratchInitialIntentExists(root, active.jobId)) {
      if (Date.now() - claim.updatedAt.getTime() >= ARCHIVE_JOB_LEASE_DURATION_MS &&
          await dvdScratchInitialImageExists(root, active.jobId)) {
        throw new DvdScratchFault("DVD_SCRATCH_INTERRUPTED_INITIAL_COPY");
      }
      return false;
    }
    await reconcileDvdInitialArchiveForArchiveJob({
      access: input.access, claim: runningClaim,
      originalsLibraryPath: root, recoveryScratchPath: root, signal: input.signal,
      archiveImageOwnership: input.archiveImageOwnership,
      exclusion: defaultDvdRescueWorkspaceLock, workerId: input.workerId,
      authorizeMutation: assertScratch,
      writer: { devicePath: active.devicePath, outputPath, runner: input.runner },
    });
    return true;
  }
  for (const handoff of pending) {
    try {
      await handoffSettledDvdRecovery({
        ...input, scratchPath: root, assertScratch: assertMounted,
      }, handoff);
    } catch (error) {
      if (input.signal.aborted) throw error;
      const code = error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code : "DVD_HANDOFF_RETRY_REQUIRED";
      input.access.dvdRecoveryHandoffs.recordFailure(handoff.originalDiscArchiveId, code);
      throw error;
    }
  }
  return false;
}

export function runDvdRecoveryHandoffWorker(input: Parameters<typeof pollDvdRecoveryHandoffs>[0] & {
  intervalMs: number;
  log(message: string): void;
}) {
  return runDurableWorkPoller({
    ...input,
    async poll() {
      try {
        return await pollDvdRecoveryHandoffs(input);
      } catch (error) {
        if (!(error instanceof DvdScratchFault)) throw error;
        input.log(error.message);
        return false;
      }
    },
    pollFailureMessage: "DVD recovery handoff is waiting for its scratch mount, a stable checkpoint, or a transfer retry.",
    waitFailureMessage: "DVD recovery handoff worker wait failed",
  });
}
