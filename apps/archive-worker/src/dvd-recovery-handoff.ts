import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { link, lstat, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  canonicalPublicationJson,
  DVD_RECOVERY_HANDOFF_BINDING_FILE,
  dvdRecoveryHandoffBindingDigest,
  readCommittedDvdCheckpoint,
  readDvdCheckpointForReconciliation,
  readDvdRecoveryNfsExport,
  readDvdRecoveryManifestForReconciliation,
  type ArchiveJob,
  type CommittedDvdCheckpointEvidence,
  type DvdArchiveEvidenceHeader,
  type DvdRecoveryHandoffBinding,
  type OriginalDiscArchive,
} from "@rip-dvd/data-access";

import { inspectLinuxStorage } from "@rip-dvd/worker-runtime";

import { ensureDirectory, installRecord, readRecord, syncDirectory } from "./dvd-initial-publication.js";

const RECORD_CONFLICT = "DVD_PUBLICATION_CHECKPOINT_CONFLICT";
const HANDOFF_RECORD_TEMPORARY_PREFIX = ".dvd-handoff-record-";
const HANDOFF_RECORD_TEMPORARY_FILE = /^\.dvd-handoff-record-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CHUNK_BYTES = 1024 * 1024;

export class DvdRecoveryHandoffFault extends Error {
  constructor(readonly code: "DVD_HANDOFF_CONFLICT" | "DVD_HANDOFF_VERIFICATION_FAILED" | "DVD_HANDOFF_NFS_REQUIRED") {
    super(code);
  }
}

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

function imageVersion(stat: BigIntStats) {
  return { filesystemIdentity: `${stat.dev}:${stat.ino}`, mtimeNs: stat.mtimeNs.toString() };
}

function sameVersion(left: unknown, right: unknown) {
  return canonicalPublicationJson(left) === canonicalPublicationJson(right);
}

async function transferBytes(input: {
  path: string;
  sizeBytes: number;
  expected?: DvdRecoveryHandoffBinding["sourceImage"];
  output?: FileHandle;
  assertOwned(): void;
}) {
  const { path, sizeBytes, expected, output, assertOwned } = input;
  const image = await open(path, READ_ONLY);
  try {
    const before = await image.stat({ bigint: true });
    const version = imageVersion(before);
    if (!before.isFile() || before.size !== BigInt(sizeBytes) ||
        (expected !== undefined && !sameVersion(version, expected))) {
      throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
    }
    const sha = createHash("sha256");
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let offset = 0;
    while (offset < sizeBytes) {
      assertOwned();
      const { bytesRead } = await image.read(buffer, 0, Math.min(buffer.length, sizeBytes - offset), offset);
      if (bytesRead === 0) throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
      const bytes = buffer.subarray(0, bytesRead);
      sha.update(bytes);
      await output?.writeFile(bytes);
      offset += bytesRead;
    }
    const after = await image.stat({ bigint: true });
    const named = await lstat(path, { bigint: true });
    if (named.isSymbolicLink() || !sameVersion(version, imageVersion(named)) ||
        after.size !== before.size || named.size !== before.size ||
        after.ctimeNs !== before.ctimeNs || named.ctimeNs !== before.ctimeNs) {
      throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
    }
    return { version, fileId: before.ino.toString(), ctimeNs: after.ctimeNs, sha256: sha.digest("hex") };
  } finally {
    await image.close();
  }
}

function assertVerifiedFile(path: string, verified: Awaited<ReturnType<typeof transferBytes>>, sizeBytes: number) {
  const named = lstatSync(path, { bigint: true });
  if (!named.isFile() || named.size !== BigInt(sizeBytes) ||
      !sameVersion(imageVersion(named), verified.version) || named.ctimeNs !== verified.ctimeNs) {
    throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
  }
}

type CheckpointInput = {
  archive: OriginalDiscArchive;
  header: DvdArchiveEvidenceHeader;
  jobs: readonly ArchiveJob[];
  assertImageOwnership(): void;
};

async function readEvidence(input: CheckpointInput & { originalsLibraryPath: string; handoffBindingDigest?: string }) {
  const current = await readCommittedDvdCheckpoint(input);
  const records = await readDvdCheckpointForReconciliation(input);
  if (current === null || records === null || records.journalPresent) {
    throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
  }
  return { current, ...records };
}

async function validateHistory(
  evidence: Awaited<ReturnType<typeof readEvidence>>,
  assertImageOwnership: () => void,
  copyManifest?: (name: string, manifest: CommittedDvdCheckpointEvidence) => Promise<void>,
) {
  const initial = evidence.initialEvidence;
  let previous: CommittedDvdCheckpointEvidence = initial;
  await copyManifest?.("initial-manifest.json", initial);
  for (let revision = 2; revision <= evidence.current.revision; revision++) {
    assertImageOwnership();
    const manifest = await readDvdRecoveryManifestForReconciliation({
      directory: evidence.directory, initialEvidence: initial, previousEvidence: previous, revision, assertImageOwnership,
    });
    if (manifest === null) throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
    await copyManifest?.(`recovery-manifest-${revision}.json`, manifest);
    previous = manifest;
  }
  if (!sameVersion(previous, evidence.current)) throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
}

type HandoffStep = "intent" | "copy" | "verify" | "link" | "checkpoint" | "database" | "cleanup";
export type DvdRecoveryHandoffFaultPoint = `${"before" | "after"}:${HandoffStep}`;

/** Caller holds the working archive's exclusive writer interval until cleanup.
 * The database commit must compare the reviewed checkpoint and durable finish
 * authority in the transaction that records the destination. */
export async function publishDvdRecoveryHandoff(input: CheckpointInput & {
  scratchPath: string;
  originalsLibraryPath: string;
  committedBindingDigest: string | null;
  inspectDestination?: typeof inspectLinuxStorage;
  assertScratch?(): void;
  commit(archivePath: string, bindingDigest: string): void;
  cleanupSource(binding: DvdRecoveryHandoffBinding): Promise<void>;
  fault?(point: DvdRecoveryHandoffFaultPoint): void | Promise<void>;
}) {
  const { archive, header, jobs, assertImageOwnership } = input;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(archive.id)) {
    throw new DvdRecoveryHandoffFault("DVD_HANDOFF_CONFLICT");
  }
  const root = await realpath(input.originalsLibraryPath);
  const scratch = await realpath(input.scratchPath);
  if (root === scratch || root.startsWith(`${scratch}/`) || scratch.startsWith(`${root}/`)) {
    throw new DvdRecoveryHandoffFault("DVD_HANDOFF_CONFLICT");
  }
  const archivePath = join(root, `${archive.id}.iso`);
  const source = { ...archive, archivePath: join(scratch, `${archive.id}.iso`) };
  const destination = { ...archive, archivePath };
  const conflict = () => new DvdRecoveryHandoffFault("DVD_HANDOFF_CONFLICT");
  if (resolve(archive.archivePath) !== (input.committedBindingDigest === null ? source.archivePath : archivePath)) {
    throw conflict();
  }
  const directory = join(root, ".dvd-evidence", archive.id);
  const rootStat = await lstat(root, { bigint: true });
  const inspectDestination = input.inspectDestination ?? inspectLinuxStorage;
  const mountedExport = readDvdRecoveryNfsExport(root, archive.id);
  if (mountedExport === null || mountedExport.device !== rootStat.dev) {
    throw new DvdRecoveryHandoffFault("DVD_HANDOFF_NFS_REQUIRED");
  }
  const expectedFileVersion = (binding: DvdRecoveryHandoffBinding) => {
    if (binding.destinationImage.exportIdentity !== mountedExport.identity) throw conflict();
    return {
      filesystemIdentity: `${rootStat.dev}:${binding.destinationImage.fileId}`,
      mtimeNs: binding.destinationImage.mtimeNs,
    };
  };
  const assertDestinationRoot = async () => {
    if (await realpath(input.originalsLibraryPath) !== root ||
        inspectDestination(root).filesystemType !== "nfs") {
      throw new DvdRecoveryHandoffFault("DVD_HANDOFF_NFS_REQUIRED");
    }
    const currentExport = readDvdRecoveryNfsExport(root, archive.id);
    if (currentExport?.identity !== mountedExport.identity || currentExport.mountId !== mountedExport.mountId ||
        currentExport.device !== rootStat.dev) throw conflict();
    const named = await lstat(root, { bigint: true });
    if (!named.isDirectory() || named.dev !== rootStat.dev || named.ino !== rootStat.ino) throw conflict();
  };
  const onDestination = async (path: string, kind: "directory" | "file") => {
    const stat = await lstat(path, { bigint: true });
    if (stat.dev !== rootStat.dev || !(kind === "directory" ? stat.isDirectory() : stat.isFile())) {
      throw conflict();
    }
    return stat;
  };
  const pendingPath = join(directory, ".handoff-image");
  const intentPath = join(directory, "handoff-intent.json");
  const bindingPath = join(directory, DVD_RECOVERY_HANDOFF_BINDING_FILE);
  const pointerPath = join(directory, "checkpoint.json");
  const verifyDestination = async (bindingDigest: string) => {
    const evidence = await readEvidence({
      originalsLibraryPath: root, archive: destination, jobs, header, assertImageOwnership,
      handoffBindingDigest: bindingDigest,
    });
    await validateHistory(evidence, assertImageOwnership, async name => {
      await onDestination(join(directory, name), "file");
    });
  };
  await assertDestinationRoot();
  const evidenceRoot = dirname(directory);
  await ensureDirectory(evidenceRoot);
  const evidenceRootStat = await onDestination(evidenceRoot, "directory");
  await ensureDirectory(directory);
  const directoryStat = await onDestination(directory, "directory");
  const assertDestination = async () => {
    await assertDestinationRoot();
    const namedRoot = await onDestination(evidenceRoot, "directory");
    const named = await onDestination(directory, "directory");
    if (namedRoot.ino !== evidenceRootStat.ino || named.ino !== directoryStat.ino ||
        await realpath(directory) !== directory) throw conflict();
    for (const file of [pendingPath, intentPath, bindingPath, pointerPath, archivePath]) {
      if (await exists(file)) await onDestination(file, "file");
    }
  };
  const discardInterruptedRecords = async () => {
    const records = (await readdir(directory)).filter(name => HANDOFF_RECORD_TEMPORARY_FILE.test(name));
    for (const name of records) {
      await assertDestination();
      const temporary = join(directory, name);
      await onDestination(temporary, "file");
      assertImageOwnership();
      await unlink(temporary);
    }
    if (records.length !== 0) await syncDirectory(directory);
  };
  const installHandoffRecord = (path: string, record: unknown) =>
    installRecord(path, record, RECORD_CONFLICT, HANDOFF_RECORD_TEMPORARY_PREFIX);
  const step = async <Result>(name: HandoffStep, work: () => Promise<Result>) => {
    assertImageOwnership();
    await input.fault?.(`before:${name}`);
    assertImageOwnership();
    await assertDestination();
    input.assertScratch?.();
    const result = await work();
    await input.fault?.(`after:${name}`);
    assertImageOwnership();
    await assertDestination();
    return result;
  };

  const verifyCopy = async (path: string, expected: DvdRecoveryHandoffBinding) => {
    await onDestination(path, "file");
    const candidate = await transferBytes({
      path, sizeBytes: expected.sizeBytes, expected: expectedFileVersion(expected), assertOwned: assertImageOwnership,
    });
    if (candidate.sha256 !== expected.sha256) throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
    return candidate;
  };
  await assertDestination();
  let binding = await readRecord(bindingPath, RECORD_CONFLICT) as DvdRecoveryHandoffBinding | undefined;
  if (input.committedBindingDigest !== null && binding === undefined) throw conflict();

  if (input.committedBindingDigest === null) {
    input.assertScratch?.();
    const working = await readEvidence({
      originalsLibraryPath: scratch, archive: source, jobs, header, assertImageOwnership,
    });
    const intent = { version: "dvd-recovery-handoff-v1", checkpoint: working.checkpoint, sourceImage: working.current.image };
    const existingIntent = await readRecord(intentPath, RECORD_CONFLICT);
    if (existingIntent === undefined && (binding !== undefined || await exists(archivePath) ||
      await exists(pointerPath) || await exists(pendingPath) || await exists(join(directory, "initial-manifest.json")))) {
      throw conflict();
    }
    await step("intent", async () => {
      await discardInterruptedRecords();
      await installHandoffRecord(intentPath, intent);
    });
    if (binding !== undefined) {
      if (!sameVersion(working.checkpoint, binding.checkpoint) ||
          !sameVersion(working.current.image, binding.sourceImage) ||
          binding.sizeBytes !== working.current.boundaryPublishedSizeBytes) throw conflict();
      if (!await exists(archivePath) && !await exists(pointerPath)) {
        try {
          await verifyCopy(pendingPath, binding);
        } catch (error) {
          if (!(error instanceof DvdRecoveryHandoffFault && error.code === "DVD_HANDOFF_VERIFICATION_FAILED") &&
              !hasCode(error, "ENOENT")) throw error;
          // No final link or pointer can reference this candidate. The durable
          // intent continues to own the transfer if rebuilding is interrupted.
          await assertDestination();
          assertImageOwnership();
          if (await exists(archivePath) || await exists(pointerPath)) throw conflict();
          await unlink(bindingPath);
          await syncDirectory(directory);
          binding = undefined;
        }
      }
    }
    if (binding === undefined) {
      if (await exists(archivePath) || await exists(pointerPath)) throw conflict();
      const sizeBytes = working.current.boundaryPublishedSizeBytes;
      const sourceHash = await step("copy", async () => {
        // An interrupted copy leaves one candidate owned by the durable intent.
        // Retry it in place while the candidate has no publication link.
        const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        let output;
        try {
          output = await open(pendingPath, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw error;
          output = await open(pendingPath, flags);
        }
        try {
          const candidate = await output.stat({ bigint: true });
          const named = await lstat(pendingPath, { bigint: true });
          if (!candidate.isFile() || !named.isFile() || candidate.nlink !== 1n ||
              candidate.dev !== rootStat.dev || candidate.dev !== named.dev || candidate.ino !== named.ino) throw conflict();
          await output.truncate(0);
          const { sha256 } = await transferBytes({ path: source.archivePath,
            expected: working.current.image, sizeBytes, output, assertOwned: assertImageOwnership });
          await output.sync();
          await syncDirectory(directory);
          return sha256;
        } finally {
          await output.close();
        }
      });
      const verified = await step("verify", async () => {
        const candidate = await transferBytes({ path: pendingPath, sizeBytes, assertOwned: assertImageOwnership });
        if (candidate.sha256 !== sourceHash) throw new DvdRecoveryHandoffFault("DVD_HANDOFF_VERIFICATION_FAILED");
        const verified: DvdRecoveryHandoffBinding = {
          ...intent, version: "dvd-recovery-handoff-v1",
          destinationImage: {
            exportIdentity: mountedExport.identity,
            fileId: candidate.fileId,
            mtimeNs: candidate.version.mtimeNs,
          },
          sizeBytes, sha256: candidate.sha256,
        };
        await installHandoffRecord(bindingPath, verified);
        return verified;
      });
      binding = verified;
    }
    await validateHistory(working, assertImageOwnership, async (name, manifest) => {
      await assertDestination();
      await installHandoffRecord(join(directory, name), manifest);
    });

  }

  if (binding === undefined) throw conflict();
  const verifiedBinding = binding;
  const bindingDigest = dvdRecoveryHandoffBindingDigest(verifiedBinding);
  if (input.committedBindingDigest !== null && bindingDigest !== input.committedBindingDigest) throw conflict();
  const installed = await exists(archivePath);
  if (installed && !sameVersion(imageVersion(await onDestination(archivePath, "file")), expectedFileVersion(verifiedBinding))) throw conflict();
  if (!installed && (input.committedBindingDigest !== null || await exists(pointerPath))) throw conflict();

  if (input.committedBindingDigest === null) {
    await step("link", async () => {
      if (!installed) {
        const candidate = await verifyCopy(pendingPath, verifiedBinding);
        assertImageOwnership();
        assertVerifiedFile(pendingPath, candidate, verifiedBinding.sizeBytes);
        try {
          await link(pendingPath, archivePath);
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw error;
        }
      }
      const stat = await lstat(archivePath, { bigint: true });
      if (!stat.isFile() || !sameVersion(imageVersion(stat), expectedFileVersion(verifiedBinding)) ||
          stat.size !== BigInt(verifiedBinding.sizeBytes)) throw conflict();
      await syncDirectory(root);
    });
    await step("checkpoint", () => installHandoffRecord(pointerPath, verifiedBinding.checkpoint));
  }

  const verifiedImage = await step("database", async () => {
    await verifyDestination(bindingDigest);
    const verifiedImage = await verifyCopy(archivePath, verifiedBinding);
    await assertDestination();
    assertImageOwnership();
    assertVerifiedFile(archivePath, verifiedImage, verifiedBinding.sizeBytes);
    input.commit(archivePath, bindingDigest);
    return verifiedImage;
  });
  await step("cleanup", async () => {
    assertVerifiedFile(archivePath, verifiedImage, verifiedBinding.sizeBytes);
    let stagingLinkRemoved = false;
    if (await exists(pendingPath)) {
      const stat = await lstat(pendingPath, { bigint: true });
      if (!stat.isFile() || !sameVersion(imageVersion(stat), expectedFileVersion(verifiedBinding))) throw conflict();
      await unlink(pendingPath);
      stagingLinkRemoved = true;
    }
    await discardInterruptedRecords();
    await syncDirectory(directory);
    await verifyDestination(bindingDigest);
    // Unlinking the staging hard link updates the ISO's ctime. Verify the
    // new file version after that change before reclaiming the local copy.
    const cleanupImage = stagingLinkRemoved ? await verifyCopy(archivePath, verifiedBinding) : verifiedImage;
    await assertDestination();
    assertImageOwnership();
    assertVerifiedFile(archivePath, cleanupImage, verifiedBinding.sizeBytes);
    await input.cleanupSource(verifiedBinding);
  });
}
