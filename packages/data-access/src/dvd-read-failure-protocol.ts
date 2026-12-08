import {
  classifyArchiveReadFailureEvidence, isArchiveReadFailureEvidenceConsistent,
} from "./archive-read-failure.js";
import { ARCHIVE_READ_FAILURE_CATEGORIES } from "./domain-values.js";
import type { ArchiveReadFailureCategory } from "./types.js";

export const DVD_SECTOR_SIZE_BYTES = 2_048;

export const DVD_READ_FAILURE_CLASSIFIER_VERSION =
  "scsi-read-classifier-v2";
export const DVD_SECTOR_BOUNDARY_PROOF_VERSION =
  "dvd-sector-boundary-proof-v1";

interface DvdReadFailureResultBase {
  protocolVersion: 1;
  classifierVersion: typeof DVD_READ_FAILURE_CLASSIFIER_VERSION;
  scsiStatus: number | null;
  hostStatus: number | null;
  driverStatus: number | null;
  senseResponseCode: number | null;
  senseKey: number | null;
  asc: number | null;
  ascq: number | null;
  informationLba: number | null;
  requestedLba: number;
  requestedBlockCount: number;
  retryOrdinal: number;
}

export interface UnknownDvdReadFailureResult
  extends DvdReadFailureResultBase {
  category: "unknown";
}

export interface NonBoundaryDvdReadFailureResult
  extends DvdReadFailureResultBase {
  category: Exclude<ArchiveReadFailureCategory, "out_of_range">;
}

interface OutOfRangeDvdReadFailureResultBase
  extends DvdReadFailureResultBase {
  category: "out_of_range";
  declaredByteCount: number;
  firstFailingLba: number;
  retainedImageByteCount: number;
  informationLba: number;
  scsiStatus: number;
  hostStatus: 0;
  driverStatus: number;
  senseResponseCode: 0x70 | 0x72;
  senseKey: 0x05;
  asc: 0x21;
  ascq: 0;
}

export type UnprovenOutOfRangeDvdReadFailureResult =
  OutOfRangeDvdReadFailureResultBase;

export interface ProvenOutOfRangeDvdReadFailureResult
  extends OutOfRangeDvdReadFailureResultBase {
  boundaryProofVersion: typeof DVD_SECTOR_BOUNDARY_PROOF_VERSION;
  candidateConfirmationCount: 2;
  precedingSectorLba: number;
}

export type OutOfRangeDvdReadFailureResult =
  | UnprovenOutOfRangeDvdReadFailureResult
  | ProvenOutOfRangeDvdReadFailureResult;

export type DvdReadFailureResult =
  | NonBoundaryDvdReadFailureResult
  | OutOfRangeDvdReadFailureResult;

function isSafeNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isOptionalBoundedInteger(
  value: unknown,
  maximum: number,
): value is number | null {
  return value === null ||
    (isSafeNonNegativeInteger(value) && value <= maximum);
}

const DVD_READ_FAILURE_PROTOCOL_KEYS = [
  "asc",
  "ascq",
  "category",
  "classifierVersion",
  "driverStatus",
  "hostStatus",
  "informationLba",
  "protocolVersion",
  "requestedBlockCount",
  "requestedLba",
  "retryOrdinal",
  "scsiStatus",
  "senseKey",
  "senseResponseCode",
] as const;

const DVD_OUT_OF_RANGE_FAILURE_PROTOCOL_KEYS = [
  ...DVD_READ_FAILURE_PROTOCOL_KEYS,
  "declaredByteCount",
  "firstFailingLba",
  "retainedImageByteCount",
].sort();

const DVD_PROVEN_OUT_OF_RANGE_FAILURE_PROTOCOL_KEYS = [
  ...DVD_OUT_OF_RANGE_FAILURE_PROTOCOL_KEYS,
  "boundaryProofVersion",
  "candidateConfirmationCount",
  "precedingSectorLba",
].sort();

export function isProvenDvdBoundaryCandidate(
  result: DvdReadFailureResult,
): result is ProvenOutOfRangeDvdReadFailureResult {
  return result.category === "out_of_range" &&
    "boundaryProofVersion" in result &&
    result.boundaryProofVersion === DVD_SECTOR_BOUNDARY_PROOF_VERSION &&
    result.candidateConfirmationCount === 2 &&
    result.firstFailingLba > 0 &&
    result.precedingSectorLba === result.firstFailingLba - 1 &&
    result.retainedImageByteCount ===
      result.firstFailingLba * DVD_SECTOR_SIZE_BYTES &&
    result.requestedLba === result.firstFailingLba &&
    result.requestedBlockCount === 1 &&
    result.retryOrdinal === 1;
}

export function parseDvdReadFailureResultProtocol(
  payload: string,
  expectedByteCount: number,
): DvdReadFailureResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error("DVD read failure helper result is malformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("DVD read failure helper result is malformed");
  }
  const candidate = parsed as Record<string, unknown>;
  const keys = Object.keys(candidate).sort();
  const expectedKeys = candidate.category === "out_of_range"
    ? candidate.boundaryProofVersion === DVD_SECTOR_BOUNDARY_PROOF_VERSION
      ? DVD_PROVEN_OUT_OF_RANGE_FAILURE_PROTOCOL_KEYS
      : DVD_OUT_OF_RANGE_FAILURE_PROTOCOL_KEYS
    : DVD_READ_FAILURE_PROTOCOL_KEYS;
  const totalSectorCount = expectedByteCount / DVD_SECTOR_SIZE_BYTES;
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    candidate.protocolVersion !== 1 ||
    candidate.classifierVersion !== DVD_READ_FAILURE_CLASSIFIER_VERSION ||
    !ARCHIVE_READ_FAILURE_CATEGORIES.includes(
      candidate.category as ArchiveReadFailureCategory,
    ) ||
    !isOptionalBoundedInteger(candidate.scsiStatus, 0xff) ||
    !isOptionalBoundedInteger(candidate.hostStatus, 0xffff) ||
    !isOptionalBoundedInteger(candidate.driverStatus, 0xffff) ||
    !isOptionalBoundedInteger(candidate.senseResponseCode, 0xff) ||
    !isOptionalBoundedInteger(candidate.senseKey, 0x0f) ||
    !isOptionalBoundedInteger(candidate.asc, 0xff) ||
    !isOptionalBoundedInteger(candidate.ascq, 0xff) ||
    !isOptionalBoundedInteger(candidate.informationLba, Number.MAX_SAFE_INTEGER) ||
    !isSafeNonNegativeInteger(candidate.requestedLba) ||
    !isSafeNonNegativeInteger(candidate.requestedBlockCount) ||
    candidate.requestedBlockCount === 0 ||
    candidate.requestedBlockCount > 0xffff_ffff ||
    !isSafeNonNegativeInteger(candidate.retryOrdinal) ||
    candidate.retryOrdinal > 0xffff_ffff ||
    !Number.isSafeInteger(totalSectorCount) ||
    totalSectorCount <= 0 ||
    candidate.requestedLba >= totalSectorCount ||
    candidate.requestedLba + candidate.requestedBlockCount > totalSectorCount ||
    (candidate.informationLba !== null &&
      (candidate.informationLba < candidate.requestedLba ||
        candidate.informationLba >=
          candidate.requestedLba + candidate.requestedBlockCount)) ||
    ((candidate.scsiStatus === null ||
      candidate.hostStatus === null ||
      candidate.driverStatus === null) &&
      (candidate.scsiStatus !== null ||
        candidate.hostStatus !== null ||
        candidate.driverStatus !== null)) ||
    (candidate.senseResponseCode === null &&
      (candidate.senseKey !== null ||
        candidate.asc !== null ||
        candidate.ascq !== null ||
        candidate.informationLba !== null)) ||
    (candidate.asc === null) !== (candidate.ascq === null)
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  const candidateEvidence = candidate as unknown as DvdReadFailureResult;
  const hasOutOfRangeSenseEvidence =
    isArchiveReadFailureEvidenceConsistent({
      ...candidateEvidence,
      category: "out_of_range",
    });
  if (
    candidate.category === "unknown" &&
    hasOutOfRangeSenseEvidence &&
    (candidate.senseResponseCode === 0x70 ||
      candidate.senseResponseCode === 0x72) &&
    candidate.informationLba !== null
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  if (
    candidate.category === "out_of_range" &&
    (candidate.declaredByteCount !== expectedByteCount ||
      !isSafeNonNegativeInteger(candidate.firstFailingLba) ||
      candidate.firstFailingLba !== candidate.informationLba ||
      !isSafeNonNegativeInteger(candidate.retainedImageByteCount) ||
      candidate.retainedImageByteCount > expectedByteCount ||
      candidate.retainedImageByteCount % DVD_SECTOR_SIZE_BYTES !== 0 ||
      (candidate.retainedImageByteCount !== expectedByteCount &&
        candidate.retainedImageByteCount >
          candidate.firstFailingLba * DVD_SECTOR_SIZE_BYTES) ||
      !isArchiveReadFailureEvidenceConsistent(candidateEvidence) ||
      (candidate.senseResponseCode !== 0x70 &&
        candidate.senseResponseCode !== 0x72) ||
      candidate.informationLba === null)
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  const provenFirstFailingLba = candidate.firstFailingLba;
  if (
    candidate.category === "out_of_range" &&
    candidate.boundaryProofVersion === DVD_SECTOR_BOUNDARY_PROOF_VERSION &&
    (!isSafeNonNegativeInteger(provenFirstFailingLba) ||
      candidate.candidateConfirmationCount !== 2 ||
      provenFirstFailingLba === 0 ||
      candidate.precedingSectorLba !== provenFirstFailingLba - 1 ||
      candidate.retainedImageByteCount !==
        provenFirstFailingLba * DVD_SECTOR_SIZE_BYTES ||
      candidate.requestedLba !== provenFirstFailingLba ||
      candidate.requestedBlockCount !== 1 ||
      candidate.retryOrdinal !== 1)
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  if (candidate.category === "out_of_range") {
    return candidate as unknown as OutOfRangeDvdReadFailureResult;
  }
  const result = candidate as unknown as NonBoundaryDvdReadFailureResult;
  const evidenceClassification = classifyArchiveReadFailureEvidence(result);
  const normalizedCategory =
    evidenceClassification === "transport_error"
      ? "transport_error"
      : result.senseResponseCode === 0x70 || result.senseResponseCode === 0x72
        ? evidenceClassification
        : "unknown";
  if (
    normalizedCategory === "recognized_medium_error" ||
    result.category !== normalizedCategory
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  return result;
}
