import type { OutOfRangeDvdReadFailureResult } from "./dvd-read-failure-protocol.js";
import type { DvdTitle } from "./dvd-scan.js";
import type { DiscSelectionId, EncodeJobId, EncodeSourceDecision, OriginalDiscArchiveId, UnreadableSectorRange } from "./types.js";

export interface SavedDvdRescueEvidence {
  schemaVersion: 1;
  archiveId: OriginalDiscArchiveId;
  archiveJobId: string;
  sourceSha256: string;
  rescueMapSha256: string;
  rescueMap: {
    schemaVersion: 1 | 2 | 3;
    archiveRequestId: string;
    fingerprint: string;
    declaredByteCount: number;
    imageByteCount: number;
    boundaryFailureProtocol: OutOfRangeDvdReadFailureResult | null;
    sectorSizeBytes: 2048;
    totalSectorCount: number;
    imageFilesystemIdentity: string;
    recoveryPolicyVersion: string;
    recoveryProtocol: {
      protocolVersion: 1;
      declaredByteCount: number;
      recoveredByteCount: number;
      recoveryPolicyVersion: string;
      badSectorCount: number;
      badAreaCount: number;
      badSectorBitmapHex: string;
      deferredSenseBitmapHex?: string;
    };
  };
  playbackObservation?: {
    titleNumber: number;
    effectiveAngle: number;
    chapterStart: number;
    chapterEnd: number;
    sampleDecode: "succeeded" | "failed";
    decoder: { name: string; version: string; settings: string[] };
  };
}

export interface SavedDvdRescueReason {
  code: string;
  message: string;
}

export interface SavedDvdRescueSourceRanges {
  complete: boolean;
  ranges: UnreadableSectorRange[];
}

export interface SavedDvdRescueSourceMap {
  navigation: SavedDvdRescueSourceRanges;
  chapters: SavedDvdRescueSourceRanges[];
}

export interface SavedDvdRescueDamage {
  mappingComplete: boolean;
  knownUnrecoveredSourceSectorCount: number;
  knownUnrecoveredSourceRanges: UnreadableSectorRange[];
  knownUnrecoveredSourceRangesTruncated: boolean;
  uniqueSourceSectorCount: number | null;
}

export type SavedDvdRescueDamageImpact = "unaffected" | "known" | "unknown";

export type SavedDvdRescuePath = {
  titleNumber: number;
} & ({
  state: "proved";
  effectiveAngle: 1;
  chapterStart: 1;
  chapterEnd: number;
  durationSeconds: number;
  audioStreamIds: number[];
  subtitleStreamIds: number[];
  navigation: { videoTitleSetNumber: number; titleSetTitleNumber: number; programChainNumber: number };
  sourceMap?: SavedDvdRescueSourceMap;
} | {
  state: "unresolved";
  reason: SavedDvdRescueReason;
});

export interface SavedDvdRescueInspection {
  paths: SavedDvdRescuePath[];
  reason: SavedDvdRescueReason | null;
}

export interface SavedDvdRescueRecord {
  sourceRevision: string;
  fileIdentity: string;
  evidence: SavedDvdRescueEvidence;
  inspection: SavedDvdRescueInspection;
}

export type SavedDvdRescueSelection = Pick<Extract<SavedDvdRescuePath, { state: "proved" }>,
  "titleNumber" | "effectiveAngle" | "navigation"> & { chapterStart: number; chapterEnd: number };

export interface SavedDvdRescueReviewedEvidence {
  receiptId: string;
  sourceRevision: string;
  rescueMapSha256: string;
  source: { sha256: string; sizeBytes: number };
}

export interface SavedDvdRescueAcceptance extends SavedDvdRescueReviewedEvidence {
  id: string;
  decision: "accepted";
  recordedAt: string;
  operator: string;
  selection: SavedDvdRescueSelection;
  damageImpact: Exclude<SavedDvdRescueDamageImpact, "unaffected">;
  damage?: SavedDvdRescueDamage;
  observedPlaybackDamage: boolean;
}

export interface SavedDvdRescueWithdrawalWork {
  id: EncodeJobId;
  discSelectionId: DiscSelectionId;
  status: "queued" | "running" | "cancellation_requested";
}

export interface SavedDvdRescueWithdrawal extends SavedDvdRescueReviewedEvidence {
  id: string;
  decision: "withdrawn";
  acceptedDecisionId: string;
  operator: string;
  recordedAt: string;
  selection: SavedDvdRescueSelection;
  affectedWork: SavedDvdRescueWithdrawalWork[];
}

export type SavedDvdRescueDecision = SavedDvdRescueAcceptance | SavedDvdRescueWithdrawal;

export interface SavedDvdRescueBindingSource {
  evidence: SavedDvdRescueReviewedEvidence;
  fileIdentity: string;
  selection: SavedDvdRescueSelection;
  title: DvdTitle;
  acceptance: SavedDvdRescueAcceptance | null;
  decisionId: string | null;
  damage: SavedDvdRescueDamage;
}

export function savedRescueDamageImpact(damage: SavedDvdRescueDamage): SavedDvdRescueDamageImpact {
  if (!damage.mappingComplete) return "unknown";
  return damage.knownUnrecoveredSourceSectorCount === 0 ? "unaffected" : "known";
}

export function isSavedDvdRescueSourceDecision(decision: EncodeSourceDecision | null | undefined) {
  return decision?.checkpoint === null && decision.reviewSetIdentity?.startsWith("saved-dvd-rescue-") === true;
}
