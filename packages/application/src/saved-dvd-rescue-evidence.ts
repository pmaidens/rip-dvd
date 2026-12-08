import { parseBadSectorBitmap, type OriginalDiscArchiveId, type SavedDvdRescueEvidence } from "@rip-dvd/data-access";
import { isDvdFingerprint } from "@rip-dvd/data-access/dvd-scan";

import { invalid } from "./archive-review-input.js";

export const SAVED_DVD_RESCUE_INPUT_LIMIT = 2_400_000;
const sectorSizeBytes = 2048;
const maxDvdBytes = 9_000_000_000;
const digest = /^[a-f0-9]{64}$/;
const reference = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function invalidMap(): never {
  invalid("Provide the complete retained DVD rescue map with matching extent, unreadable sectors and area counts.");
}

function parseMap(value: unknown): SavedDvdRescueEvidence["rescueMap"] {
  if (!isRecord(value)) invalidMap();
  const { schemaVersion, archiveRequestId, fingerprint, declaredByteCount, totalSectorCount,
    imageFilesystemIdentity, recoveryPolicyVersion, recoveryProtocol, imageByteCount, boundaryFailureProtocol } = value;
  if (schemaVersion !== 1 ||
    typeof archiveRequestId !== "string" || !reference.test(archiveRequestId) ||
    typeof fingerprint !== "string" || !isDvdFingerprint(fingerprint) ||
    !positiveInteger(declaredByteCount) || declaredByteCount > maxDvdBytes ||
    value.sectorSizeBytes !== sectorSizeBytes || !positiveInteger(totalSectorCount) ||
    totalSectorCount * sectorSizeBytes !== declaredByteCount ||
    (imageByteCount !== undefined && imageByteCount !== declaredByteCount) ||
    boundaryFailureProtocol !== undefined ||
    typeof imageFilesystemIdentity !== "string" || !/^\d{1,20}:\d{1,20}$/.test(imageFilesystemIdentity) ||
    (recoveryPolicyVersion !== "dvd-recovery-v1" && recoveryPolicyVersion !== "dvd-recovery-v2") ||
    !isRecord(recoveryProtocol)) invalidMap();

  const { badSectorBitmapHex, badSectorCount, badAreaCount, recoveredByteCount, deferredSenseBitmapHex } = recoveryProtocol;
  if (recoveryProtocol.protocolVersion !== 1 || recoveryProtocol.declaredByteCount !== declaredByteCount ||
    recoveryProtocol.recoveryPolicyVersion !== recoveryPolicyVersion ||
    !positiveInteger(badSectorCount) || badSectorCount > totalSectorCount ||
    !positiveInteger(badAreaCount) || badAreaCount > badSectorCount ||
    recoveredByteCount !== declaredByteCount - badSectorCount * sectorSizeBytes ||
    typeof badSectorBitmapHex !== "string" || (deferredSenseBitmapHex !== undefined &&
      (recoveryPolicyVersion !== "dvd-recovery-v2" || typeof deferredSenseBitmapHex !== "string"))) invalidMap();

  try {
    const ranges = parseBadSectorBitmap(badSectorBitmapHex, totalSectorCount);
    if (ranges.length !== badAreaCount || ranges.reduce((count, range) => count + range.sectorCount, 0) !== badSectorCount) invalidMap();
    if (deferredSenseBitmapHex !== undefined) {
      if (parseBadSectorBitmap(deferredSenseBitmapHex, totalSectorCount).length === 0) invalidMap();
      const unreadable = Buffer.from(badSectorBitmapHex, "hex");
      const deferred = Buffer.from(deferredSenseBitmapHex, "hex");
      if (deferred.some((byte, index) => (byte & ~unreadable[index]!) !== 0)) invalidMap();
    }
  } catch {
    invalidMap();
  }

  return {
    schemaVersion, archiveRequestId, fingerprint, declaredByteCount, sectorSizeBytes, totalSectorCount,
    imageFilesystemIdentity, recoveryPolicyVersion,
    recoveryProtocol: {
      protocolVersion: 1, declaredByteCount, recoveredByteCount, recoveryPolicyVersion,
      badSectorCount, badAreaCount, badSectorBitmapHex,
      ...(deferredSenseBitmapHex === undefined ? {} : { deferredSenseBitmapHex }),
    },
  };
}

function parseObservation(value: unknown): SavedDvdRescueEvidence["playbackObservation"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("Provide a Playback Observation with a title, angle, inclusive chapters and sample result.");
  const { titleNumber, effectiveAngle, chapterStart, chapterEnd, sampleDecode } = value;
  if (!positiveInteger(titleNumber) || titleNumber > 99 || !positiveInteger(effectiveAngle) || effectiveAngle > 9 ||
    !positiveInteger(chapterStart) || !positiveInteger(chapterEnd) || chapterEnd < chapterStart || chapterEnd > 999 ||
    (sampleDecode !== "succeeded" && sampleDecode !== "failed")) {
    invalid("Provide a Playback Observation with a title, angle, inclusive chapters and sample result.");
  }
  return { titleNumber, effectiveAngle, chapterStart, chapterEnd, sampleDecode };
}

export function parseSavedDvdRescueEvidence(value: unknown): SavedDvdRescueEvidence {
  if (!isRecord(value)) invalid("Provide a versioned saved DVD rescue record.");
  const { schemaVersion, archiveId, archiveJobId, sourceSha256, rescueMap, playbackObservation } = value;
  if (schemaVersion !== 1 || typeof archiveId !== "string" || !reference.test(archiveId) ||
    typeof archiveJobId !== "string" || !reference.test(archiveJobId) ||
    typeof sourceSha256 !== "string" || !digest.test(sourceSha256)) {
    invalid("Provide the publication archive and job IDs, the retained ISO SHA-256, and its rescue map.");
  }
  const observation = parseObservation(playbackObservation);
  return { schemaVersion, archiveId: archiveId as OriginalDiscArchiveId, archiveJobId, sourceSha256,
    rescueMap: parseMap(rescueMap), ...(observation ? { playbackObservation: observation } : {}) };
}
