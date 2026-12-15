import type {
  ArchiveJob,
  ArchiveRecovery,
  ArchiveRequest,
  ArchiveRequestWaitingStatus,
  DiscInspection,
  DvdArchiveEvidenceHeader,
  DvdDiscVerification,
} from "@rip-dvd/data-access";
import { archiveJobProgressPhase } from "./archive-job-timing.js";
import { assessArchiveProgress } from "./archive-progress-health.js";
import type { describeDvdRecoveryHandoff } from "./dvd-recovery-handoff.js";

type Tone = "neutral" | "active" | "saved" | "fault";
type Condition = {
  code: string;
  label: string;
  tone: Tone;
  active: boolean;
  attention: boolean;
};

function condition(code: string, label: string, tone: Tone, { active = false, attention = false } = {}): Condition {
  return { code, label, tone, active, attention };
}

export const intakeConditions = {
  disabled: condition("drive_disabled", "Disabled", "neutral"),
  disconnected: condition("drive_disconnected", "Drive disconnected", "fault", { attention: true }),
  empty: condition("drive_empty", "Ready for a disc", "neutral"),
  unknown: condition("insertion_unknown", "Insertion not yet observed", "neutral"),
  ready: condition("ready_to_archive", "Ready to archive", "neutral"),
  saved: condition("archive_saved", "Archive saved", "saved"),
  staged: condition("archive_staged", "Archive staged", "saved"),
  recoveryStoppedForFinish: condition("recovery_stopped_for_finish", "Recovery stopped. Review remaining gaps.", "active", { attention: true }),
  associationFault: condition("association_unavailable", "Archive association unavailable", "fault", { attention: true }),
  checkpointFault: condition("checkpoint_unavailable", "Archive checkpoint unavailable", "fault", { attention: true }),
  recoveryStateFault: condition("recovery_unavailable", "Archive Recovery unavailable", "fault", { attention: true }),
  reconciling: condition("recovery_reconciling", "Recovery checkpoint reconciliation pending", "active"),
  recoveryUnfinished: condition("recovery_unfinished", "Archive Recovery unfinished", "active"),
  reconciliationFault: condition("reconciliation_failed", "Recovery checkpoint reconciliation failed", "fault", { attention: true }),
  recoveryCheckpointConflict: condition("recovery_checkpoint_conflict", "Recovery completion disagrees with the checkpoint", "fault", { attention: true }),
  recoveryStopping: condition("recovery_stopping", "Recovery stopping", "active", { active: true }),
  sourceWarning: condition("source_continuity_risk", "Source-Continuity Risk", "active", { attention: true }),
  completedSourceWarning: condition("source_continuity_risk", "Recovery complete: source warning", "active", { attention: true }),
};

export function inspectionCondition(inspection: DiscInspection, inserted: boolean): Condition | null {
  if (inspection.manualRetryRequestedAt !== null) {
    return condition("inspection_retry_requested", "Retry inspection requested", "active");
  }
  if (inspection.status === "failed") {
    return condition("inspection_failed", "Disc Inspection failed", "fault", { attention: true });
  }
  if (inspection.status !== "running") return null;
  if (inspection.phase === "retry_wait") {
    return condition("inspection_retry_waiting", "Inspection retry waiting", "active");
  }
  if (!inserted) return condition("checking_insertion", "Checking for a disc", "active");
  if (inspection.phase === "settling") {
    return condition("inspection_settling", "Settling disc", "active", { active: true });
  }
  return condition("inspecting", "Inspecting disc", "active", { active: true });
}

const jobPhaseLabels = {
  preparing: "Preparing archive",
  copying: "Archiving",
  verifying: "Validating archive",
  finalizing: "Saving archive",
} satisfies Record<ArchiveJob["progressPhase"], string>;

export function requestConditions(
  request: ArchiveRequest,
  latestJob: ArchiveJob | null,
  waiting: ArchiveRequestWaitingStatus | null,
  observedAt: Date,
): Condition[] {
  switch (request.status) {
    case "fulfilled":
      return [];
    case "cancelled":
      return [condition("archive_cancelled", "Archive cancelled", "neutral")];
    case "needs_attention":
      return [condition("archive_failed", "Archive failed", "fault", { attention: true })];
    case "pending":
      if (waiting?.code === "source_continuity_unavailable") {
        return [condition("archive_source_continuity_unavailable", "Archive source continuity unavailable", "active", { attention: true })];
      }
      if (waiting?.code === "dvd_recovery_evidence_admission_closed") {
        return [condition("archive_admission_closed", "Archive Request unavailable", "fault", { attention: true })];
      }
      if (waiting?.code !== "ready_for_archive_worker") {
        return [condition("archive_waiting_for_disc", "Waiting for disc", "active", { attention: true })];
      }
      return latestJob
        ? [condition("archive_retry_requested", "Retry archive requested", "active")]
        : [condition("archive_queued", "Waiting to archive", "active")];
    case "running":
    case "cancellation_requested": {
      const cancelling = request.status === "cancellation_requested";
      const runningJob = latestJob?.status === "running" ? latestJob : null;
      const label = cancelling ? "Cancelling archive" :
        runningJob ? jobPhaseLabels[archiveJobProgressPhase(runningJob)] : "Archive Request running";
      const activity = condition(cancelling ? "archive_cancelling" : "archiving", label, "active", { active: true });
      if (!cancelling && runningJob?.evidenceFormat === null && assessArchiveProgress(runningJob, observedAt).status === "not_advancing") {
        return [activity, condition("archive_not_advancing", "Not advancing", "active", { attention: true })];
      }
      return [activity];
    }
  }
}

export function recoveryConditions(
  recovery: ArchiveRecovery,
  verification: DvdDiscVerification | null,
  checkpoint: DvdArchiveEvidenceHeader | null,
): Condition[] {
  const conditions: Condition[] = [];
  const working = recovery.work?.attemptId === recovery.attemptId && recovery.work.status === "claimed";
  switch (recovery.status) {
    case "eligible":
      conditions.push(condition("recovery_queued", "Archive saved; Recovery queued", "active"));
      break;
    case "running":
      conditions.push(working
        ? condition("recovery_running", "Archive Recovery", "active", { active: true })
        : condition("recovery_queued", "Archive saved; Recovery queued", "active"));
      break;
    case "waiting_for_disc":
      // A current verification supplies the waiting/executing state until its result arrives.
      if (verification?.status !== "queued" && verification?.status !== "running") {
        conditions.push(condition("recovery_waiting_for_disc", "Recovery waiting for disc", "active", { attention: true }));
      }
      break;
    case "paused":
      conditions.push(recovery.pauseReason === "storage_fault"
        ? condition("recovery_storage_fault", "Recovery paused: storage fault", "fault", { attention: true })
        : condition("recovery_no_progress", "Recovery paused: no progress", "active", { attention: true }));
      break;
    case "stopping":
      // Stop fences verification; a fenced verifier does not create a failure.
      return [intakeConditions.recoveryStopping];
    case "stopped":
      if (!checkpoint || checkpoint.unrecoveredSourceRanges.length > 0) {
        conditions.push(condition("recovery_stopped", "Recovery stopped", "active", { attention: true }));
      }
      break;
    case "completed":
      if (checkpoint && checkpoint.currentManifestRevision > 1) {
        conditions.push(condition("recovery_complete", "Recovery complete", "saved"));
      }
      break;
    case "faulted":
      conditions.push(condition("recovery_fault", "Recovery fault", "fault", { attention: true }));
      break;
  }
  const verificationStatus = verificationCondition(verification);
  return verificationStatus ? [verificationStatus, ...conditions] : conditions;
}

export function publicationCondition(publication: ReturnType<typeof describeDvdRecoveryHandoff>): Condition | null {
  switch (publication.status) {
    case "recovering": return null;
    case "pending": return condition("archive_publication_pending", "Publication pending", "active");
    case "retry_pending": return condition("archive_publication_retry", "Publication awaiting retry", "fault", { attention: true });
    case "cleanup_pending": return condition("archive_publication_cleanup", "Archive published. Cleanup pending.", "active");
    case "published": return condition("archive_published", "Archive published", "saved");
  }
}

export function verificationCondition(verification: DvdDiscVerification | null): Condition | null {
  if (verification?.status === "running") {
    return condition("verification_running", "Verifying recovery disc", "active", { active: true });
  }
  if (verification?.status === "queued") {
    return condition("verification_waiting", "Recovery verification waiting", "active");
  }
  if (verification?.outcome === "mismatch") {
    return condition("verification_mismatch", "Recovery disc does not match", "active", { attention: true });
  }
  if (verification?.status === "failed") {
    return condition("verification_failed", "Recovery disc verification failed", "active", { attention: true });
  }
  if (verification?.outcome === "inconclusive") {
    return condition("verification_inconclusive", "Recovery disc verification inconclusive", "active", { attention: true });
  }
  return null;
}

function percentFloor(numerator: number, denominator: number, scale: number) {
  return Number(BigInt(numerator) * BigInt(scale) / BigInt(denominator));
}

export function archivingMetric(job: ArchiveJob) {
  const extent = job.copyExtent;
  const measured = extent && Number.isSafeInteger(extent.requestedBytes) && extent.requestedBytes > 0 &&
    Number.isSafeInteger(extent.processedBytes) && extent.processedBytes >= 0 && extent.processedBytes <= extent.requestedBytes;
  return {
    kind: "archiving" as const,
    label: "Archiving",
    percent: measured ? Math.min(99, percentFloor(extent.processedBytes, extent.requestedBytes, 100)) : null,
    unavailableReason: measured ? null : "copy_extent_unavailable" as const,
    processedBytes: measured ? extent.processedBytes : null,
    requestedBytes: measured ? extent.requestedBytes : null,
  };
}

export function recoveredMetric(checkpoint: DvdArchiveEvidenceHeader | null, hasRecoveryEvidence: boolean) {
  const accepted = checkpoint?.acceptedEndLbaExclusive ?? 0;
  const unresolved = checkpoint?.unrecoveredSourceRanges.reduce((total, range) => total + range.sectorCount, 0) ?? 0;
  const measured = checkpoint && Number.isSafeInteger(accepted) && accepted > 0 &&
    Number.isSafeInteger(unresolved) && unresolved >= 0 && unresolved <= accepted;
  return {
    kind: "source_recovered" as const,
    label: "Source recovered",
    percent: measured ? percentFloor(accepted - unresolved, accepted, 1000) / 10 : null,
    unavailableReason: measured ? null : hasRecoveryEvidence ? "checkpoint_unavailable" as const : "no_recovery_evidence" as const,
    acceptedExtentSectorCount: measured ? accepted : null,
    unresolvedSectorCount: measured ? unresolved : null,
  };
}

export function passAttempted(recovery: ArchiveRecovery) {
  const work = recovery.work;
  if (!work || work.attemptId !== recovery.attemptId) return null;
  const { passInitialUnrecoveredSectorCount: initial, passObservationCount: attempted } = work;
  if (initial === null || attempted === null || initial <= 0 || attempted < 0 || attempted > initial) return null;
  return {
    passNumber: work.passNumber,
    initialUnrecoveredSectorCount: initial,
    remainingSectorCount: initial - attempted,
    percent: percentFloor(attempted, initial, 1000) / 10,
  };
}

type Metric = ReturnType<typeof archivingMetric> | ReturnType<typeof recoveredMetric>;

function precedence(status: Condition) {
  if (status.tone === "fault") return 5;
  if (status.attention) return 4;
  if (status.active) return 3;
  if (status.tone === "active") return 2;
  if (status.tone === "neutral") return 1;
  return 0;
}

export function intakePresentation(conditions: Condition[], metric: Metric | null, override: Condition | null = null) {
  const status = override ?? conditions.reduce((primary, next) =>
    precedence(next) > precedence(primary) ? next : primary);
  const ring = metric?.percent != null ? "determinate" :
    conditions.some(({ active }) => active) && !override ? "indeterminate" : "unfilled";
  return {
    status, ring, metric,
    active: conditions.some(({ active }) => active),
    attention: (override ? [override, ...conditions] : conditions).filter(({ attention }) => attention),
  } as const;
}
