export class ArchiveReviewError extends Error {
  constructor(
    readonly code: "INVALID_ARGUMENTS" | "STALE_CURSOR" | "STALE_ARCHIVE_REVIEW" | "STALE_CATALOG_REVISION" | "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE" | "RESCUE_SOURCE_MISMATCH" | "RESCUE_PROVENANCE_MISMATCH" | "RESCUE_OBSERVATION_MISMATCH",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function invalid(message = "Invalid Archive Review arguments."): never {
  throw new ArchiveReviewError("INVALID_ARGUMENTS", message);
}

export function record(value: unknown, fields: readonly string[]) {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))) invalid();
  return value as Record<string, unknown>;
}
