import { lstatSync, readFileSync, type BigIntStats } from "node:fs";
import { readFile, realpath, statfs, lstat, unlink, readdir, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DVD_RECOVERY_JOURNAL_RESERVATION_BYTES, DVD_RECOVERY_MAX_CHECKPOINT_REVISION } from "@rip-dvd/data-access";
import { acquireKernelProcessLock, ARCHIVE_IMAGE_OWNERSHIP_DIRECTORY_NAME, inspectLinuxStorage } from "@rip-dvd/worker-runtime";
import { installRecord, readRecord, syncDirectory } from "./dvd-initial-publication.js";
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
  DVD_SCRATCH_MOUNT_REQUIRED: "Mount a dedicated local DVD recovery filesystem at the configured scratch path.",
  DVD_SCRATCH_RETAINED_WORK: "DVD recovery scratch contains a retained job. Finish or retry that job before starting another.",
  DVD_SCRATCH_INTERRUPTED_INITIAL_COPY: "The initial DVD copy stopped before a checkpoint was saved. Cancel the request and move the retained partial files off scratch to release the slot.",
  DVD_SCRATCH_INSUFFICIENT_SPACE: "DVD recovery scratch has insufficient free space for the image, recovery evidence and headroom.",
};

export class DvdScratchFault extends Error {
  constructor(readonly code: keyof typeof reasons, options?: ErrorOptions) {
    super(reasons[code], options);
  }
}

function scratchMountRows(mountInfo: string) {
  return mountInfo.split("\n").filter(Boolean).map(line => {
    const [id, , , root, mountpoint] = line.split(" ");
    return { id, root, path: mountpoint?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) };
  });
}

export function isDedicatedMount(mountInfo: string, path: string) {
  // The mount must expose the root of a filesystem. Binding an ordinary
  // subdirectory of the host root also appears as a container mountpoint.
  return scratchMountRows(mountInfo).some(row => row.root === "/" && row.path === path);
}

function optionalStat(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** Pin the checked local mount for the lifetime of an admission or owned write. */
export async function pinDvdRecoveryScratch(path: string | undefined, check = requireDvdRecoveryScratch) {
  const before = path && optionalStat(path);
  const root = await check(path);
  const identity = lstatSync(root, { bigint: true });
  if (!before || root !== path || !identity.isDirectory() ||
      before.dev !== identity.dev || before.ino !== identity.ino) {
    throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED");
  }
  const mountRows = () => scratchMountRows(readFileSync("/proc/self/mountinfo", "utf8"));
  const productionCheck = check === requireDvdRecoveryScratch;
  const mount = productionCheck ? mountRows().reverse().find(row => row.path === root) : undefined;
  if (productionCheck && mount?.root !== "/") throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED");
  const assertMounted = (archiveId?: string) => {
    try {
      const named = lstatSync(root, { bigint: true });
      if (!named.isDirectory() || named.dev !== identity.dev || named.ino !== identity.ino) throw new Error("Scratch mount changed");
      const evidence = join(root, ".dvd-evidence");
      const directories = [evidence, join(root, ".dvd-scratch"), join(root, ARCHIVE_IMAGE_OWNERSHIP_DIRECTORY_NAME)];
      const files = [join(root, ACTIVE_JOB_FILE)];
      if (archiveId !== undefined) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(archiveId)) throw new Error("Invalid scratch archive");
        directories.push(join(evidence, archiveId));
        files.push(join(root, `${archiveId}.iso`), join(root, `.${archiveId}.initial.iso`));
      }
      if (productionCheck) {
        const rows = mountRows().reverse();
        if (rows.find(row => row.path === root)?.id !== mount?.id || rows.some(({ path }) => path !== undefined &&
          (files.includes(path) || directories.some(directory => path === directory || path.startsWith(`${directory}/`))))) {
          throw new Error("Scratch mount changed or contains a child mount");
        }
      }
      for (const directory of directories) {
        const stat = optionalStat(directory);
        if (stat && (!stat.isDirectory() || stat.dev !== identity.dev)) throw new Error("Unsafe scratch directory");
      }
      for (const file of files) {
        const stat = optionalStat(file);
        if (stat && (!stat.isFile() || stat.dev !== identity.dev)) throw new Error("Unsafe scratch file");
      }
    } catch (cause) {
      throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED", { cause });
    }
  };
  assertMounted();
  return { root, assertMounted };
}

export type PinnedDvdRecoveryScratch = Awaited<ReturnType<typeof pinDvdRecoveryScratch>>;

export function checkDvdRecoveryScratch(scratch: PinnedDvdRecoveryScratch | null, root: string, archiveId: string) {
  if (scratch === null || root !== scratch.root) throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED");
  const assertScratch = () => scratch.assertMounted(archiveId);
  assertScratch();
  return { originalsLibraryPath: scratch.root, assertScratch };
}

export async function requireDvdRecoveryScratch(path: string | undefined) {
  try {
    if (!path || path !== resolve(path) || path === "/" ||
        process.platform !== "linux" || await realpath(path) !== path ||
        !isDedicatedMount(await readFile("/proc/self/mountinfo", "utf8"), path) ||
        inspectLinuxStorage(path).filesystemType !== "ext" || !(await lstat(path)).isDirectory()) {
      throw new Error("Configured scratch does not name a dedicated local mount");
    }
    return path;
  } catch (cause) {
    throw new DvdScratchFault("DVD_SCRATCH_MOUNT_REQUIRED", { cause });
  }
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

export function dvdScratchInitialImageExists(root: string, jobId: string) {
  return pathExists(dvdScratchInitialImagePath(root, jobId));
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
    const isLocalImage = (stat: BigIntStats) => stat.isFile() &&
      `${stat.dev}:${stat.ino}` === input.sourceImage.filesystemIdentity &&
      stat.mtimeNs.toString() === input.sourceImage.mtimeNs && stat.size === BigInt(input.sizeBytes);
    assertOwnedScratch();
    await removeIfPresent(dvdScratchInitialImagePath(root, jobId), isLocalImage);
    assertOwnedScratch();
    await removeIfPresent(join(root, `${archiveId}.iso`), isLocalImage);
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
