import type { ArchivePlaybackExpected, ArchivePlaybackReason } from "./archive-playback.js";
import type { CorrectedEncodeReplacementInput, OriginalDiscArchiveId } from "./types.js";

export const CORRECTED_ENCODE_REPLACEMENT_LIMIT = 100;

export interface ArchiveReviewReplacementInput extends CorrectedEncodeReplacementInput {
  bindingId: string;
}

export interface ArchiveReviewCompletionRequest {
  action: "confirm_legacy_review" | "queue_replacements";
  expected: ArchivePlaybackExpected;
  replacementEncodes: readonly ArchiveReviewReplacementInput[];
}

export class ArchiveReviewCompletionError extends Error {
  constructor(
    readonly code: "STALE_ARCHIVE_REVIEW" | "STALE_CATALOG_REVISION" | "ARCHIVE_REVIEW_COMPLETION_REJECTED",
    readonly details: {
      current: ArchivePlaybackExpected;
      affectedIds: { originalDiscArchiveId: OriginalDiscArchiveId };
      reasons: readonly ArchivePlaybackReason[];
    },
  ) {
    super(details.reasons[0]?.message ?? "Preview the current Archive Review decision again.");
  }
}
