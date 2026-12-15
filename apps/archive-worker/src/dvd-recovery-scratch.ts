import { lstatSync, type BigIntStats } from "node:fs";
import { realpath, statfs, lstat, unlink, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { dvdCheckpointImageIdentity, DVD_RECOVERY_JOURNAL_RESERVATION_BYTES, DVD_RECOVERY_MAX_CHECKPOINT_REVISION, readDvdRecoveryNfsExport } from "@rip-dvd/data-access";
import { acquireKernelProcessLock } from "@rip-dvd/worker-runtime";
import { ensureDirectory, installRecord, readRecord, syncDirectory } from "./dvd-initial-publication.js";
import { isDvdRecoveryTemporaryFile } from "./dvd-recovery-temporary-files.js";

const RECORD_CONFLICT = "DVD_PUBLICATION_CHECKPOINT_CONFLICT";
const ACTIVE_JOB_FILE = ".dvd-active-job.json";
const ADMISSION_TEMPORARY_PREFIX = ".dvd-admission-";
const ADMISSION_TEMPORARY = /^\.dvd-admission-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
// Allow for one manifest per recovery read, including the full normalized map.
// Each subsequent recovery batch also checks the live headroom.
export const DVD_RECOVERY_EVIDENCE_RESERVATION_BYTES = 2 * 1024 * 1024 * DVD_RECOVERY_MAX_CHECKPOINT_REVISION;
export const DVD_RECOVERY_SCRATCH_HEADROOM_BYTES = 1024 * 1024 * 1024;

const reasons = {
  DVD_SCRATCH_MOUNT_REQUIRED: "Mount the configured NFS Originals Library for DVD recovery staging.",
  DVD_SCRATCH_RETAINED_WORK: "DVD recovery staging contains a retained job. Finish or retry that job before starting another.",
  DVD_SCRATCH_INSUFFICIENT_SPACE: "DVD recovery staging has insufficient free space for the image, recovery evidence and headroom.",
};

export class DvdScratchFault extends Error {
  constructor(readonly code: keyof typeof reasons, options?: ErrorOptions) {
    super(reasons[code], options);
  }
}

function optionalStat(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export function dvdRecoveryStagingPath(originalsLibraryPath: string) {
  return join(originalsLibraryPath, ".dvd-staging");
}

/** Pin the NFS export and a private directory on it for the lifetime of a write. */
export async function pinDvdRecoveryStaging(originalsLibraryPath: string) {
  try {
    const library = await realpath(originalsLibraryPath);
    if (library !== originalsLibraryPath) throw new Error("Originals Library path changed");
    const root = dvdRecoveryStagingPath(library);
    const exportAtStart = readDvdRecoveryNfsExport(library, "staging");
    if (exportAtStart === null) throw new Error("The Originals Library is not mounted over NFS");
    await ensureDirectory(root);
    const stage = lstatSync(root, { bigint: true });
    if (!stage.isDirectory() || stage.dev !== exportAtStart.device ||
        stage.uid !== BigInt(process.geteuid?.() ?? -1) || (stage.mode & 0o077n) !== 0n ||
        await realpath(root) !== root) throw new Error("DVD staging directory is unsafe");
    const assertMounted = (archiveId = "staging") => {
      try {
        const current = readDvdRecoveryNfsExport(library, archiveId);
        const currentStage = readDvdRecoveryNfsExport(root, archiveId);
        const named = lstatSync(root, { bigint: true });
        if (current?.identity !== exportAtStart.identity ||
            current.mountId !== exportAtStart.mountId || current.device !== exportAtStart.device ||
            currentStage?.mountId !== exportAtStart.mountId ||
            !named.isDirectory() || named.dev !== stage.dev || named.ino !== stage.ino) {
          throw new Error("DVD staging mount changed");
        }
        const evidence = join(root, ".dvd-evidence");
        for (const directory of [evidence, join(evidence, archiveId)]) {
          const stat = optionalStat(directory);
          if (stat !== null && (!stat.isDirectory() || stat.dev !== stage.dev)) {
            throw new Error("DVD staging evidence directory is unsafe");
          }
        }
      } catch (cause) {
        throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED", { cause });
      }
    };
    assertMounted();
    return { root, assertMounted };
  } catch (cause) {
    throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED", { cause });
  }
}

export type PinnedDvdRecoveryScratch = Awaited<ReturnType<typeof pinDvdRecoveryStaging>>;

export function checkDvdRecoveryScratch(scratch: PinnedDvdRecoveryScratch | null, root: string, archiveId: string) {
  if (scratch === null || root !== scratch.root) throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED");
  const assertScratch = () => scratch.assertMounted(archiveId);
  assertScratch();
  return { originalsLibraryPath: scratch.root, assertScratch };
}

export interface DvdScratchJob {
  jobId: string;
  sizeBytes: number;
  devicePath: string;
}

export function dvdScratchInitialImagePath(root: string, jobId: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,123}$/.test(jobId)) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
  return join(root, `.dvd-${jobId}.initial.iso`);
}

export async function readDvdScratchJob(root: string): Promise<DvdScratchJob | null> {
  const value = await readRecord(join(root, ACTIVE_JOB_FILE), RECORD_CONFLICT) as DvdScratchJob | undefined;
  if (value === undefined) return null;
  if (typeof value?.jobId !== "string" || !Number.isSafeInteger(value.sizeBytes) ||
      value.sizeBytes <= 0 || typeof value.devicePath !== "string") {
    throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
  }
  dvdScratchInitialImagePath(root, value.jobId);
  return value;
}

async function availableSpace(root: string) {
  const fs = await statfs(root, { bigint: true });
  return fs.bavail * fs.bsize;
}

export async function requireDvdScratchFreeSpace(
  root: string,
  payloadBytes: number,
  availableBytes = availableSpace,
) {
  const required = BigInt(payloadBytes) + BigInt(DVD_RECOVERY_SCRATCH_HEADROOM_BYTES) +
    BigInt(DVD_RECOVERY_JOURNAL_RESERVATION_BYTES);
  if (await availableBytes(root) < required) throw new DvdScratchFault("DVD_SCRATCH_INSUFFICIENT_SPACE");
}

export async function reserveDvdRecoveryScratch<Job extends { id: string }>(
  input: {
    root: string;
    jobId: string;
    sizeBytes: number;
    devicePath: string;
    hasRetainedHandoff(): boolean;
    availableBytes?: (root: string) => Promise<bigint>;
    assertScratch?(): void;
  },
  startJob: () => Job | null,
) {
  const { root } = input;
  input.assertScratch?.();
  const lock = acquireKernelProcessLock(join(root, ".dvd-scratch", "admission.lock"));
  try {
    input.assertScratch?.();
    await pruneAdmissionTemporaryFiles(root, input.assertScratch);
    const active = await readDvdScratchJob(root);
    const ownedEntries = await readdir(root);
    if (active !== null || input.hasRetainedHandoff() || ownedEntries.some(name => /\.iso$/.test(name))) {
      throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    }
    await requireDvdScratchFreeSpace(root,
      input.sizeBytes + DVD_RECOVERY_EVIDENCE_RESERVATION_BYTES, input.availableBytes);
    input.assertScratch?.();
    lock.assertHeld();
    const outputPath = dvdScratchInitialImagePath(root, input.jobId);
    const markerPath = join(root, ACTIVE_JOB_FILE);
    // Persist the intended identity before the transaction can admit a writer.
    await installRecord(markerPath, {
      jobId: input.jobId, sizeBytes: input.sizeBytes, devicePath: input.devicePath,
    }, RECORD_CONFLICT, ADMISSION_TEMPORARY_PREFIX);
    input.assertScratch?.();
    lock.assertHeld();
    const claim = startJob();
    if (claim === null) {
      await unlink(markerPath);
      await syncDirectory(root);
      return null;
    }
    if (claim.id !== input.jobId) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    return { claim, outputPath, root };
  } finally {
    lock.release();
  }
}

async function pathExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export function dvdScratchInitialIntentExists(root: string, jobId: string) {
  dvdScratchInitialImagePath(root, jobId);
  return pathExists(join(root, ".dvd-evidence", `dvd-${jobId}`, "publication-intent.json"));
}

export async function releaseEmptyDvdScratchReservation(
  root: string, jobId: string, canRelease: () => boolean, assertScratch?: () => void,
) {
  assertScratch?.();
  const lock = acquireKernelProcessLock(join(root, ".dvd-scratch", "admission.lock"));
  try {
    assertScratch?.();
    const active = await readDvdScratchJob(root);
    if (active?.jobId !== jobId || !canRelease()) return false;
    if (await pathExists(dvdScratchInitialImagePath(root, jobId)) ||
        await pathExists(dvdScratchInitialImagePath(root, jobId) + ".checkpoint") ||
        await pathExists(dvdScratchInitialImagePath(root, jobId) + ".checkpoint.next") ||
        await pathExists(join(root, `dvd-${jobId}.iso`)) ||
        await pathExists(join(root, ".dvd-evidence", `dvd-${jobId}`))) {
      throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    }
    lock.assertHeld();
    assertScratch?.();
    await pruneAdmissionTemporaryFiles(root, assertScratch);
    assertScratch?.();
    await unlink(join(root, ACTIVE_JOB_FILE));
    await syncDirectory(root);
    return true;
  } finally {
    lock.release();
  }
}

async function pruneAdmissionTemporaryFiles(root: string, assertScratch?: () => void) {
  const files = (await readdir(root)).filter(name => ADMISSION_TEMPORARY.test(name));
  for (const file of files) {
    assertScratch?.();
    await removeIfPresent(join(root, file), stat => stat.isFile());
  }
  if (files.length !== 0) await syncDirectory(root);
}

async function removeIfPresent(path: string, verify: (metadata: BigIntStats) => boolean) {
  try {
    const meta = await lstat(path, { bigint: true });
    if (!verify(meta)) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    await unlink(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export async function cleanupDvdRecoveryScratch(input: {
  root: string;
  archiveId: string;
  jobId: string;
  sourceImage: { filesystemIdentity: string; mtimeNs: string };
  sizeBytes: number;
  assertOwned(): void;
  assertScratch?(): void;
}) {
  const { root, archiveId, jobId } = input;
  if (archiveId !== `dvd-${jobId}`) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
  input.assertScratch?.();
  const lock = acquireKernelProcessLock(join(root, ".dvd-scratch", "admission.lock"));
  try {
    const assertOwnedScratch = () => { input.assertOwned(); input.assertScratch?.(); };
    assertOwnedScratch();
    const active = await readDvdScratchJob(root);
    if (active !== null && active.jobId !== jobId) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    const evidenceRoot = join(root, ".dvd-evidence");
    const evidence = join(evidenceRoot, archiveId);
    let entries: string[] = [];
    try {
      if (await realpath(evidence) !== evidence) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
      entries = await readdir(evidence);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const ownedRecord = /^(publication-intent\.json|initial-manifest\.json|checkpoint\.json|recovery-manifest-[0-9]+\.json|\.publication-[0-9a-f-]+\.tmp)$/;
    if (entries.some(name => !ownedRecord.test(name) && !isDvdRecoveryTemporaryFile(name))) throw new DvdScratchFault("DVD_SCRATCH_RETAINED_WORK");
    const isOwnedImage = (path: string) => (stat: BigIntStats) => stat.isFile() &&
      dvdCheckpointImageIdentity(path, stat) === input.sourceImage.filesystemIdentity &&
      stat.mtimeNs.toString() === input.sourceImage.mtimeNs && stat.size === BigInt(input.sizeBytes);
    assertOwnedScratch();
    const initialPath = dvdScratchInitialImagePath(root, jobId);
    await removeIfPresent(initialPath, isOwnedImage(initialPath));
    for (const suffix of [".checkpoint", ".checkpoint.next"]) {
      assertOwnedScratch();
      await removeIfPresent(initialPath + suffix, stat => stat.isFile() && stat.nlink === 1n);
    }
    assertOwnedScratch();
    const stagedPath = join(root, `${archiveId}.iso`);
    await removeIfPresent(stagedPath, isOwnedImage(stagedPath));
    await syncDirectory(root);
    for (const name of entries) {
      assertOwnedScratch();
      await removeIfPresent(join(evidence, name), stat => stat.isFile());
    }
    try {
      assertOwnedScratch();
      await rmdir(evidence);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    assertOwnedScratch();
    if (await pathExists(evidenceRoot)) await syncDirectory(evidenceRoot);
    lock.assertHeld();
    await pruneAdmissionTemporaryFiles(root, assertOwnedScratch);
    assertOwnedScratch();
    await removeIfPresent(join(root, ACTIVE_JOB_FILE), stat => stat.isFile());
    await syncDirectory(root);
  } finally {
    lock.release();
  }
}
