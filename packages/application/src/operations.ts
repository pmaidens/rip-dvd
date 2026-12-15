import { describeDvdRecoveryHandoff, dvdRecoveryFinishAction, dvdRecoveryFinished, DVD_RECOVERY_FINISHED_REASON } from "./dvd-recovery-handoff.js";
import { archiveRequestAgainActions, archiveRequestIntakeActions, archiveSourceAction, inspectionIntakeActions } from "./disc-intake-actions.js";
import {
  describeCurrentDiscInspectionAttempt,
  describeDiscInspectionCollectionAvailability,
} from "./disc-inspection-evidence.js";
import { describeArchiveAttempt, findInitialArchiveJob, readRecordedArchiveCheckpoint } from "./archive-investigation.js";
import { describeArchiveJobTiming } from "./archive-job-timing.js";
import { observeRecoveryCheckpoint, readArchiveRecoveryControls, verifyRecoveryControlCheckpoint } from "./archive-recovery-controls.js";
import { describeDetectedDiscRecord, describeInspectionDiscRecord, readArchiveDiscRecordAssociation } from "./disc-record.js";
import { readDiscRecordWorkflows } from "./disc-identification.js";
import {
  activeEncodeWorkIdentities,
  archiveRecoveryWorkIdentity,
  createEncodeWorkConflictCurrent,
  DomainInvariantError,
  DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT,
  ENCODE_WORK_CONFLICT,
  encodingProfileQueueBlockingReasons,
  DVD_RECOVERY_EVIDENCE_ADMISSION,
  dvdRecoveryEvidenceFormatForArchive,
  dvdDiscVerificationCheckpointIsCurrent,
  dvdDiscVerificationInsertionIsCurrent,
  isSavedDvdRescueSourceDecision,
  type DvdArchiveEvidenceHeader,
  DVD_RECOVERY_EVIDENCE_FORMAT,
  WORKER_KINDS,
  withAuthoritativeDvdArchiveIntegrity,
  type ArchiveJob,
  type ArchiveEncodingSource,
  type ArchiveJobId,
  type ArchiveRecovery,
  type ArchiveRecoveryId,
  type DvdRecoveryHandoff,
  type DvdRecoveryReconciliation,
  type ArchiveAuditRun,
  type ArchiveAuditRunId,
  type ArchiveAuditRunSummary,
  type ArchiveRequest,
  type ArchiveRequestId,
  type ConsistentReadAccess,
  type DataAccess,
  type DetectedDisc,
  type DetectedDiscId,
  type DiscInspection,
  type DiscInspectionId,
  type DiscSelection,
  type EncodeJob,
  type EncodeJobId,
  type EncodeWorkConflictCurrent,
  type EncodingProfile,
  type FilesystemVerificationRun,
  type FilesystemVerificationRunId,
  type OriginalDiscArchive,
  type OriginalDiscArchiveId,
  type OpticalDriveId,
  type WorkerIncident,
  type WorkerIncidentId,
} from "@rip-dvd/data-access";
import {
  defaultArchiveImageOwnership,
  type ArchiveImageOwnership,
} from "@rip-dvd/worker-runtime";

import { describeArchiveRequestWaitingStatus } from "./archive-request-waiting-status.js";
import { unavailableEncodingProfile, unreadableEncodingBinding } from "./encode-binding.js";
import { encodeRequeueOutputBlockingReason } from "./media-output-path.js";
import {
  encodeOutputArtifactReferences,
  retainedEncodeOutputArtifactIdentity,
  validationFailedEncodeOutputArtifactIdentity,
} from "./encode-output-inspection.js";
import { describeDvdRecoveryStorage } from "./dvd-recovery-storage.js";
import {
  dvdRecoveryReconciliationBlockingReasons,
} from "./dvd-recovery-reconciliation.js";
import { dvdRecoveryStopAction } from "./dvd-recovery-stop.js";
import { dvdRecoveryResumeAction } from "./dvd-recovery-resume.js";
import { visibleArchiveRecovery } from "./archive-recovery-view.js";
import { presentArchiveRecoveryRangeEvidence } from "./archive-recovery-ranges.js";
import {
  ArchiveArtifactChangedError,
  describeArchiveArtifact,
  enrichArchiveArtifactSourceIdentity,
  type ArchiveArtifact,
} from "./archive-artifact.js";

export const OPERATION_KINDS = [
  "optical-drives",
  "detected-discs",
  "disc-inspections",
  "archive-requests",
  "archive-jobs",
  "archive-recoveries",
  "original-disc-archives",
  "encode-jobs",
  "archive-audits",
  "filesystem-verifications",
  "worker-incidents",
  "activity",
] as const;

export type OperationKind = (typeof OPERATION_KINDS)[number];
export type WaitableKind = Extract<OperationKind,
  "disc-inspections" | "archive-requests" | "archive-jobs" | "archive-recoveries" | "encode-jobs" | "archive-audits" | "filesystem-verifications"
>;

export interface OperationInspectionOptions {
  id?: string;
  view?: "summary";
  limit?: number;
  offset?: number;
  originalsLibraryPath?: string;
  mediaLibraryPath?: string;
  archiveImageOwnership?: Pick<ArchiveImageOwnership, "inspect">;
}

export function supportsOperationSummary(kind: OperationKind) {
  return kind === "disc-inspections" || kind === "archive-requests" ||
    kind === "archive-jobs" || kind === "original-disc-archives";
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function boundedPolicy(limit: number) {
  return { mode: "active-and-history" as const, activeLimit: limit, historyLimit: limit };
}

export function isOperationKind(value: string): value is OperationKind {
  return OPERATION_KINDS.some((kind) => kind === value);
}

export function isWaitableKind(value: string): value is WaitableKind {
  return value === "disc-inspections" || value === "archive-requests" ||
    value === "archive-jobs" || value === "archive-recoveries" ||
    value === "encode-jobs" || value === "archive-audits" ||
    value === "filesystem-verifications";
}

export function validOperationLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIMIT;
}

function incidents(access: ConsistentReadAccess, limit: number) {
  return WORKER_KINDS.flatMap((workerKind) =>
    access.workerIncidents.list({ workerKind, resolvedLimit: limit })
  ).sort((left, right) =>
    (right.resolvedAt ?? right.lastObservedAt).getTime() -
      (left.resolvedAt ?? left.lastObservedAt).getTime() ||
    right.id.localeCompare(left.id)
  );
}

function visibleInspection(inspection: DiscInspection) {
  const { claimToken: _claimToken, discRecordId: _id, discRecordUnresolvedReason: _reason, ...visible } = inspection;
  return { ...visible, discRecord: describeInspectionDiscRecord(inspection) };
}

function visibleArchiveJob({ claimToken: _claimToken, claimedBy: _claimedBy, ...job }: ArchiveJob) {
  return job;
}

function inspectedArchiveJob(job: ArchiveJob) {
  return { ...visibleArchiveJob(job), timing: describeArchiveJobTiming(job) };
}

function visibleDvdRecoveryReconciliation(
  reconciliation: DvdRecoveryReconciliation | null,
) {
  if (reconciliation === null) return null;
  const { claimToken: _claimToken, ...visible } = reconciliation;
  return visible;
}

function archiveRecoveryOperationStatus(recovery: ArchiveRecovery, reconciliation: DvdRecoveryReconciliation | null) {
  const reconciliationIsActive = reconciliation?.status === "queued" || reconciliation?.status === "running";
  const recoveryPassIsQueued = recovery.status === "eligible" && recovery.work?.status === "requested";
  if (recoveryPassIsQueued) return "running";
  if (recovery.status === "stopping" || recovery.status === "running" || !reconciliationIsActive && recovery.status !== "eligible") {
    return recovery.status;
  }
  return reconciliation?.status ?? "idle";
}

function reconciliationAction(
  recovery: ArchiveRecovery,
  reconciliation: DvdRecoveryReconciliation | null,
  handoff: DvdRecoveryHandoff | null,
) {
  const reasons = dvdRecoveryReconciliationBlockingReasons(recovery, reconciliation, handoff);
  return {
    name: "reconcile" as const,
    eligible: reasons.length === 0,
    requiredInputs: ["mutationKey", "archiveRecoveryId"],
    reason: reasons[0]?.message ?? null,
    blockingReasons: reasons.map(({ message }) => message),
  };
}

function recoveryOwnershipReasons(
  archive: OriginalDiscArchive | undefined,
  handoff: DvdRecoveryHandoff | null,
  options: Pick<OperationInspectionOptions, "originalsLibraryPath" | "archiveImageOwnership">,
) {
  if (dvdRecoveryFinished(handoff)) return [DVD_RECOVERY_FINISHED_REASON];
  if (archive === undefined || options.originalsLibraryPath === undefined) return [];
  return (options.archiveImageOwnership ?? defaultArchiveImageOwnership).inspect({
    archiveId: archive.id,
    imagePath: archive.archivePath,
    originalsLibraryPath: handoff?.scratchPath ?? options.originalsLibraryPath,
  }).stableRead.blockingReasons;
}

function archiveRecoveryOperation(
  access: ConsistentReadAccess,
  recovery: ArchiveRecovery,
  options: Pick<
    OperationInspectionOptions,
    "originalsLibraryPath" | "archiveImageOwnership"
  > = {},
  includeProgress = false,
  archive = access.catalog.listOriginalDiscArchives({ ids: [recovery.originalDiscArchiveId] })[0],
  checkpoint = access.catalog.findDvdArchiveEvidenceHeader(recovery.originalDiscArchiveId),
) {
  const reconciliation = access.dvdRecoveryReconciliations
    .findLatestForRecovery(recovery.id);
  const handoff = access.dvdRecoveryHandoffs?.find(recovery.originalDiscArchiveId) ?? null;
  const encodeJobs = access.encodeJobs.listActiveWorkForArchive(recovery.originalDiscArchiveId);
  const rangeEvidence = includeProgress
    ? access.catalog.readDvdArchiveRecoveryRangeEvidence(recovery.id, {
        rangeOffset: 0,
        rangeLimit: 1,
      })
    : null;
  const presentedRangeEvidence = rangeEvidence === null
    ? null
    : presentArchiveRecoveryRangeEvidence(rangeEvidence);
  return {
    ...visibleArchiveRecovery(recovery),
    recoveryStatus: recovery.status,
    status: archiveRecoveryOperationStatus(recovery, reconciliation),
    reconciliation: visibleDvdRecoveryReconciliation(reconciliation),
    checkpoint,
    ...(handoff === null ? {} : { publication: describeDvdRecoveryHandoff(handoff, recovery) }),
    ...(includeProgress
      ? {
          progress: presentedRangeEvidence?.progress ?? null,
          history: presentedRangeEvidence?.history ?? null,
        }
      : {}),
    availableActions: [
      reconciliationAction(recovery, reconciliation, handoff),
      dvdRecoveryStopAction(recovery, encodeJobs),
      ...(handoff === null ? [] : [dvdRecoveryFinishAction(
        handoff, recovery, checkpoint, reconciliation === null || reconciliation.status === "completed",
      )]),
      dvdRecoveryResumeAction({
        recovery,
        checkpoint,
        reconciliation,
        ownershipReasons: recoveryOwnershipReasons(archive, handoff, options),
        storageReason: describeDvdRecoveryStorage(
          access.dvdRecoveryStorage.readCurrent(),
        ).blockingReasons[0] ?? null,
        encodeJobs,
      }),
    ],
  };
}

function presentEncodeJob(
  job: EncodeJob,
  correctionLinks: readonly EncodeJob[],
  retainedOutputs: Parameters<typeof encodeOutputArtifactReferences>[2],
  retainedHistoryTruncated: boolean,
  failedOutputs: readonly import("@rip-dvd/data-access").ValidationFailedEncodeOutputSummary[] = [],
) {
  const artifacts = encodeOutputArtifactReferences(
    job,
    correctionLinks,
    retainedOutputs,
    failedOutputs,
  );
  const publishedArtifact = artifacts.find(({ state }) => state === "published");
  const {
    claimToken: _claimToken,
    claimedBy: _claimedBy,
    partialCleanupClaimToken: _partialCleanupClaimToken,
    partialCleanupLeaseToken: _partialCleanupLeaseToken,
    replacementOutputIdentity: _replacementOutputIdentity,
    outputValidationFilesystemIdentity: _outputValidationFilesystemIdentity,
    outputPath: _outputPath,
    partialCleanupOutputPath: _partialCleanupOutputPath,
    ...visibleJob
  } = job;
  return {
    ...visibleJob,
    encodeOutputArtifacts: artifacts,
    ...(retainedHistoryTruncated
      ? { encodeOutputArtifactsTruncated: true }
      : {}),
    ...(publishedArtifact === undefined
      ? {}
      : { encodeOutputArtifactIdentity: publishedArtifact.identity }),
  };
}

function inBatches<T, R>(
  values: readonly T[],
  read: (batch: readonly T[]) => readonly R[],
): R[] {
  const results: R[] = [];
  for (let index = 0; index < values.length; index += 400) {
    results.push(...read(values.slice(index, index + 400)));
  }
  return results;
}

export function describeEncodeClaimBlocks(access: ConsistentReadAccess, jobs: readonly EncodeJob[]) {
  const candidates = jobs.flatMap(({ id, status, expectedSourceDecision }) => {
    const acceptedId = expectedSourceDecision?.acceptanceIdentity;
    return status === "queued" && acceptedId && isSavedDvdRescueSourceDecision(expectedSourceDecision)
      ? [{ id, acceptedId }] : [];
  });
  const withdrawnIds = new Set(inBatches([...new Set(candidates.map(({ acceptedId }) => acceptedId))],
    (ids) => access.savedDvdRescue.withdrawnAcceptanceIds(ids)));
  const reason = {
    code: "TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN",
    message: "Title Damage Acceptance was withdrawn for this Encode Job.",
  };
  return new Map(candidates.filter(({ acceptedId }) => withdrawnIds.has(acceptedId)).map(({ id }) => [id, reason]));
}

function correctionLinksForJobs(
  access: ConsistentReadAccess,
  ids: readonly EncodeJobId[],
) {
  return [...new Map(inBatches(
    [...new Set(ids)],
    (batch) => access.encodeJobs.listCorrectionLinks(batch),
  ).map((job) => [job.id, job])).values()];
}

function retainedOutputPageForJobs(
  access: ConsistentReadAccess,
  ids: readonly EncodeJobId[],
) {
  const pages = inBatches(
    [...new Set(ids)],
    (batch) => [access.encodeJobs.listRetainedOutputSummaryPageBySource(
      batch,
      { limit: 100 },
    )],
  );
  return {
    outputs: [...new Map(pages.flatMap(({ outputs }) => outputs)
      .map((output) => [output.id, output])).values()],
    truncatedSourceEncodeJobIds: [...new Set(pages.flatMap(
      ({ truncatedSourceEncodeJobIds }) => truncatedSourceEncodeJobIds,
    ))],
  };
}

function visibleEncodeJobs(
  access: ConsistentReadAccess,
  jobs: readonly EncodeJob[],
  options: {
    correctionLinks?: readonly EncodeJob[];
    retainedOutputs?: Parameters<typeof encodeOutputArtifactReferences>[2];
    truncatedSourceEncodeJobIds?: readonly EncodeJobId[];
  } = {},
) {
  if (jobs.length === 0) return [];
  const correctionLinks = options.correctionLinks ??
    correctionLinksForJobs(access, jobs.map(({ id }) => id));
  const relatedJobIds = correctionLinks.map(({ id }) => id);
  const retainedPage = options.retainedOutputs === undefined
    ? retainedOutputPageForJobs(access, relatedJobIds)
    : null;
  const retainedOutputs = options.retainedOutputs ??
    (retainedPage?.outputs ?? []);
  const truncatedJobIds = new Set(
    options.truncatedSourceEncodeJobIds ??
      retainedPage?.truncatedSourceEncodeJobIds ?? [],
  );
  const claimBlocks = describeEncodeClaimBlocks(access, jobs);
  return jobs.map((job) => {
    const failedOutputs = access.encodeJobs.listValidationFailedOutputSummaries(job.id, { limit: 101 });
    const claimBlockingReason = claimBlocks.get(job.id);
    return {
      ...presentEncodeJob(job, correctionLinks, retainedOutputs,
        truncatedJobIds.has(job.id) || failedOutputs.length > 100, failedOutputs.slice(0, 100)),
      ...(claimBlockingReason ? { claimBlockingReason } : {}),
    };
  });
}

function visibleArchive(
  archive: OriginalDiscArchive,
  evidenceHeadersByArchiveId: ReadonlyMap<
    OriginalDiscArchiveId,
    DvdArchiveEvidenceHeader
  >,
) {
  const evidenceHeader = evidenceHeadersByArchiveId.get(archive.id) ?? null;
  const {
    archivePath: _archivePath,
    integrityEvidenceRevision: _integrityEvidenceRevision,
    ...authoritativeArchive
  } = withAuthoritativeDvdArchiveIntegrity(archive, evidenceHeader);
  return {
    ...authoritativeArchive,
    storage: {
      recordedSizeBytes: archive.sizeBytes,
      verification: {
        status: archive.verificationStatus ?? "unknown",
        message: archive.verificationMessage,
        observedAt: archive.verifiedAt,
      },
    },
  };
}

function evidenceHeadersForArchives(
  access: Pick<ConsistentReadAccess, "catalog">,
  archives: readonly OriginalDiscArchive[],
) {
  const evidenceHeaders = new Map<
    OriginalDiscArchiveId,
    DvdArchiveEvidenceHeader
  >();
  const archiveIds = [...new Set(archives.map((archive) => archive.id))];
  for (
    let offset = 0;
    offset < archiveIds.length;
    offset += DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT
  ) {
    const batch = access.catalog.findDvdArchiveEvidenceHeaders(
      archiveIds.slice(
        offset,
        offset + DVD_ARCHIVE_EVIDENCE_HEADER_BATCH_LIMIT,
      ),
    );
    for (const [archiveId, evidenceHeader] of batch) {
      evidenceHeaders.set(archiveId, evidenceHeader);
    }
  }
  return evidenceHeaders;
}

function visibleDrive({ devicePath: _devicePath, serialNumber: _serialNumber, ...drive }:
  ReturnType<ConsistentReadAccess["catalog"]["listOpticalDrives"]>[number]) {
  return {
    ...drive,
    state: !drive.isPresent ? "missing" : drive.isEnabled ? "ready" : "disabled",
  };
}

function visibleDisc(disc: DetectedDisc) {
  const { scanData: _scanData, discRecordId: _id, ...visible } = disc;
  return { ...visible, discRecord: describeDetectedDiscRecord(disc) };
}

function visibleIncident(incident: WorkerIncident) {
  return {
    ...incident,
    status: incident.resolvedAt === null ? "active" : "recovered",
  };
}

function visibleVerificationRun({
  claimToken: _claimToken,
  claimedAt: _claimedAt,
  ...run
}: FilesystemVerificationRun) {
  return run;
}

function visibleArchiveAuditSummary({
  claimToken: _claimToken,
  claimedAt: _claimedAt,
  progressPhase,
  recordCount,
  recordsProcessed,
  ...run
}: ArchiveAuditRunSummary) {
  return {
    ...run,
    progress: { phase: progressPhase, recordCount, recordsProcessed },
  };
}

function visibleArchiveAuditRun(run: ArchiveAuditRun) {
  const { findings, counts, ...summary } = run;
  return {
    ...visibleArchiveAuditSummary(summary),
    counts,
    findings: findings.map((finding) => ({
      ...finding,
      diagnosticDetails: [
        { kind: "original-disc-archives", id: finding.archiveId },
        { kind: "detected-discs", id: finding.detectedDiscId },
        { kind: "optical-drives", id: finding.opticalDriveId },
        ...(finding.discInspectionId === null ? [] : [{
          kind: "disc-inspections", id: finding.discInspectionId,
        }]),
      ],
      availableActions: finding.classification === "consistent" ? [] : [{
        name: "submit-filesystem-verification",
        eligible: true,
        requiredInputs: ["mutationKey"],
        arguments: { target: "original_disc_archive", id: finding.archiveId },
        reason: null,
        effect: "read_only_inspection",
      }],
    })),
  };
}

function recentWork<T extends { status: string; updatedAt: Date; id: string }>(
  records: T[],
  activeStatuses: readonly string[],
  limit: number,
) {
  const newest = (left: T, right: T) =>
    right.updatedAt.getTime() - left.updatedAt.getTime() ||
    right.id.localeCompare(left.id);
  return [
    ...records.filter((item) => activeStatuses.includes(item.status)).sort(newest),
    ...records.filter((item) => !activeStatuses.includes(item.status)).sort(newest),
  ].slice(0, limit);
}

export function isArchiveRequestRetryable(
  request: Pick<ArchiveRequest, "status" | "evidenceFormat"> | undefined,
): boolean {
  return request?.status === "needs_attention" && request.evidenceFormat === null;
}

function requestActions(request: ArchiveRequest) {
  if (request.evidenceFormat === DVD_RECOVERY_EVIDENCE_FORMAT) {
    const cancelEligible = ["pending", "running", "needs_attention"].includes(
      request.status,
    );
    return [
      recoveryAction(
        "cancel",
        cancelEligible,
        `Archive Request is ${request.status}.`,
        "archiveRequestId",
      ),
      recoveryAction(
        "retry",
        false,
        DVD_RECOVERY_EVIDENCE_ADMISSION.message,
        "archiveRequestId",
        DVD_RECOVERY_EVIDENCE_ADMISSION.code,
      ),
    ];
  }
  const reason = `Archive Request is ${request.status}.`;
  return [
    recoveryAction("cancel", ["pending", "running", "needs_attention"].includes(request.status), reason, "archiveRequestId"),
    recoveryAction("retry", isArchiveRequestRetryable(request), reason, "archiveRequestId"),
  ];
}

function inspectionActions(inspection: DiscInspection) {
  const eligible = inspection.isCurrent && inspection.status === "failed" &&
    inspection.manualRetryRequestedAt === null;
  const reason = inspection.manualRetryRequestedAt !== null
    ? "Retry already requested."
    : inspection.isCurrent ? `Disc Inspection is ${inspection.status}.`
    : "Disc Inspection is no longer current.";
  return [recoveryAction("retry", eligible, reason, "discInspectionId")];
}

function summarizeDiscInspection(
  access: ConsistentReadAccess,
  inspection: DiscInspection,
  observedAt: Date,
) {
  const {
    id, opticalDriveId, detectedDiscId, status, phase, isCurrent, volumeLabel,
    titleCount, chapterCount, audioStreamCount, subtitleStreamCount,
    manualRetryRequestedAt, retryAt, startedAt, completedAt, bytesHashed, totalBytes, reasonCode,
  } = inspection;
  const [drive] = access.catalog.listOpticalDrives({ ids: [opticalDriveId] });
  const hasActiveProgress = isCurrent && status === "running" && phase !== "retry_wait";
  const attempt = describeCurrentDiscInspectionAttempt(access, inspection);
  const intakeActions = inspectionIntakeActions(inspection, attempt.hasCurrentReport ? attempt.currentAttemptId : null);
  if (isCurrent && status === "completed" && detectedDiscId) {
    const action = archiveSourceAction(access, detectedDiscId);
    if ((!action.review || action.review.inspectionId === id) &&
      action.blockingReason?.code !== "ARCHIVE_REQUEST_EXISTS") intakeActions.push(action);
  }
  return {
    id, opticalDriveId, detectedDiscId, status, phase, isCurrent, volumeLabel,
    discRecord: describeInspectionDiscRecord(inspection),
    ...readDiscRecordWorkflows(access, inspection.discRecordId).workflows,
    titleCount, chapterCount, audioStreamCount, subtitleStreamCount,
    retryRequested: manualRetryRequestedAt !== null,
    retryAt: retryAt?.toISOString() ?? null,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt?.toISOString() ?? null,
    observedAt: observedAt.toISOString(),
    driveName: drive?.displayName ?? null,
    bytesHashed: hasActiveProgress ? bytesHashed : null,
    totalBytes: hasActiveProgress ? totalBytes : null,
    reasonCode,
    ...attempt,
    intakeActions,
    availableActions: inspectionActions(inspection),
    collectionAvailability: describeDiscInspectionCollectionAvailability(access, id),
  };
}

export type DiscInspectionSummary = ReturnType<typeof summarizeDiscInspection>;

function recoveryAction(
  name: "cancel" | "retry",
  eligible: boolean,
  reason: string,
  targetInput: "archiveRequestId" | "discInspectionId",
  blockingCode = "INVALID_TRANSITION",
) {
  return {
    name,
    eligible,
    requiredInputs: ["mutationKey", targetInput],
    reason: eligible ? null : reason,
    blockingReasons: eligible ? [] : [{ code: blockingCode, message: reason }],
  };
}

export function encodeRequeueDestinationBlocker(
  access: Pick<ConsistentReadAccess, "encodeJobs">,
  job: Pick<EncodeJob, "id" | "outputPath">,
  mediaLibraryPath?: string,
) {
  return encodeRequeueOutputBlockingReason(job.outputPath, mediaLibraryPath) ??
    (access.encodeJobs.hasReservedOutputPathConflict(job) ? {
      code: "ENCODE_OUTPUT_PATH_RESERVED", message: "Encode Job output is reserved by another job.",
    } : null);
}

export function encodeRequeueAvailability(
  access: Pick<ConsistentReadAccess, "encodeJobs">,
  job: EncodeJob,
  mediaLibraryPath?: string,
  selectionBlockingReason?: {
    code: string;
    message: string;
    current?: EncodeWorkConflictCurrent;
  },
) {
  const replacesOutput = job.status === "completed" || job.replaceExistingOutput;
  const requiredInputs = replacesOutput
    ? [
      "mutationKey", "encodeJobId", "bindingId", "completedRevisionId", "expectedRevision",
      "acknowledgeReplacement",
    ]
    : ["mutationKey", "encodeJobId", "bindingId", "completedRevisionId"];
  const blocked = (reason: string, code = "INVALID_TRANSITION") => ({
    eligible: false,
    requiredInputs,
    reason,
    blockingReasons: [{ code, message: reason }],
  });
  if (!["completed", "failed", "cancelled"].includes(job.status)) {
    return blocked(`Encode Job is ${job.status}.`);
  }
  if (job.partialCleanupOutputPath !== null ||
    job.partialCleanupClaimToken !== null || job.partialCleanupLeaseToken !== null) {
    return blocked("Encode Job has pending output cleanup.");
  }
  if (job.publicationPending || job.publicationCompletionPending) {
    return blocked("Encode Job has pending output publication.");
  }
  if (selectionBlockingReason) {
    return {
      eligible: false,
      requiredInputs,
      reason: selectionBlockingReason.message,
      blockingReasons: [selectionBlockingReason],
    };
  }
  const outputBlocker = encodeRequeueDestinationBlocker(access, job, mediaLibraryPath);
  if (outputBlocker) {
    return {
      eligible: false,
      requiredInputs,
      reason: outputBlocker.message,
      blockingReasons: [outputBlocker],
      alternate: !replacesOutput
        ? {
          name: "requeue-with-output-path",
          eligible: true,
          requiredInputs: [...requiredInputs, "outputPath"],
          reason: "Choose an unreserved output path inside the media library.",
          blockingReasons: [],
        }
        : null,
    };
  }
  return replacesOutput
    ? {
      eligible: true,
      reason: null,
      requiredInputs,
      blockingReasons: [],
      preview: {
        name: "preview-requeue",
        requiredInputs: ["encodeJobId"],
        provides: ["bindingId", "completedRevisionId", "expectedRevision"],
      },
    }
    : { eligible: true, requiredInputs, reason: null, blockingReasons: [] };
}

export function createEncodeRequeueAvailabilityReader(access: ConsistentReadAccess, mediaLibraryPath?: string) {
  const sources = new Map<OriginalDiscArchiveId, ArchiveEncodingSource | null>();
  return (job: EncodeJob, selection?: DiscSelection, profile?: EncodingProfile) => {
    if (!["completed", "failed", "cancelled"].includes(job.status)) {
      return encodeRequeueAvailability(access, job, mediaLibraryPath);
    }
    if (!selection) {
      return encodeRequeueAvailability(access, job, mediaLibraryPath, {
        code: "ENCODE_JOB_BINDING_UNAVAILABLE", message: "The Encode Job's original playback selection is unavailable.",
      });
    }
    const archiveId = selection.originalDiscArchiveId;
    let source = sources.get(archiveId);
    if (source === undefined) {
      source = access.archivePlayback.readEncodingSource(archiveId);
      sources.set(archiveId, source);
    }
    if (source === null) {
      return encodeRequeueAvailability(access, job, mediaLibraryPath, unreadableEncodingBinding);
    }
    const recovery = access.catalog.findArchiveRecovery(archiveId);
    const conflict = recovery?.work == null ? null : {
      ...ENCODE_WORK_CONFLICT,
      current: createEncodeWorkConflictCurrent(recovery, access.encodeJobs.listActiveWorkForArchive(archiveId)),
    };
    const binding = source.playback.items.find(({ id }) => source.selectionIdsByBinding.get(id) === job.discSelectionId);
    const blocker = conflict ?? source.playback.admissionReasons[0] ??
      (binding?.readinessReasons ?? source.playback.readinessReasons)[0] ??
      (binding ? null : { code: "ENCODE_JOB_BINDING_UNAVAILABLE",
        message: "No current binding matches this Encode Job's original playback and Media Item." }) ??
      (!profile || encodingProfileQueueBlockingReasons(profile).length > 0
        ? unavailableEncodingProfile(job.encodingProfileId) : undefined);
    return encodeRequeueAvailability(access, job, mediaLibraryPath, blocker);
  };
}

function encodeActions(job: EncodeJob, requeue: ReturnType<typeof encodeRequeueAvailability>) {
  const cancellationEligible = ["queued", "running"].includes(job.status);
  const cancellationReason = cancellationEligible ? null :
    `Encode Job is ${job.status}.`;
  return [{
    name: "request-cancellation",
    eligible: cancellationEligible,
    requiredInputs: ["mutationKey", "encodeJobId"],
    reason: cancellationReason,
    blockingReasons: cancellationReason === null ? [] : [{
      code: "INVALID_TRANSITION",
      message: cancellationReason,
    }],
  }, {
    name: "requeue",
    ...requeue,
  }, {
    name: "verify-output",
    eligible: true,
    requiredInputs: ["mutationKey", "encodeJobId"],
    reason: null,
    blockingReasons: [],
  }];
}

export function readDetectedDiscArchiveRequest(
  access: Pick<ConsistentReadAccess, "archiveRequests">,
  id: DetectedDiscId,
) {
  try {
    return { request: access.archiveRequests.findRelevantForDetectedDisc(id), unavailable: false };
  } catch (error) {
    if (!(error instanceof DomainInvariantError)) throw error;
    return { request: null, unavailable: true };
  }
}

export function describeDetectedDiscArchiveAction(
  disc: Pick<DetectedDisc, "status">,
  { request, unavailable }: ReturnType<typeof readDetectedDiscArchiveRequest>,
) {
  const eligible = !unavailable && ((disc.status === "scanned" &&
    (request === null || request.status === "cancelled")) ||
    (disc.status === "approved" && request?.status === "cancelled"));
  const reason = unavailable
    ? "Archive Request status is unavailable."
    : request && request.status !== "cancelled"
    ? `Archive Request is ${request.status}.`
    : `Detected Disc is ${disc.status}.`;
  return {
    name: "request-archive",
    eligible,
    requiredInputs: ["mutationKey", "detectedDiscId"],
    reason: eligible ? null : reason,
    blockingReasons: eligible ? [] : [{
      code: unavailable ? "ARCHIVE_REQUEST_IDENTITY_UNAVAILABLE" : "INVALID_TRANSITION",
      message: reason,
    }],
  };
}

function activity(access: ConsistentReadAccess, limit: number) {
  const entries = [
    ...access.discInspections.list({ limit }).map((item) => ({
      kind: "disc-inspections", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...access.archiveRequests.list(undefined, {
      policy: boundedPolicy(limit),
    }).map((item) => ({
      kind: "archive-requests", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...access.archiveJobs.list(undefined, {
      policy: boundedPolicy(limit),
    }).map((item) => ({
      kind: "archive-jobs", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...access.encodeJobs.list(undefined, {
      policy: boundedPolicy(limit),
    }).map((item) => ({
      kind: "encode-jobs", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...access.archiveAudits.list({ limit }).map((item) => ({
      kind: "archive-audits", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...access.filesystemVerification.list({ limit }).map((item) => ({
      kind: "filesystem-verifications", id: item.id, status: item.status,
      occurredAt: item.updatedAt,
    })),
    ...incidents(access, limit).map((item) => ({
      kind: "worker-incidents", id: item.id,
      status: item.resolvedAt === null ? "active" : "recovered",
      occurredAt: item.resolvedAt ?? item.lastObservedAt,
    })),
  ];
  return entries.sort((left, right) =>
    right.occurredAt.getTime() - left.occurredAt.getTime() ||
    right.id.localeCompare(left.id)
  ).slice(0, limit);
}

function readList(
  access: ConsistentReadAccess,
  kind: OperationKind,
  limit: number,
  options: Pick<
    OperationInspectionOptions,
    "originalsLibraryPath" | "archiveImageOwnership"
  >,
) {
  switch (kind) {
    case "optical-drives":
      return access.catalog.listOpticalDrives({ limit }).map(visibleDrive);
    case "detected-discs":
      return recentWork(access.catalog.listDetectedDiscs(undefined, {
        policy: boundedPolicy(limit),
      }), ["detected", "scanned", "approved"], limit).map(visibleDisc);
    case "disc-inspections":
      return access.discInspections.list({ limit }).map(visibleInspection);
    case "archive-requests":
      return recentWork(access.archiveRequests.list(undefined, {
        policy: boundedPolicy(limit),
      }), ["pending", "running", "needs_attention", "cancellation_requested"], limit);
    case "archive-jobs":
      return recentWork(access.archiveJobs.list(undefined, {
        policy: boundedPolicy(limit),
      }), ["running"], limit).map(inspectedArchiveJob);
    case "archive-recoveries":
      return access.catalog.listArchiveRecoveries({ limit })
        .map((recovery) => archiveRecoveryOperation(access, recovery, options));
    case "original-disc-archives": {
      const archives = access.catalog.listOriginalDiscArchives({ limit });
      const evidenceHeaders = evidenceHeadersForArchives(access, archives);
      return archives.map((archive) => visibleArchive(archive, evidenceHeaders));
    }
    case "encode-jobs":
      return visibleEncodeJobs(access, recentWork(access.encodeJobs.list(undefined, {
        policy: boundedPolicy(limit),
      }), ["queued", "running", "cancellation_requested"], limit));
    case "archive-audits":
      return access.archiveAudits.list({ limit }).map(visibleArchiveAuditSummary);
    case "filesystem-verifications":
      return access.filesystemVerification.list({ limit }).map(visibleVerificationRun);
    case "worker-incidents":
      return incidents(access, limit).slice(0, limit).map(visibleIncident);
    case "activity":
      return activity(access, limit);
  }
}

function summarizeArchiveRequest(access: ConsistentReadAccess, request: ArchiveRequest, observedAt: Date) {
  const [latest] = access.archiveJobs.listLatestForRequests([request.id]);
  const [disc] = access.catalog.listDetectedDiscs(undefined, { ids: [request.detectedDiscId] });
  return {
    id: request.id,
    detectedDiscId: request.detectedDiscId,
    rearchiveSourceArchiveId: request.rearchiveSourceArchiveId,
    ...readDiscRecordWorkflows(access, disc?.discRecordId).workflows,
    label: disc?.volumeLabel ?? null,
    status: request.status,
    origin: request.origin,
    observedAt: observedAt.toISOString(),
    cancellationRequestedAt: request.cancellationRequestedAt?.toISOString() ?? null,
    waiting: describeArchiveRequestWaitingStatus(access.archiveRequests.waitingStatus(request.id)),
    currentAttemptId: latest?.id ?? null,
    savedArchiveId: access.archiveRequests.findSavedArchiveId(request, latest ?? null),
    collectionAvailability: { attempts: "available" as const },
    intakeActions: [...archiveRequestIntakeActions(request, latest ?? null), ...archiveRequestAgainActions(access, request)],
    availableActions: requestActions(request).map((action) => ({
      ...action,
      target: { kind: "archive-requests" as const, id: request.id },
    })),
  };
}

function summarizeOriginalArchive(
  access: ConsistentReadAccess,
  archive: OriginalDiscArchive,
  options: Pick<OperationInspectionOptions, "originalsLibraryPath" | "archiveImageOwnership"> & { observedAt: Date },
) {
  const [disc] = access.catalog.listDetectedDiscs(undefined, { ids: [archive.detectedDiscId] });
  const { checkpoint, availability: checkpointAvailability } = readRecordedArchiveCheckpoint(access, archive.id);
  const job = checkpointAvailability === "unavailable" ? null : findInitialArchiveJob(access, archive.id, checkpoint);
  const recovery = access.catalog.findArchiveRecovery(archive.id);
  const reconciliation = recovery ? access.dvdRecoveryReconciliations.findLatestForRecovery(recovery.id) : null;
  const latestVerification = recovery ? access.dvdDiscVerifications.findLatestForRecovery(recovery.id) : null;
  const verificationInspection = latestVerification
    ? access.discInspections.list({ ids: [latestVerification.discInspectionId] })[0]
    : undefined;
  const archiveView = withAuthoritativeDvdArchiveIntegrity(archive, checkpoint);
  const checkpointSummary = checkpoint ? {
    revision: checkpoint.currentManifestRevision,
    manifestId: checkpoint.currentManifestId,
    manifestDigest: checkpoint.currentManifestDigest,
    sourceArchiveJobId: checkpoint.sourceArchiveJobId,
    unresolvedSectorCount: checkpoint.unrecoveredSourceRanges.reduce((total, range) => total + range.sectorCount, 0),
  } : null;
  const handoff = access.dvdRecoveryHandoffs?.find(archive.id) ?? null;
  const controls = recovery ? readArchiveRecoveryControls(
    access, recovery, checkpoint, reconciliation, recoveryOwnershipReasons(archive, handoff, options),
  ) : null;

  return {
    id: archive.id,
    detectedDiscId: archive.detectedDiscId,
    ...readDiscRecordWorkflows(access, readArchiveDiscRecordAssociation(access, archive.id).discRecordId).workflows,
    label: disc?.volumeLabel ?? null,
    savedAt: archive.archivedAt.toISOString(),
    observedAt: options.observedAt.toISOString(),
    integrity: checkpointAvailability === "unavailable" ? "unknown" as const : archiveView.integrity,
    checkpointAvailability,
    initialJob: job ? describeArchiveAttempt(job, options.observedAt) : null,
    checkpoint: checkpointSummary,
    recovery: recovery && controls ? {
      id: recovery.id,
      attemptId: recovery.attemptId,
      attemptOrdinal: recovery.attemptOrdinal,
      status: archiveRecoveryOperationStatus(recovery, reconciliation),
      recoveryStatus: recovery.status,
      pauseReason: recovery.pauseReason,
      faultCode: recovery.faultCode,
      speedRequestResult: recovery.speedRequestResult,
      ...(handoff === null ? {} : { publication: describeDvdRecoveryHandoff(handoff, recovery) }),
      controls,
      sourceContinuityRisk: checkpoint
        ? access.catalog.hasDvdSourceContinuityRisk(recovery, checkpoint.currentManifestRevision)
        : null,
      reconciliation: reconciliation && {
        id: reconciliation.id,
        status: reconciliation.status,
        phase: reconciliation.phase,
        outcome: reconciliation.outcome,
        failureCode: reconciliation.failureCode,
      },
      verification: latestVerification && {
        id: latestVerification.id,
        status: latestVerification.status,
        outcome: latestVerification.outcome,
        discInspectionId: latestVerification.discInspectionId,
        checkpointRevision: latestVerification.checkpointRevision,
        current: latestVerification.archiveRecoveryAttemptId === recovery.attemptId &&
          dvdDiscVerificationCheckpointIsCurrent(latestVerification, checkpoint && {
            revision: checkpoint.currentManifestRevision, digest: checkpoint.currentManifestDigest,
          }) && dvdDiscVerificationInsertionIsCurrent(latestVerification, verificationInspection),
      },
      availableActions: [
        { ...reconciliationAction(recovery, reconciliation, handoff), target: controls.target },
        controls.stop,
        ...(handoff === null ? [] : [{
          ...dvdRecoveryFinishAction(handoff, recovery, checkpoint, reconciliation === null || reconciliation.status === "completed"),
          target: controls.target,
        }]),
        controls.resume,
      ],
    } : null,
    collectionAvailability: {
      sourceRanges: checkpoint ? "available" as const : "unavailable" as const,
      recoveryHistory: recovery ? "available" as const : "unavailable" as const,
    },
  };
}

export type ArchiveRequestSummary = ReturnType<typeof summarizeArchiveRequest>;
export type OriginalArchiveSummary = ReturnType<typeof summarizeOriginalArchive>;

function readDetail(
  access: ConsistentReadAccess,
  kind: Exclude<OperationKind, "activity">,
  id: string,
  options: {
    limit: number;
    offset: number;
    observedAt: Date;
    view?: "summary";
    originalsLibraryPath?: string;
    mediaLibraryPath?: string;
    archiveImageOwnership?: Pick<ArchiveImageOwnership, "inspect">;
  },
) {
  switch (kind) {
    case "optical-drives": {
      const drive = access.catalog.listOpticalDrives({ ids: [id as OpticalDriveId] })[0];
      if (!drive) return null;
      return {
        ...visibleDrive(drive),
        inspections: access.discInspections.list({ opticalDriveId: drive.id })
          .map(visibleInspection),
      };
    }
    case "detected-discs": {
      const disc = access.catalog.listDetectedDiscs(undefined, { ids: [id as DetectedDiscId] })[0];
      if (!disc) return null;
      const requests = access.archiveRequests.listForDetectedDisc(disc.id);
      const archiveRequest = readDetectedDiscArchiveRequest(access, disc.id);
      const archives = access.catalog.listOriginalDiscArchives({
        detectedDiscId: disc.id,
      });
      const evidenceHeaders = evidenceHeadersForArchives(access, archives);
      return {
        ...visibleDisc(disc), scanData: disc.scanData,
        inspections: access.discInspections.list({ detectedDiscId: disc.id })
          .map(visibleInspection),
        archiveRequests: requests,
        ...(archiveRequest.unavailable ? { archiveRequestUnavailable: true } : {}),
        currentArchiveRequest: archiveRequest.request,
        archiveJobs: access.archiveJobs.list(undefined, {
          detectedDiscIds: [disc.id],
        }).map(visibleArchiveJob),
        archives: archives.map((archive) =>
          visibleArchive(archive, evidenceHeaders)
        ),
        availableActions: [describeDetectedDiscArchiveAction(disc, archiveRequest)],
      };
    }
    case "disc-inspections": {
      const inspection = access.discInspections.list({ ids: [id as DiscInspectionId] })[0];
      if (!inspection) return null;
      if (options.view === "summary") return summarizeDiscInspection(access, inspection, options.observedAt);
      return {
        ...visibleInspection(inspection),
        attempts: access.discInspections.listAttempts(inspection.id),
        opticalDrive: access.catalog.listOpticalDrives({ ids: [inspection.opticalDriveId] })
          .map(visibleDrive)[0] ?? null,
        detectedDisc: inspection.detectedDiscId === null ? null :
          access.catalog.listDetectedDiscs(undefined, { ids: [inspection.detectedDiscId] })
            .map(visibleDisc)[0] ?? null,
        archiveJobs: access.archiveJobs.listForInspection(inspection.id)
          .map(visibleArchiveJob),
        availableActions: inspectionActions(inspection),
      };
    }
    case "archive-requests": {
      const request = access.archiveRequests.find(id as ArchiveRequestId);
      if (!request) return null;
      if (options.view === "summary") return summarizeArchiveRequest(access, request, options.observedAt);
      return {
        ...request,
        waiting: describeArchiveRequestWaitingStatus(
          access.archiveRequests.waitingStatus(request.id),
        ),
        detectedDisc: access.catalog.listDetectedDiscs(undefined, {
          ids: [request.detectedDiscId],
        }).map(visibleDisc)[0] ?? null,
        archiveJobs: access.archiveJobs.list(undefined, {
          archiveRequestIds: [request.id],
        }).map(visibleArchiveJob),
        availableActions: requestActions(request),
      };
    }
    case "archive-jobs": {
      const job = access.archiveJobs.find(id as ArchiveJobId);
      if (!job) return null;
      if (options.view === "summary") {
        return {
          ...describeArchiveAttempt(job, options.observedAt),
          target: job.originalDiscArchiveId === null
            ? { kind: "archive-requests" as const, id: job.archiveRequestId }
            : { kind: "original-disc-archives" as const, id: job.originalDiscArchiveId },
        };
      }
      const request = access.archiveRequests.find(job.archiveRequestId);
      const archives = job.originalDiscArchiveId === null
        ? []
        : access.catalog.listOriginalDiscArchives({
            ids: [job.originalDiscArchiveId],
          });
      const evidenceHeaders = evidenceHeadersForArchives(access, archives);
      return {
        ...inspectedArchiveJob(job),
        detectedDisc: access.catalog.listDetectedDiscs(undefined, {
          ids: [job.detectedDiscId],
        }).map(visibleDisc)[0] ?? null,
        archiveRequest: request,
        discInspection: job.discInspectionId === null ? null :
          access.discInspections.list({ ids: [job.discInspectionId] })
            .map(visibleInspection)[0] ?? null,
        archive: archives.map((archive) =>
          visibleArchive(archive, evidenceHeaders)
        )[0] ?? null,
      };
    }
    case "archive-recoveries": {
      const recovery = access.catalog.findArchiveRecoveryById(
        id as ArchiveRecoveryId,
      );
      return recovery === null
        ? null
        : archiveRecoveryOperation(access, recovery, options, true);
    }
    case "original-disc-archives": {
      const archive = access.catalog.listOriginalDiscArchives({ ids: [id as OriginalDiscArchiveId] })[0];
      if (!archive) return null;
      if (options.view === "summary") return summarizeOriginalArchive(access, archive, options);
      const previousArchive = archive.rearchiveSourceArchiveId === null
        ? null
        : access.catalog.listOriginalDiscArchives({
            ids: [archive.rearchiveSourceArchiveId],
          })[0] ?? null;
      const newArchives = access.catalog.listOriginalDiscArchives({
        rearchiveSourceArchiveId: archive.id,
      });
      const relatedArchives = [
        archive,
        ...(previousArchive === null ? [] : [previousArchive]),
        ...newArchives,
      ];
      const evidenceHeaders = evidenceHeadersForArchives(
        access,
        relatedArchives,
      );
      const discSelections = access.catalog.listDiscSelections({
        originalDiscArchiveId: archive.id,
        includeHistorical: true,
      });
      const activeDiscSelectionIds = new Set(
        access.catalog.listDiscSelections({
          originalDiscArchiveId: archive.id,
        }).map(({ id }) => id),
      );
      const encodeJobs = discSelections.flatMap((selection) =>
        access.encodeJobs.listForDiscSelection(selection.id)
      );
      const conflictingEncodeJobs = activeEncodeWorkIdentities(encodeJobs);
      const rearchiveEligible = archive.discKind === "dvd";
      const rearchiveReason = rearchiveEligible
        ? null
        : "Fresh re-archive requests are supported only for DVD archives";
      const evidenceHeader = evidenceHeaders.get(archive.id) ?? null;
      const evidenceFormat = dvdRecoveryEvidenceFormatForArchive(
        evidenceHeader,
        access.archiveJobs.listForArchive(archive.id),
      );
      const structuralAssessment = evidenceFormat === null
        ? null
        : access.dvdStructuralAssessments.inspect(archive.id);
      const recoveryStorage = evidenceFormat === null
        ? null
        : describeDvdRecoveryStorage(
          access.dvdRecoveryStorage.readCurrent(),
        );
      const ownership = evidenceFormat === null ||
          options.originalsLibraryPath === undefined
        ? null
        : (options.archiveImageOwnership ?? defaultArchiveImageOwnership)
          .inspect({
            archiveId: archive.id,
            imagePath: archive.archivePath,
            originalsLibraryPath: options.originalsLibraryPath,
          });
      const recovery = evidenceFormat === null
        ? null
        : access.catalog.findArchiveRecovery(archive.id);
      const archiveArtifact = evidenceFormat === null
        ? null
        : describeArchiveArtifact(access, archive, {
            ...options,
            ...(ownership === null
              ? {}
              : { ownershipInspection: ownership }),
          });
      const encodeWorkConflict = conflictingEncodeJobs.length === 0
        ? null
        : {
          code: ENCODE_WORK_CONFLICT.code,
          message: ENCODE_WORK_CONFLICT.message,
          current: { encodeJobs: conflictingEncodeJobs },
        };
      return {
        ...visibleArchive(archive, evidenceHeaders),
        ...(structuralAssessment === null
          ? {}
          : { structuralAssessment }),
        ...(archiveArtifact === null ? {} : { archiveArtifact }),
        ...(recoveryStorage === null
          ? {}
          : {
            archiveRecovery: {
              record: recovery === null
                ? null
                : visibleArchiveRecovery(recovery),
              available: false,
              blockingReasons: [
                ...(ownership?.stableRead.blockingReasons ?? []),
                ...(encodeWorkConflict === null ? [] : [encodeWorkConflict]),
                {
                  code: DVD_RECOVERY_EVIDENCE_ADMISSION.code,
                  message: DVD_RECOVERY_EVIDENCE_ADMISSION.message,
                },
                ...recoveryStorage.blockingReasons,
              ],
              currentWork: {
                recovery: recovery?.work === undefined || recovery.work === null
                  ? null
                  : archiveRecoveryWorkIdentity(recovery.work),
                encodeJobs: conflictingEncodeJobs,
              },
              storage: recoveryStorage,
              ...(ownership === null ? {} : { ownership }),
            },
          }),
        detectedDisc: access.catalog.listDetectedDiscs(undefined, {
          ids: [archive.detectedDiscId],
        }).map(visibleDisc)[0] ?? null,
        archiveJobs: access.archiveJobs.listForArchive(archive.id)
          .map(visibleArchiveJob),
        lineage: {
          previousArchive: previousArchive === null
            ? null
            : visibleArchive(previousArchive, evidenceHeaders),
          newArchives: newArchives.map((newArchive) =>
            visibleArchive(newArchive, evidenceHeaders)
          ),
          rearchiveRequests: access.archiveRequests.listForRearchiveSources([archive.id]),
        },
        references: {
          discSelections: discSelections.map((selection) => ({
            ...selection,
            catalogStatus: activeDiscSelectionIds.has(selection.id)
              ? "active"
              : "historical",
          })),
          encodeJobs: visibleEncodeJobs(access, encodeJobs),
        },
        availableActions: [
          { name: "verify-archive", eligible: true, reason: null },
          {
            name: "request-rearchive",
            eligible: rearchiveEligible,
            requiredInputs: ["mutationKey", "sourceArchiveId"],
            reason: rearchiveReason,
            blockingReasons: rearchiveReason === null
              ? []
              : [rearchiveReason],
          },
        ],
      };
    }
    case "encode-jobs": {
      const job = access.encodeJobs.find(id as EncodeJobId);
      if (!job) return null;
      const selection = access.catalog.listDiscSelections({ ids: [job.discSelectionId], includeHistorical: true })[0];
      const archives = selection === undefined
        ? []
        : access.catalog.listOriginalDiscArchives({
            ids: [selection.originalDiscArchiveId],
          });
      const evidenceHeaders = evidenceHeadersForArchives(access, archives);
      const [profile] = access.encodingProfiles.list({ ids: [job.encodingProfileId] });
      const recovery = selection === undefined
        ? null
        : access.catalog.findArchiveRecovery(selection.originalDiscArchiveId);
      const requeue = createEncodeRequeueAvailabilityReader(access, options.mediaLibraryPath)(job, selection, profile);
      const history = access.encodeJobs.listForDiscSelection(
        job.discSelectionId,
      );
      const correctionLinks = correctionLinksForJobs(
        access,
        [...new Set([job.id, ...history.map(({ id }) => id)])],
      );
      const relatedRetainedPage = retainedOutputPageForJobs(
        access,
        correctionLinks.map(({ id }) => id),
      );
      const outputPage = access.encodeJobs.listRetainedOutputHistoryPage(
        job.id,
        options,
      );
      const retainedOutputs = [
        ...relatedRetainedPage.outputs.filter(
          ({ sourceEncodeJobId }) => sourceEncodeJobId !== job.id,
        ),
        ...outputPage.outputs,
      ];
      const directCorrectionJobIds = new Set([
        job.id,
        ...(job.predecessorEncodeJobId === null
          ? []
          : [job.predecessorEncodeJobId]),
        ...correctionLinks.flatMap((candidate) =>
          candidate.predecessorEncodeJobId === job.id
            ? [candidate.id]
            : []
        ),
      ]);
      const directCorrectionLinks = correctionLinks.filter(({ id }) =>
        directCorrectionJobIds.has(id)
      );
      const directRetainedOutputs = retainedOutputs.filter((output) =>
        output.predecessorEncodeJobId === job.id ||
        output.replacementEncodeJobId === job.id
      );
      const relatedJobs = [...new Map(
        [job, ...history, ...correctionLinks].map((candidate) => [
          candidate.id,
          candidate,
        ]),
      ).values()];
      const visibleById = new Map(visibleEncodeJobs(access, relatedJobs, {
        correctionLinks,
        retainedOutputs,
        truncatedSourceEncodeJobIds: [
          ...relatedRetainedPage.truncatedSourceEncodeJobIds,
          ...(outputPage.nextOffset === null ? [] : [job.id]),
        ],
      }).map((candidate) => [candidate.id, candidate]));
      const visibleJob = visibleById.get(job.id)!;
      const claimPage = access.encodeJobs.listClaimSnapshots(job.id, { limit: options.limit + 1, offset: options.offset });
      const failedPage = access.encodeJobs.listValidationFailedOutputSummaries(job.id, { limit: options.limit + 1, offset: options.offset });
      const pageArtifacts = [
        ...visibleJob.encodeOutputArtifacts.filter(({ state }) => state === "retained" || (state === "published" && options.offset === 0)),
        ...failedPage.slice(0, options.limit).map((output) => ({ identity: validationFailedEncodeOutputArtifactIdentity(output.id), state: "validation_failed" as const })),
      ];
      return {
        ...visibleJob,
        encodeOutputArtifacts: pageArtifacts,
        encodeOutputArtifactPage: {
          offset: options.offset,
          limit: options.limit,
          nextOffset: failedPage.length > options.limit ? options.offset + options.limit : outputPage.nextOffset,
        },
        claimSnapshots: claimPage.slice(0, options.limit),
        claimSnapshotPage: { limit: options.limit, offset: options.offset, nextOffset: claimPage.length > options.limit ? options.offset + options.limit : null },
        failureReports: access.encodeJobs.listFailureReports([job.id]),
        discSelection: selection ?? null,
        archive: archives.map((archive) =>
          visibleArchive(archive, evidenceHeaders)
        )[0] ?? null,
        history: history.map((candidate) => visibleById.get(candidate.id)!),
        correctionLinks: directCorrectionLinks.map((candidate) =>
          visibleById.get(candidate.id)!
        ),
        retainedOutputs: directRetainedOutputs.map((output) => ({
          ...output,
          artifactIdentity: retainedEncodeOutputArtifactIdentity(output.id),
        })),
        ...(recovery === null
          ? {}
          : {
            currentWork: {
              recovery: {
                id: recovery.id,
                originalDiscArchiveId: recovery.originalDiscArchiveId,
                work: recovery.work === null
                  ? null
                  : archiveRecoveryWorkIdentity(recovery.work),
              },
            },
          }),
        availableActions: encodeActions(job, requeue),
      };
    }
    case "worker-incidents": {
      const incident = access.workerIncidents.find(id as WorkerIncidentId);
      return incident ? visibleIncident(incident) : null;
    }
    case "filesystem-verifications": {
      const run = access.filesystemVerification.find(id as FilesystemVerificationRunId);
      return run === null ? null : visibleVerificationRun(run);
    }
    case "archive-audits": {
      const run = access.archiveAudits.find(id as ArchiveAuditRunId);
      return run === null ? null : visibleArchiveAuditRun(run);
    }
  }
}

export function inspectOperations(
  access: Pick<DataAccess, "readConsistentSnapshot">,
  kind: OperationKind,
  options: OperationInspectionOptions = {},
) {
  return inspectOperationsAt(access, kind, { ...options, observedAt: new Date() });
}

function inspectOperationsAt(
  access: Pick<DataAccess, "readConsistentSnapshot">,
  kind: OperationKind,
  options: OperationInspectionOptions & { observedAt: Date },
) {
  const limit = options.limit ?? DEFAULT_LIMIT;
  const offset = options.offset ?? 0;
  if (!validOperationLimit(limit) || !Number.isSafeInteger(offset) || offset < 0 ||
    (options.offset !== undefined &&
      (kind !== "encode-jobs" || options.id === undefined)) ||
    (kind === "activity" && options.id !== undefined) ||
    (options.view !== undefined && (options.view !== "summary" || !supportsOperationSummary(kind) ||
      options.id === undefined || options.limit !== undefined))) {
    throw new RangeError("Invalid operation query.");
  }
  return access.readConsistentSnapshot((snapshot) =>
    options.id === undefined
      ? { schemaVersion: 1, kind, items: readList(snapshot, kind, limit, options) }
      : {
        schemaVersion: 1,
        kind,
        item: readDetail(
          snapshot,
          kind as Exclude<OperationKind, "activity">,
          options.id!,
          {
            limit,
            offset,
            observedAt: options.observedAt,
            view: options.view,
            mediaLibraryPath: options.mediaLibraryPath,
            ...(options.originalsLibraryPath === undefined
              ? {}
              : { originalsLibraryPath: options.originalsLibraryPath }),
            ...(options.archiveImageOwnership === undefined
              ? {}
              : { archiveImageOwnership: options.archiveImageOwnership }),
          },
        ),
      }
  );
}

export async function inspectOperationsWithArtifacts(
  access: DataAccess,
  kind: OperationKind,
  options: OperationInspectionOptions = {},
) {
  // Observation time is metadata, so it must not make the consistency reads differ.
  const observationOptions = {
    ...options,
    // Archive summaries use the same passive checkpoint probe as intake.
    ...(kind === "original-disc-archives" && options.view === "summary" && options.archiveImageOwnership === undefined
      ? { originalsLibraryPath: undefined } : {}),
    observedAt: new Date(),
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const inspection = inspectOperationsAt(access, kind, observationOptions);
    if ("item" in inspection && inspection.item && "checkpointAvailability" in inspection.item) {
      const { item } = inspection;
      const { checkpoint, recovery } = item;
      if (checkpoint && recovery?.controls.resume.eligible) {
        const observation = await observeRecoveryCheckpoint(access, {
          originalDiscArchiveId: item.id,
          currentManifestId: checkpoint.manifestId,
          currentManifestRevision: checkpoint.revision,
          currentManifestDigest: checkpoint.manifestDigest,
        }, defaultArchiveImageOwnership);
        const controls = verifyRecoveryControlCheckpoint(recovery.controls, observation);
        return { ...inspection, item: { ...item, recovery: {
          ...recovery,
          controls,
          availableActions: recovery.availableActions.map((action) => action.name === "resume" ? controls.resume : action),
        } } };
      }
      return inspection;
    }
    if (
      kind !== "original-disc-archives" || options.id === undefined ||
      !("item" in inspection) || inspection.item === null ||
      inspection.item === undefined ||
      !("archiveArtifact" in inspection.item)
    ) {
      return inspection;
    }
    const item = inspection.item as typeof inspection.item & {
      archiveArtifact: ArchiveArtifact;
    };
    try {
      const enrichedArtifact = await enrichArchiveArtifactSourceIdentity(
        access,
        item.archiveArtifact,
      );
      const refreshedInspection = inspectOperationsAt(access, kind, observationOptions);
      if (
        !("item" in refreshedInspection) ||
        refreshedInspection.item === null ||
        refreshedInspection.item === undefined ||
        !("archiveArtifact" in refreshedInspection.item)
      ) {
        throw new ArchiveArtifactChangedError();
      }
      const refreshedItem = refreshedInspection.item as
        typeof refreshedInspection.item & { archiveArtifact: ArchiveArtifact };
      const refreshedEnrichedArtifact = await enrichArchiveArtifactSourceIdentity(
        access,
        refreshedItem.archiveArtifact,
      );
      if (
        JSON.stringify(enrichedArtifact) !==
          JSON.stringify(refreshedEnrichedArtifact)
      ) {
        throw new ArchiveArtifactChangedError();
      }
      return {
        ...refreshedInspection,
        item: {
          ...refreshedItem,
          archiveArtifact: refreshedEnrichedArtifact,
        },
      };
    } catch (error) {
      if (!(error instanceof ArchiveArtifactChangedError) || attempt === 2) {
        throw error;
      }
    }
  }
  throw new ArchiveArtifactChangedError();
}

const TERMINAL_STATUSES: Record<WaitableKind, readonly string[]> = {
  "disc-inspections": ["completed", "failed", "aborted"],
  "archive-requests": ["fulfilled", "cancelled", "needs_attention"],
  "archive-jobs": ["completed", "failed", "cancelled", "aborted"],
  "archive-recoveries": [
    "paused",
    "completed",
    "failed",
    "stopped",
    "faulted",
  ],
  "encode-jobs": ["completed", "failed", "cancelled"],
  "archive-audits": ["completed", "failed"],
  "filesystem-verifications": ["completed", "failed"],
};

export async function waitForOperation(
  access: Pick<DataAccess, "readConsistentSnapshot">,
  kind: WaitableKind,
  id: string,
  timeoutMs: number,
  pollMs = 500,
  mediaLibraryPath?: string,
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000 ||
    !Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 5_000) {
    throw new RangeError("Invalid wait duration.");
  }
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const current = inspectOperations(access, kind, { id, mediaLibraryPath });
    const item = current.item as { status: string } | null;
    if (item === null) return { schemaVersion: 1, outcome: "not_found", kind, id, current: null };
    if (TERMINAL_STATUSES[kind].includes(item.status) &&
      !(kind === "disc-inspections" && item.status === "failed" &&
        "manualRetryRequestedAt" in item && item.manualRetryRequestedAt !== null)) {
      return { schemaVersion: 1, outcome: "settled", kind, id, current: item };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return { schemaVersion: 1, outcome: "timeout", kind, id, current: item };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, pollMs)));
  }
}
