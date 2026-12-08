import { createHash } from "node:crypto";

import {
  badSectorRanges, DVD_SECTOR_SIZE_BYTES, isProvenDvdBoundaryCandidate, parseDvdReadFailureResultProtocol, readBadSectorBitmap,
  type OriginalDiscArchiveId, type SavedDvdRescueEvidence,
} from "@rip-dvd/data-access";
import { isDvdFingerprint } from "@rip-dvd/data-access/dvd-scan";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";

export const SAVED_DVD_RESCUE_INPUT_LIMIT = 2_400_000;
const sectorSizeBytes = DVD_SECTOR_SIZE_BYTES;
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

function isImageTimestampProof(value: unknown) {
  return isRecord(value) && typeof value.ctimeNs === "string" && /^-?\d+$/.test(value.ctimeNs) &&
    typeof value.mtimeNs === "string" && /^-?\d+$/.test(value.mtimeNs);
}

function parseMap(value: unknown): SavedDvdRescueEvidence["rescueMap"] {
  if (!isRecord(value)) invalidMap();
  const { schemaVersion, archiveRequestId, fingerprint, declaredByteCount, totalSectorCount,
    imageFilesystemIdentity, recoveryPolicyVersion, recoveryProtocol } = value;
  if ((schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) ||
    typeof archiveRequestId !== "string" || !reference.test(archiveRequestId) ||
    typeof fingerprint !== "string" || !isDvdFingerprint(fingerprint) ||
    !positiveInteger(declaredByteCount) || declaredByteCount > maxDvdBytes ||
    value.sectorSizeBytes !== sectorSizeBytes || !positiveInteger(totalSectorCount) ||
    totalSectorCount * sectorSizeBytes !== declaredByteCount ||
    typeof imageFilesystemIdentity !== "string" || !/^\d{1,20}:\d{1,20}$/.test(imageFilesystemIdentity) ||
    (recoveryPolicyVersion !== "dvd-recovery-v1" && recoveryPolicyVersion !== "dvd-recovery-v2") ||
    !isRecord(recoveryProtocol)) invalidMap();

  const { boundaryAcceptanceImageProof, correctedRetryRetainedSectorProof } = value;
  if ((boundaryAcceptanceImageProof !== undefined &&
      (schemaVersion !== 3 || !isRecord(boundaryAcceptanceImageProof) ||
        !isImageTimestampProof(boundaryAcceptanceImageProof.source) ||
        (boundaryAcceptanceImageProof.accepted !== undefined && !isImageTimestampProof(boundaryAcceptanceImageProof.accepted)))) ||
    (correctedRetryRetainedSectorProof !== undefined &&
      (schemaVersion !== 3 || !isRecord(correctedRetryRetainedSectorProof) ||
        correctedRetryRetainedSectorProof.proofVersion !== "dvd-corrected-retry-retained-v1" ||
        typeof correctedRetryRetainedSectorProof.digest !== "string" || !digest.test(correctedRetryRetainedSectorProof.digest)))) invalidMap();

  let imageByteCount = declaredByteCount;
  let boundaryFailureProtocol: SavedDvdRescueEvidence["rescueMap"]["boundaryFailureProtocol"] = null;
  if (schemaVersion !== 1) {
    try {
      const boundary = parseDvdReadFailureResultProtocol(JSON.stringify(value.boundaryFailureProtocol), declaredByteCount);
      if (boundary.category !== "out_of_range") invalidMap();
      if (schemaVersion === 3) {
        if (!isProvenDvdBoundaryCandidate(boundary)) invalidMap();
        imageByteCount = boundary.retainedImageByteCount;
      }
      boundaryFailureProtocol = boundary;
      if (value.imageByteCount !== imageByteCount) invalidMap();
    } catch {
      invalidMap();
    }
  } else if (value.boundaryFailureProtocol !== undefined ||
    (value.imageByteCount !== undefined && value.imageByteCount !== declaredByteCount)) {
    invalidMap();
  }

  const { badSectorBitmapHex, badSectorCount, badAreaCount, recoveredByteCount, deferredSenseBitmapHex } = recoveryProtocol;
  const savedSectorCount = imageByteCount / sectorSizeBytes;
  if (recoveryProtocol.protocolVersion !== 1 || recoveryProtocol.declaredByteCount !== imageByteCount ||
    recoveryProtocol.recoveryPolicyVersion !== recoveryPolicyVersion ||
    !positiveInteger(badSectorCount) || badSectorCount > savedSectorCount ||
    !positiveInteger(badAreaCount) || badAreaCount > badSectorCount ||
    recoveredByteCount !== imageByteCount - badSectorCount * sectorSizeBytes ||
    typeof badSectorBitmapHex !== "string" || (deferredSenseBitmapHex !== undefined &&
      (recoveryPolicyVersion !== "dvd-recovery-v2" || typeof deferredSenseBitmapHex !== "string"))) invalidMap();

  try {
    const unreadable = readBadSectorBitmap(badSectorBitmapHex, savedSectorCount);
    let countedAreas = 0;
    let countedSectors = 0;
    for (const range of badSectorRanges(unreadable, savedSectorCount)) {
      countedAreas++;
      countedSectors += range.sectorCount;
    }
    if (countedAreas !== badAreaCount || countedSectors !== badSectorCount) invalidMap();
    if (deferredSenseBitmapHex !== undefined) {
      const deferred = readBadSectorBitmap(deferredSenseBitmapHex, savedSectorCount);
      if (!deferred.some((byte) => byte !== 0) ||
        deferred.some((byte, index) => (byte & ~unreadable[index]!) !== 0)) invalidMap();
    }
  } catch {
    invalidMap();
  }

  return {
    schemaVersion, archiveRequestId, fingerprint, declaredByteCount, imageByteCount, boundaryFailureProtocol, sectorSizeBytes, totalSectorCount: savedSectorCount,
    imageFilesystemIdentity, recoveryPolicyVersion,
    recoveryProtocol: {
      protocolVersion: 1, declaredByteCount: imageByteCount, recoveredByteCount, recoveryPolicyVersion,
      badSectorCount, badAreaCount, badSectorBitmapHex,
      ...(deferredSenseBitmapHex === undefined ? {} : { deferredSenseBitmapHex }),
    },
  };
}

function parseObservation(value: unknown): SavedDvdRescueEvidence["playbackObservation"] {
  if (value === undefined) return undefined;
  const { titleNumber, effectiveAngle, chapterStart, chapterEnd, sampleDecode, decoder } =
    record(value, ["titleNumber", "effectiveAngle", "chapterStart", "chapterEnd", "sampleDecode", "decoder"]);
  if (!positiveInteger(titleNumber) || titleNumber > 99 || !positiveInteger(effectiveAngle) || effectiveAngle > 9 ||
    !positiveInteger(chapterStart) || !positiveInteger(chapterEnd) || chapterEnd < chapterStart || chapterEnd > 999 ||
    (sampleDecode !== "succeeded" && sampleDecode !== "failed")) {
    invalid("Provide a Playback Observation with a title, angle, inclusive chapters and sample result.");
  }
  const { name, version, settings } = record(decoder, ["name", "version", "settings"]);
  if (typeof name !== "string" || !name.trim() || name.length > 128 ||
    typeof version !== "string" || !version.trim() || version.length > 128 ||
    !Array.isArray(settings) || settings.length > 64 ||
    !settings.every((setting): setting is string => typeof setting === "string" && setting.length <= 256)) {
    invalid("Provide the sample decoder's name, version and settings.");
  }
  return { titleNumber, effectiveAngle, chapterStart, chapterEnd, sampleDecode, decoder: { name, version, settings } };
}

export function parseSavedDvdRescueEvidence(value: unknown): SavedDvdRescueEvidence {
  const { schemaVersion, archiveId, archiveJobId, sourceSha256, rescueMapSha256, rescueMapJson, playbackObservation } =
    record(value, ["schemaVersion", "archiveId", "archiveJobId", "sourceSha256", "rescueMapSha256", "rescueMapJson", "playbackObservation"]);
  if (schemaVersion !== 1 || typeof archiveId !== "string" || !reference.test(archiveId) ||
    typeof archiveJobId !== "string" || !reference.test(archiveJobId) ||
    typeof sourceSha256 !== "string" || !digest.test(sourceSha256) ||
    typeof rescueMapSha256 !== "string" || !digest.test(rescueMapSha256) ||
    typeof rescueMapJson !== "string" || Buffer.byteLength(rescueMapJson) > SAVED_DVD_RESCUE_INPUT_LIMIT) {
    invalid("Provide the publication archive and job IDs, retained ISO checksum, and original rescue sidecar with its checksum.");
  }
  if (createHash("sha256").update(rescueMapJson).digest("hex") !== rescueMapSha256) {
    throw new ArchiveReviewError("RESCUE_PROVENANCE_MISMATCH", "The rescue map does not match the checksum from publication.");
  }
  let map: unknown;
  try { map = JSON.parse(rescueMapJson); } catch { invalidMap(); }
  const observation = parseObservation(playbackObservation);
  return { schemaVersion, archiveId: archiveId as OriginalDiscArchiveId, archiveJobId, sourceSha256, rescueMapSha256,
    rescueMap: parseMap(map), ...(observation ? { playbackObservation: observation } : {}) };
}
