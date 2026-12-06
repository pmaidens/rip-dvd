import type { ArchivePlaybackExpected, ArchivePlaybackPath, ArchivePlaybackCandidate, ArchivePlaybackReason } from "./archive-playback.js";
import type { CorrectedEncodeReplacementInput, EncodeJobId, OriginalDiscArchiveId } from "./types.js";

interface RearchiveReviewScope {
  sourceArchiveId: OriginalDiscArchiveId;
  expected: { prior: ArchivePlaybackExpected; fresh: ArchivePlaybackExpected };
}

export interface RearchivePlanRequest extends RearchiveReviewScope {
  action: "save_rearchive_plan";
  bindings: readonly { mappingId: string; playback: ArchivePlaybackPath }[];
}

export interface RearchiveDecisionRequest extends RearchiveReviewScope {
  action: "accept_rearchive";
  planRevision: string;
  replacementEncodes: readonly (CorrectedEncodeReplacementInput & { bindingId: string })[];
}

export type ArchiveReviewRearchiveRequest = RearchivePlanRequest | RearchiveDecisionRequest;

export interface ArchiveReviewRearchivePlan extends RearchiveReviewScope {
  freshArchiveId: OriginalDiscArchiveId;
  revision: string;
  bindings: readonly (ArchivePlaybackCandidate & { mappingId: string; bindingId: string; mediaTitle: string | null })[];
}

export interface RearchiveWorkPreview {
  failedOutputReservationsToRelease: readonly EncodeJobId[];
  affectedEncodeJobs: readonly { id: EncodeJobId; status: "queued" | "running"; revision: string }[];
  availableReplacements: readonly {
    predecessorEncodeJobId: EncodeJobId;
    bindingIds: readonly string[];
    status: string;
    ready: boolean;
    encodingProfileId: CorrectedEncodeReplacementInput["encodingProfileId"];
    outputPath: string;
    revision: string;
  }[];
  replacementProfiles: readonly { id: CorrectedEncodeReplacementInput["encodingProfileId"]; displayName: string; active: boolean }[];
  replacementEncodes: readonly (RearchiveDecisionRequest["replacementEncodes"][number] & { replacesExistingOutput: boolean })[];
}

export interface ArchiveReviewRearchiveDecision {
  id: string;
  sourceArchiveId: OriginalDiscArchiveId;
  freshArchiveId: OriginalDiscArchiveId;
  plan: ArchiveReviewRearchivePlan;
  recordedAt: string;
  affectedEncodeJobs: readonly { id: EncodeJobId; status: string }[];
  releasedFailedOutputReservations: readonly EncodeJobId[];
  replacementEncodeJobs: readonly { id: EncodeJobId; predecessorEncodeJobId: EncodeJobId | null; bindingId: string }[];
}

export class ArchiveReviewRearchiveError extends Error {
  constructor(
    readonly code: "STALE_REARCHIVE_PLAN" | "REARCHIVE_UNAVAILABLE",
    message: string,
    readonly details: {
      reasons: readonly ArchivePlaybackReason[];
      current?: RearchiveReviewScope;
      affectedIds?: { originalDiscArchiveId: OriginalDiscArchiveId; sourceArchiveId: OriginalDiscArchiveId };
    },
  ) { super(message); }
}
