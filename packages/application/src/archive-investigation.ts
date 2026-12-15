import {
  DomainInvariantError,
  type ArchiveJob,
  type ArchiveJobId,
  type ArchiveRequestId,
  type ConsistentReadAccess,
  type DataAccess,
  type DvdArchiveEvidenceHeader,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";

import {
  ARCHIVE_PHASE_LABELS,
  archiveReadFailureEvidence,
  describeArchiveJobFailure,
} from "./archive-job-failure.js";
import { archiveJobProgressPhase, describeArchiveJobTiming } from "./archive-job-timing.js";
import {
  readDiscInspectionHistory,
  readDiscInspectionReport,
  type HistoryInput,
  type ReportInput,
} from "./disc-inspection-evidence.js";
import {
  detailPageLimit,
  DiscIntakeEvidenceError,
  evidenceBinding,
  pageAttemptHistory,
  pageBoundEvidence,
  readCursor,
  validId,
} from "./disc-intake-pagination.js";

export function describeArchiveAttempt(job: ArchiveJob, observedAt?: Date) {
  const timing = describeArchiveJobTiming(job, observedAt);
  return {
    id: job.id,
    attemptNumber: job.attemptOrdinal,
    outcome: job.status,
    phase: archiveJobProgressPhase(job),
    archiveRequestId: job.archiveRequestId,
    originalDiscArchiveId: job.originalDiscArchiveId,
    discInspectionId: job.discInspectionId,
    progressBytes: job.progressBytes,
    copyExtent: job.copyExtent ?? null,
    startedAt: timing.startedAt,
    endedAt: timing.completedAt,
    timing,
    hasReport: job.status === "failed",
  };
}

export type ArchiveAttempt = ReturnType<typeof describeArchiveAttempt>;

export function readRecordedArchiveCheckpoint(access: ConsistentReadAccess, id: OriginalDiscArchiveId) {
  try {
    const checkpoint = access.catalog.findDvdArchiveEvidenceHeader(id);
    return { checkpoint, availability: checkpoint ? "available" as const : "not_recorded" as const };
  } catch (error) {
    if (!(error instanceof DomainInvariantError)) throw error;
    return { checkpoint: null, availability: "unavailable" as const };
  }
}

export function findInitialArchiveJob(
  access: ConsistentReadAccess,
  id: OriginalDiscArchiveId,
  checkpoint: DvdArchiveEvidenceHeader | null,
) {
  if (!checkpoint) {
    const first = access.archiveJobs.findFirstCompletedForArchive(id);
    return first?.evidenceFormat === null ? first : null;
  }
  const source = access.archiveJobs.find(checkpoint.sourceArchiveJobId);
  return source?.originalDiscArchiveId === id ? source : null;
}

export function readDiscIntakeHistory(access: Pick<DataAccess, "readConsistentSnapshot">, input: HistoryInput) {
  switch (input.kind) {
    case "disc-inspections": return readDiscInspectionHistory(access, input);
    case "archive-requests": return readArchiveRequestHistory(access, input);
    case "original-disc-archives": return readRecoveryHistory(access, input);
    default: throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
}

function readArchiveRequestHistory(access: Pick<DataAccess, "readConsistentSnapshot">, input: HistoryInput) {
  if (input.kind !== "archive-requests" || !validId(input.id) || input.title !== undefined ||
    (input.collection !== undefined && input.collection !== "attempts")) {
    throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
  const id = input.id as ArchiveRequestId;
  const query = {
    id, collection: "archive-requests:attempts", title: null,
    limit: detailPageLimit(input.limit), cursor: input.cursor,
  };
  return access.readConsistentSnapshot((snapshot) => {
    if (!snapshot.archiveRequests.find(id)) throw new DiscIntakeEvidenceError("NOT_FOUND");
    const cursor = readCursor(query);
    const [latest] = snapshot.archiveJobs.listLatestForRequests([id]);
    const observedAt = new Date();
    const history = pageAttemptHistory(
      query, cursor, latest ? describeArchiveAttempt(latest, observedAt) : null,
      (headId) => {
        const head = snapshot.archiveJobs.find(headId as ArchiveJobId);
        return head?.archiveRequestId === id ? head.attemptOrdinal : undefined;
      },
      (bounds) => snapshot.archiveJobs.pageForRequest(id, bounds).map((job) => describeArchiveAttempt(job, observedAt)),
    );
    return {
      schemaVersion: 1, kind: "archive-requests", parentId: id, collection: "attempts",
      observedAt: observedAt.toISOString(), ...history,
    } as const;
  });
}

export function readRecoveryHistory(access: Pick<DataAccess, "readConsistentSnapshot">, input: HistoryInput) {
  if (!validId(input.id) || input.title !== undefined ||
    (input.collection !== undefined && input.collection !== "recovery-passes")) {
    throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
  const id = input.id as OriginalDiscArchiveId;
  const query = {
    id, collection: "original-disc-archives:recovery-passes", title: null,
    limit: detailPageLimit(input.limit), cursor: input.cursor,
  };
  return access.readConsistentSnapshot((snapshot) => {
    if (!snapshot.catalog.listOriginalDiscArchives({ ids: [id] })[0]) {
      throw new DiscIntakeEvidenceError("NOT_FOUND");
    }
    const cursor = readCursor(query);
    const recovery = snapshot.catalog.findArchiveRecovery(id);
    const { checkpoint, availability: checkpointAvailability } = readRecordedArchiveCheckpoint(snapshot, id);
    const passes = [...recovery?.passHistory ?? []].reverse();
    const evidence = recovery === null ? null : {
      binding: evidenceBinding([recovery.id, checkpointAvailability, checkpoint?.currentManifestId ?? null,
        checkpoint?.currentManifestDigest ?? null, passes]),
      count: passes.length,
      page: (offset: number, end: number) => passes.slice(offset, end),
    };
    return {
      schemaVersion: 1, kind: "original-disc-archives", parentId: id, collection: "recovery-passes",
      recoveryId: recovery?.id ?? null, checkpointRevision: checkpoint?.currentManifestRevision ?? null,
      checkpointAvailability,
      retainedHistoryStartsAt: passes.at(-1)?.passNumber ?? null,
      ...pageBoundEvidence(query, cursor, evidence, "No Archive Recovery was recorded."),
    } as const;
  });
}

export type RecoveryHistoryPage = ReturnType<typeof readRecoveryHistory>;
export type ArchiveRequestHistoryPage = ReturnType<typeof readArchiveRequestHistory>;

export function readDiscIntakeReport(access: Pick<DataAccess, "readConsistentSnapshot">, input: ReportInput) {
  return input.kind === "disc-inspections" ? readDiscInspectionReport(access, input) : readArchiveJobReport(access, input);
}

function readArchiveJobReport(access: Pick<DataAccess, "readConsistentSnapshot">, { kind, id, attemptId }: ReportInput) {
  if ((kind !== "archive-requests" && kind !== "original-disc-archives") || !validId(id) || !validId(attemptId)) {
    throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
  return access.readConsistentSnapshot((snapshot) => {
    const job = snapshot.archiveJobs.find(attemptId as ArchiveJobId);
    if (!job || (kind === "archive-requests" ? job.archiveRequestId !== id : job.originalDiscArchiveId !== id)) {
      throw new DiscIntakeEvidenceError("NOT_FOUND");
    }
    const { timing: _timing, ...attempt } = describeArchiveAttempt(job);
    const context = { schemaVersion: 1, kind, parentId: id, attempt } as const;
    if (!attempt.hasReport) return {
      ...context, availability: "unavailable", reason: "No investigation report was recorded for this Archive Job.", text: null,
    } as const;

    const failure = describeArchiveJobFailure(job);
    const text = [
      `${kind === "archive-requests" ? "Archive Request" : "Original Disc Archive"} ${id}`,
      `Archive Job attempt ${attempt.attemptNumber} (${attempt.id})`,
      "Outcome: Failed",
      `Phase: ${job.readFailureStage === null ? ARCHIVE_PHASE_LABELS[job.progressPhase] : "Copying"}`,
      `Started: ${attempt.startedAt ?? "Not recorded"}`,
      `Ended: ${attempt.endedAt ?? "Not recorded"}`,
      `Copied: ${attempt.progressBytes} bytes`,
      "", failure.explanation, failure.suggestedAction,
      ...archiveReadFailureEvidence(job).map(({ label, value }) => `${label}: ${value}`),
    ].join("\n");
    return { ...context, availability: "available", reason: null, text } as const;
  });
}

export type ArchiveJobReport = ReturnType<typeof readArchiveJobReport>;
