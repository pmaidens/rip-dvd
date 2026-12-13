import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { spawn } from "node:child_process";
import {
  link,
  lstat,
  open,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  createCleanReadArchiveIntegrityEvidence,
  createCorrectedDvdArchiveBoundaryEvidence,
  createNormalDvdArchiveBoundaryEvidence,
  createUnknownArchiveIntegrityEvidence,
  createWatchableSalvageArchiveIntegrityEvidence,
  type ArchiveIntegrityEvidence,
  type ArchiveJobProgress,
  type ArchiveReadFailureStage,
  type ArchiveRequest,
  type CorrectedDvdArchiveBoundaryEvidence,
  type NormalDvdArchiveBoundaryEvidence,
} from "@rip-dvd/data-access";
import {
  isDvdFingerprint,
  isDvdMetadataFingerprint,
  type DvdTitleMap,
} from "@rip-dvd/data-access/dvd-scan";

import { requireDvdContentSize } from "./dvd-content-policy.js";
import {
  MAX_ARCHIVE_PATH_BYTES,
  requireSafeArchiveRoot,
} from "./archive-root.js";
import { requireSafeOpticalDevicePath } from "./optical-media-generation.js";
import { optionalBoundedText } from "./bounded-text.js";
import {
  createBoundedSingleFlightCoordinator,
  type ActiveBoundedProcess,
} from "./bounded-child-process.js";
import { createByteProgressRateEstimator } from "./byte-progress-rate.js";
import {
  DvdInitialCopyBoundaryError,
  DVD_INITIAL_COPY_RESULT_PREFIX,
  parseDvdInitialCopyResultProtocol,
  type DvdInitialCopyRequest,
  type DvdInitialCopyResult,
  type DvdInitialCopyRunner,
} from "./dvd-initial-copy.js";
import {
  DvdReadFailureError,
  DVD_READ_FAILURE_RESULT_PREFIX,
  DVD_RECOVERY_RESULT_PREFIX,
  DVD_SECTOR_SIZE_BYTES,
  formatUnvalidatedDvdRecovery,
  formatDvdRecoveryResumeBitmap,
  createCleanDvdRecoveryResult,
  isProvenDvdBoundaryCandidate,
  parseDvdRecoveryResultProtocol,
  parseDvdReadFailureTerminalResultProtocol,
  trimDvdRecoveryResult,
  type DamagedDvdRecoveryResult,
  type DvdRecoveryResult,
  type DvdValidationResult,
  type OutOfRangeDvdReadFailureResult,
  validateDvdRecoveryResult,
  validateResumedDvdRecoveryResult,
} from "./dvd-recovery-contracts.js";
import type {
  DvdCompletenessProof,
  DvdCompletenessProver,
} from "./dvd-completeness-prover.js";
import {
  DvdReadableEndpointError,
  type DvdEndpointProver,
  type DvdNormalEndpointProof,
} from "./dvd-endpoint-prover.js";
import {
  createNodeDvdGeometryValidator,
  DvdGeometryValidationError,
  type DvdGeometryValidator,
} from "./dvd-geometry-validator.js";
import {
  DVD_WATCHABLE_SALVAGE_POLICY_VERSION,
  formatRejectedDvdSalvage,
  type DvdSalvageValidator,
} from "./dvd-salvage-validator.js";
import {
  acceptDvdBoundaryRescueWorkspace,
  commitDvdBoundaryRescueWorkspace,
  commitDvdRescueWorkspace,
  dvdBoundaryRetentionMapPath,
  dvdRescueWorkspacePaths,
  loadDvdRescueWorkspace,
  prepareDvdBoundaryRescueWorkspace,
  quarantineDvdRescueWorkspace,
  readDvdRetainedSectorProof,
  recordDvdBoundaryFailure,
  removeDvdRescueWorkspace,
  stageDvdCorrectedRetryRetainedSectorProof,
  DvdRetainedSectorProofMismatchError,
  type DvdRetainedSectorProof,
  type DvdRescueIdentity,
  type DvdRescueWorkspace,
  updateDvdBoundaryRescueWorkspaceImageProof,
  updateDvdRescueWorkspace,
} from "./dvd-rescue-workspace.js";
import {
  defaultDvdRescueWorkspaceLock,
  type DvdRescueWorkspaceLock,
} from "./dvd-rescue-workspace-lock.js";

const MAX_ARCHIVE_RECOVERY_ENTRIES = 4_096;
const MAX_COPY_DIAGNOSTIC_BYTES = 65_536;
// A 9 GB DVD needs up to two sector bitmaps of about 1.1 MB each in hex.
const MAX_COPY_PROTOCOL_BYTES = 2_300_000;
const MAX_PROC_ENTRIES = 4_096;
const MAX_PROC_FILE_DESCRIPTORS = 65_536;
const DEVICE_RECOVERY_LOCK_TIMEOUT_MS = 5_000;
const FLOCK_CONFLICT_EXIT_CODE = 75;
const DVD_READ_FAILURE_EXIT_STATUS = 3;

function dvdArchiveStem(fingerprint: string): string {
  const digest = fingerprint.slice(fingerprint.lastIndexOf(":") + 1);
  return isDvdMetadataFingerprint(fingerprint) ? `dvdmeta-${digest}` : digest;
}

export type DvdCopyContinuation =
  | {
      kind: "damaged";
      imageFilesystemIdentity: string;
      recoveryResult: DamagedDvdRecoveryResult;
    }
  | {
      kind: "boundary";
      imageByteCount: number;
      imageFilesystemIdentity: string;
      readFailure: OutOfRangeDvdReadFailureResult;
    }
  | {
      kind: "corrected";
      imageByteCount: number;
      imageFilesystemIdentity: string;
      readFailure: OutOfRangeDvdReadFailureResult;
      recoveryResult: DamagedDvdRecoveryResult;
    };

export interface DvdCopyRequest {
  authorizeProbe?(): void | Promise<void>;
  authorizeStart?(): void | Promise<void>;
  continuation?: DvdCopyContinuation;
  devicePath: string;
  outputPath: string;
  sizeBytes: number;
  signal: AbortSignal;
  onBytesCopied(bytes: number): void;
}

export interface DvdCopyRunner {
  copy(request: DvdCopyRequest): Promise<DvdRecoveryResult>;
  isActive(devicePath: string, outputPath: string): boolean;
  withDeviceInactive(
    devicePath: string,
    mutation: () => void | Promise<void>,
  ): Promise<void>;
  waitForInactive(devicePath: string, outputPath: string): Promise<void>;
}

export interface DvdDeviceIdentityInactivityGuard {
  withDeviceIdentityInactive(
    identity: import("@rip-dvd/data-access").OpticalDeviceIdentity,
    mutation: () => void | Promise<void>,
  ): Promise<void>;
}

type DvdNativeCopyRequest =
  | (DvdCopyRequest & { resultKind: "recovery" })
  | (DvdInitialCopyRequest & { resultKind: "initial_copy" });

type DvdNativeCopyResult = DvdRecoveryResult | DvdInitialCopyResult;

export class DvdArchiveReadFailureError extends DvdReadFailureError {
  readonly retentionError: unknown | null;
  readonly stage: ArchiveReadFailureStage;

  constructor(
    stage: ArchiveReadFailureStage,
    readFailure: DvdReadFailureError["readFailure"],
    retentionError: unknown = null,
  ) {
    super(readFailure);
    this.name = "DvdArchiveReadFailureError";
    this.retentionError = retentionError;
    this.stage = stage;
  }
}

function dvdCopyContinuationProtocol(
  continuation: DvdCopyContinuation | undefined,
  sizeBytes: number,
): {
  authorizationPayload: string;
  helperOperation:
    | "copy-authorized"
    | "resume-authorized"
    | "resume-boundary-authorized";
  imageFilesystemIdentity?: string;
  operationSizeBytes: number;
} {
  if (continuation === undefined) {
    return {
      authorizationPayload: "1",
      helperOperation: "copy-authorized",
      operationSizeBytes: sizeBytes,
    };
  }
  if (!/^\d+:[1-9]\d*$/.test(continuation.imageFilesystemIdentity)) {
    throw new Error("DVD rescue image identity is invalid");
  }
  if (continuation.kind === "damaged") {
    if (continuation.recoveryResult.declaredByteCount !== sizeBytes) {
      throw new Error("DVD rescue continuation is invalid");
    }
    return {
      authorizationPayload:
        `1${formatDvdRecoveryResumeBitmap(continuation.recoveryResult)}`,
      helperOperation: "resume-authorized",
      imageFilesystemIdentity: continuation.imageFilesystemIdentity,
      operationSizeBytes: sizeBytes,
    };
  }
  if (continuation.kind === "corrected") {
    const operationSizeBytes = continuation.recoveryResult.declaredByteCount;
    if (
      !isProvenDvdBoundaryCandidate(continuation.readFailure) ||
      continuation.imageByteCount !== operationSizeBytes ||
      operationSizeBytes !==
        continuation.readFailure.firstFailingLba * DVD_SECTOR_SIZE_BYTES ||
      operationSizeBytes >= sizeBytes
    ) {
      throw new Error("DVD corrected rescue continuation is invalid");
    }
    return {
      authorizationPayload:
        `1${formatDvdRecoveryResumeBitmap(continuation.recoveryResult)}`,
      helperOperation: "resume-authorized",
      imageFilesystemIdentity: continuation.imageFilesystemIdentity,
      operationSizeBytes,
    };
  }
  if (
    !Number.isSafeInteger(continuation.imageByteCount) ||
    continuation.imageByteCount < 0 ||
    continuation.imageByteCount >= sizeBytes ||
    continuation.imageByteCount % DVD_SECTOR_SIZE_BYTES !== 0 ||
    continuation.imageByteCount !==
      continuation.readFailure.retainedImageByteCount ||
    continuation.imageByteCount >
      continuation.readFailure.firstFailingLba * DVD_SECTOR_SIZE_BYTES
  ) {
    throw new Error("DVD rescue boundary continuation is invalid");
  }
  return {
    authorizationPayload: `1${continuation.imageByteCount}`,
    helperOperation: "resume-boundary-authorized",
    imageFilesystemIdentity: continuation.imageFilesystemIdentity,
    operationSizeBytes: sizeBytes,
  };
}

function dvdCopyContinuationFromWorkspace(
  workspace: DvdRescueWorkspace | null,
): DvdCopyContinuation | undefined {
  if (
    workspace?.recoveryResult?.outcome === "damaged" &&
    workspace.boundaryFailure !== null &&
    isProvenDvdBoundaryCandidate(workspace.boundaryFailure) &&
    workspace.recoveryResult.declaredByteCount === workspace.imageByteCount &&
    workspace.imageByteCount ===
      workspace.boundaryFailure.firstFailingLba * DVD_SECTOR_SIZE_BYTES
  ) {
    return {
      kind: "corrected",
      imageByteCount: workspace.imageByteCount,
      imageFilesystemIdentity: workspace.imageFilesystemIdentity,
      readFailure: workspace.boundaryFailure,
      recoveryResult: workspace.recoveryResult,
    };
  }
  if (workspace?.recoveryResult?.outcome === "damaged") {
    return {
      kind: "damaged",
      imageFilesystemIdentity: workspace.imageFilesystemIdentity,
      recoveryResult: workspace.recoveryResult,
    };
  }
  if (
    workspace !== null &&
    workspace.boundaryFailure !== null &&
    workspace.recoveryResult === null
  ) {
    return {
      kind: "boundary",
      imageByteCount: workspace.imageByteCount,
      imageFilesystemIdentity: workspace.imageFilesystemIdentity,
      readFailure: workspace.boundaryFailure,
    };
  }
  return undefined;
}

interface DvdCopyChildProcess {
  pid?: number;
  stdio: [
    null,
    null,
    DvdCopyReadablePipe,
    null,
    DvdCopyReadablePipe,
    DvdCopyWritablePipe,
    DvdCopyReadablePipe?,
    DvdProbeAuthorizationWritablePipe?,
    null?,
  ];
  stderr: {
    destroy(): void;
    on(event: "data", listener: (chunk: Buffer) => void): void;
  };
  kill(signal: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): void;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  unref(): void;
}

interface DvdCopyReadablePipe {
  destroy(): void;
  on(event: "data", listener: (chunk: Buffer) => void): void;
}

interface DvdCopyWritablePipe {
  destroy(): void;
  end(chunk?: string): void;
}

interface DvdProbeAuthorizationWritablePipe {
  destroy(): void;
  on(event: "error", listener: (error: Error) => void): void;
  write(
    chunk: string,
    callback: (error?: Error | null) => void,
  ): boolean;
}

type SpawnDvdCopyProcess = (
  executable: string,
  arguments_: readonly string[],
  options: {
    shell: false;
    stdio: [
      "ignore",
      "ignore",
      "pipe",
      number,
      "pipe",
      "pipe",
      "pipe",
      "pipe",
      number,
    ];
  },
) => DvdCopyChildProcess;

interface DvdDeviceLockChildProcess {
  stderr: DvdCopyReadablePipe | null;
  kill(signal: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): void;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  unref(): void;
}

type SpawnDvdDeviceLockProcess = (
  executable: string,
  arguments_: readonly string[],
  options: {
    shell: false;
    stdio: ["ignore", "ignore", "pipe", number];
  },
) => DvdDeviceLockChildProcess;

function openDeviceLock(devicePath: string): number {
  const descriptor = openSync(
    devicePath,
    fsConstants.O_RDONLY |
      fsConstants.O_NONBLOCK |
      fsConstants.O_NOFOLLOW,
  );
  try {
    const opened = fstatSync(descriptor);
    const linked = lstatSync(devicePath);
    if (
      (!opened.isBlockDevice() && !opened.isCharacterDevice()) ||
      (!linked.isBlockDevice() && !linked.isCharacterDevice()) ||
      linked.isSymbolicLink() ||
      opened.dev !== linked.dev ||
      opened.ino !== linked.ino
    ) {
      throw new Error("DVD archive device lock is unsafe");
    }
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

export function createNodeDvdCopyRunner({
  deviceLockTimeoutMs = DEVICE_RECOVERY_LOCK_TIMEOUT_MS,
  maxActiveCopies = 1,
  requireInactive = requireDeviceInactive,
  spawnLockProcess = spawn as unknown as SpawnDvdDeviceLockProcess,
  spawnProcess = spawn as unknown as SpawnDvdCopyProcess,
}: {
  deviceLockTimeoutMs?: number;
  maxActiveCopies?: number;
  requireInactive?: (devicePath: string) => void;
  spawnLockProcess?: SpawnDvdDeviceLockProcess;
  spawnProcess?: SpawnDvdCopyProcess;
} = {}): DvdCopyRunner &
  DvdInitialCopyRunner &
  DvdDeviceIdentityInactivityGuard {
  if (
    !Number.isSafeInteger(deviceLockTimeoutMs) ||
    deviceLockTimeoutMs <= 0
  ) {
    throw new Error("DVD archive recovery lock timeout is invalid");
  }
  const copyKey = (devicePath: string, outputPath: string) =>
    JSON.stringify([devicePath, outputPath]);
  const activeCopiesByDevicePath = new Map<string, number>();
  const activeCopiesByOutputPath = new Map<string, number>();
  const incrementActiveCopy = (activeCopies: Map<string, number>, key: string) =>
    activeCopies.set(key, (activeCopies.get(key) ?? 0) + 1);
  const decrementActiveCopy = (activeCopies: Map<string, number>, key: string) => {
    const remaining = (activeCopies.get(key) ?? 1) - 1;
    if (remaining === 0) {
      activeCopies.delete(key);
    } else {
      activeCopies.set(key, remaining);
    }
  };
  const coordinator = createBoundedSingleFlightCoordinator<
    DvdNativeCopyRequest,
    DvdNativeCopyResult
  >({
    exhaustedCapacityError: "A DVD archive copy is already active",
    invalidCapacityError: "DVD archive copy capacity is invalid",
    maxActiveProcesses: maxActiveCopies,
    validateReuse() {
      throw new Error("DVD archive copy is still active");
    },
    start(request): ActiveBoundedProcess<DvdNativeCopyResult> {
      const archiveOwnershipDescriptor =
        request.resultKind === "initial_copy"
          ? request.archiveOwnershipDescriptor
          : undefined;
      if (
        request.resultKind === "initial_copy" &&
        (!Number.isSafeInteger(archiveOwnershipDescriptor) ||
          archiveOwnershipDescriptor === undefined ||
          archiveOwnershipDescriptor <= 2)
      ) {
        throw new Error("DVD initial-copy archive ownership is unavailable");
      }
      const initialCheckpoint = request.resultKind === "initial_copy" ? request.checkpointSource : undefined;
      if (initialCheckpoint !== undefined && !/^[0-9a-f]{64}$/.test(initialCheckpoint)) {
        throw new Error("DVD initial-copy checkpoint identity is invalid");
      }
      const continuationProtocol = request.resultKind === "initial_copy"
        ? {
          authorizationPayload: "1",
          helperOperation: "initial-copy-owned-v1" as const,
          imageFilesystemIdentity: undefined,
          operationSizeBytes: request.sizeBytes,
          }
        : dvdCopyContinuationProtocol(
            request.continuation,
            request.sizeBytes,
          );
      const authorizeProbe = request.authorizeProbe;
      const lockDescriptor = openDeviceLock(request.devicePath);
      let child: DvdCopyChildProcess;
      try {
        child = spawnProcess(
          "flock",
          [
            "--exclusive",
            "--nonblock",
            "--no-fork",
            "--conflict-exit-code",
            String(FLOCK_CONFLICT_EXIT_CODE),
            "/proc/self/fd/3",
            "rip-dvd-dvdcss-reader",
            continuationProtocol.helperOperation,
            requireSafeOpticalDevicePath(request.devicePath),
            request.outputPath,
            String(requireDvdContentSize(
              continuationProtocol.operationSizeBytes,
            )),
            ...(continuationProtocol.imageFilesystemIdentity === undefined
              ? []
              : [continuationProtocol.imageFilesystemIdentity]),
            ...(initialCheckpoint === undefined ? [] : [initialCheckpoint]),
          ],
          {
            shell: false,
            stdio: [
              "ignore",
              "ignore",
              "pipe",
              lockDescriptor,
              "pipe",
              "pipe",
              "pipe",
              "pipe",
              request.resultKind === "initial_copy"
                ? archiveOwnershipDescriptor!
                : lockDescriptor,
            ],
          },
        );
      } finally {
        closeSync(lockDescriptor);
      }
      let operationSettled = false;
      let processClosed = false;
      let cancellationRequested = false;
      let authorizationStarted = false;
      let authorizationSettled = false;
      let authorizationBuffer = "";
      let probeAuthorizationBuffer = "";
      let probeAuthorizationPending = false;
      let progressBuffer = "";
      let diagnostics = "";
      let recoveryResultPayload: string | undefined;
      let initialCopyResultPayload: string | undefined;
      let readFailureResultPayload: string | undefined;
      let resolveResult!: (result: DvdNativeCopyResult) => void;
      let rejectResult!: (reason: unknown) => void;
      let resolveClosed!: () => void;
      const result = new Promise<DvdNativeCopyResult>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const rejectOperation = (error: unknown) => {
        if (!operationSettled) {
          operationSettled = true;
          rejectResult(error);
        }
      };
      const resolveOperation = (copyResult: DvdNativeCopyResult) => {
        if (!operationSettled) {
          operationSettled = true;
          resolveResult(copyResult);
        }
      };
      const confirmClosed = () => {
        if (!processClosed) {
          processClosed = true;
          resolveClosed();
        }
      };
      const cancel = () => {
        if (cancellationRequested || processClosed) {
          return;
        }
        cancellationRequested = true;
        child.stderr.destroy();
        child.stdio[4].destroy();
        child.stdio[5].destroy();
        child.stdio[6]?.destroy();
        child.stdio[7]?.destroy();
        try {
          child.kill("SIGKILL");
        } finally {
          // A device read can remain blocked in the kernel after SIGKILL. It
          // must not retain parent event-loop handles while its tombstone
          // continues to protect the live output path.
          child.unref();
        }
      };
      child.stdio[4].on("data", (chunk) => {
        if (
          authorizationStarted ||
          authorizationSettled ||
          cancellationRequested
        ) {
          return;
        }
        authorizationBuffer = `${authorizationBuffer}${chunk.toString("utf8")}`
          .slice(-128);
        if (!authorizationBuffer.includes("rip-dvd-copy-authorization-ready\n")) {
          return;
        }
        authorizationStarted = true;
        const grantAuthorization = () => {
          if (authorizationSettled || cancellationRequested || processClosed) {
            return;
          }
          authorizationSettled = true;
          child.stdio[5].end(continuationProtocol.authorizationPayload);
        };
        const rejectAuthorization = (error: unknown) => {
          if (authorizationSettled) {
            return;
          }
          authorizationSettled = true;
          rejectOperation(error);
          cancel();
        };
        try {
          const authorization = request.authorizeStart?.();
          if (authorization instanceof Promise) {
            void authorization.then(grantAuthorization, rejectAuthorization);
          } else {
            grantAuthorization();
          }
        } catch (error) {
          rejectAuthorization(error);
        }
      });
      const rejectProbeAuthorization = (error: unknown) => {
        if (!probeAuthorizationPending) {
          return;
        }
        probeAuthorizationPending = false;
        rejectOperation(error);
        cancel();
      };
      const grantProbeAuthorization = () => {
        if (
          !probeAuthorizationPending ||
          cancellationRequested ||
          processClosed
        ) {
          return;
        }
        const probeAuthorization = child.stdio[7];
        if (probeAuthorization === undefined) {
          rejectProbeAuthorization(
            new Error("DVD boundary probe authorization is unavailable"),
          );
          return;
        }
        const completeProbeAuthorization = (error?: Error | null) => {
          if (error != null) {
            rejectProbeAuthorization(error);
            return;
          }
          if (
            !probeAuthorizationPending ||
            cancellationRequested ||
            processClosed
          ) {
            return;
          }
          probeAuthorizationPending = false;
        };
        try {
          probeAuthorization.write("1", completeProbeAuthorization);
        } catch (error) {
          rejectProbeAuthorization(error);
        }
      };
      const requestProbeAuthorization = () => {
        if (probeAuthorizationPending) {
          rejectOperation(
            new Error("DVD boundary probe authorization overlapped"),
          );
          cancel();
          return;
        }
        probeAuthorizationPending = true;
        try {
          if (authorizeProbe === undefined) {
            throw new Error("DVD boundary probe authorization is unavailable");
          }
          const authorization = authorizeProbe();
          if (authorization instanceof Promise) {
            void authorization.then(
              grantProbeAuthorization,
              rejectProbeAuthorization,
            );
          } else {
            grantProbeAuthorization();
          }
        } catch (error) {
          rejectProbeAuthorization(error);
        }
      };
      child.stdio[7]?.on("error", (error) => {
        if (operationSettled || cancellationRequested || processClosed) {
          return;
        }
        if (probeAuthorizationPending) {
          rejectProbeAuthorization(error);
          return;
        }
        rejectOperation(error);
        cancel();
      });
      child.stdio[6]?.on("data", (chunk) => {
        if (operationSettled || cancellationRequested) {
          return;
        }
        probeAuthorizationBuffer += chunk.toString("utf8");
        if (probeAuthorizationBuffer.length > 256) {
          rejectOperation(
            new Error("DVD boundary probe authorization is malformed"),
          );
          cancel();
          return;
        }
        const lines = probeAuthorizationBuffer.split("\n");
        probeAuthorizationBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line !== "rip-dvd-boundary-probe-authorization-ready") {
            rejectOperation(
              new Error("DVD boundary probe authorization is malformed"),
            );
            cancel();
            return;
          }
          requestProbeAuthorization();
        }
      });
      const appendDiagnostic = (text: string) => {
        const diagnostic = text.trim();
        if (diagnostic.length === 0) {
          return;
        }
        diagnostics = `${diagnostics}${diagnostics ? "\n" : ""}${diagnostic}`.slice(
          -MAX_COPY_DIAGNOSTIC_BYTES,
        );
      };
      const parseCopyOutput = (text: string, flush = false) => {
        progressBuffer += text;
        if (progressBuffer.length > MAX_COPY_PROTOCOL_BYTES) {
          throw new Error("DVD recovery helper output exceeded its bound");
        }
        const segments = progressBuffer.split(/[\r\n]/);
        progressBuffer = flush ? "" : (segments.pop() ?? "");
        for (const segment of segments) {
          if (segment.startsWith(DVD_RECOVERY_RESULT_PREFIX)) {
            if (
              recoveryResultPayload !== undefined ||
              initialCopyResultPayload !== undefined ||
              readFailureResultPayload !== undefined
            ) {
              throw new Error("DVD terminal helper result is malformed");
            }
            recoveryResultPayload = segment.slice(
              DVD_RECOVERY_RESULT_PREFIX.length,
            );
            continue;
          }
          if (segment.startsWith(DVD_INITIAL_COPY_RESULT_PREFIX)) {
            if (
              recoveryResultPayload !== undefined ||
              initialCopyResultPayload !== undefined ||
              (readFailureResultPayload !== undefined &&
                request.resultKind !== "initial_copy")
            ) {
              throw new Error("DVD terminal helper result is malformed");
            }
            initialCopyResultPayload = segment.slice(
              DVD_INITIAL_COPY_RESULT_PREFIX.length,
            );
            continue;
          }
          if (segment.startsWith(DVD_READ_FAILURE_RESULT_PREFIX)) {
            if (
              recoveryResultPayload !== undefined ||
              (initialCopyResultPayload !== undefined &&
                request.resultKind !== "initial_copy") ||
              readFailureResultPayload !== undefined
            ) {
              throw new Error("DVD terminal helper result is malformed");
            }
            readFailureResultPayload = segment.slice(
              DVD_READ_FAILURE_RESULT_PREFIX.length,
            );
            continue;
          }
          const match = /^\s*(\d+)\s+bytes\b/.exec(segment);
          const bytes = match ? Number(match[1]) : Number.NaN;
          if (Number.isSafeInteger(bytes) && bytes >= 0) {
            request.onBytesCopied(bytes);
          } else {
            appendDiagnostic(segment);
          }
        }
      };

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (operationSettled || cancellationRequested) {
          return;
        }
        try {
          parseCopyOutput(text);
        } catch (error) {
          rejectOperation(error);
          cancel();
        }
      });
      child.once("error", (error) => {
        rejectOperation(error);
        // A spawn failure proves that there is no child left to reap. Other
        // process errors retain the tombstone until `close` is observed.
        if (child.pid === undefined) {
          confirmClosed();
        }
      });
      child.once("close", (code, signal) => {
        confirmClosed();
        if (cancellationRequested) {
          rejectOperation(new Error("DVD archive copy was cancelled"));
          return;
        }
        if (code === FLOCK_CONFLICT_EXIT_CODE) {
          rejectOperation(new Error("DVD archive device is still active"));
          return;
        }
        try {
          parseCopyOutput("", true);
        } catch (error) {
          rejectOperation(error);
          return;
        }
        if (code === 0) {
          try {
            if (request.resultKind === "initial_copy") {
              if (
                initialCopyResultPayload === undefined ||
                recoveryResultPayload !== undefined ||
                readFailureResultPayload !== undefined
              ) {
                throw new Error("DVD initial-copy helper result is missing");
              }
              resolveOperation(parseDvdInitialCopyResultProtocol(
                initialCopyResultPayload,
                continuationProtocol.operationSizeBytes,
              ));
            } else {
              if (
                recoveryResultPayload === undefined ||
                initialCopyResultPayload !== undefined ||
                readFailureResultPayload !== undefined
              ) {
                throw new Error("DVD recovery helper result is missing");
              }
              resolveOperation(parseDvdRecoveryResultProtocol(
                recoveryResultPayload,
                continuationProtocol.operationSizeBytes,
              ));
            }
          } catch (error) {
            rejectOperation(error);
          }
          return;
        }
        if (
          code === DVD_READ_FAILURE_EXIT_STATUS &&
          readFailureResultPayload !== undefined &&
          recoveryResultPayload === undefined
        ) {
          try {
            const terminalResult = parseDvdReadFailureTerminalResultProtocol(
              readFailureResultPayload,
              continuationProtocol.operationSizeBytes,
            );
            if (request.resultKind === "initial_copy") {
              if (
                initialCopyResultPayload === undefined ||
                terminalResult.readFailure.category !== "out_of_range" ||
                terminalResult.recoveryResult !== null
              ) {
                throw new Error("DVD initial-copy boundary result is invalid");
              }
              rejectOperation(new DvdInitialCopyBoundaryError(
                terminalResult.readFailure,
                parseDvdInitialCopyResultProtocol(
                  initialCopyResultPayload,
                  continuationProtocol.operationSizeBytes,
                  terminalResult.readFailure.retainedImageByteCount,
                ),
              ));
            } else {
              if (initialCopyResultPayload !== undefined) {
                throw new Error("DVD read failure helper result is invalid");
              }
              rejectOperation(new DvdReadFailureError(
                terminalResult.readFailure,
                terminalResult.recoveryResult,
              ));
            }
          } catch (error) {
            rejectOperation(error);
          }
          return;
        }
        if (
          code === DVD_READ_FAILURE_EXIT_STATUS ||
          readFailureResultPayload !== undefined ||
          recoveryResultPayload !== undefined ||
          initialCopyResultPayload !== undefined
        ) {
          rejectOperation(
            new Error("DVD read failure helper result is invalid"),
          );
          return;
        }
        const detail = optionalBoundedText(diagnostics, 500);
        rejectOperation(
          new Error(
            `DVD archive copy failed${detail ? `: ${detail}` : ` with ${signal ?? `status ${code}`}`}`,
          ),
        );
      });

      incrementActiveCopy(activeCopiesByDevicePath, request.devicePath);
      incrementActiveCopy(activeCopiesByOutputPath, request.outputPath);
      void closed.then(() => {
        decrementActiveCopy(activeCopiesByDevicePath, request.devicePath);
        decrementActiveCopy(activeCopiesByOutputPath, request.outputPath);
      });

      return { result, closed, cancel };
    },
  });

  return {
    copy(request) {
      const safeDevicePath = requireSafeOpticalDevicePath(request.devicePath);
      if (activeCopiesByOutputPath.has(request.outputPath)) {
        return Promise.reject(new Error("DVD archive copy is still active"));
      }
      requirePartialInactive(request.outputPath);
      requireInactive(safeDevicePath);
      return coordinator.run(
        copyKey(safeDevicePath, request.outputPath),
        { ...request, resultKind: "recovery" },
        {
          signal: request.signal,
        },
      ) as Promise<DvdRecoveryResult>;
    },
    copyInitial(request) {
      const safeDevicePath = requireSafeOpticalDevicePath(request.devicePath);
      if (activeCopiesByOutputPath.has(request.outputPath)) {
        return Promise.reject(new Error("DVD archive copy is still active"));
      }
      requirePartialInactive(request.outputPath);
      requireInactive(safeDevicePath);
      return coordinator.run(
        copyKey(safeDevicePath, request.outputPath),
        { ...request, resultKind: "initial_copy" },
        {
          signal: request.signal,
        },
      ) as Promise<DvdInitialCopyResult>;
    },
    isActive(devicePath, outputPath) {
      const safeDevicePath = requireSafeOpticalDevicePath(devicePath);
      if (
        activeCopiesByOutputPath.has(outputPath) ||
        coordinator.isActive(copyKey(safeDevicePath, outputPath))
      ) {
        return true;
      }
      try {
        requirePartialInactive(outputPath);
        return false;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "DVD archive copy is still active"
        ) {
          return true;
        }
        throw error;
      }
    },
    withDeviceInactive(devicePath, mutation) {
      const safeDevicePath = requireSafeOpticalDevicePath(devicePath);
      if (activeCopiesByDevicePath.has(safeDevicePath)) {
        throw new Error("DVD archive copy is still active");
      }
      return withExclusiveDeviceInactivity(
        safeDevicePath,
        mutation,
        requireInactive,
        spawnLockProcess,
        deviceLockTimeoutMs,
      );
    },
    withDeviceIdentityInactive(identity, mutation) {
      const safeDevicePath = requireSafeOpticalDevicePath(identity.devicePath);
      const safeIdentity = { ...identity, devicePath: safeDevicePath };
      requireDeviceIdentityInactive(safeIdentity);
      if (!currentPathMatchesDeviceIdentity(safeIdentity)) {
        return Promise.resolve(mutation());
      }
      return withExclusiveDeviceInactivity(
        safeDevicePath,
        mutation,
        () => requireDeviceIdentityInactive(safeIdentity),
        spawnLockProcess,
        deviceLockTimeoutMs,
        safeIdentity,
      );
    },
    waitForInactive(devicePath, outputPath) {
      return coordinator.waitForInactive(
        copyKey(requireSafeOpticalDevicePath(devicePath), outputPath),
      );
    },
  };
}

function isVanishedProcEntry(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function requireSameOwnerInodeInactive(
  target: { deviceId: string; inode: string },
  ownerUid: number,
  activeError: string,
  ambiguousError: string,
): void {
  let processDirectory;
  try {
    processDirectory = opendirSync("/proc");
  } catch {
    throw new Error(ambiguousError);
  }

  let processCount = 0;
  let descriptorCount = 0;
  try {
    let processEntry;
    while ((processEntry = processDirectory.readSync()) !== null) {
      if (!processEntry.isDirectory() || !/^\d+$/.test(processEntry.name)) {
        continue;
      }
      processCount += 1;
      if (processCount > MAX_PROC_ENTRIES) {
        throw new Error(ambiguousError);
      }
      let processMetadata;
      try {
        processMetadata = statSync(`/proc/${processEntry.name}`, {
          bigint: true,
        });
      } catch (error) {
        if (isVanishedProcEntry(error)) {
          continue;
        }
        throw new Error(ambiguousError);
      }
      if (processMetadata.uid !== BigInt(ownerUid)) {
        continue;
      }
      let descriptorDirectory;
      try {
        descriptorDirectory = opendirSync(`/proc/${processEntry.name}/fd`);
      } catch (error) {
        if (isVanishedProcEntry(error)) {
          continue;
        }
        throw new Error(ambiguousError);
      }
      try {
        let descriptorEntry;
        while ((descriptorEntry = descriptorDirectory.readSync()) !== null) {
          descriptorCount += 1;
          if (descriptorCount > MAX_PROC_FILE_DESCRIPTORS) {
            throw new Error(ambiguousError);
          }
          try {
            const opened = statSync(
              `/proc/${processEntry.name}/fd/${descriptorEntry.name}`,
              { bigint: true },
            );
            if (
              String(opened.dev) === target.deviceId &&
              String(opened.ino) === target.inode
            ) {
              throw new Error(activeError);
            }
          } catch (error) {
            if (isVanishedProcEntry(error)) {
              continue;
            }
            if (
              error instanceof Error &&
              error.message === activeError
            ) {
              throw error;
            }
            throw new Error(ambiguousError);
          }
        }
      } finally {
        descriptorDirectory.closeSync();
      }
    }
  } finally {
    processDirectory.closeSync();
  }
}

function requireDeviceIdentityInactive(
  identity: import("@rip-dvd/data-access").OpticalDeviceIdentity,
): void {
  if (
    !/^\/dev\/[A-Za-z0-9._/-]+$/.test(identity.devicePath) ||
    !/^\d+$/.test(identity.deviceId) ||
    !/^\d+$/.test(identity.inode) ||
    process.geteuid === undefined
  ) {
    throw new Error("DVD archive device identity is unsafe");
  }
  requireSameOwnerInodeInactive(
    { deviceId: identity.deviceId, inode: identity.inode },
    process.geteuid(),
    "DVD archive device is still active",
    "Could not prove the DVD archive device is inactive",
  );
}

function currentPathMatchesDeviceIdentity(
  identity: import("@rip-dvd/data-access").OpticalDeviceIdentity,
): boolean {
  try {
    const linked = lstatSync(identity.devicePath, { bigint: true });
    return !linked.isSymbolicLink() &&
      (linked.isBlockDevice() || linked.isCharacterDevice()) &&
      String(linked.dev) === identity.deviceId &&
      String(linked.ino) === identity.inode;
  } catch (error) {
    if (isVanishedProcEntry(error)) return false;
    throw error;
  }
}

function requireDeviceInactive(devicePath: string): void {
  const device = lstatSync(devicePath);
  if (
    device.isSymbolicLink() ||
    (!device.isBlockDevice() && !device.isCharacterDevice()) ||
    process.geteuid === undefined
  ) {
    throw new Error("DVD archive device path is unsafe");
  }
  requireSameOwnerInodeInactive(
    { deviceId: String(device.dev), inode: String(device.ino) },
    process.geteuid(),
    "DVD archive device is still active",
    "Could not prove the DVD archive device is inactive",
  );
}

async function withExclusiveDeviceInactivity(
  devicePath: string,
  mutation: () => void | Promise<void>,
  requireInactive: (devicePath: string) => void,
  spawnLockProcess: SpawnDvdDeviceLockProcess,
  timeoutMs: number,
  expectedIdentity?: import("@rip-dvd/data-access").OpticalDeviceIdentity,
): Promise<void> {
  // The scan catches pre-lock and pre-upgrade readers. Acquiring the same
  // inode flock used by copy then closes the gap through the mutation.
  requireInactive(devicePath);
  const lockDescriptor = openDeviceLock(devicePath);
  if (expectedIdentity !== undefined) {
    const opened = fstatSync(lockDescriptor, { bigint: true });
    if (
      String(opened.dev) !== expectedIdentity.deviceId ||
      String(opened.ino) !== expectedIdentity.inode
    ) {
      closeSync(lockDescriptor);
      throw new Error("DVD archive device identity changed");
    }
  }
  let child: DvdDeviceLockChildProcess;
  try {
    child = spawnLockProcess(
      "flock",
      [
        "--exclusive",
        "--nonblock",
        "--conflict-exit-code",
        String(FLOCK_CONFLICT_EXIT_CODE),
        "3",
      ],
      {
        shell: false,
        stdio: ["ignore", "ignore", "pipe", lockDescriptor] as const,
      },
    );
  } catch (error) {
    closeSync(lockDescriptor);
    throw error;
  }
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveClosed) => {
    child.once("close", (code, signal) => resolveClosed({ code, signal }));
  });
  const childDiagnostics = child.stderr;
  if (childDiagnostics === null) {
    child.kill("SIGKILL");
    child.unref();
    closeSync(lockDescriptor);
    throw new Error("DVD archive device lock streams are unavailable");
  }
  let stderr = "";
  let spawnError: unknown;
  child.once("error", (error) => {
    spawnError = error;
  });
  childDiagnostics.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-1_024);
  });
  let acquisitionTimedOut = false;
  let acquisitionTimeout: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    closed,
    new Promise<undefined>((resolveTimeout) => {
      acquisitionTimeout = setTimeout(() => {
        acquisitionTimedOut = true;
        child.kill("SIGKILL");
        resolveTimeout(undefined);
      }, timeoutMs);
      acquisitionTimeout.unref();
    }),
  ]);
  clearTimeout(acquisitionTimeout);
  if (acquisitionTimedOut || outcome === undefined) {
    childDiagnostics.destroy();
    child.unref();
    closeSync(lockDescriptor);
    throw new Error("DVD archive device lock timed out");
  }
  if (spawnError !== undefined || outcome.code !== 0) {
    closeSync(lockDescriptor);
    if (outcome.code === FLOCK_CONFLICT_EXIT_CODE) {
      throw new Error("DVD archive device is still active");
    }
    if (spawnError !== undefined) {
      throw spawnError;
    }
    const detail = optionalBoundedText(stderr, 500);
    throw new Error(
      `DVD archive device lock failed${
        detail
          ? `: ${detail}`
          : ` with ${outcome.signal ?? `status ${outcome.code}`}`
      }`,
    );
  }
  try {
    await mutation();
  } finally {
    // Descriptor-mode `flock(1)` locks the inherited open-file description.
    // Retaining the parent's descriptor after that short process exits keeps
    // exclusion authoritative until the guarded mutation settles.
    closeSync(lockDescriptor);
  }
}

function requirePartialInactive(partialPath: string): void {
  let partial;
  try {
    partial = lstatSync(partialPath);
  } catch (error) {
    if (isVanishedProcEntry(error)) {
      return;
    }
    throw error;
  }
  if (!partial.isFile() || partial.isSymbolicLink()) {
    throw new Error("DVD archive partial path is unsafe");
  }
  requireSameOwnerInodeInactive(
    { deviceId: String(partial.dev), inode: String(partial.ino) },
    partial.uid,
    "DVD archive copy is still active",
    "Could not prove the DVD archive partial is inactive",
  );
}

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function dvdArchivePublicationStem(
  fingerprint: string,
  archiveGenerationId?: string,
): string {
  if (
    archiveGenerationId !== undefined &&
    !UUID_V4_PATTERN.test(archiveGenerationId)
  ) {
    throw new Error("DVD archive generation is invalid");
  }
  const stem = dvdArchiveStem(fingerprint);
  return archiveGenerationId === undefined
    ? stem
    : `${stem}-${archiveGenerationId}`;
}

export type DvdArchiveRequestContext = Pick<
  ArchiveRequest,
  "id" | "rearchiveSourceArchiveId"
>;

function rearchivePublicationGenerationId(
  archiveRequest: DvdArchiveRequestContext | undefined,
): string | undefined {
  return archiveRequest?.rearchiveSourceArchiveId === null
    ? undefined
    : archiveRequest?.id;
}

function discoverAttemptPartialPaths(root: string, digest: string): string[] {
  const prefix = `.${digest}.`;
  const suffix = ".iso.rip-dvd-partial";
  const partialPaths: string[] = [];
  let directory;
  try {
    directory = opendirSync(root);
  } catch {
    throw new Error("Could not safely discover DVD archive partials");
  }
  let entryCount = 0;
  try {
    let entry;
    while ((entry = directory.readSync()) !== null) {
      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_RECOVERY_ENTRIES) {
        throw new Error("DVD archive partial recovery exceeds the safety limit");
      }
      if (!entry.name.startsWith(prefix) || !entry.name.endsWith(suffix)) {
        continue;
      }
      const attemptId = entry.name.slice(prefix.length, -suffix.length);
      if (UUID_V4_PATTERN.test(attemptId)) {
        partialPaths.push(join(root, entry.name));
      }
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "DVD archive partial recovery exceeds the safety limit"
    ) {
      throw error;
    }
    throw new Error("Could not safely discover DVD archive partials");
  } finally {
    directory.closeSync();
  }
  return partialPaths.sort();
}

async function quarantineCancelledCorrectedPublication({
  archiveGenerationId,
  archiveRequestId,
  fingerprint,
  root,
  sizeBytes,
}: {
  archiveGenerationId?: string;
  archiveRequestId: string;
  fingerprint: string;
  root: string;
  sizeBytes: number;
}): Promise<void> {
  const safeSizeBytes = requireDvdContentSize(sizeBytes);
  const archivePath = join(
    root,
    `${dvdArchivePublicationStem(fingerprint, archiveGenerationId)}.iso`,
  );
  if (
    dirname(archivePath) !== root ||
    Buffer.byteLength(archivePath) > MAX_ARCHIVE_PATH_BYTES ||
    Buffer.byteLength(`${archivePath}.failed`) > MAX_ARCHIVE_PATH_BYTES
  ) {
    throw new Error("Archive path escaped the originals library");
  }
  const workspace = await loadDvdRescueWorkspace(
    root,
    {
      archiveRequestId,
      fingerprint,
      sizeBytes: safeSizeBytes,
    },
    { invalidStatePolicy: "preserve" },
  );
  if (
    workspace === null ||
    workspace.boundaryFailure === null ||
    !isProvenDvdBoundaryCandidate(workspace.boundaryFailure)
  ) {
    return;
  }
  const publishedSizeBytes =
    workspace.boundaryFailure.firstFailingLba * DVD_SECTOR_SIZE_BYTES;
  if (
    workspace.recoveryResult !== null &&
    workspace.recoveryResult.declaredByteCount !== publishedSizeBytes
  ) {
    return;
  }
  const archive = await optionalMetadata(archivePath);
  if (archive === null) {
    return;
  }
  if (
    !matchesRescueImageIdentity(
      archive,
      workspace.imageFilesystemIdentity,
      publishedSizeBytes,
    )
  ) {
    throw new Error(
      "Existing corrected DVD archive conflicts with cancelled rescue state",
    );
  }
  await quarantinePublishedArchive(
    archivePath,
    workspace.imageFilesystemIdentity,
  );
}

type CancelledDvdArchiveIdentity =
  | { archiveRequest?: undefined; sizeBytes?: undefined }
  | { archiveRequest: DvdArchiveRequestContext; sizeBytes?: number };

export async function withCancelledDvdArchiveInactive({
  archiveRequest,
  devicePath,
  fingerprint,
  mutation,
  originalsLibraryPath,
  runner,
  signal = new AbortController().signal,
  sizeBytes,
  workspaceLock = defaultDvdRescueWorkspaceLock,
}: {
  devicePath: string;
  fingerprint: string;
  mutation: () => void | Promise<void>;
  originalsLibraryPath: string;
  runner: DvdCopyRunner;
  signal?: AbortSignal;
  workspaceLock?: DvdRescueWorkspaceLock;
} & CancelledDvdArchiveIdentity): Promise<void> {
  const archiveRequestId = archiveRequest?.id;
  const safeDevicePath = requireSafeOpticalDevicePath(devicePath);
  if (!isDvdFingerprint(fingerprint)) {
    throw new Error("Detected Disc fingerprint is invalid");
  }
  const root = await requireSafeArchiveRoot(originalsLibraryPath);
  const archiveGenerationId = rearchivePublicationGenerationId(archiveRequest);
  const digest = dvdArchivePublicationStem(fingerprint, archiveGenerationId);
  const task = () =>
    runner.withDeviceInactive(safeDevicePath, async () => {
      const partialPaths = [
        join(root, `.${digest}.iso.rip-dvd-partial`),
        ...discoverAttemptPartialPaths(root, digest),
        ...(archiveRequestId === undefined
          ? []
          : [dvdRescueWorkspacePaths(root, archiveRequestId).imagePath]),
      ];
      for (const partialPath of partialPaths) {
        if (runner.isActive(safeDevicePath, partialPath)) {
          throw new Error("DVD archive copy is still active");
        }
        requirePartialInactive(partialPath);
      }
      if (archiveRequestId !== undefined) {
        if (sizeBytes === undefined) {
          const rescuePaths = dvdRescueWorkspacePaths(root, archiveRequestId);
          const rescueState = await Promise.all([
            optionalMetadata(rescuePaths.imagePath),
            optionalMetadata(rescuePaths.mapPath),
            optionalMetadata(
              dvdBoundaryRetentionMapPath(root, archiveRequestId),
            ),
          ]);
          if (rescueState.some((metadata) => metadata !== null)) {
            throw new Error(
              "Cancelled Archive Job has no completed source size",
            );
          }
        } else {
          await quarantineCancelledCorrectedPublication({
            archiveGenerationId,
            archiveRequestId,
            fingerprint,
            root,
            sizeBytes,
          });
        }
      }
      await mutation();
    });
  return archiveRequestId === undefined
    ? task()
    : workspaceLock.withLock({
        fingerprint,
        originalsLibraryPath: root,
        signal,
        task,
      });
}

export interface PreserveDvdArchiveOptions {
  archiveRequest?: DvdArchiveRequestContext;
  authorizeCopy?(): void | Promise<void>;
  authorizeMutation?(): void | Promise<void>;
  devicePath: string;
  endpointProver?: DvdEndpointProver;
  completenessProver?: DvdCompletenessProver;
  fingerprint: string;
  expectedTitleMap?: DvdTitleMap;
  geometryValidator?: DvdGeometryValidator;
  originalsLibraryPath: string;
  runner: DvdCopyRunner;
  salvageValidator?: DvdSalvageValidator;
  revalidateReadFailure?(): void | Promise<void>;
  signal: AbortSignal;
  sizeBytes: number;
  sync?(path: string): Promise<void>;
  verifySource(): Promise<void>;
  onProgress(progress: ArchiveJobProgress): void;
}

export interface PreservedDvdArchive {
  archivePath: string;
  archiveFilesystemIdentity: string;
  correctedBoundaryEvidence?: CorrectedDvdArchiveBoundaryEvidence;
  finalizePublication?(): Promise<void>;
  integrityEvidence: ArchiveIntegrityEvidence;
  normalBoundaryEvidence?: NormalDvdArchiveBoundaryEvidence;
  recovered: boolean;
  sizeBytes: number;
}

async function proveNormalDvdBoundary({
  devicePath,
  endpointProver,
  revalidateReadFailure,
  signal,
  sizeBytes,
  verifySource,
}: {
  devicePath: string;
  endpointProver?: DvdEndpointProver;
  revalidateReadFailure?: () => void | Promise<void>;
  signal: AbortSignal;
  sizeBytes: number;
  verifySource(): Promise<void>;
}): Promise<NormalDvdArchiveBoundaryEvidence> {
  if (sizeBytes % DVD_SECTOR_SIZE_BYTES !== 0) {
    throw new Error("DVD endpoint proof boundary is invalid");
  }
  if (endpointProver === undefined) {
    throw new Error("DVD endpoint proof is unavailable");
  }
  const authorizeProbe = async () => {
    signal.throwIfAborted();
    if (revalidateReadFailure === undefined) {
      await verifySource();
    } else {
      await revalidateReadFailure();
    }
    signal.throwIfAborted();
  };
  const endpointProof: DvdNormalEndpointProof = await endpointProver.prove({
    authorizeProbe,
    devicePath,
    firstExcludedLba: sizeBytes / DVD_SECTOR_SIZE_BYTES,
    signal,
  });
  signal.throwIfAborted();
  return createNormalDvdArchiveBoundaryEvidence({
    reportedSizeBytes: sizeBytes,
    endpointProof,
  });
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function movePartialAside(
  partialPath: string,
  authorizeMutation?: () => void | Promise<void>,
): Promise<void> {
  let metadata;
  try {
    metadata = await lstat(partialPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("DVD archive partial path is not a regular file");
  }
  const failedPath = `${partialPath}.failed`;
  try {
    const failedMetadata = await lstat(failedPath);
    if (!failedMetadata.isFile() || failedMetadata.isSymbolicLink()) {
      throw new Error("DVD archive failed path is not a regular file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await authorizeMutation?.();
  await rename(partialPath, failedPath);
}

async function validateNormalDvdGeometry({
  expectedByteCount,
  geometryValidator,
  imagePath,
  signal,
}: {
  expectedByteCount: number;
  geometryValidator: DvdGeometryValidator;
  imagePath: string;
  signal: AbortSignal;
}): Promise<void> {
  try {
    await geometryValidator.validate({
      expectedByteCount,
      imagePath,
      signal,
    });
  } catch (error) {
    if (signal.aborted || error instanceof DvdGeometryValidationError) {
      throw error;
    }
    throw new DvdGeometryValidationError(
      "DVD volume geometry validation failed",
      "malformed_metadata",
      null,
      { cause: error },
    );
  }
  signal.throwIfAborted();
}

async function quarantineInvalidNormalDvdGeometry({
  archivePath,
  authorizeMutation,
  error,
  existingPublishedFilesystemIdentity,
  rescueIdentity,
  rescueWorkspace,
  root,
}: {
  archivePath: string;
  authorizeMutation?: () => void | Promise<void>;
  error: unknown;
  existingPublishedFilesystemIdentity?: string;
  rescueIdentity: DvdRescueIdentity;
  rescueWorkspace: DvdRescueWorkspace;
  root: string;
}): Promise<never> {
  return await quarantineRejectedNormalDvdRescue({
    archivePath,
    authorizeMutation,
    cleanupFailureMessage: "DVD volume geometry rejection quarantine failed",
    error,
    existingPublishedFilesystemIdentity,
    rescueIdentity,
    rescueWorkspace,
    root,
  });
}

async function quarantineRejectedNormalDvdRescue({
  archivePath,
  authorizeMutation,
  cleanupFailureMessage,
  error,
  existingPublishedFilesystemIdentity,
  rescueIdentity,
  rescueWorkspace,
  root,
}: {
  archivePath: string;
  authorizeMutation?: () => void | Promise<void>;
  cleanupFailureMessage: string;
  error: unknown;
  existingPublishedFilesystemIdentity?: string;
  rescueIdentity: DvdRescueIdentity;
  rescueWorkspace: DvdRescueWorkspace;
  root: string;
}): Promise<never> {
  const cleanupErrors: unknown[] = [];
  try {
    await quarantineDvdRescueWorkspace(
      root,
      rescueIdentity,
      rescueWorkspace,
      authorizeMutation,
    );
  } catch (cleanupError) {
    cleanupErrors.push(cleanupError);
  }
  if (existingPublishedFilesystemIdentity !== undefined) {
    try {
      await quarantinePublishedArchive(
        archivePath,
        existingPublishedFilesystemIdentity,
        authorizeMutation,
      );
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [error, ...cleanupErrors],
      cleanupFailureMessage,
    );
  }
  throw error;
}

async function quarantineReadableNormalDvdEndpoint({
  archivePath,
  authorizeMutation,
  error,
  existingPublishedFilesystemIdentity,
  rescueIdentity,
  rescueWorkspace,
  root,
}: {
  archivePath: string;
  authorizeMutation?: () => void | Promise<void>;
  error: unknown;
  existingPublishedFilesystemIdentity?: string;
  rescueIdentity: DvdRescueIdentity;
  rescueWorkspace: DvdRescueWorkspace;
  root: string;
}): Promise<never> {
  if (!(error instanceof DvdReadableEndpointError)) {
    if (existingPublishedFilesystemIdentity !== undefined) {
      await quarantinePublishedArchive(
        archivePath,
        existingPublishedFilesystemIdentity,
        authorizeMutation,
      );
    }
    throw error;
  }
  return await quarantineRejectedNormalDvdRescue({
    archivePath,
    authorizeMutation,
    cleanupFailureMessage: "DVD readable endpoint quarantine failed",
    error,
    existingPublishedFilesystemIdentity,
    rescueIdentity,
    rescueWorkspace,
    root,
  });
}

export async function quarantinePublishedArchive(
  archivePath: string,
  expectedFilesystemIdentity: string,
  authorizeMutation?: () => void | Promise<void>,
): Promise<void> {
  const metadata = await optionalMetadata(archivePath);
  if (metadata === null) {
    return;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("Published DVD archive path is not a regular file");
  }
  if (filesystemIdentity(metadata) !== expectedFilesystemIdentity) {
    throw new Error("Published DVD archive changed before cleanup");
  }
  const failedPath = `${archivePath}.failed`;
  const failedMetadata = await optionalMetadata(failedPath);
  if (
    failedMetadata !== null &&
    (!failedMetadata.isFile() || failedMetadata.isSymbolicLink())
  ) {
    throw new Error("Published DVD archive failed path is not a regular file");
  }
  if (
    failedMetadata !== null &&
    (failedMetadata.dev !== metadata.dev || failedMetadata.ino !== metadata.ino)
  ) {
    throw new Error("Published DVD archive failed path conflicts with cleanup");
  }
  const proofFileIdentity = await readDvdProofFileIdentity(
    archivePath,
    expectedFilesystemIdentity,
    metadata.size,
    "Published DVD archive changed before cleanup",
  );
  const cleanupHandle = await open(
    archivePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  try {
    const opened = await cleanupHandle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink === 0n ||
      `${opened.dev}:${opened.ino}` !== expectedFilesystemIdentity ||
      opened.size !== BigInt(metadata.size) ||
      opened.ctimeNs !== proofFileIdentity.ctimeNs ||
      opened.mtimeNs !== proofFileIdentity.mtimeNs
    ) {
      throw new Error("Published DVD archive changed before cleanup");
    }
    await authorizeMutation?.();
    const openedAfterAuthorization = await cleanupHandle.stat({ bigint: true });
    let revalidated;
    try {
      revalidated = lstatSync(archivePath);
    } catch (error) {
      throw new Error("Published DVD archive changed before cleanup", {
        cause: error,
      });
    }
    if (
      openedAfterAuthorization.nlink === 0n ||
      openedAfterAuthorization.dev !== opened.dev ||
      openedAfterAuthorization.ino !== opened.ino ||
      openedAfterAuthorization.size !== opened.size ||
      openedAfterAuthorization.ctimeNs !== opened.ctimeNs ||
      openedAfterAuthorization.mtimeNs !== opened.mtimeNs ||
      !revalidated.isFile() ||
      revalidated.isSymbolicLink() ||
      filesystemIdentity(revalidated) !== expectedFilesystemIdentity ||
      revalidated.size !== metadata.size ||
      !sameDvdProofFileIdentity(
        await readDvdProofFileIdentity(
          archivePath,
          expectedFilesystemIdentity,
          metadata.size,
          "Published DVD archive changed before cleanup",
        ),
        proofFileIdentity,
      )
    ) {
      throw new Error("Published DVD archive changed before cleanup");
    }
    let revalidatedFailed;
    try {
      revalidatedFailed = lstatSync(failedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      revalidatedFailed = null;
    }
    if (
      (failedMetadata === null) !== (revalidatedFailed === null) ||
      (failedMetadata !== null &&
        revalidatedFailed !== null &&
        (failedMetadata.dev !== revalidatedFailed.dev ||
          failedMetadata.ino !== revalidatedFailed.ino))
    ) {
      throw new Error(
        "Published DVD archive failed path changed before cleanup",
      );
    }
    if (
      revalidatedFailed !== null &&
      revalidatedFailed.dev === revalidated.dev &&
      revalidatedFailed.ino === revalidated.ino
    ) {
      unlinkSync(archivePath);
    } else {
      renameSync(archivePath, failedPath);
    }
    await syncPath(dirname(archivePath));
  } finally {
    await cleanupHandle.close();
  }
}

async function optionalMetadata(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function filesystemIdentity(
  metadata: Awaited<ReturnType<typeof lstat>>,
): string {
  if (
    !Number.isSafeInteger(metadata.dev) ||
    !Number.isSafeInteger(metadata.ino) ||
    metadata.dev < 0 ||
    metadata.ino <= 0
  ) {
    throw new Error("DVD archive filesystem identity is invalid");
  }
  return `${metadata.dev}:${metadata.ino}`;
}

function matchesRescueImageIdentity(
  metadata: Awaited<ReturnType<typeof lstat>>,
  expectedIdentity: string,
  expectedSizeBytes: number,
): boolean {
  return (
    metadata.isFile() &&
    !metadata.isSymbolicLink() &&
    metadata.size === expectedSizeBytes &&
    `${metadata.dev}:${metadata.ino}` === expectedIdentity
  );
}

interface DvdProofFileIdentity {
  ctimeNs: bigint;
  mtimeNs: bigint;
}

async function readDvdProofFileIdentity(
  path: string,
  expectedFilesystemIdentity: string,
  expectedSizeBytes: number,
  mismatchMessage: string,
): Promise<DvdProofFileIdentity> {
  const metadata = await lstat(path, { bigint: true });
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size !== BigInt(expectedSizeBytes) ||
    `${metadata.dev}:${metadata.ino}` !== expectedFilesystemIdentity
  ) {
    throw new Error(mismatchMessage);
  }
  return {
    ctimeNs: metadata.ctimeNs,
    mtimeNs: metadata.mtimeNs,
  };
}

function sameDvdProofFileIdentity(
  left: DvdProofFileIdentity,
  right: DvdProofFileIdentity,
): boolean {
  return left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs;
}

async function requireDvdProofFileMtime(
  path: string,
  expectedFilesystemIdentity: string,
  expectedSizeBytes: number,
  expectedProofFileIdentity: DvdProofFileIdentity,
  mismatchMessage: string,
): Promise<DvdProofFileIdentity> {
  const observed = await readDvdProofFileIdentity(
    path,
    expectedFilesystemIdentity,
    expectedSizeBytes,
    mismatchMessage,
  );
  if (observed.mtimeNs !== expectedProofFileIdentity.mtimeNs) {
    throw new Error(mismatchMessage);
  }
  return observed;
}

type DvdSalvageDecision =
  | {
      outcome: "publish";
      integrityEvidence: ReturnType<
        typeof createWatchableSalvageArchiveIntegrityEvidence
      >;
    }
  | {
      outcome: "reject";
      error: Error;
    };

async function evaluateDvdSalvage({
  expectedTitleMap,
  imagePath,
  recoveryResult,
  salvageValidator,
  signal,
}: {
  expectedTitleMap?: DvdTitleMap;
  imagePath: string;
  recoveryResult: DamagedDvdRecoveryResult;
  salvageValidator?: DvdSalvageValidator;
  signal: AbortSignal;
}): Promise<DvdSalvageDecision> {
  let salvageValidation;
  if (salvageValidator !== undefined) {
    if (expectedTitleMap === undefined) {
      throw new Error(
        "DVD salvage validation requires the inspected title map",
      );
    }
    salvageValidation = await salvageValidator.validate({
      expectedTitleMap,
      imagePath,
      recoveryResult,
      signal,
    });
  }
  signal.throwIfAborted();
  if (salvageValidation?.outcome === "accepted") {
    return {
      outcome: "publish",
      integrityEvidence: createWatchableSalvageArchiveIntegrityEvidence(
        DVD_WATCHABLE_SALVAGE_POLICY_VERSION,
        recoveryResult.unrecoveredSectorRanges,
        salvageValidation.badSectorCountsByTitle,
      ),
    };
  }
  return {
    outcome: "reject",
    error: new Error(
      salvageValidation?.outcome === "rejected"
        ? formatRejectedDvdSalvage(salvageValidation.reason, recoveryResult)
        : formatUnvalidatedDvdRecovery(recoveryResult),
    ),
  };
}

async function publishDvdArchiveLink({
  archivePath,
  expectedFilesystemIdentity,
  expectedProofFileIdentity,
  expectedSizeBytes,
  mismatchMessage,
  removeSourceAfterLink,
  root,
  sourcePath,
  sync,
}: {
  archivePath: string;
  expectedFilesystemIdentity: string;
  expectedProofFileIdentity?: DvdProofFileIdentity;
  expectedSizeBytes: number;
  mismatchMessage: string;
  removeSourceAfterLink: boolean;
  root: string;
  sourcePath: string;
  sync(path: string): Promise<void>;
}): Promise<{
  filesystemIdentity: string;
  proofFileIdentity?: DvdProofFileIdentity;
}> {
  let published = false;
  try {
    await link(sourcePath, archivePath);
    published = true;
    const publishedArchive = await lstat(archivePath);
    if (
      !matchesRescueImageIdentity(
        publishedArchive,
        expectedFilesystemIdentity,
        expectedSizeBytes,
      )
    ) {
      throw new Error(mismatchMessage);
    }
    const linkedProofFileIdentity =
      expectedProofFileIdentity === undefined
        ? undefined
        : await requireDvdProofFileMtime(
            archivePath,
            expectedFilesystemIdentity,
            expectedSizeBytes,
            expectedProofFileIdentity,
            mismatchMessage,
          );
    if (removeSourceAfterLink) {
      await unlink(sourcePath);
    }
    await sync(root);
    const syncedArchive = await lstat(archivePath);
    if (
      !matchesRescueImageIdentity(
        syncedArchive,
        expectedFilesystemIdentity,
        expectedSizeBytes,
      )
    ) {
      throw new Error(mismatchMessage);
    }
    const syncedProofFileIdentity =
      linkedProofFileIdentity === undefined
        ? undefined
        : await readDvdProofFileIdentity(
            archivePath,
            expectedFilesystemIdentity,
            expectedSizeBytes,
            mismatchMessage,
          );
    if (
      linkedProofFileIdentity !== undefined &&
      (syncedProofFileIdentity === undefined ||
        !sameDvdProofFileIdentity(
          syncedProofFileIdentity,
          linkedProofFileIdentity,
        ))
    ) {
      throw new Error(mismatchMessage);
    }
    return {
      filesystemIdentity: expectedFilesystemIdentity,
      ...(syncedProofFileIdentity === undefined
        ? {}
        : { proofFileIdentity: syncedProofFileIdentity }),
    };
  } catch (error) {
    if (published) {
      await quarantinePublishedArchive(
        archivePath,
        expectedFilesystemIdentity,
      );
    }
    throw error;
  }
}

async function publishCorrectedDvdBoundary({
  archivePath,
  authorizeMutation,
  boundaryFailure,
  completenessProver,
  existingPublishedFilesystemIdentity,
  expectedTitleMap,
  onProgress,
  candidateRecoveryResult,
  rescueWorkspace,
  rescueIdentity,
  root,
  salvageValidator,
  signal,
  sync,
  verifySource,
}: {
  archivePath: string;
  authorizeMutation?: () => void | Promise<void>;
  boundaryFailure: OutOfRangeDvdReadFailureResult;
  completenessProver: DvdCompletenessProver;
  existingPublishedFilesystemIdentity?: string;
  expectedTitleMap: DvdTitleMap;
  onProgress(progress: ArchiveJobProgress): void;
  candidateRecoveryResult?: DvdRecoveryResult;
  rescueWorkspace: DvdRescueWorkspace;
  rescueIdentity: DvdRescueIdentity;
  root: string;
  salvageValidator?: DvdSalvageValidator;
  signal: AbortSignal;
  sync(path: string): Promise<void>;
  verifySource(): Promise<void>;
}): Promise<PreservedDvdArchive> {
  if (!isProvenDvdBoundaryCandidate(boundaryFailure)) {
    throw new Error("DVD corrected-boundary candidate is not proven");
  }
  const publishedSizeBytes =
    boundaryFailure.firstFailingLba * DVD_SECTOR_SIZE_BYTES;
  await authorizeMutation?.();
  signal.throwIfAborted();
  await verifySource();
  signal.throwIfAborted();
  await authorizeMutation?.();
  signal.throwIfAborted();
  onProgress({ phase: "verifying", progressPercent: 99 });
  await sync(rescueWorkspace.imagePath);
  signal.throwIfAborted();
  const imageBefore = await readDvdProofFileIdentity(
    rescueWorkspace.imagePath,
    rescueWorkspace.imageFilesystemIdentity,
    rescueWorkspace.imageByteCount,
    "DVD corrected-boundary image is invalid",
  );
  if (
    rescueWorkspace.imageProofIdentity !== null &&
    !sameDvdProofFileIdentity(
      imageBefore,
      rescueWorkspace.imageProofIdentity,
    )
  ) {
    await quarantineDvdRescueWorkspace(
      root,
      rescueIdentity,
      rescueWorkspace,
      authorizeMutation,
    );
    if (existingPublishedFilesystemIdentity !== undefined) {
      await quarantinePublishedArchive(
        archivePath,
        existingPublishedFilesystemIdentity,
        authorizeMutation,
      );
    }
    throw new Error("DVD corrected-boundary image changed before validation");
  }
  let proof: DvdCompletenessProof;
  let imageAfter: DvdProofFileIdentity;
  try {
    proof = await completenessProver.prove({
      candidateBoundaryLba: boundaryFailure.firstFailingLba,
      expectedTitleMap,
      imagePath: rescueWorkspace.imagePath,
      signal,
    });
    signal.throwIfAborted();
    await verifySource();
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
    imageAfter = await readDvdProofFileIdentity(
      rescueWorkspace.imagePath,
      rescueWorkspace.imageFilesystemIdentity,
      rescueWorkspace.imageByteCount,
      "DVD corrected-boundary image changed during validation",
    );
    if (!sameDvdProofFileIdentity(imageAfter, imageBefore)) {
      throw new Error("DVD corrected-boundary image changed during validation");
    }
  } catch (error) {
    let imageChanged = false;
    try {
      imageChanged = !sameDvdProofFileIdentity(
        await readDvdProofFileIdentity(
          rescueWorkspace.imagePath,
          rescueWorkspace.imageFilesystemIdentity,
          rescueWorkspace.imageByteCount,
          "DVD corrected-boundary image changed during validation",
        ),
        imageBefore,
      );
    } catch {
      imageChanged = true;
    }
    if (imageChanged) {
      await quarantineDvdRescueWorkspace(
        root,
        rescueIdentity,
        rescueWorkspace,
        authorizeMutation,
      );
      if (existingPublishedFilesystemIdentity !== undefined) {
        await quarantinePublishedArchive(
          archivePath,
          existingPublishedFilesystemIdentity,
          authorizeMutation,
        );
      }
    }
    throw error;
  }
  const correctedBoundaryEvidence =
    createCorrectedDvdArchiveBoundaryEvidence({
      reportedSizeBytes: boundaryFailure.declaredByteCount,
      publishedSizeBytes,
      firstExcludedLba: boundaryFailure.firstFailingLba,
      maximumReferencedLba: proof.maximumReferencedLba,
      outOfRangeEvidence: {
        classifierVersion: boundaryFailure.classifierVersion,
        scsiStatus: boundaryFailure.scsiStatus,
        hostStatus: boundaryFailure.hostStatus,
        driverStatus: boundaryFailure.driverStatus,
        senseResponseCode: boundaryFailure.senseResponseCode,
        senseKey: boundaryFailure.senseKey,
        asc: boundaryFailure.asc,
        ascq: boundaryFailure.ascq,
      },
    });
  const retainedRecoveryResult = trimDvdRecoveryResult(
    candidateRecoveryResult ??
      rescueWorkspace.recoveryResult ??
      createCleanDvdRecoveryResult(
        boundaryFailure.declaredByteCount,
        rescueWorkspace.recoveryPolicyVersion,
      ),
    publishedSizeBytes,
  );
  const acceptance = await acceptDvdBoundaryRescueWorkspace(
    root,
    rescueIdentity,
    rescueWorkspace,
    retainedRecoveryResult,
    imageAfter,
    authorizeMutation,
  );
  const acceptedWorkspace = acceptance.workspace;
  const acceptedProofFileIdentity = acceptance.imageProofIdentity;
  signal.throwIfAborted();
  await verifySource();
  signal.throwIfAborted();
  await authorizeMutation?.();
  signal.throwIfAborted();
  let integrityEvidence: ArchiveIntegrityEvidence =
    createCleanReadArchiveIntegrityEvidence(
      retainedRecoveryResult.recoveryPolicyVersion,
    );
  if (retainedRecoveryResult.outcome === "damaged") {
    const decision = await evaluateDvdSalvage({
      expectedTitleMap,
      imagePath: acceptedWorkspace.imagePath,
      recoveryResult: retainedRecoveryResult,
      salvageValidator,
      signal,
    });
    if (decision.outcome === "reject") {
      throw decision.error;
    }
    integrityEvidence = decision.integrityEvidence;
    await verifySource();
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
  }
  onProgress({ phase: "finalizing", progressPercent: 99 });
  await sync(acceptedWorkspace.imagePath);
  signal.throwIfAborted();
  await authorizeMutation?.();
  signal.throwIfAborted();
  const publicationProofFileIdentity = await readDvdProofFileIdentity(
    acceptedWorkspace.imagePath,
    acceptedWorkspace.imageFilesystemIdentity,
    publishedSizeBytes,
    "DVD corrected-boundary image changed before publication",
  );
  if (
    !sameDvdProofFileIdentity(
      publicationProofFileIdentity,
      acceptedProofFileIdentity,
    )
  ) {
    throw new Error("DVD corrected-boundary image changed before publication");
  }
  let publishedFilesystemIdentity: string;
  if (existingPublishedFilesystemIdentity === undefined) {
    const publication = await publishDvdArchiveLink({
      archivePath,
      expectedFilesystemIdentity: acceptedWorkspace.imageFilesystemIdentity,
      expectedProofFileIdentity: publicationProofFileIdentity,
      expectedSizeBytes: publishedSizeBytes,
      mismatchMessage:
        "Published corrected DVD archive changed before verification",
      removeSourceAfterLink: false,
      root,
      sourcePath: acceptedWorkspace.imagePath,
      sync,
    });
    publishedFilesystemIdentity = publication.filesystemIdentity;
    if (publication.proofFileIdentity === undefined) {
      throw new Error("Published corrected DVD archive proof is missing");
    }
    try {
      await updateDvdBoundaryRescueWorkspaceImageProof(
        root,
        rescueIdentity,
        acceptedWorkspace,
        publication.proofFileIdentity,
        authorizeMutation,
      );
      if (!sameDvdProofFileIdentity(
        await readDvdProofFileIdentity(
          archivePath,
          acceptedWorkspace.imageFilesystemIdentity,
          publishedSizeBytes,
          "Published corrected DVD archive changed before verification",
        ),
        publication.proofFileIdentity,
      )) {
        throw new Error(
          "Published corrected DVD archive changed before verification",
        );
      }
    } catch (error) {
      await quarantinePublishedArchive(
        archivePath,
        acceptedWorkspace.imageFilesystemIdentity,
        authorizeMutation,
      );
      throw error;
    }
  } else {
    const publishedArchive = await lstat(archivePath);
    publishedFilesystemIdentity = filesystemIdentity(publishedArchive);
    if (
      publishedFilesystemIdentity !== existingPublishedFilesystemIdentity ||
      !matchesRescueImageIdentity(
        publishedArchive,
        acceptedWorkspace.imageFilesystemIdentity,
        publishedSizeBytes,
      )
    ) {
      throw new Error(
        "Existing corrected DVD archive conflicts with rescue state",
      );
    }
    if (
      !sameDvdProofFileIdentity(
        await readDvdProofFileIdentity(
          archivePath,
          acceptedWorkspace.imageFilesystemIdentity,
          publishedSizeBytes,
          "Existing corrected DVD archive conflicts with rescue state",
        ),
        publicationProofFileIdentity,
      )
    ) {
      throw new Error(
        "Existing corrected DVD archive conflicts with rescue state",
      );
    }
    await sync(root);
    if (
      !sameDvdProofFileIdentity(
        await readDvdProofFileIdentity(
          archivePath,
          acceptedWorkspace.imageFilesystemIdentity,
          publishedSizeBytes,
          "Existing corrected DVD archive conflicts with rescue state",
        ),
        publicationProofFileIdentity,
      )
    ) {
      throw new Error(
        "Existing corrected DVD archive conflicts with rescue state",
      );
    }
  }
  return {
    archivePath,
    archiveFilesystemIdentity: publishedFilesystemIdentity,
    correctedBoundaryEvidence,
    finalizePublication: () =>
      removeDvdRescueWorkspace(root, acceptedWorkspace),
    integrityEvidence,
    recovered: false,
    sizeBytes: publishedSizeBytes,
  };
}

export async function preserveDvdArchive({
  archiveRequest,
  authorizeCopy,
  authorizeMutation,
  completenessProver,
  devicePath,
  endpointProver,
  fingerprint,
  expectedTitleMap,
  geometryValidator = createNodeDvdGeometryValidator(),
  originalsLibraryPath,
  runner,
  salvageValidator,
  revalidateReadFailure,
  signal,
  sizeBytes,
  sync = syncPath,
  verifySource,
  onProgress,
}: PreserveDvdArchiveOptions): Promise<PreservedDvdArchive> {
  const archiveRequestId = archiveRequest?.id;
  signal.throwIfAborted();
  onProgress({ phase: "preparing", progressPercent: 0 });
  const safeDevicePath = requireSafeOpticalDevicePath(devicePath);
  const safeSizeBytes = requireDvdContentSize(sizeBytes);
  if (!isDvdFingerprint(fingerprint)) {
    throw new Error("Detected Disc fingerprint is invalid");
  }
  const root = await requireSafeArchiveRoot(originalsLibraryPath);
  const archiveGenerationId = rearchivePublicationGenerationId(archiveRequest);
  const digest = dvdArchivePublicationStem(fingerprint, archiveGenerationId);
  const archivePath = join(root, `${digest}.iso`);
  const legacyPartialPath = join(root, `.${digest}.iso.rip-dvd-partial`);
  const attemptPartialPath = join(
    root,
    `.${digest}.${randomUUID()}.iso.rip-dvd-partial`,
  );
  const rescueIdentity: DvdRescueIdentity | undefined =
    archiveRequestId === undefined
      ? undefined
      : {
          archiveRequestId,
          fingerprint,
          sizeBytes: safeSizeBytes,
        };
  const rescuePaths =
    rescueIdentity === undefined
      ? undefined
      : dvdRescueWorkspacePaths(root, rescueIdentity.archiveRequestId);
  const boundaryRetentionMapPath =
    rescueIdentity === undefined
      ? undefined
      : dvdBoundaryRetentionMapPath(root, rescueIdentity.archiveRequestId);
  if (
    dirname(archivePath) !== root ||
    dirname(legacyPartialPath) !== root ||
    dirname(attemptPartialPath) !== root ||
    (rescuePaths !== undefined &&
      (dirname(rescuePaths.imagePath) !== root ||
        dirname(rescuePaths.mapPath) !== root)) ||
    (boundaryRetentionMapPath !== undefined &&
      dirname(boundaryRetentionMapPath) !== root) ||
    Buffer.byteLength(archivePath) > MAX_ARCHIVE_PATH_BYTES ||
    Buffer.byteLength(legacyPartialPath) > MAX_ARCHIVE_PATH_BYTES ||
    Buffer.byteLength(attemptPartialPath) > MAX_ARCHIVE_PATH_BYTES ||
    (rescuePaths !== undefined &&
      (Buffer.byteLength(rescuePaths.imagePath) > MAX_ARCHIVE_PATH_BYTES ||
        Buffer.byteLength(rescuePaths.mapPath) > MAX_ARCHIVE_PATH_BYTES)) ||
    (boundaryRetentionMapPath !== undefined &&
      Buffer.byteLength(boundaryRetentionMapPath) > MAX_ARCHIVE_PATH_BYTES) ||
    Buffer.byteLength(`${archivePath}.failed`) > MAX_ARCHIVE_PATH_BYTES ||
    Buffer.byteLength(`${attemptPartialPath}.failed`) > MAX_ARCHIVE_PATH_BYTES
  ) {
    throw new Error("Archive path escaped the originals library");
  }
  await authorizeMutation?.();
  signal.throwIfAborted();
  if (rescuePaths !== undefined) {
    if (runner.isActive(safeDevicePath, rescuePaths.imagePath)) {
      throw new Error("DVD archive copy is still active");
    }
  }
  let rescueWorkspace: DvdRescueWorkspace | null;
  if (rescueIdentity === undefined || rescuePaths === undefined) {
    rescueWorkspace = null;
  } else {
    const rescueImageBeforeLoad = await optionalMetadata(rescuePaths.imagePath);
    const correlatedFilesystemIdentity =
      rescueImageBeforeLoad !== null &&
        rescueImageBeforeLoad.isFile() &&
        !rescueImageBeforeLoad.isSymbolicLink()
        ? filesystemIdentity(rescueImageBeforeLoad)
        : undefined;
    try {
      rescueWorkspace = await loadDvdRescueWorkspace(
        root,
        rescueIdentity,
        { authorizeMutation },
      );
    } catch (error) {
      const workspaceQuarantined =
        (await optionalMetadata(rescuePaths.imagePath)) === null &&
        (await optionalMetadata(rescuePaths.mapPath)) === null &&
        (boundaryRetentionMapPath === undefined ||
          (await optionalMetadata(boundaryRetentionMapPath)) === null);
      if (correlatedFilesystemIdentity !== undefined && workspaceQuarantined) {
        const correlatedArchive = await optionalMetadata(archivePath);
        if (
          correlatedArchive !== null &&
          correlatedArchive.isFile() &&
          !correlatedArchive.isSymbolicLink() &&
          filesystemIdentity(correlatedArchive) ===
            correlatedFilesystemIdentity
        ) {
          await quarantinePublishedArchive(
            archivePath,
            correlatedFilesystemIdentity,
            authorizeMutation,
          );
        }
      }
      throw error;
    }
  }
  const recoveryPaths = [
    legacyPartialPath,
    ...discoverAttemptPartialPaths(root, digest),
  ];
  for (const recoveryPath of recoveryPaths) {
    if (runner.isActive(safeDevicePath, recoveryPath)) {
      throw new Error("DVD archive copy is still active");
    }
    requirePartialInactive(recoveryPath);
  }
  for (const recoveryPath of recoveryPaths) {
    await movePartialAside(recoveryPath, authorizeMutation);
  }

  const existingArchive = await optionalMetadata(archivePath);
  if (
    existingArchive === null &&
    rescueWorkspace !== null &&
    rescueWorkspace.boundaryFailure !== null &&
    isProvenDvdBoundaryCandidate(rescueWorkspace.boundaryFailure) &&
    (rescueWorkspace.recoveryResult === null ||
      rescueWorkspace.recoveryResult.outcome === "clean" ||
      rescueWorkspace.recoveryResult.declaredByteCount === safeSizeBytes)
  ) {
    if (completenessProver === undefined || expectedTitleMap === undefined) {
      throw new Error("DVD corrected-boundary validation is unavailable");
    }
    await authorizeCopy?.();
    signal.throwIfAborted();
    return publishCorrectedDvdBoundary({
      archivePath,
      authorizeMutation,
      boundaryFailure: rescueWorkspace.boundaryFailure,
      completenessProver,
      expectedTitleMap,
      onProgress,
      rescueIdentity: rescueIdentity!,
      rescueWorkspace,
      root,
      salvageValidator,
      signal,
      sync,
      verifySource,
    });
  }
  if (
    rescueWorkspace?.recoveryResult?.outcome === "damaged" &&
    rescueWorkspace.boundaryFailure === null &&
    existingArchive !== null
  ) {
    if (
      !matchesRescueImageIdentity(
        existingArchive,
        rescueWorkspace.imageFilesystemIdentity,
        safeSizeBytes,
      )
    ) {
      throw new Error("Existing DVD archive conflicts with rescue state");
    }
    await authorizeCopy?.();
    signal.throwIfAborted();
    onProgress({ phase: "verifying", progressPercent: 99 });
    try {
      await validateNormalDvdGeometry({
        expectedByteCount: safeSizeBytes,
        geometryValidator,
        imagePath: rescueWorkspace.imagePath,
        signal,
      });
    } catch (error) {
      return await quarantineInvalidNormalDvdGeometry({
        archivePath,
        authorizeMutation,
        error,
        existingPublishedFilesystemIdentity:
          rescueWorkspace.imageFilesystemIdentity,
        rescueIdentity: rescueIdentity!,
        rescueWorkspace,
        root,
      });
    }
    await verifySource();
    signal.throwIfAborted();
    await sync(rescueWorkspace.imagePath);
    const salvageDecision = await evaluateDvdSalvage({
      expectedTitleMap,
      imagePath: rescueWorkspace.imagePath,
      recoveryResult: rescueWorkspace.recoveryResult,
      salvageValidator,
      signal,
    });
    if (salvageDecision.outcome === "reject") {
      await authorizeMutation?.();
      signal.throwIfAborted();
      await quarantinePublishedArchive(
        archivePath,
        rescueWorkspace.imageFilesystemIdentity,
        authorizeMutation,
      );
      throw salvageDecision.error;
    }
    let normalBoundaryEvidence: NormalDvdArchiveBoundaryEvidence;
    try {
      normalBoundaryEvidence = await proveNormalDvdBoundary({
        devicePath: safeDevicePath,
        endpointProver,
        revalidateReadFailure,
        signal,
        sizeBytes: safeSizeBytes,
        verifySource,
      });
    } catch (error) {
      return await quarantineReadableNormalDvdEndpoint({
        archivePath,
        authorizeMutation,
        error,
        existingPublishedFilesystemIdentity:
          rescueWorkspace.imageFilesystemIdentity,
        rescueIdentity: rescueIdentity!,
        rescueWorkspace,
        root,
      });
    }
    await verifySource();
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
    let revalidatedArchive;
    let revalidatedRescueImage;
    try {
      [revalidatedArchive, revalidatedRescueImage] = await Promise.all([
        lstat(archivePath),
        lstat(rescueWorkspace.imagePath),
      ]);
    } catch {
      await quarantinePublishedArchive(
        archivePath,
        rescueWorkspace.imageFilesystemIdentity,
        authorizeMutation,
      );
      throw new Error("Existing DVD archive conflicts with rescue state");
    }
    if (
      !matchesRescueImageIdentity(
        revalidatedArchive,
        rescueWorkspace.imageFilesystemIdentity,
        safeSizeBytes,
      ) ||
      !matchesRescueImageIdentity(
        revalidatedRescueImage,
        rescueWorkspace.imageFilesystemIdentity,
        safeSizeBytes,
      )
    ) {
      await quarantinePublishedArchive(
        archivePath,
        rescueWorkspace.imageFilesystemIdentity,
        authorizeMutation,
      );
      throw new Error("Existing DVD archive conflicts with rescue state");
    }
    onProgress({ phase: "finalizing", progressPercent: 99 });
    await sync(root);
    const committedWorkspace = rescueWorkspace;
    return {
      archivePath,
      archiveFilesystemIdentity: committedWorkspace.imageFilesystemIdentity,
      finalizePublication: () =>
        removeDvdRescueWorkspace(root, committedWorkspace),
      integrityEvidence: salvageDecision.integrityEvidence,
      normalBoundaryEvidence,
      recovered: false,
      sizeBytes: safeSizeBytes,
    };
  }
  if (
    rescueWorkspace?.recoveryResult?.outcome === "clean" &&
    rescueWorkspace.boundaryFailure === null
  ) {
    const validation = validateDvdRecoveryResult(
      rescueWorkspace.recoveryResult,
      safeSizeBytes,
    );
    if (validation.outcome !== "publish") {
      throw new Error("Completed DVD rescue state is invalid");
    }
    await authorizeCopy?.();
    signal.throwIfAborted();
    let existingPublishedFilesystemIdentity: string | undefined;
    if (existingArchive !== null) {
      if (!matchesRescueImageIdentity(
        existingArchive,
        rescueWorkspace.imageFilesystemIdentity,
        safeSizeBytes,
      )) {
        throw new Error("Existing DVD archive conflicts with rescue state");
      }
      existingPublishedFilesystemIdentity = filesystemIdentity(existingArchive);
    }
    onProgress({ phase: "verifying", progressPercent: 99 });
    try {
      await validateNormalDvdGeometry({
        expectedByteCount: safeSizeBytes,
        geometryValidator,
        imagePath: rescueWorkspace.imagePath,
        signal,
      });
    } catch (error) {
      return await quarantineInvalidNormalDvdGeometry({
        archivePath,
        authorizeMutation,
        error,
        existingPublishedFilesystemIdentity,
        rescueIdentity: rescueIdentity!,
        rescueWorkspace,
        root,
      });
    }
    await verifySource();
    signal.throwIfAborted();
    let normalBoundaryEvidence: NormalDvdArchiveBoundaryEvidence;
    try {
      normalBoundaryEvidence = await proveNormalDvdBoundary({
        devicePath: safeDevicePath,
        endpointProver,
        revalidateReadFailure,
        signal,
        sizeBytes: safeSizeBytes,
        verifySource,
      });
    } catch (error) {
      return await quarantineReadableNormalDvdEndpoint({
        archivePath,
        authorizeMutation,
        error,
        existingPublishedFilesystemIdentity,
        rescueIdentity: rescueIdentity!,
        rescueWorkspace,
        root,
      });
    }
    await authorizeMutation?.();
    signal.throwIfAborted();
    onProgress({ phase: "finalizing", progressPercent: 99 });
    await sync(rescueWorkspace.imagePath);
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
    let publishedByThisAttempt = false;
    let linkedArchiveFilesystemIdentity =
      rescueWorkspace.imageFilesystemIdentity;
    try {
      if (existingArchive === null) {
        await link(rescueWorkspace.imagePath, archivePath);
        publishedByThisAttempt = true;
      }
      const publishedArchive = await lstat(archivePath);
      linkedArchiveFilesystemIdentity = filesystemIdentity(publishedArchive);
      if (
        !matchesRescueImageIdentity(
          publishedArchive,
          rescueWorkspace.imageFilesystemIdentity,
          safeSizeBytes,
        )
      ) {
        throw new Error("Existing DVD archive conflicts with rescue state");
      }
      await sync(root);
    } catch (error) {
      if (publishedByThisAttempt) {
        await quarantinePublishedArchive(
          archivePath,
          linkedArchiveFilesystemIdentity,
        );
      }
      throw error;
    }
    const committedWorkspace = rescueWorkspace;
    return {
      archivePath,
      archiveFilesystemIdentity: linkedArchiveFilesystemIdentity,
      finalizePublication: () =>
        removeDvdRescueWorkspace(root, committedWorkspace),
      integrityEvidence: validation.integrityEvidence,
      normalBoundaryEvidence,
      recovered: false,
      sizeBytes: safeSizeBytes,
    };
  }
  if (existingArchive) {
    if (
      rescueWorkspace !== null &&
      rescueWorkspace.boundaryFailure !== null &&
      isProvenDvdBoundaryCandidate(rescueWorkspace.boundaryFailure)
    ) {
      if (completenessProver === undefined || expectedTitleMap === undefined) {
        throw new Error("DVD corrected-boundary validation is unavailable");
      }
      const correctedSizeBytes =
        rescueWorkspace.boundaryFailure.firstFailingLba *
        DVD_SECTOR_SIZE_BYTES;
      if (
        !matchesRescueImageIdentity(
          existingArchive,
          rescueWorkspace.imageFilesystemIdentity,
          correctedSizeBytes,
        )
      ) {
        throw new Error(
          "Existing corrected DVD archive conflicts with rescue state",
        );
      }
      try {
        await authorizeCopy?.();
        signal.throwIfAborted();
        return await publishCorrectedDvdBoundary({
          archivePath,
          authorizeMutation,
          boundaryFailure: rescueWorkspace.boundaryFailure,
          completenessProver,
          existingPublishedFilesystemIdentity:
            rescueWorkspace.imageFilesystemIdentity,
          expectedTitleMap,
          onProgress,
          rescueWorkspace,
          rescueIdentity: rescueIdentity!,
          root,
          salvageValidator,
          signal,
          sync,
          verifySource,
        });
      } catch (error) {
        await quarantinePublishedArchive(
          archivePath,
          rescueWorkspace.imageFilesystemIdentity,
        );
        throw error;
      }
    }
    if (rescueWorkspace !== null) {
      throw new Error("Existing DVD archive conflicts with rescue state");
    }
    if (!existingArchive.isFile() || existingArchive.isSymbolicLink()) {
      throw new Error("Existing DVD archive path is not a regular file");
    }
    if (existingArchive.size !== safeSizeBytes) {
      throw new Error("Existing DVD archive does not match the Detected Disc");
    }
    const existingArchiveFilesystemIdentity =
      filesystemIdentity(existingArchive);
    if (archiveRequestId === undefined) {
      await verifySource();
      signal.throwIfAborted();
      onProgress({ phase: "finalizing", progressPercent: 99 });
      await sync(archivePath);
      signal.throwIfAborted();
      await sync(root);
      signal.throwIfAborted();
      return {
        archivePath,
        archiveFilesystemIdentity: existingArchiveFilesystemIdentity,
        integrityEvidence: createUnknownArchiveIntegrityEvidence(),
        recovered: true,
        sizeBytes: safeSizeBytes,
      };
    }
    await authorizeMutation?.();
    signal.throwIfAborted();
    await quarantinePublishedArchive(
      archivePath,
      existingArchiveFilesystemIdentity,
      authorizeMutation,
    );
  }

  let partialPath = rescueWorkspace?.imagePath ?? attemptPartialPath;
  if (runner.isActive(safeDevicePath, partialPath)) {
    throw new Error("DVD archive copy is still active");
  }
  if (rescueWorkspace === null) {
    await movePartialAside(partialPath, authorizeMutation);
  }
  let publishedArchiveFilesystemIdentity: string | undefined;
  let retainedForValidation = false;
  let validation: DvdValidationResult | undefined;
  let normalBoundaryEvidence: NormalDvdArchiveBoundaryEvidence | undefined;
  const copyContinuation = dvdCopyContinuationFromWorkspace(rescueWorkspace);
  const copyOperationSizeBytes = copyContinuation?.kind === "corrected"
    ? copyContinuation.recoveryResult.declaredByteCount
    : safeSizeBytes;
  const readFailureStage: ArchiveReadFailureStage =
    copyContinuation === undefined ? "initial_copy" : "rescue_resume";
  let retainedSectorProof: DvdRetainedSectorProof | undefined;
  const rejectCorrectedRetryProof = async (error: unknown): Promise<never> => {
    if (
      error instanceof DvdRetainedSectorProofMismatchError &&
      rescueIdentity !== undefined &&
      rescueWorkspace !== null
    ) {
      await quarantineDvdRescueWorkspace(
        root,
        rescueIdentity,
        rescueWorkspace,
        authorizeMutation,
      );
    }
    throw error;
  };
  try {
    if (copyContinuation?.kind === "corrected") {
      await authorizeMutation?.();
      signal.throwIfAborted();
      try {
        if (
          rescueWorkspace === null ||
          rescueWorkspace.imageProofIdentity === null
        ) {
          throw new DvdRetainedSectorProofMismatchError();
        }
        retainedSectorProof = await readDvdRetainedSectorProof({
          expectedImageProofIdentity: rescueWorkspace.imageProofIdentity,
          recoveryResult: copyContinuation.recoveryResult,
          signal,
          workspace: rescueWorkspace,
        });
        await stageDvdCorrectedRetryRetainedSectorProof(
          root,
          rescueIdentity!,
          rescueWorkspace,
          retainedSectorProof,
          authorizeMutation,
        );
      } catch (error) {
        await rejectCorrectedRetryProof(error);
      }
      await authorizeMutation?.();
      signal.throwIfAborted();
    }
    onProgress({
      phase: "copying", progressPercent: 0,
      copyExtent: { processedBytes: 0, requestedBytes: copyOperationSizeBytes },
    });
    const copyRateEstimator = createByteProgressRateEstimator();
    let completedBytes = 0;
    const copiedRecoveryResult = await runner.copy({
      authorizeProbe: revalidateReadFailure,
      authorizeStart: authorizeCopy,
      ...(copyContinuation === undefined
        ? {}
        : { continuation: copyContinuation }),
      devicePath: safeDevicePath,
      outputPath: partialPath,
      sizeBytes: safeSizeBytes,
      signal,
      onBytesCopied(bytes) {
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
          return;
        }
        completedBytes = Math.min(bytes, copyOperationSizeBytes);
        const { etaSeconds } = copyRateEstimator.update(
          completedBytes,
          copyOperationSizeBytes,
          Date.now(),
        );
        onProgress({
          phase: "copying",
          progressBytes: completedBytes,
          copyExtent: { processedBytes: completedBytes, requestedBytes: copyOperationSizeBytes },
          progressPercent: Math.min(
            99,
            Math.floor((completedBytes * 100) / copyOperationSizeBytes),
          ),
          ...(etaSeconds === null ? {} : { etaSeconds }),
        });
      },
    });
    validation =
      rescueWorkspace?.recoveryResult?.outcome === "damaged"
        ? validateResumedDvdRecoveryResult(
            copiedRecoveryResult,
            rescueWorkspace.recoveryResult,
            copyOperationSizeBytes,
          )
        : validateDvdRecoveryResult(copiedRecoveryResult, copyOperationSizeBytes);
    const recoveryResult = validation.outcome === "requires_validation"
      ? validation.recoveryResult
      : copiedRecoveryResult;
    signal.throwIfAborted();
    const partialMetadata = await lstat(partialPath);
    if (
      !partialMetadata.isFile() ||
      partialMetadata.isSymbolicLink() ||
      partialMetadata.size !== copyOperationSizeBytes
    ) {
      throw new Error("DVD archive copy did not produce the expected complete image");
    }
    if (completedBytes < copyOperationSizeBytes) {
      onProgress({
        phase: "copying", progressPercent: 99, progressBytes: copyOperationSizeBytes,
        copyExtent: { processedBytes: copyOperationSizeBytes, requestedBytes: copyOperationSizeBytes },
      });
    }
    if (copyContinuation?.kind === "corrected") {
      await verifySource();
      signal.throwIfAborted();
      await sync(partialPath);
      signal.throwIfAborted();
      await authorizeMutation?.();
      signal.throwIfAborted();
      const recoveredRetainedSectorProof = await (async () => {
        try {
          if (retainedSectorProof === undefined) {
            throw new DvdRetainedSectorProofMismatchError();
          }
          return await readDvdRetainedSectorProof({
            expectedDigest: retainedSectorProof.digest,
            recoveryResult: copyContinuation.recoveryResult,
            signal,
            workspace: rescueWorkspace!,
          });
        } catch (error) {
          return await rejectCorrectedRetryProof(error);
        }
      })();
      await authorizeMutation?.();
      signal.throwIfAborted();
      const acceptance = await acceptDvdBoundaryRescueWorkspace(
        root,
        rescueIdentity!,
        rescueWorkspace!,
        recoveryResult,
        recoveredRetainedSectorProof.imageProofIdentity,
        authorizeMutation,
      );
      rescueWorkspace = acceptance.workspace;
      if (completenessProver === undefined || expectedTitleMap === undefined) {
        throw new Error("DVD corrected-boundary validation is unavailable");
      }
      return await publishCorrectedDvdBoundary({
        archivePath,
        authorizeMutation,
        boundaryFailure: copyContinuation.readFailure,
        completenessProver,
        expectedTitleMap,
        onProgress,
        rescueIdentity: rescueIdentity!,
        rescueWorkspace,
        root,
        salvageValidator,
        signal,
        sync,
        verifySource,
      });
    }
    onProgress({ phase: "verifying", progressPercent: 99 });
    await validateNormalDvdGeometry({
      expectedByteCount: copyOperationSizeBytes,
      geometryValidator,
      imagePath: partialPath,
      signal,
    });
    await verifySource();
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
    if (validation.outcome === "requires_validation") {
      onProgress({ phase: "verifying", progressPercent: 99 });
      await sync(partialPath);
      signal.throwIfAborted();
      await authorizeMutation?.();
      signal.throwIfAborted();
      if (rescueIdentity !== undefined) {
        rescueWorkspace =
          rescueWorkspace === null
            ? await commitDvdRescueWorkspace(
                root,
                rescueIdentity,
                partialPath,
                validation.recoveryResult,
                authorizeMutation,
              )
            : await updateDvdRescueWorkspace(
                root,
                rescueIdentity,
                rescueWorkspace,
                validation.recoveryResult,
                authorizeMutation,
              );
        partialPath = rescueWorkspace.imagePath;
        retainedForValidation = true;
      }
      const salvageDecision = await evaluateDvdSalvage({
        expectedTitleMap,
        imagePath: partialPath,
        recoveryResult: validation.recoveryResult,
        salvageValidator,
        signal,
      });
      if (salvageDecision.outcome === "publish") {
        validation = {
          outcome: "publish",
          integrityEvidence: salvageDecision.integrityEvidence,
        };
        await verifySource();
        signal.throwIfAborted();
        await authorizeMutation?.();
        signal.throwIfAborted();
      } else {
        if (rescueWorkspace === null) {
          await movePartialAside(partialPath, authorizeMutation);
          await sync(root);
        }
        retainedForValidation = true;
        throw salvageDecision.error;
      }
    }
    normalBoundaryEvidence = await proveNormalDvdBoundary({
      devicePath: safeDevicePath,
      endpointProver,
      revalidateReadFailure,
      signal,
      sizeBytes: safeSizeBytes,
      verifySource,
    });
    onProgress({ phase: "finalizing", progressPercent: 99 });
    await sync(partialPath);
    signal.throwIfAborted();
    await authorizeMutation?.();
    signal.throwIfAborted();
    if (rescueWorkspace !== null) {
      rescueWorkspace = await updateDvdRescueWorkspace(
        root,
        rescueIdentity!,
        rescueWorkspace,
        recoveryResult,
        authorizeMutation,
      );
    }
    await authorizeMutation?.();
    signal.throwIfAborted();
    const sourceFilesystemIdentity =
      rescueWorkspace?.imageFilesystemIdentity ??
      filesystemIdentity(partialMetadata);
    // A hard link publishes the fully-synced inode without the overwrite
    // behavior of POSIX rename. Both paths are in the same bounded directory.
    publishedArchiveFilesystemIdentity = (await publishDvdArchiveLink({
      archivePath,
      expectedFilesystemIdentity: sourceFilesystemIdentity,
      expectedSizeBytes: safeSizeBytes,
      mismatchMessage: "Published DVD archive changed before verification",
      removeSourceAfterLink: rescueWorkspace === null,
      root,
      sourcePath: partialPath,
      sync,
    })).filesystemIdentity;
  } catch (error) {
    // A rejected operation is not proof that the helper exited. Do not return
    // control until OS-level closure releases the copy tombstone.
    await runner.waitForInactive(safeDevicePath, partialPath);
    if (
      (error instanceof DvdGeometryValidationError ||
        error instanceof DvdReadableEndpointError) &&
      !signal.aborted &&
      rescueWorkspace !== null &&
      rescueIdentity !== undefined
    ) {
      await quarantineDvdRescueWorkspace(
        root,
        rescueIdentity,
        rescueWorkspace,
        authorizeMutation,
      );
      rescueWorkspace = null;
    }
    const isReadFailure = error instanceof DvdReadFailureError;
    const isOutOfRangeFailure =
      isReadFailure && error.readFailure.category === "out_of_range";
    let boundaryRecovery = isReadFailure ? error.recoveryResult : null;
    if (boundaryRecovery !== null) {
      if (
        copyContinuation?.kind === "damaged" ||
        copyContinuation?.kind === "corrected"
      ) {
        const resumed = validateResumedDvdRecoveryResult(
          boundaryRecovery,
          copyContinuation.recoveryResult,
          copyOperationSizeBytes,
        );
        if (resumed.outcome === "requires_validation") {
          boundaryRecovery = resumed.recoveryResult;
        }
      } else {
        validateDvdRecoveryResult(
          boundaryRecovery,
          copyOperationSizeBytes,
        );
      }
    }
    let retentionError: unknown = null;
    const recordRetentionError = (caughtRetentionError: unknown): void => {
      retentionError = retentionError === null
        ? caughtRetentionError
        : new AggregateError(
            [retentionError, caughtRetentionError],
            "DVD boundary evidence retention failed",
          );
    };
    if (
      isOutOfRangeFailure &&
      rescueIdentity !== undefined &&
      copyContinuation?.kind !== "corrected"
    ) {
      await revalidateReadFailure?.();
      try {
        await sync(partialPath);
      } catch (caughtRetentionError) {
        recordRetentionError(caughtRetentionError);
      }
      signal.throwIfAborted();
      await revalidateReadFailure?.();
      if (retentionError === null) {
        let retentionFenceFailed = false;
        let retentionFenceError: unknown;
        const finalizeRetention = async (): Promise<void> => {
          try {
            await revalidateReadFailure?.();
          } catch (caughtRetentionFenceError) {
            retentionFenceFailed = true;
            retentionFenceError = caughtRetentionFenceError;
            throw caughtRetentionFenceError;
          }
        };
        try {
          if (rescueWorkspace === null) {
            rescueWorkspace = await commitDvdBoundaryRescueWorkspace(
              root,
              rescueIdentity,
              partialPath,
              error.readFailure,
              authorizeMutation,
              finalizeRetention,
              boundaryRecovery,
            );
          } else if (isProvenDvdBoundaryCandidate(error.readFailure)) {
            await finalizeRetention();
            rescueWorkspace = await prepareDvdBoundaryRescueWorkspace(
              root,
              rescueIdentity,
              rescueWorkspace,
              error.readFailure,
              {
                observedRecoveryResult: error.recoveryResult,
                authorizeMutation: async () => {
                  await finalizeRetention();
                  signal.throwIfAborted();
                  await authorizeMutation?.();
                  signal.throwIfAborted();
                },
              },
            );
          } else {
            rescueWorkspace = await recordDvdBoundaryFailure(
              root,
              rescueIdentity,
              rescueWorkspace,
              error.readFailure,
              authorizeMutation,
              finalizeRetention,
              boundaryRecovery,
            );
          }
          partialPath = rescueWorkspace.imagePath;
        } catch (caughtRetentionError) {
          if (retentionFenceFailed) {
            throw retentionFenceError;
          }
          recordRetentionError(caughtRetentionError);
        }
      }
    } else if (isReadFailure) {
      await revalidateReadFailure?.();
    }
    if (
      isOutOfRangeFailure &&
      retentionError === null &&
      rescueWorkspace !== null &&
      isProvenDvdBoundaryCandidate(error.readFailure)
    ) {
      if (completenessProver === undefined || expectedTitleMap === undefined) {
        throw new Error("DVD corrected-boundary validation is unavailable");
      }
      return await publishCorrectedDvdBoundary({
        archivePath,
        authorizeMutation,
        boundaryFailure: error.readFailure,
        ...(boundaryRecovery === null
          ? {}
          : { candidateRecoveryResult: boundaryRecovery }),
        completenessProver,
        expectedTitleMap,
        onProgress,
        rescueWorkspace,
        rescueIdentity: rescueIdentity!,
        root,
        salvageValidator,
        signal,
        sync,
        verifySource,
      });
    }
    try {
      const hasRequestOwnedRescueState =
        rescueWorkspace !== null ||
        (rescuePaths !== undefined &&
          (await optionalMetadata(rescuePaths.mapPath)) !== null);
      if (
        !hasRequestOwnedRescueState &&
        !retainedForValidation &&
        !runner.isActive(safeDevicePath, partialPath)
      ) {
        await movePartialAside(partialPath);
      }
    } catch (cleanupError) {
      if (!isOutOfRangeFailure) {
        throw cleanupError;
      }
      recordRetentionError(cleanupError);
    }
    throw isReadFailure
      ? new DvdArchiveReadFailureError(
          readFailureStage,
          error.readFailure,
          retentionError,
        )
      : error;
  }
  if (validation === undefined) {
    throw new Error("DVD recovery result was not validated");
  }
  return {
    archivePath,
    archiveFilesystemIdentity: publishedArchiveFilesystemIdentity!,
    ...(rescueWorkspace === null
      ? {}
      : {
          finalizePublication: () =>
            removeDvdRescueWorkspace(root, rescueWorkspace!),
        }),
    integrityEvidence: validation.integrityEvidence,
    normalBoundaryEvidence,
    recovered: false,
    sizeBytes: safeSizeBytes,
  };
}
