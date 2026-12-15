import type { ArchiveRecovery, DvdArchiveEvidenceHeader, DvdRecoveryHandoff } from "@rip-dvd/data-access";

export function dvdRecoveryFinished(handoff: DvdRecoveryHandoff | null) {
  return handoff !== null && (handoff.bindingDigest !== null || handoff.finishKey !== null);
}

export const DVD_RECOVERY_FINISHED_REASON = {
  code: "RECOVERY_FINISHED",
  message: "Archive Recovery has been finished for publication.",
};

export function describeDvdRecoveryHandoff(handoff: DvdRecoveryHandoff, recovery: ArchiveRecovery | null) {
  const status = handoff.bindingDigest !== null
    ? handoff.cleanupComplete ? "published" : "cleanup_pending"
    : handoff.failureCode !== null ? "retry_pending"
    : dvdRecoveryFinished(handoff) || recovery?.status === "completed" ? "pending" : "recovering";
  return { status, failureCode: handoff.failureCode } as const;
}

export function dvdRecoveryFinishAction(
  handoff: DvdRecoveryHandoff,
  recovery: ArchiveRecovery | null,
  checkpoint: DvdArchiveEvidenceHeader | null,
  reconciliationReady: boolean,
) {
  const blocked = dvdRecoveryFinished(handoff) || recovery?.status === "completed"
    ? DVD_RECOVERY_FINISHED_REASON
    : recovery?.status !== "stopped" || recovery.work !== null || checkpoint === null || !reconciliationReady
      ? { code: "RECOVERY_NOT_SETTLED", message: "Stop Archive Recovery and wait for the current checkpoint before finishing." }
      : null;
  return {
    name: "finish" as const,
    eligible: blocked === null,
    available: blocked === null,
    reason: blocked?.message ?? null,
    blockingReasons: blocked === null ? [] : [blocked],
    requiredInputs: ["mutationKey", "archiveRecoveryId", "attemptId", "checkpointDigest"],
    expectedInputs: checkpoint === null || recovery === null ? null : {
      archiveRecoveryId: recovery.id,
      attemptId: recovery.attemptId,
      checkpointDigest: checkpoint.currentManifestDigest,
    },
  };
}
