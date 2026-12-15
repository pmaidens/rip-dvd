import {
  RecordNotFoundError,
  type ArchiveRecovery,
  type ArchiveRecoveryId,
  type DataAccess,
  type DvdRecoveryHandoff,
  type DvdRecoveryReconciliation,
} from "@rip-dvd/data-access";
import { visibleArchiveRecovery } from "./archive-recovery-view.js";
import { dvdRecoveryFinished, DVD_RECOVERY_FINISHED_REASON } from "./dvd-recovery-handoff.js";

function visibleReconciliation(record: DvdRecoveryReconciliation) {
  const {
    claimToken: _claimToken,
    ...visible
  } = record;
  return {
    ...visible,
    claimedAt: record.claimedAt?.toISOString() ?? null,
    startedAt: record.startedAt?.toISOString() ?? null,
    completedAt: record.completedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function reconciliationContext(
  access: DataAccess,
  archiveRecoveryId: ArchiveRecoveryId,
) {
  const recovery = access.catalog.findArchiveRecoveryById(archiveRecoveryId);
  if (recovery === null) {
    throw new RecordNotFoundError("archive recovery", archiveRecoveryId);
  }
  return recovery;
}

export function dvdRecoveryReconciliationBlockingReasons(
  recovery: Pick<ArchiveRecovery, "status" | "work">,
  latest: Pick<DvdRecoveryReconciliation, "status"> | null,
  handoff: DvdRecoveryHandoff | null = null,
) {
  if (dvdRecoveryFinished(handoff) || (handoff !== null && recovery.status === "completed")) {
    return [DVD_RECOVERY_FINISHED_REASON];
  }
  const active = latest?.status === "queued" || latest?.status === "running";
  const recoveryPassReserved = recovery.status === "running" ||
    recovery.status === "stopping" ||
    ((recovery.status === "eligible" || recovery.status === "paused" ||
        recovery.status === "waiting_for_disc") &&
      recovery.work?.status === "requested");
  return [
    ...(active ? [{
        code: "RECONCILIATION_ACTIVE",
        message: "A DVD recovery reconciliation is already active.",
      }] : []),
    ...(recoveryPassReserved ? [{
      code: "RECOVERY_PASS_ACTIVE",
      message:
        "The retained DVD recovery pass must be stopped before reconciliation.",
    }] : []),
  ];
}

function reconciliationRequirement(recovery: ArchiveRecovery, latest: DvdRecoveryReconciliation | null) {
  if (latest?.status === "failed" && latest.failureCode !== null) {
    return {
      code: latest.failureCode,
      message: "The last reconciliation left a checkpoint fault. Resolve the fault and reconcile again before using the checkpoint.",
    };
  }
  const stopCheckpointReconciled = latest?.status === "completed" && latest.completedAt !== null &&
    latest.completedAt >= recovery.updatedAt;
  if (recovery.status === "faulted" && recovery.stopOperationId !== null &&
      recovery.faultCode !== null && !stopCheckpointReconciled) {
    return {
      code: recovery.faultCode,
      message: "Recovery Stop could not settle the archive. Reconcile the checkpoint to finish checking the saved source.",
    };
  }
  if (recovery.work?.status === "claimed" && (recovery.status === "faulted" || recovery.pauseReason === "storage_fault")) {
    return {
      code: recovery.faultCode ?? "RECOVERY_STORAGE_FAULT",
      message: "A Recovery pass still has work reserved after a fault. Reconcile the checkpoint to settle the interrupted update.",
    };
  }
  return null;
}

export function inspectDvdRecoveryReconciliation(
  access: DataAccess,
  archiveRecoveryId: ArchiveRecoveryId,
) {
  const recovery = reconciliationContext(access, archiveRecoveryId);
  const latest = access.dvdRecoveryReconciliations.findLatestForRecovery(
    recovery.id,
  );
  const blockingReasons = dvdRecoveryReconciliationBlockingReasons(
    recovery,
    latest,
    access.dvdRecoveryHandoffs?.find(recovery.originalDiscArchiveId) ?? null,
  );
  return {
    archiveRecovery: visibleArchiveRecovery(recovery),
    requirement: reconciliationRequirement(recovery, latest),
    checkpoint: access.catalog.findDvdArchiveEvidenceHeader(
      recovery.originalDiscArchiveId,
    ),
    reconciliation: latest === null ? null : visibleReconciliation(latest),
    action: {
      name: "reconcile",
      available: blockingReasons.length === 0,
      blockingReasons,
      expectedInputs: {
        archiveRecoveryId: recovery.id,
      },
    },
  };
}

export function requestDvdRecoveryReconciliation(
  access: DataAccess,
  input: {
    mutationKey: string;
    archiveRecoveryId: ArchiveRecoveryId;
  },
) {
  reconciliationContext(access, input.archiveRecoveryId);
  return {
    reconciliation: visibleReconciliation(
      access.dvdRecoveryReconciliations.submit(input),
    ),
  };
}
