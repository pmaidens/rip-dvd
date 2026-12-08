import type { TitleDisposition } from "./disc-catalog.js";
import type { SavedDvdRescueBindingSource } from "./saved-dvd-rescue.js";
import type { CatalogReviewOutcome, DiscSelectionId, DvdTitleDamageDecisionInspection, DvdTitleIdentityId, OriginalDiscArchiveId } from "./types.js";

export type CatalogMapping = Extract<TitleDisposition, { action: "map" }>;

export interface ArchivePlaybackPath {
  titleNumber: number;
  titleIdentityId: DvdTitleIdentityId | null;
  chapterStart: number | null;
  chapterEnd: number | null;
  effectiveAngle: number;
}

export interface ArchivePlaybackExpected {
  archiveReviewRevision: string;
  sourceRevision: string;
  completedRevisionId: string | null;
  checkpoint: { manifestId: string; revision: number; manifestDigest: string } | null;
}

export interface ArchivePlaybackRequest {
  action: "bind_playback";
  expected: ArchivePlaybackExpected;
  mappingId: string;
  playback: ArchivePlaybackPath;
}

export interface ArchivePlaybackReason {
  code: string;
  message: string;
}

export interface ArchivePlaybackCandidate {
  playback: ArchivePlaybackPath;
  proof: { kind: "original_full_copy" | "saved_dvd_rescue"; id: string } | {
    kind: "title_identity"; id: string; originalObservationId: string; originalStructuralAssessmentId: string | null;
  };
}

export interface ArchivePlaybackBinding {
  id: string;
  mapping: CatalogMapping;
  mediaTitle: string | null;
  inspectedTitleNumber: number | null;
  candidates: readonly ArchivePlaybackCandidate[];
  reasons: readonly ArchivePlaybackReason[];
  state: "compatible" | "unresolved";
  playback: ArchivePlaybackPath | null;
  proof: ArchivePlaybackCandidate["proof"] | null;
  reviewed: boolean;
  reviewReceiptId: string | null;
  readinessReasons: readonly ArchivePlaybackReason[];
}

export function archiveDamageBindings(items: readonly ArchivePlaybackBinding[]) {
  return items.map(({ id, mapping, playback, proof }) => ({ id, mapping, playback, proof }));
}

export interface ArchiveDamageReviewScope {
  expected: ArchivePlaybackExpected;
  bindings: ReturnType<typeof archiveDamageBindings>;
  mainFeatureResolutions: readonly { bindingId: string; titleIdentityId: DvdTitleIdentityId }[];
  priorDecisionId: string | null;
}

export interface ArchivePlaybackReviewEvidence {
  outcome: CatalogReviewOutcome;
  titleDamage: {
    state: DvdTitleDamageDecisionInspection["state"] | "binding_review_required" | "unavailable";
    currentDecisionId: string | null;
    latestDecisionId: string | null;
    assessmentId: string | null;
    reviewSetId: string | null;
  } | null;
}

export interface ArchivePlaybackSnapshot {
  expected: ArchivePlaybackExpected;
  items: readonly ArchivePlaybackBinding[];
  admissionReasons: readonly ArchivePlaybackReason[];
  readinessReasons: readonly ArchivePlaybackReason[];
  decisionRevision: string;
  reviewEvidence: ArchivePlaybackReviewEvidence;
}

export function describeArchivePlaybackReadiness(playback: ArchivePlaybackSnapshot) {
  const sourceReady = playback.readinessReasons.length === 0;
  const admissionAvailable = playback.admissionReasons.length === 0;
  return {
    state: sourceReady && admissionAvailable ? "ready" as const : "blocked" as const,
    sourceReady, admissionAvailable, reasons: playback.readinessReasons, admissionReasons: playback.admissionReasons,
  };
}

export interface ArchivePlaybackHistoryItem {
  id: string;
  recordedAt: string;
  expected: ArchivePlaybackExpected;
  binding: ArchivePlaybackBinding;
  admissionReasons: readonly ArchivePlaybackReason[];
  readinessReasons: readonly ArchivePlaybackReason[];
  decisionRevision: string;
  reviewEvidence: ArchivePlaybackReviewEvidence;
  automaticRescueSelectionId?: DiscSelectionId;
}

export interface EncodeCatalogBinding {
  bindingId: string;
  completedRevisionId: string;
}

export interface EncodeQueueCandidate extends EncodeCatalogBinding {
  discSelectionId: DiscSelectionId;
  label: string | null;
  sourceDescription: string;
  savedRescue?: true;
}

export interface ArchiveEncodingSource {
  archiveId: OriginalDiscArchiveId;
  playback: ArchivePlaybackSnapshot;
  selectionIdsByBinding: ReadonlyMap<string, DiscSelectionId>;
  savedRescueByBinding?: ReadonlyMap<string, SavedDvdRescueBindingSource>;
}

export interface ArchivePlaybackReadAccess {
  read(id: OriginalDiscArchiveId): ArchivePlaybackSnapshot;
  readEncodingSource(id: OriginalDiscArchiveId): ArchiveEncodingSource | null;
  listArchivesWithCompletedCatalog(): OriginalDiscArchiveId[];
  listEncodingCandidates(): EncodeQueueCandidate[];
  encodingContextForRevision(revisionId: string): {
    archiveIds: OriginalDiscArchiveId[];
    completed: boolean;
    currentCompletedRevisionId: string | null;
  } | null;
  findBindingHistory(bindingId: string): { archiveId: OriginalDiscArchiveId; mappingId: string } | null;
  history(id: OriginalDiscArchiveId, filter: { historyId?: string; revision?: number }, offset: number, limit: number):
    { count: number; items: ArchivePlaybackHistoryItem[] };
}

export interface ArchivePlaybackAccess extends ArchivePlaybackReadAccess {
  preview(id: OriginalDiscArchiveId, request: ArchivePlaybackRequest): {
    schemaVersion: 1;
    originalDiscArchiveId: OriginalDiscArchiveId;
    action: "bind_playback";
    expected: ArchivePlaybackExpected;
    mappingId: string;
    playback: ArchivePlaybackPath;
    proof: ArchivePlaybackCandidate["proof"] | null;
    previewToken: string | null;
    requiresAcknowledgement: boolean;
    blockingReasons: readonly ArchivePlaybackReason[];
    affectedIds: { originalDiscArchiveId: OriginalDiscArchiveId; mappingId: string };
  };
  commit(id: OriginalDiscArchiveId, request: ArchivePlaybackRequest, mutationKey: string, previewToken: string):
    { schemaVersion: 1; originalDiscArchiveId: OriginalDiscArchiveId; decision: ArchivePlaybackHistoryItem };
}

export class ArchivePlaybackError extends Error {
  constructor(
    readonly code: "STALE_ARCHIVE_REVIEW" | "STALE_CATALOG_REVISION" | "PLAYBACK_BINDING_UNRESOLVED",
    message: string,
    readonly details: { current: ArchivePlaybackExpected; affectedIds: { originalDiscArchiveId: OriginalDiscArchiveId; mappingId: string }; reasons: readonly ArchivePlaybackReason[] },
  ) { super(message); }
}
