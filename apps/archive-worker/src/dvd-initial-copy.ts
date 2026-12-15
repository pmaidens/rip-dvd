import { lstat } from "node:fs/promises";

import type {
  ArchiveJobProgress,
  DvdUnrecoveredSourceRange,
} from "@rip-dvd/data-access";

import {
  DvdReadFailureError,
  type OutOfRangeDvdReadFailureResult,
} from "./dvd-recovery-contracts.js";

export const DVD_INITIAL_COPY_POLICY_VERSION =
  "dvd-initial-copy-v1" as const;
export const DVD_INITIAL_COPY_RESULT_PREFIX =
  "rip-dvd-initial-copy-result ";
export const DVD_INITIAL_COPY_DIAGNOSTIC_LIMIT = 64;
export const DVD_SECTOR_SIZE_BYTES = 2_048;

export interface DvdInitialCopyDiagnostic {
  classification: "tolerable_medium_error";
  classifierVersion: "scsi-read-classifier-v2";
  requestedLba: number;
  requestedBlockCount: number;
  retryOrdinal: number;
  scsiStatus: number;
  hostStatus: 0;
  driverStatus: number;
  senseResponseCode: 0x70 | 0x72;
  senseKey: 0x03;
  asc: number;
  ascq: number;
  informationLba: number | null;
}

export interface DvdInitialCopyResult {
  copyPolicyVersion: typeof DVD_INITIAL_COPY_POLICY_VERSION;
  declaredByteCount: number;
  recoveredByteCount: number;
  skippedRequestCount: number;
  diagnosticsTruncated: boolean;
  diagnostics: readonly DvdInitialCopyDiagnostic[];
  unrecoveredSourceRanges: readonly DvdUnrecoveredSourceRange[];
}

export interface DvdInitialCopyRequest {
  archiveOwnershipDescriptor?: number;
  checkpointSource?: string;
  authorizeProbe?(): void | Promise<void>;
  authorizeStart?(): void | Promise<void>;
  devicePath: string;
  outputPath: string;
  sizeBytes: number;
  signal: AbortSignal;
  onBytesCopied(bytes: number): void;
}

export interface DvdInitialCopyRunner {
  copyInitial(request: DvdInitialCopyRequest): Promise<DvdInitialCopyResult>;
  waitForInactive(devicePath: string, outputPath: string): Promise<void>;
}

export interface CompletedDvdInitialCopy extends DvdInitialCopyResult {
  imageFilesystemIdentity: string;
  imagePath: string;
}

export class DvdInitialCopyBoundaryError extends DvdReadFailureError {
  override readonly name = "DvdInitialCopyBoundaryError";

  constructor(
    readonly boundaryFailure: OutOfRangeDvdReadFailureResult,
    readonly initialCopyResult: DvdInitialCopyResult,
  ) {
    super(boundaryFailure);
  }
}

const INITIAL_COPY_RESULT_KEYS = [
  "copyPolicyVersion",
  "declaredByteCount",
  "diagnostics",
  "diagnosticsTruncated",
  "protocolVersion",
  "recoveredByteCount",
  "skippedRegionCount",
  "skippedRequestCount",
  "skippedSectorBitmapHex",
  "skippedSectorCount",
] as const;

const INITIAL_COPY_DIAGNOSTIC_KEYS = [
  "asc",
  "ascq",
  "classification",
  "classifierVersion",
  "driverStatus",
  "hostStatus",
  "informationLba",
  "requestedBlockCount",
  "requestedLba",
  "retryOrdinal",
  "scsiStatus",
  "senseKey",
  "senseResponseCode",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  candidate: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(candidate).sort();
  return keys.length === expected.length &&
    keys.every((key, index) => key === expected[index]);
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return Number.isSafeInteger(value) &&
    (value as number) >= minimum &&
    (value as number) <= maximum;
}

function parseDiagnostic(
  value: unknown,
  totalSectorCount: number,
  invalidResultMessage = "DVD initial-copy helper result is malformed",
): DvdInitialCopyDiagnostic {
  if (!isRecord(value) || !hasExactKeys(value, INITIAL_COPY_DIAGNOSTIC_KEYS)) {
    throw new Error(invalidResultMessage);
  }
  const requestEndLba = Number(value.requestedLba) +
    Number(value.requestedBlockCount);
  const driverBaseStatus = Number(value.driverStatus) & 0x0f;
  if (
    value.classification !== "tolerable_medium_error" ||
    value.classifierVersion !== "scsi-read-classifier-v2" ||
    !isIntegerInRange(value.requestedLba, 0, totalSectorCount - 1) ||
    !isIntegerInRange(value.requestedBlockCount, 1, 0xffff_ffff) ||
    !Number.isSafeInteger(requestEndLba) ||
    requestEndLba > totalSectorCount ||
    !isIntegerInRange(value.retryOrdinal, 0, 0xffff_ffff) ||
    !isIntegerInRange(value.scsiStatus, 0, 0xff) ||
    (Number(value.scsiStatus) & 0xfe) !== 0x02 ||
    value.hostStatus !== 0 ||
    !isIntegerInRange(value.driverStatus, 0, 0xffff) ||
    (driverBaseStatus !== 0 && driverBaseStatus !== 8) ||
    (value.senseResponseCode !== 0x70 && value.senseResponseCode !== 0x72) ||
    value.senseKey !== 0x03 ||
    !isIntegerInRange(value.asc, 0, 0xff) ||
    !isIntegerInRange(value.ascq, 0, 0xff) ||
    (value.informationLba !== null &&
      !isIntegerInRange(
        value.informationLba,
        Number(value.requestedLba),
        requestEndLba - 1,
      ))
  ) {
    throw new Error(invalidResultMessage);
  }
  return value as unknown as DvdInitialCopyDiagnostic;
}

function bitmapHasSector(bitmap: Buffer, lba: number): boolean {
  return (bitmap[Math.floor(lba / 8)]! & (1 << (lba % 8))) !== 0;
}

function rangesFromBitmap(
  bitmap: Buffer,
  totalSectorCount: number,
): DvdUnrecoveredSourceRange[] {
  const ranges: DvdUnrecoveredSourceRange[] = [];
  let startLba: number | undefined;
  for (let lba = 0; lba < totalSectorCount; lba += 1) {
    const skipped = bitmapHasSector(bitmap, lba);
    if (skipped && startLba === undefined) {
      startLba = lba;
    } else if (!skipped && startLba !== undefined) {
      ranges.push({
        startLba,
        sectorCount: lba - startLba,
        classification: "skipped_untested",
      });
      startLba = undefined;
    }
  }
  if (startLba !== undefined) {
    ranges.push({
      startLba,
      sectorCount: totalSectorCount - startLba,
      classification: "skipped_untested",
    });
  }
  return ranges;
}

function skippedSectorCount(bitmap: Buffer): number {
  let count = 0;
  for (const byte of bitmap) {
    let remaining = byte;
    while (remaining !== 0) {
      count += remaining & 1;
      remaining >>>= 1;
    }
  }
  return count;
}

export function parseDvdInitialCopyResultProtocol(
  payload: string,
  expectedByteCount: number,
  acceptedByteCount = expectedByteCount,
): DvdInitialCopyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error("DVD initial-copy helper result is malformed");
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, INITIAL_COPY_RESULT_KEYS)) {
    throw new Error("DVD initial-copy helper result is malformed");
  }
  if (
    !Number.isSafeInteger(expectedByteCount) ||
    expectedByteCount <= 0 ||
    expectedByteCount % DVD_SECTOR_SIZE_BYTES !== 0 ||
    !Number.isSafeInteger(acceptedByteCount) ||
    acceptedByteCount <= 0 ||
    acceptedByteCount > expectedByteCount ||
    acceptedByteCount % DVD_SECTOR_SIZE_BYTES !== 0
  ) {
    throw new Error("DVD initial-copy expected size is invalid");
  }
  const totalSectorCount = expectedByteCount / DVD_SECTOR_SIZE_BYTES;
  const acceptedSectorCount = acceptedByteCount / DVD_SECTOR_SIZE_BYTES;
  const skippedRequestCount = Number(parsed.skippedRequestCount);
  if (
    parsed.protocolVersion !== 1 ||
    parsed.copyPolicyVersion !== DVD_INITIAL_COPY_POLICY_VERSION ||
    parsed.declaredByteCount !== expectedByteCount ||
    !isIntegerInRange(parsed.recoveredByteCount, 0, expectedByteCount) ||
    !isIntegerInRange(parsed.skippedSectorCount, 0, totalSectorCount) ||
    !isIntegerInRange(parsed.skippedRegionCount, 0, totalSectorCount) ||
    !isIntegerInRange(parsed.skippedRequestCount, 0, totalSectorCount) ||
    typeof parsed.diagnosticsTruncated !== "boolean" ||
    !Array.isArray(parsed.diagnostics) ||
    typeof parsed.skippedSectorBitmapHex !== "string" ||
    !/^[0-9a-f]*$/.test(parsed.skippedSectorBitmapHex)
  ) {
    throw new Error("DVD initial-copy helper result is malformed");
  }
  const expectedBitmapByteCount = Math.ceil(totalSectorCount / 8);
  const bitmap = parsed.skippedSectorCount === 0
    ? Buffer.alloc(expectedBitmapByteCount)
    : Buffer.from(parsed.skippedSectorBitmapHex, "hex");
  if (
    (parsed.skippedSectorCount === 0 && parsed.skippedSectorBitmapHex !== "") ||
    (parsed.skippedSectorCount > 0 &&
      (parsed.skippedSectorBitmapHex.length !== expectedBitmapByteCount * 2 ||
        bitmap.length !== expectedBitmapByteCount)) ||
    (totalSectorCount % 8 !== 0 &&
      (bitmap.at(-1)! >>> (totalSectorCount % 8)) !== 0)
  ) {
    throw new Error("DVD initial-copy helper result is malformed");
  }
  const ranges = rangesFromBitmap(bitmap, totalSectorCount);
  const actualSkippedSectorCount = skippedSectorCount(bitmap);
  if (
    actualSkippedSectorCount !== parsed.skippedSectorCount ||
    ranges.length !== parsed.skippedRegionCount ||
    parsed.recoveredByteCount !==
      acceptedByteCount - actualSkippedSectorCount * DVD_SECTOR_SIZE_BYTES ||
    (actualSkippedSectorCount === 0) !== (skippedRequestCount === 0) ||
    skippedRequestCount < ranges.length
  ) {
    throw new Error("DVD initial-copy helper result is malformed");
  }
  const result: DvdInitialCopyResult = {
    copyPolicyVersion: DVD_INITIAL_COPY_POLICY_VERSION,
    declaredByteCount: expectedByteCount,
    recoveredByteCount: parsed.recoveredByteCount,
    skippedRequestCount,
    diagnosticsTruncated: parsed.diagnosticsTruncated,
    diagnostics: parsed.diagnostics.map((diagnostic) =>
      parseDiagnostic(diagnostic, acceptedSectorCount)
    ),
    unrecoveredSourceRanges: ranges,
  };
  validateDvdInitialCopyResult(
    result,
    expectedByteCount,
    "DVD initial-copy helper result is malformed",
    acceptedByteCount,
  );
  return result;
}

export function validateDvdInitialCopyResult(
  result: DvdInitialCopyResult,
  expectedByteCount: number,
  invalidResultMessage: string,
  acceptedByteCount = expectedByteCount,
): void {
  if (
    !Number.isSafeInteger(expectedByteCount) ||
    expectedByteCount <= 0 ||
    expectedByteCount % DVD_SECTOR_SIZE_BYTES !== 0 ||
    !Number.isSafeInteger(acceptedByteCount) ||
    acceptedByteCount <= 0 ||
    acceptedByteCount > expectedByteCount ||
    acceptedByteCount % DVD_SECTOR_SIZE_BYTES !== 0
  ) {
    throw new Error(invalidResultMessage);
  }
  const totalSectorCount = acceptedByteCount / DVD_SECTOR_SIZE_BYTES;
  let skippedSectorCount = 0;
  let previousEndLba = 0;
  if (
    !Array.isArray(result.unrecoveredSourceRanges) ||
    !Array.isArray(result.diagnostics)
  ) {
    throw new Error(invalidResultMessage);
  }
  for (const [index, range] of result.unrecoveredSourceRanges.entries()) {
    const endLba = range.startLba + range.sectorCount;
    if (
      range.classification !== "skipped_untested" ||
      !Number.isSafeInteger(range.startLba) ||
      range.startLba < 0 ||
      (index > 0 && range.startLba <= previousEndLba) ||
      !Number.isSafeInteger(range.sectorCount) ||
      range.sectorCount <= 0 ||
      !Number.isSafeInteger(endLba) ||
      endLba > totalSectorCount
    ) {
      throw new Error(invalidResultMessage);
    }
    skippedSectorCount += range.sectorCount;
    previousEndLba = endLba;
  }
  if (
    result.copyPolicyVersion !== DVD_INITIAL_COPY_POLICY_VERSION ||
    result.declaredByteCount !== expectedByteCount ||
    result.recoveredByteCount !==
      acceptedByteCount - skippedSectorCount * DVD_SECTOR_SIZE_BYTES ||
    !Number.isSafeInteger(result.skippedRequestCount) ||
    result.skippedRequestCount < 0 ||
    result.skippedRequestCount < result.unrecoveredSourceRanges.length ||
    result.skippedRequestCount > skippedSectorCount ||
    (skippedSectorCount === 0) !== (result.skippedRequestCount === 0) ||
    typeof result.diagnosticsTruncated !== "boolean" ||
    result.diagnostics.length !== Math.min(
      result.skippedRequestCount,
      DVD_INITIAL_COPY_DIAGNOSTIC_LIMIT,
    ) ||
    result.diagnosticsTruncated !==
      (result.skippedRequestCount > DVD_INITIAL_COPY_DIAGNOSTIC_LIMIT)
  ) {
    throw new Error(invalidResultMessage);
  }
  let previousDiagnosticEndLba = 0;
  let coveredSectorCount = 0;
  let rangeIndex = 0;
  for (const value of result.diagnostics) {
    const diagnostic = parseDiagnostic(
      value,
      totalSectorCount,
      invalidResultMessage,
    );
    const diagnosticEndLba =
      diagnostic.requestedLba + diagnostic.requestedBlockCount;
    if (diagnostic.requestedLba < previousDiagnosticEndLba) {
      throw new Error(invalidResultMessage);
    }
    while (
      rangeIndex < result.unrecoveredSourceRanges.length &&
      result.unrecoveredSourceRanges[rangeIndex]!.startLba +
          result.unrecoveredSourceRanges[rangeIndex]!.sectorCount <=
        diagnostic.requestedLba
    ) {
      rangeIndex += 1;
    }
    const range = result.unrecoveredSourceRanges[rangeIndex];
    if (
      range === undefined ||
      diagnostic.requestedLba < range.startLba ||
      diagnosticEndLba > range.startLba + range.sectorCount
    ) {
      throw new Error(invalidResultMessage);
    }
    coveredSectorCount += diagnostic.requestedBlockCount;
    previousDiagnosticEndLba = diagnosticEndLba;
  }
  if (!result.diagnosticsTruncated && coveredSectorCount !== skippedSectorCount) {
    throw new Error(invalidResultMessage);
  }
}

export async function readDvdInitialCopyImageIdentity(
  imagePath: string,
  expectedByteCount: number,
  invalidImageMessage: string,
): Promise<string> {
  const image = await lstat(imagePath);
  if (
    !image.isFile() ||
    image.isSymbolicLink() ||
    image.size !== expectedByteCount ||
    !Number.isSafeInteger(image.dev) ||
    image.dev < 0 ||
    !Number.isSafeInteger(image.ino) ||
    image.ino <= 0
  ) {
    throw new Error(invalidImageMessage);
  }
  return `${image.dev}:${image.ino}`;
}

export async function runDvdInitialCopyForArchiveJob({
  archiveOwnershipDescriptor,
  authorizeBoundaryProbe,
  authorizeCopy,
  checkpointSource,
  devicePath,
  onProgress,
  outputPath,
  runner,
  signal,
  sizeBytes,
}: {
  archiveOwnershipDescriptor?: number;
  authorizeBoundaryProbe?(): void | Promise<void>;
  authorizeCopy?(): void | Promise<void>;
  checkpointSource?: string;
  devicePath: string;
  onProgress(progress: ArchiveJobProgress): void;
  outputPath: string;
  runner: DvdInitialCopyRunner;
  signal: AbortSignal;
  sizeBytes: number;
}): Promise<CompletedDvdInitialCopy> {
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes % DVD_SECTOR_SIZE_BYTES !== 0
  ) {
    throw new Error("DVD initial-copy size is invalid");
  }
  signal.throwIfAborted();
  onProgress({ phase: "copying", progressPercent: 0, copyExtent: { processedBytes: 0, requestedBytes: sizeBytes } });
  let progressBytes = 0;
  let result: DvdInitialCopyResult;
  try {
    result = await runner.copyInitial({
      archiveOwnershipDescriptor,
      checkpointSource,
      authorizeProbe: authorizeBoundaryProbe,
      authorizeStart: authorizeCopy,
      devicePath,
      outputPath,
      sizeBytes,
      signal,
      onBytesCopied(bytes) {
        if (!Number.isSafeInteger(bytes) || bytes < 0) return;
        progressBytes = Math.min(bytes, sizeBytes);
        onProgress({
          phase: "copying",
          progressBytes,
          copyExtent: { processedBytes: progressBytes, requestedBytes: sizeBytes },
          progressPercent: Math.min(
            99,
            Math.floor((progressBytes * 100) / sizeBytes),
          ),
        });
      },
    });
  } catch (error) {
    await runner.waitForInactive(devicePath, outputPath);
    throw error;
  }
  // A successful result alone does not prove that the helper released its writer.
  await runner.waitForInactive(devicePath, outputPath);
  signal.throwIfAborted();
  validateDvdInitialCopyResult(
    result,
    sizeBytes,
    "DVD initial-copy result is invalid",
  );
  const imageFilesystemIdentity = await readDvdInitialCopyImageIdentity(
    outputPath,
    sizeBytes,
    "DVD initial copy did not produce the expected image",
  );
  if (progressBytes < sizeBytes) {
    onProgress({
      phase: "copying", progressPercent: 99, progressBytes: sizeBytes,
      copyExtent: { processedBytes: sizeBytes, requestedBytes: sizeBytes },
    });
  }
  return {
    ...result,
    imageFilesystemIdentity,
    imagePath: outputPath,
  };
}
