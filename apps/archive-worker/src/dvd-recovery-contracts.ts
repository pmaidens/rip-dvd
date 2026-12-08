import {
  createCleanReadArchiveIntegrityEvidence,
  DVD_SECTOR_SIZE_BYTES,
  isProvenDvdBoundaryCandidate,
  parseBadSectorBitmap,
  parseDvdReadFailureResultProtocol,
  type DvdReadFailureResult,
  type CleanReadArchiveIntegrityEvidence,
  type UnreadableSectorRange,
  type WatchableSalvageArchiveIntegrityEvidence,
} from "@rip-dvd/data-access";

export {
  DVD_READ_FAILURE_CLASSIFIER_VERSION,
  DVD_SECTOR_BOUNDARY_PROOF_VERSION,
  DVD_SECTOR_SIZE_BYTES,
  isProvenDvdBoundaryCandidate,
  parseDvdReadFailureResultProtocol,
  type DvdReadFailureResult,
  type NonBoundaryDvdReadFailureResult,
  type OutOfRangeDvdReadFailureResult,
  type ProvenOutOfRangeDvdReadFailureResult,
  type UnknownDvdReadFailureResult,
  type UnprovenOutOfRangeDvdReadFailureResult,
} from "@rip-dvd/data-access";
export const DVD_RECOVERY_POLICY_VERSION = "dvd-recovery-v2";
export type DvdRecoveryPolicyVersion =
  | typeof DVD_RECOVERY_POLICY_VERSION
  | "dvd-recovery-v1";

export function isDvdRecoveryPolicyVersion(
  value: unknown,
): value is DvdRecoveryPolicyVersion {
  return value === DVD_RECOVERY_POLICY_VERSION || value === "dvd-recovery-v1";
}
export const DVD_RECOVERY_RESULT_PREFIX = "rip-dvd-recovery-result ";
export const DVD_READ_FAILURE_RESULT_PREFIX = "rip-dvd-read-failure ";
export interface DvdReadFailureTerminalResult {
  readFailure: DvdReadFailureResult;
  recoveryResult: DvdRecoveryResult | null;
}

export class DvdReadFailureError extends Error {
  readonly recoveryResult: DvdRecoveryResult | null;
  readonly readFailure: DvdReadFailureResult;

  constructor(
    readFailure: DvdReadFailureResult,
    recoveryResult: DvdRecoveryResult | null = null,
  ) {
    super({
      unknown: "DVD read failed with structured unknown evidence",
      not_ready: "DVD read failed because the Optical Drive was not ready",
      unit_attention:
        "DVD read failed after an Optical Drive media-state change",
      hardware_error: "DVD read failed after an Optical Drive hardware fault",
      transport_error: "DVD read failed while communicating with the Optical Drive",
      protection_error: "DVD read failed because DVD access was protected",
      out_of_range: "DVD read stopped at the readable boundary",
    }[readFailure.category]);
    this.name = "DvdReadFailureError";
    this.recoveryResult = recoveryResult;
    this.readFailure = readFailure;
  }
}

export interface CleanDvdRecoveryResult {
  outcome: "clean";
  declaredByteCount: number;
  recoveredByteCount: number;
  recoveryPolicyVersion: DvdRecoveryPolicyVersion;
  badSectorCount: 0;
  badAreaCount: 0;
  unrecoveredSectorRanges: readonly [];
}

export interface DamagedDvdRecoveryResult {
  outcome: "damaged";
  declaredByteCount: number;
  recoveredByteCount: number;
  recoveryPolicyVersion: DvdRecoveryPolicyVersion;
  badSectorCount: number;
  badAreaCount: number;
  unrecoveredSectorRanges: readonly UnreadableSectorRange[];
  /** Unresolved sectors that yielded deferred sense on an individual read. */
  deferredSenseSectorRanges?: readonly UnreadableSectorRange[];
}

export type DvdRecoveryResult =
  | CleanDvdRecoveryResult
  | DamagedDvdRecoveryResult;

export interface DvdRecoveryProtocolPayload {
  protocolVersion: 1;
  declaredByteCount: number;
  recoveredByteCount: number;
  recoveryPolicyVersion: DvdRecoveryPolicyVersion;
  badSectorCount: number;
  badAreaCount: number;
  badSectorBitmapHex: string;
  deferredSenseBitmapHex?: string;
}

export interface PublishableDvdValidationResult {
  outcome: "publish";
  integrityEvidence:
    | CleanReadArchiveIntegrityEvidence
    | WatchableSalvageArchiveIntegrityEvidence;
}

export interface UnvalidatedDvdRecoveryResult {
  outcome: "requires_validation";
  recoveryResult: DamagedDvdRecoveryResult;
}

export type DvdValidationResult =
  | PublishableDvdValidationResult
  | UnvalidatedDvdRecoveryResult;

export function createCleanDvdRecoveryResult(
  declaredByteCount: number,
  recoveryPolicyVersion: DvdRecoveryPolicyVersion = DVD_RECOVERY_POLICY_VERSION,
): CleanDvdRecoveryResult {
  return {
    outcome: "clean",
    declaredByteCount,
    recoveredByteCount: declaredByteCount,
    recoveryPolicyVersion,
    badSectorCount: 0,
    badAreaCount: 0,
    unrecoveredSectorRanges: [],
  };
}

export function createDamagedDvdRecoveryResult(
  declaredByteCount: number,
  unreadableSectorRanges: readonly UnreadableSectorRange[],
  recoveryPolicyVersion: DvdRecoveryPolicyVersion = DVD_RECOVERY_POLICY_VERSION,
  deferredSenseSectorRanges: readonly UnreadableSectorRange[] = [],
): DamagedDvdRecoveryResult {
  const ranges = unreadableSectorRanges.map(({ startLba, sectorCount }) => ({
    startLba,
    sectorCount,
  }));
  const badSectorCount = ranges.reduce(
    (total, range) => total + range.sectorCount,
    0,
  );
  const result: DamagedDvdRecoveryResult = {
    outcome: "damaged",
    declaredByteCount,
    recoveredByteCount:
      declaredByteCount - badSectorCount * DVD_SECTOR_SIZE_BYTES,
    recoveryPolicyVersion,
    badSectorCount,
    badAreaCount: ranges.length,
    unrecoveredSectorRanges: ranges,
    ...(deferredSenseSectorRanges.length > 0
      ? { deferredSenseSectorRanges }
      : {}),
  };
  validateDvdRecoveryResult(result, declaredByteCount);
  return result;
}

export function trimDvdRecoveryResult(
  result: DvdRecoveryResult,
  retainedByteCount: number,
): DvdRecoveryResult {
  if (
    !Number.isSafeInteger(retainedByteCount) ||
    retainedByteCount <= 0 ||
    retainedByteCount > result.declaredByteCount ||
    retainedByteCount % DVD_SECTOR_SIZE_BYTES !== 0
  ) {
    throw new Error("DVD recovery boundary is invalid");
  }
  const retainedSectorCount = retainedByteCount / DVD_SECTOR_SIZE_BYTES;
  const trimRanges = (ranges: readonly UnreadableSectorRange[]) =>
    ranges.flatMap((range) => {
      if (range.startLba >= retainedSectorCount) {
        return [];
      }
      return [{
        startLba: range.startLba,
        sectorCount: Math.min(
          range.startLba + range.sectorCount,
          retainedSectorCount,
        ) - range.startLba,
      }];
    });
  const retainedRanges = trimRanges(result.unrecoveredSectorRanges);
  return retainedRanges.length === 0
    ? createCleanDvdRecoveryResult(retainedByteCount, result.recoveryPolicyVersion)
    : createDamagedDvdRecoveryResult(
        retainedByteCount, retainedRanges, result.recoveryPolicyVersion,
        result.outcome === "damaged"
          ? trimRanges(result.deferredSenseSectorRanges ?? [])
          : [],
      );
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function parseDvdReadFailureTerminalResultProtocol(
  payload: string,
  expectedByteCount: number,
): DvdReadFailureTerminalResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error("DVD read failure helper result is malformed");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !("recoveryProtocol" in parsed)
  ) {
    return {
      readFailure: parseDvdReadFailureResultProtocol(
        payload,
        expectedByteCount,
      ),
      recoveryResult: null,
    };
  }
  const {
    recoveryProtocol,
    protocolVersion,
    ...readFailureProtocol
  } = parsed as Record<string, unknown>;
  if (protocolVersion !== 2) {
    throw new Error("DVD read failure helper result is malformed");
  }
  const readFailure = parseDvdReadFailureResultProtocol(
    JSON.stringify({ ...readFailureProtocol, protocolVersion: 1 }),
    expectedByteCount,
  );
  const recoveryResult = parseDvdRecoveryResultProtocol(
    JSON.stringify(recoveryProtocol),
    expectedByteCount,
  );
  if (
    !isProvenDvdBoundaryCandidate(readFailure) ||
    recoveryResult.unrecoveredSectorRanges.some(
      (range) =>
        range.startLba + range.sectorCount > readFailure.firstFailingLba,
    )
  ) {
    throw new Error("DVD read failure helper result is malformed");
  }
  return { readFailure, recoveryResult };
}

function isNormalizedDamagedResult(
  result: Record<string, unknown>,
  expectedByteCount: number,
): result is Record<string, unknown> & DamagedDvdRecoveryResult {
  if (
    expectedByteCount % DVD_SECTOR_SIZE_BYTES !== 0 ||
    result.outcome !== "damaged" ||
    result.declaredByteCount !== expectedByteCount ||
    !isSafeNonNegativeInteger(result.recoveredByteCount) ||
    !isDvdRecoveryPolicyVersion(result.recoveryPolicyVersion) ||
    !isSafeNonNegativeInteger(result.badSectorCount) ||
    result.badSectorCount === 0 ||
    !isSafeNonNegativeInteger(result.badAreaCount) ||
    result.badAreaCount === 0 ||
    !Array.isArray(result.unrecoveredSectorRanges) ||
    result.unrecoveredSectorRanges.length !== result.badAreaCount
  ) {
    return false;
  }
  const totalSectorCount = expectedByteCount / DVD_SECTOR_SIZE_BYTES;
  let previousEndLba = -1;
  let countedBadSectors = 0;
  for (const value of result.unrecoveredSectorRanges) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("startLba" in value) ||
      !isSafeNonNegativeInteger(value.startLba) ||
      !("sectorCount" in value) ||
      !isSafeNonNegativeInteger(value.sectorCount) ||
      value.sectorCount === 0
    ) {
      return false;
    }
    const endLba = value.startLba + value.sectorCount;
    if (
      !Number.isSafeInteger(endLba) ||
      endLba > totalSectorCount ||
      value.startLba <= previousEndLba
    ) {
      return false;
    }
    previousEndLba = endLba;
    countedBadSectors += value.sectorCount;
  }
  const deferred = result.deferredSenseSectorRanges;
  if (deferred !== undefined) {
    if (
      result.recoveryPolicyVersion !== DVD_RECOVERY_POLICY_VERSION ||
      !Array.isArray(deferred) || deferred.length === 0
    ) {
      return false;
    }
    let unresolvedIndex = 0;
    let previousDeferredEnd = -1;
    for (const range of deferred) {
      if (
        typeof range !== "object" || range === null ||
        !isSafeNonNegativeInteger(range.startLba) ||
        !isSafeNonNegativeInteger(range.sectorCount) || range.sectorCount === 0 ||
        range.startLba <= previousDeferredEnd
      ) {
        return false;
      }
      previousDeferredEnd = range.startLba + range.sectorCount;
      while (unresolvedIndex < result.unrecoveredSectorRanges.length) {
        const unresolved = result.unrecoveredSectorRanges[unresolvedIndex]!;
        if (range.startLba < unresolved.startLba + unresolved.sectorCount) break;
        unresolvedIndex++;
      }
      const unresolved = result.unrecoveredSectorRanges[unresolvedIndex];
      if (
        unresolved === undefined || range.startLba < unresolved.startLba ||
        previousDeferredEnd > unresolved.startLba + unresolved.sectorCount
      ) {
        return false;
      }
    }
  }
  return (
    countedBadSectors === result.badSectorCount &&
    result.recoveredByteCount ===
      expectedByteCount - countedBadSectors * DVD_SECTOR_SIZE_BYTES
  );
}

export function validateDvdRecoveryResult(
  result: unknown,
  expectedByteCount: number,
): DvdValidationResult {
  if (typeof result !== "object" || result === null) {
    throw new Error("DVD recovery result is invalid");
  }
  const candidate = result as Record<string, unknown>;
  if (
    candidate.outcome === "clean" &&
    candidate.declaredByteCount === expectedByteCount &&
    candidate.recoveredByteCount === expectedByteCount &&
    isDvdRecoveryPolicyVersion(candidate.recoveryPolicyVersion) &&
    candidate.badSectorCount === 0 &&
    candidate.badAreaCount === 0 &&
    candidate.deferredSenseSectorRanges === undefined &&
    Array.isArray(candidate.unrecoveredSectorRanges) &&
    candidate.unrecoveredSectorRanges.length === 0
  ) {
    return {
      outcome: "publish",
      integrityEvidence: createCleanReadArchiveIntegrityEvidence(
        candidate.recoveryPolicyVersion,
      ),
    };
  }
  if (isNormalizedDamagedResult(candidate, expectedByteCount)) {
    return {
      outcome: "requires_validation",
      recoveryResult: candidate,
    };
  }
  throw new Error("DVD recovery result is invalid");
}

/** Keep prior deferred observations only where the new map still has holes. */
export function retainDvdDeferredSense(
  result: DamagedDvdRecoveryResult,
  prior: DvdRecoveryResult | null,
): DamagedDvdRecoveryResult {
  const previous = prior?.outcome === "damaged"
    ? prior.deferredSenseSectorRanges
    : undefined;
  if (previous === undefined) return result;

  const ranges = [...(result.deferredSenseSectorRanges ?? [])];
  let priorIndex = 0;
  for (const unresolved of result.unrecoveredSectorRanges) {
    const end = unresolved.startLba + unresolved.sectorCount;
    while (priorIndex < previous.length) {
      const observation = previous[priorIndex]!;
      if (observation.startLba >= end) break;
      const observationEnd = observation.startLba + observation.sectorCount;
      const startLba = Math.max(unresolved.startLba, observation.startLba);
      const sectorCount = Math.min(end, observationEnd) - startLba;
      if (sectorCount > 0) ranges.push({ startLba, sectorCount });
      if (observationEnd > end) break;
      priorIndex++;
    }
  }
  const normalized: UnreadableSectorRange[] = [];
  for (const range of ranges.sort((a, b) => a.startLba - b.startLba)) {
    const last = normalized.at(-1);
    if (last !== undefined && range.startLba <= last.startLba + last.sectorCount) {
      last.sectorCount = Math.max(
        last.sectorCount, range.startLba + range.sectorCount - last.startLba,
      );
    } else {
      normalized.push({ ...range });
    }
  }
  return normalized.length > 0
    ? {
        ...result,
        recoveryPolicyVersion: DVD_RECOVERY_POLICY_VERSION,
        deferredSenseSectorRanges: normalized,
      }
    : result;
}

export function validateResumedDvdRecoveryResult(
  result: unknown,
  prior: DamagedDvdRecoveryResult,
  expectedByteCount: number,
): DvdValidationResult {
  const validation = validateDvdRecoveryResult(result, expectedByteCount);
  if (validation.outcome === "requires_validation") {
    let priorIndex = 0;
    for (const range of validation.recoveryResult.unrecoveredSectorRanges) {
      while (
        priorIndex < prior.unrecoveredSectorRanges.length &&
        prior.unrecoveredSectorRanges[priorIndex]!.startLba +
          prior.unrecoveredSectorRanges[priorIndex]!.sectorCount <=
          range.startLba
      ) {
        priorIndex += 1;
      }
      const priorRange = prior.unrecoveredSectorRanges[priorIndex];
      if (
        priorRange === undefined ||
        range.startLba < priorRange.startLba ||
        range.startLba + range.sectorCount >
          priorRange.startLba + priorRange.sectorCount
      ) {
        throw new Error("Resumed DVD recovery result is invalid");
      }
    }
    return {
      ...validation,
      recoveryResult: retainDvdDeferredSense(validation.recoveryResult, prior),
    };
  }
  return validation;
}

export function formatDvdRecoveryResumeBitmap(
  result: DamagedDvdRecoveryResult,
): string {
  return formatSectorBitmap(result.declaredByteCount, result.unrecoveredSectorRanges);
}

function formatSectorBitmap(
  declaredByteCount: number,
  ranges: readonly UnreadableSectorRange[],
): string {
  const totalSectorCount = declaredByteCount / DVD_SECTOR_SIZE_BYTES;
  const bitmap = Buffer.alloc(Math.ceil(totalSectorCount / 8));
  for (const range of ranges) {
    for (
      let lba = range.startLba;
      lba < range.startLba + range.sectorCount;
      lba += 1
    ) {
      bitmap[Math.floor(lba / 8)]! |= 1 << (lba % 8);
    }
  }
  return bitmap.toString("hex");
}

export function createDvdRecoveryProtocolPayload(
  result: DvdRecoveryResult,
): DvdRecoveryProtocolPayload {
  return {
    protocolVersion: 1,
    declaredByteCount: result.declaredByteCount,
    recoveredByteCount: result.recoveredByteCount,
    recoveryPolicyVersion: result.recoveryPolicyVersion,
    badSectorCount: result.badSectorCount,
    badAreaCount: result.badAreaCount,
    badSectorBitmapHex:
      result.outcome === "clean"
        ? ""
        : formatDvdRecoveryResumeBitmap(result),
    ...(result.outcome === "damaged" && result.deferredSenseSectorRanges !== undefined
      ? {
          deferredSenseBitmapHex: formatSectorBitmap(
            result.declaredByteCount, result.deferredSenseSectorRanges,
          ),
        }
      : {}),
  };
}

export function parseDvdRecoveryResultProtocol(
  payload: string,
  expectedByteCount: number,
): DvdRecoveryResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error("DVD recovery helper result is malformed");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("protocolVersion" in parsed) ||
    parsed.protocolVersion !== 1 ||
    !("declaredByteCount" in parsed) ||
    parsed.declaredByteCount !== expectedByteCount ||
    !("recoveredByteCount" in parsed) ||
    !isSafeNonNegativeInteger(parsed.recoveredByteCount) ||
    !("recoveryPolicyVersion" in parsed) ||
    !isDvdRecoveryPolicyVersion(parsed.recoveryPolicyVersion) ||
    !("badSectorCount" in parsed) ||
    !isSafeNonNegativeInteger(parsed.badSectorCount) ||
    !("badAreaCount" in parsed) ||
    !isSafeNonNegativeInteger(parsed.badAreaCount) ||
    !("badSectorBitmapHex" in parsed) ||
    typeof parsed.badSectorBitmapHex !== "string" ||
    ("deferredSenseBitmapHex" in parsed &&
      (parsed.recoveryPolicyVersion !== DVD_RECOVERY_POLICY_VERSION ||
        typeof parsed.deferredSenseBitmapHex !== "string" ||
        parsed.badSectorCount === 0))
  ) {
    throw new Error("DVD recovery helper result is malformed");
  }
  if (parsed.badSectorCount === 0) {
    if (
      parsed.badAreaCount !== 0 ||
      parsed.recoveredByteCount !== expectedByteCount ||
      parsed.badSectorBitmapHex !== ""
    ) {
      throw new Error("DVD recovery helper result is malformed");
    }
    return createCleanDvdRecoveryResult(
      expectedByteCount, parsed.recoveryPolicyVersion,
    );
  }
  if (expectedByteCount % DVD_SECTOR_SIZE_BYTES !== 0) {
    throw new Error("DVD recovery helper result is malformed");
  }
  const ranges = parseBadSectorBitmap(
    parsed.badSectorBitmapHex,
    expectedByteCount / DVD_SECTOR_SIZE_BYTES,
  );
  const deferred = "deferredSenseBitmapHex" in parsed &&
    typeof parsed.deferredSenseBitmapHex === "string"
    ? parseBadSectorBitmap(parsed.deferredSenseBitmapHex, expectedByteCount / DVD_SECTOR_SIZE_BYTES)
    : undefined;
  if (deferred?.length === 0) {
    throw new Error("DVD recovery helper result is malformed");
  }
  const result = createDamagedDvdRecoveryResult(
    expectedByteCount, ranges, parsed.recoveryPolicyVersion, deferred,
  );
  if (
    result.recoveredByteCount !== parsed.recoveredByteCount ||
    result.badSectorCount !== parsed.badSectorCount ||
    result.badAreaCount !== parsed.badAreaCount
  ) {
    throw new Error("DVD recovery helper result is malformed");
  }
  return result;
}

export function formatUnvalidatedDvdRecovery(
  result: DamagedDvdRecoveryResult,
): string {
  return `DVD rescue requires validation: ${result.badSectorCount} unreadable ${result.badSectorCount === 1 ? "sector" : "sectors"} in ${result.badAreaCount} ${result.badAreaCount === 1 ? "area" : "areas"}; LBAs ${formatDvdDamageRanges(result)}`;
}

export function formatDvdDamageRanges(
  result: DamagedDvdRecoveryResult,
): string {
  const displayedRanges = result.unrecoveredSectorRanges.slice(0, 8);
  const lbas = displayedRanges.map(({ startLba, sectorCount }) =>
    sectorCount === 1
      ? String(startLba)
      : `${startLba}-${startLba + sectorCount - 1}`,
  );
  const hiddenAreaCount = result.badAreaCount - displayedRanges.length;
  if (hiddenAreaCount > 0) {
    lbas.push(`and ${hiddenAreaCount} more`);
  }
  return lbas.join(", ");
}
