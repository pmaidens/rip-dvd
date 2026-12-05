import type { ArchiveRequestReview, ArchiveSourceReview } from "@rip-dvd/data-access";

export class InvalidArchivingReviewError extends Error {
  readonly code = "INVALID_ARCHIVING_REVIEW";

  constructor() {
    super("Invalid Archiving review inputs.");
  }
}

function reviewFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) {
    throw new InvalidArchivingReviewError();
  }
  return value as Record<string, unknown>;
}

function reviewedId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    throw new InvalidArchivingReviewError();
  }
  return value.trim();
}

export function parseArchiveSourceReview(value: unknown): ArchiveSourceReview | undefined {
  if (value === undefined) return undefined;
  const { inspectionId, previousRequestId } = reviewFields(value, ["inspectionId", "previousRequestId"]);
  return { inspectionId: reviewedId(inspectionId), previousRequestId: previousRequestId === null ? null : reviewedId(previousRequestId) };
}

export function parseArchiveRequestReview(value: unknown, operation: "cancel" | "retry"): ArchiveRequestReview | undefined {
  if (value === undefined) return undefined;
  const { status, attemptId } = reviewFields(value, ["status", "attemptId"]);
  if (status !== "needs_attention" && (operation === "retry" || (status !== "pending" && status !== "running"))) {
    throw new InvalidArchivingReviewError();
  }
  if (status === "running" && attemptId === null) throw new InvalidArchivingReviewError();
  return { status, attemptId: attemptId === null ? null : reviewedId(attemptId) };
}

export function parseInspectionRetryReview(value: unknown): { attemptId: string } | undefined {
  if (value === undefined) return undefined;
  const { attemptId } = reviewFields(value, ["attemptId"]);
  return { attemptId: reviewedId(attemptId) };
}
