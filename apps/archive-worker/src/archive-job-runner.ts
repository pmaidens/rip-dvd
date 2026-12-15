import { randomUUID } from "node:crypto";
import type { ArchiveJobId, DataAccess } from "@rip-dvd/data-access";
import {
  ARCHIVE_JOB_LEASE_DURATION_MS,
  assertDvdRecoveryEvidenceAdmissionAvailable,
  DvdRecoveryEvidenceAdmissionClosedError,
} from "@rip-dvd/data-access";
import { decodeDvdTitleMap } from "@rip-dvd/data-access/dvd-scan";

import type { OpticalDriveHardware } from "./archive-worker-contracts.js";
import { runDvdInitialArchiveJob } from "./dvd-initial-save.js";
import type { DvdInitialCopyRunner } from "./dvd-initial-copy.js";
import {
  DvdScratchFault, dvdScratchInitialImageExists, dvdScratchInitialImagePath,
  dvdScratchInitialIntentExists, pinDvdRecoveryScratch, readDvdScratchJob, reserveDvdRecoveryScratch,
} from "./dvd-recovery-scratch.js";
import { confirmAuthorizedDrive } from "./authorized-optical-drive.js";
import type { CompletedDiscInspection } from "./disc-inspection-runner.js";
import type { DvdSalvageValidator } from "./dvd-salvage-validator.js";
import type { DvdCompletenessProver } from "./dvd-completeness-prover.js";
import type { DvdGeometryValidator } from "./dvd-geometry-validator.js";
import type { DvdEndpointProver } from "./dvd-endpoint-prover.js";
import type { DvdRescueWorkspaceLock } from "./dvd-rescue-workspace-lock.js";
import {
  DvdArchiveReadFailureError,
  preserveDvdArchive,
  quarantinePublishedArchive,
  type DvdCopyRunner,
} from "./dvd-archiver.js";

export interface RunArchiveJobOptions {
  access: DataAccess;
  completed: CompletedDiscInspection;
  configuredCanonicalPath: string;
  completenessProver?: DvdCompletenessProver;
  copyRunner: DvdCopyRunner & Partial<DvdInitialCopyRunner>;
  geometryValidator?: DvdGeometryValidator;
  endpointProver?: DvdEndpointProver;
  hardware: OpticalDriveHardware;
  dvdRecoveryScratchPath?: string;
  log(message: string): void;
  originalsLibraryPath: string;
  rescueWorkspaceLock: DvdRescueWorkspaceLock;
  salvageValidator?: DvdSalvageValidator;
  signal: AbortSignal;
  workerId: string;
}

export async function runArchiveJob({
  access,
  completed,
  configuredCanonicalPath,
  completenessProver,
  copyRunner,
  dvdRecoveryScratchPath,
  geometryValidator,
  endpointProver,
  hardware,
  log,
  originalsLibraryPath,
  rescueWorkspaceLock,
  salvageValidator,
  signal,
  workerId,
}: RunArchiveJobOptions): Promise<void> {
  const { binding, inspection, mediaGeneration } = completed;
  if (inspection.detectedDiscId === null || inspection.totalBytes === null) {
    return;
  }
  const archiveSizeBytes = inspection.totalBytes;
  const disc = access.catalog.listDetectedDiscs(undefined, {
    ids: [inspection.detectedDiscId],
  })[0];
  const scanData = disc === undefined ? null : decodeDvdTitleMap(disc.scanData);
  if (disc === undefined || scanData === null) {
    throw new Error("Completed Disc Inspection has invalid catalog findings");
  }
  const verifySourceWithSignal = async (sourceSignal: AbortSignal) => {
    await confirmAuthorizedDrive({
      access, configuredCanonicalPath, expected: binding.drive, hardware,
      phase: "DVD persistence", signal: sourceSignal,
    });
    await hardware.confirmOpticalDrive(binding, sourceSignal);
    if (await hardware.observeMediaGeneration(binding, sourceSignal) !== mediaGeneration) {
      throw new Error("DVD medium changed during archiving");
    }
  };
  const requestForDisc = access.archiveRequests.findRelevantForDetectedDisc(disc.id);
  if (requestForDisc && requestForDisc.evidenceFormat !== null) {
    const copyInitial = copyRunner.copyInitial?.bind(copyRunner);
    // The rollout gate controls new admissions. A durably admitted job can
    // still finish its reserved work even when fresh admissions are paused.
    let reservation;
    let scratch: Awaited<ReturnType<typeof pinDvdRecoveryScratch>>;
    if (requestForDisc.status === "pending") {
      try {
        assertDvdRecoveryEvidenceAdmissionAvailable(requestForDisc.evidenceFormat);
      } catch (error) {
        if (error instanceof DvdRecoveryEvidenceAdmissionClosedError) return;
        throw error;
      }
      if (copyInitial === undefined || endpointProver === undefined) {
        throw new Error("Owned DVD initial copying is unavailable.");
      }
      const jobId = randomUUID() as ArchiveJobId;
      scratch = await pinDvdRecoveryScratch(dvdRecoveryScratchPath);
      reservation = await reserveDvdRecoveryScratch({
        root: scratch.root, assertScratch: () => scratch.assertMounted(`dvd-${jobId}`),
        jobId, sizeBytes: archiveSizeBytes, devicePath: binding.drive.devicePath,
        hasRetainedHandoff: () => access.dvdRecoveryHandoffs.listRetained().length !== 0,
      }, () => {
        signal.throwIfAborted();
        return access.archiveJobs.startForInspection(inspection.id, workerId, {
          jobId, archiveRequestId: requestForDisc.id,
        });
      });
    } else if (requestForDisc.status === "running" && dvdRecoveryScratchPath !== undefined) {
      scratch = await pinDvdRecoveryScratch(dvdRecoveryScratchPath);
      const { root } = scratch;
      const active = await readDvdScratchJob(root);
      if (active === null) return;
      scratch.assertMounted(`dvd-${active.jobId}`);
      const claim = access.archiveJobs.find(active.jobId as ArchiveJobId);
      if (claim?.status !== "running" || claim.claimToken === null ||
          claim.evidenceFormat !== requestForDisc.evidenceFormat ||
          claim.archiveRequestId !== requestForDisc.id || claim.discInspectionId !== inspection.id ||
          claim.updatedAt.getTime() > Date.now() - ARCHIVE_JOB_LEASE_DURATION_MS) return;
      if (active.devicePath !== binding.drive.devicePath || active.sizeBytes !== archiveSizeBytes) return;
      if (await dvdScratchInitialIntentExists(root, active.jobId)) return;
      if (await dvdScratchInitialImageExists(root, active.jobId)) {
        throw new DvdScratchFault("DVD_SCRATCH_INTERRUPTED_INITIAL_COPY");
      }
      reservation = {
        claim: { ...claim, status: claim.status, claimToken: claim.claimToken },
        root, outputPath: dvdScratchInitialImagePath(root, active.jobId),
      };
    } else return;
    if (reservation === null || reservation === undefined) return;
    if (copyInitial === undefined || endpointProver === undefined) {
      throw new Error("Owned DVD initial copying is unavailable.");
    }
    const { root: scratchPath, outputPath, claim } = reservation;
    const authorizeMutation = () => scratch.assertMounted(`dvd-${claim.id}`);
    authorizeMutation();
    await runDvdInitialArchiveJob({
      access, claim, originalsLibraryPath: scratchPath, recoveryScratchPath: scratchPath,
      exclusion: rescueWorkspaceLock, signal, workerId, authorizeMutation,
      writer: { runner: copyRunner, devicePath: binding.drive.devicePath, outputPath },
      boundary: {
        runner: { copyInitial, waitForInactive: copyRunner.waitForInactive.bind(copyRunner) }, outputPath, sizeBytes: archiveSizeBytes,
        devicePath: binding.drive.devicePath, expectedTitleMap: scanData,
        endpointProver, completenessProver, signal,
        authorizeCopy: verifySourceWithSignal, authorizeBoundaryProbe: verifySourceWithSignal,
        onProgress: () => {},
      },
    });
    return;
  }
  signal.throwIfAborted();
  const claim = access.archiveJobs.startForInspection(inspection.id, workerId);
  if (!claim) return;
  if (claim.evidenceFormat !== null) {
    throw new Error("Archive Job has no admitted DVD recovery scratch reservation.");
  }
  const request = access.archiveRequests.find(claim.archiveRequestId);
  if (request === null) throw new Error("Archive Job has no Archive Request");
  const claimController = new AbortController();
  const archiveSignal = AbortSignal.any([signal, claimController.signal]);
  const heartbeat = setInterval(() => {
    try {
      access.archiveJobs.renewClaim(claim);
    } catch (error) {
      claimController.abort(error);
    }
  }, Math.floor(ARCHIVE_JOB_LEASE_DURATION_MS / 3));
  heartbeat.unref();
  const cancellationPoll = setInterval(() => {
    try {
      if (access.archiveJobs.isCancellationRequested(claim)) {
        claimController.abort(
          new Error("Archive Request cancellation requested"),
        );
      }
    } catch (error) {
      claimController.abort(error);
    }
  }, 1_000);
  cancellationPoll.unref();

  const authorizeClaim = () => {
    archiveSignal.throwIfAborted();
    if (access.archiveJobs.isCancellationRequested(claim)) {
      const cancellation = new Error(
        "Archive Request cancellation requested",
      );
      claimController.abort(cancellation);
      archiveSignal.throwIfAborted();
    }
    access.archiveJobs.renewClaim(claim);
    archiveSignal.throwIfAborted();
  };
  const verifySource = () => verifySourceWithSignal(archiveSignal);
  const revalidateReadFailure = async () => {
    authorizeClaim();
    await verifySource();
    authorizeClaim();
  };

  try {
    await rescueWorkspaceLock.withLock({
      fingerprint: disc.fingerprint,
      originalsLibraryPath,
      signal: archiveSignal,
      task: async () => {
        authorizeClaim();
        const preserved = await preserveDvdArchive({
          archiveRequest: request,
          authorizeCopy: async () => {
            authorizeClaim();
            await verifySource();
            archiveSignal.throwIfAborted();
          },
          authorizeMutation: authorizeClaim,
          completenessProver,
          devicePath: binding.drive.devicePath,
          expectedTitleMap: scanData,
          fingerprint: disc.fingerprint,
          geometryValidator,
          originalsLibraryPath,
          runner: copyRunner,
          endpointProver,
          salvageValidator,
          revalidateReadFailure,
          signal: archiveSignal,
          sizeBytes: archiveSizeBytes,
          onProgress: (progress) => {
            access.archiveJobs.updateProgress(claim, progress);
          },
          verifySource,
        });
        try {
          authorizeClaim();
          const boundaryEvidence =
            preserved.correctedBoundaryEvidence ??
            preserved.normalBoundaryEvidence;
          if (boundaryEvidence === undefined) {
            throw new Error("DVD endpoint proof is unavailable");
          }
          access.archiveJobs.publish(claim, {
            archivePath: preserved.archivePath,
            boundaryEvidence,
            integrityEvidence: preserved.integrityEvidence,
            sizeBytes: preserved.sizeBytes,
          });
          try {
            await preserved.finalizePublication?.();
          } catch (cleanupError) {
            const cleanupMessage =
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError);
            log(`Completed DVD rescue cleanup deferred: ${cleanupMessage}`);
          }
        } catch (error) {
          try {
            await quarantinePublishedArchive(
              preserved.archivePath,
              preserved.archiveFilesystemIdentity,
            );
          } catch (quarantineError) {
            const quarantineMessage =
              quarantineError instanceof Error
                ? quarantineError.message
                : String(quarantineError);
            log(
              `Published DVD archive cleanup deferred: ${quarantineMessage}`,
            );
          }
          throw error;
        }
      },
    });
  } catch (caughtError) {
    let error = caughtError;
    let cancellationRequested =
      archiveSignal.aborted &&
      archiveSignal.reason instanceof Error &&
      archiveSignal.reason.message === "Archive Request cancellation requested";
    let readFailure = error instanceof DvdArchiveReadFailureError
      ? error
      : null;
    if (readFailure !== null && !cancellationRequested) {
      try {
        await revalidateReadFailure();
      } catch (revalidationError) {
        error = revalidationError;
        readFailure = null;
        cancellationRequested =
          archiveSignal.aborted &&
          archiveSignal.reason instanceof Error &&
          archiveSignal.reason.message ===
            "Archive Request cancellation requested";
      }
    }
    const message = signal.aborted
      ? "Archive interrupted"
      : error instanceof Error
        ? error.message.slice(0, 500)
        : String(error).slice(0, 500);
    try {
      if (cancellationRequested) {
        access.archiveJobs.abort(claim, "Archive cancelled by operator");
      } else if (readFailure !== null) {
        const evidence = readFailure.readFailure;
        const commonEvidence = {
          stage: readFailure.stage,
          classifierVersion: evidence.classifierVersion,
          failingLba: evidence.informationLba ?? evidence.requestedLba,
          requestedBlockCount: evidence.requestedBlockCount,
          retryCount: evidence.retryOrdinal,
          scsiStatus: evidence.scsiStatus,
          hostStatus: evidence.hostStatus,
          driverStatus: evidence.driverStatus,
          senseKey: evidence.senseKey,
          asc: evidence.asc,
          ascq: evidence.ascq,
        };
        const terminalJob = access.archiveJobs.failWithReadFailure(claim, {
          ...commonEvidence,
          category: evidence.category,
        });
        cancellationRequested = terminalJob.status === "aborted";
      } else {
        const terminalJob = access.archiveJobs.fail(claim, message);
        cancellationRequested = terminalJob.status === "aborted";
      }
    } catch (failureError) {
      const failureMessage = failureError instanceof Error
        ? failureError.message
        : String(failureError);
      log(`Archive Job failure state could not be persisted: ${failureMessage}`);
    }
    if (signal.aborted) {
      throw error;
    }
    log(
      cancellationRequested
        ? `DVD archive cancelled for ${binding.drive.devicePath}`
        : `DVD archive failed for ${binding.drive.devicePath}: ${message}`,
    );
  } finally {
    clearInterval(heartbeat);
    clearInterval(cancellationPoll);
  }
}
