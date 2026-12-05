import {
  discInspectionAttemptId,
  DomainInvariantError,
  DVD_RECOVERY_EVIDENCE_ADMISSION,
  type ArchiveJob,
  type ArchiveRequest,
  type ArchiveRequestReview,
  type ArchiveSourceReview,
  type ConsistentReadAccess,
  type DetectedDiscId,
  type DiscInspection,
} from "@rip-dvd/data-access";

type BlockingReason = { code: string; message: string };

type MutationAction<Operation extends string, Kind extends string, Review> = {
  operation: Operation;
  target: { kind: Kind; id: string };
  review: Review | null;
  confirmation: "waiting" | "running" | "new_request" | null;
  blockingReason: BlockingReason | null;
};

type ArchiveSourceAction = MutationAction<"request_archive" | "request_archive_again", "detected-discs", ArchiveSourceReview>;

export type DiscIntakeMutationAction =
  | ArchiveSourceAction
  | MutationAction<"retry_inspection", "disc-inspections", { attemptId: string }>
  | MutationAction<"cancel_archive" | "retry_archive", "archive-requests", ArchiveRequestReview>;

export type DiscIntakeAction = DiscIntakeMutationAction | {
  operation: "investigate_problem";
  target: { kind: "disc-inspections" | "archive-requests"; id: string };
  attemptId: string;
};

export function inspectionIntakeActions(inspection: DiscInspection, reportAttemptId: string | null): DiscIntakeAction[] {
  if (inspection.status !== "failed") return [];
  const blockingReason = !inspection.isCurrent
    ? { code: "INSERTION_UNAVAILABLE", message: "The inspected disc is no longer in this drive." }
    : inspection.manualRetryRequestedAt
      ? { code: "INSPECTION_RETRY_REQUESTED", message: "Retry already requested." }
      : null;
  const actions: DiscIntakeAction[] = reportAttemptId
    ? [{ operation: "investigate_problem", target: { kind: "disc-inspections", id: inspection.id }, attemptId: reportAttemptId }]
    : [];
  actions.push({
    operation: "retry_inspection", target: { kind: "disc-inspections", id: inspection.id },
    review: { attemptId: discInspectionAttemptId(inspection.id, inspection.attemptCount) },
    confirmation: null, blockingReason,
  });
  return actions;
}

export function archiveRequestIntakeActions(request: ArchiveRequest, attempt: ArchiveJob | null): DiscIntakeAction[] {
  const { status } = request;
  const target = { kind: "archive-requests" as const, id: request.id };
  const actions: DiscIntakeAction[] = [];
  if (status === "needs_attention" && attempt?.status === "failed") {
    actions.push({ operation: "investigate_problem", target, attemptId: attempt.id });
  }
  if (status === "needs_attention") {
    actions.push({
      operation: "retry_archive", target, review: { status, attemptId: attempt?.id ?? null },
      confirmation: null, blockingReason: request.evidenceFormat === null ? null : DVD_RECOVERY_EVIDENCE_ADMISSION,
    });
  }
  if (status === "pending" || status === "running" || status === "needs_attention") {
    actions.push({
      operation: "cancel_archive", target, review: { status, attemptId: attempt?.id ?? null },
      confirmation: status === "running" ? "running" : "waiting",
      blockingReason: status === "running" && attempt?.status !== "running"
        ? { code: "ARCHIVE_JOB_UNAVAILABLE", message: "The running Archive Job is unavailable." } : null,
    });
  }
  return actions;
}

export function archiveSourceAction(
  access: Pick<ConsistentReadAccess, "archiveRequests">,
  detectedDiscId: DetectedDiscId,
): ArchiveSourceAction {
  const target = { kind: "detected-discs" as const, id: detectedDiscId };
  try {
    const source = access.archiveRequests.reviewIntakeSource(detectedDiscId);
    const again = source.requestStatus === "cancelled";
    return {
      operation: again ? "request_archive_again" : "request_archive", target,
      review: source.inspectionId ? { inspectionId: source.inspectionId, previousRequestId: source.requestId } : null,
      blockingReason: source.blockingReason, confirmation: again ? "new_request" : null,
    };
  } catch (error) {
    if (!(error instanceof DomainInvariantError)) throw error;
    return {
      operation: "request_archive", target, review: null, confirmation: null,
      blockingReason: { code: "ARCHIVE_REQUEST_IDENTITY_UNAVAILABLE", message: "Archive Request identity is unavailable." },
    };
  }
}

export function archiveRequestAgainActions(access: ConsistentReadAccess, request: ArchiveRequest): DiscIntakeMutationAction[] {
  if (request.status !== "cancelled") return [];
  const best = archiveSourceAction(access, request.detectedDiscId);
  if (matchesCancelledRequest(best, request)) return [best];
  const matches = access.discInspections.list({ currentOnly: true }).flatMap(({ detectedDiscId }) => {
    if (!detectedDiscId || detectedDiscId === request.detectedDiscId) return [];
    const action = archiveSourceAction(access, detectedDiscId);
    return matchesCancelledRequest(action, request) ? [action] : [];
  });
  if (matches.length === 1) return matches;
  return [{
    operation: "request_archive_again", target: { kind: "detected-discs", id: request.detectedDiscId },
    review: null, confirmation: "new_request",
    blockingReason: { code: "MATCHING_INSERTION_UNAVAILABLE", message: matches.length
      ? "More than one inserted DVD matches this request. Open the intended Disc Inspection."
      : "A currently eligible matching DVD is required for a new Archive Request." },
  }];
}

function matchesCancelledRequest(action: ArchiveSourceAction, request: ArchiveRequest) {
  return action.operation === "request_archive_again" && !action.blockingReason && action.review?.previousRequestId === request.id;
}
