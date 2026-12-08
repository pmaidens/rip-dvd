import type { OutOfRangeDvdReadFailureResult } from "./dvd-read-failure-protocol.js";
import type { OriginalDiscArchiveId } from "./types.js";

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
