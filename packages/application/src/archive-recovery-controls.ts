import {
  DomainInvariantError,
  DvdCheckpointReadFault,
  RecordNotFoundError,
  dvdRecoveryStorageBlockingReason,
  type ArchiveRecovery,
  type ConsistentReadAccess,
  type DataAccess,
  type DvdArchiveEvidenceHeader,
  type DvdRecoveryReconciliation,
} from "@rip-dvd/data-access";
import { ArchiveImageOwnershipError, type ArchiveImageOwnership } from "@rip-dvd/worker-runtime";

import { dvdRecoveryResumeAction } from "./dvd-recovery-resume.js";
import { dvdRecoveryStopAction } from "./dvd-recovery-stop.js";

type CheckpointIdentity = Pick<DvdArchiveEvidenceHeader,
  "originalDiscArchiveId" | "currentManifestId" | "currentManifestRevision" | "currentManifestDigest">;
export type RecoveryCheckpointObservation = "verified" | "unconfirmed" | "fault" | "writer";

// An unavailable measurement must not hold up the rest of the observation.
const checkpointObservationTimeoutMs = 2_000;

export async function observeRecoveryCheckpoint(
  access: Pick<DataAccess, "readDvdCheckpoint">,
  header: CheckpointIdentity,
  ownership: ArchiveImageOwnership,
  signal?: AbortSignal,
): Promise<RecoveryCheckpointObservation> {
  const deadline = AbortSignal.timeout(checkpointObservationTimeoutMs);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const checkpoint = await access.readDvdCheckpoint(header.originalDiscArchiveId, ownership, { signal: readSignal, passive: true });
    signal?.throwIfAborted();
    if (deadline.aborted) return "unconfirmed";
    return checkpoint?.id === header.currentManifestId && checkpoint.revision === header.currentManifestRevision &&
      checkpoint.manifestDigest === header.currentManifestDigest ? "verified" : "unconfirmed";
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ArchiveImageOwnershipError && error.code === "WRITER_NOT_QUIESCENT") return "writer";
    if (deadline.aborted ||
      (error instanceof DvdCheckpointReadFault && error.code === "DVD_EVIDENCE_CHANGED_DURING_READ") ||
      error instanceof RecordNotFoundError) return "unconfirmed";
    if (error instanceof DomainInvariantError || error instanceof DvdCheckpointReadFault ||
      error instanceof ArchiveImageOwnershipError) return "fault";
    throw error;
  }
}

export function readArchiveRecoveryControls(
  access: ConsistentReadAccess,
  recovery: ArchiveRecovery,
  checkpoint: DvdArchiveEvidenceHeader | null,
  reconciliation: DvdRecoveryReconciliation | null,
  ownershipReasons: Parameters<typeof dvdRecoveryResumeAction>[0]["ownershipReasons"] = [],
) {
  const encodeJobs = access.encodeJobs.listActiveWorkForArchive(recovery.originalDiscArchiveId);
  const stop = dvdRecoveryStopAction(recovery, encodeJobs);
  const resume = dvdRecoveryResumeAction({
    recovery, checkpoint, reconciliation, ownershipReasons,
    storageReason: dvdRecoveryStorageBlockingReason(access.dvdRecoveryStorage.readCurrent()), encodeJobs,
  });
  const target = { kind: "archive-recoveries" as const, id: recovery.id, originalDiscArchiveId: recovery.originalDiscArchiveId };
  return {
    target,
    status: recovery.status,
    attemptId: recovery.attemptId,
    attemptOrdinal: recovery.attemptOrdinal,
    stopOperationId: recovery.stopOperationId,
    resumeOperationId: recovery.resumeOperationId,
    faultCode: recovery.faultCode,
    speedMode: recovery.speedMode,
    speedRequestResult: recovery.speedRequestResult,
    stop: {
      ...stop,
      target,
      applicable: recovery.status !== "completed" && recovery.status !== "stopped",
      review: "confirmation" as const,
    },
    resume: {
      ...resume,
      expectedInputs: resume.eligible ? resume.expectedInputs : null,
      target,
      applicable: recovery.status === "paused" || recovery.status === "stopped",
      review: "speed_choice" as const,
    },
  };
}

export type ArchiveRecoveryControls = ReturnType<typeof readArchiveRecoveryControls>;

export function verifyRecoveryControlCheckpoint(
  controls: ArchiveRecoveryControls,
  observation: RecoveryCheckpointObservation | undefined,
): ArchiveRecoveryControls {
  const { resume } = controls;
  if (!resume.eligible || observation === "verified") return controls;
  const reason = observation === "writer"
    ? { code: "WRITER_NOT_QUIESCENT", message: "The archive writer is not quiescent." }
    : { code: "CONSISTENCY_FAULT", message: "The current archive checkpoint could not be confirmed for Resume." };
  return { ...controls, resume: {
    ...resume, eligible: false, available: false, reason: reason.message, blockingReasons: [reason], expectedInputs: null,
  } };
}
