import { createHash } from "node:crypto";
import type { ArchiveJob, DataAccess, OriginalDiscArchiveId, RunningArchiveJob } from "@rip-dvd/data-access";
import { ARCHIVE_JOB_LEASE_DURATION_MS, DomainInvariantError, DvdInitialSaveFault, readDvdRecoveryNfsExport } from "@rip-dvd/data-access";
import {
  ArchiveImageOwnershipError,
  defaultArchiveImageOwnership,
  type ArchiveImageOwnership,
} from "@rip-dvd/worker-runtime";
import { dvdScratchInitialImagePath } from "./dvd-recovery-scratch.js";
import { runDvdInitialArchiveBoundaryForArchiveJob, type ProvenDvdInitialArchiveBoundary } from "./dvd-initial-boundary.js";
import {
  runDvdStructuralCheck,
  type DvdStructuralChecker,
} from "./dvd-structural-check.js";
import {
  publishDvdInitialArchive, reconcileDvdInitialArchivePublication,
  readDvdInitialArchivePublicationImagePaths,
  resolveDvdInitialArchivePublicationImagePaths,
  type DvdInitialArchivePublicationImagePaths,
  type DvdInitialPublicationStep,
} from "./dvd-initial-publication.js";

type SaveOptions = {
  recoveryScratchPath?: string;
  access: DataAccess;
  claim: RunningArchiveJob;
  originalsLibraryPath: string;
  exclusion: import("./dvd-rescue-workspace-lock.js").DvdRescueWorkspaceLock;
  archiveImageOwnership?: ArchiveImageOwnership;
  archiveOwnershipDescriptor?: number;
  assertArchiveOwnership?(): void;
  workerId?: string;
  /** Required to replace an expired claim; native exclusion and inode-owner
   * inspection must both prove no old writer remains. */
  writer?: {
    runner: Pick<import("./dvd-archiver.js").DvdCopyRunner, "withDeviceInactive" | "isActive">;
    devicePath: string;
    outputPath: string;
  };
  signal?: AbortSignal;
  /** Caller holds archive exclusion and has closed all copy helpers. */
  authorizeMutation?(): void | Promise<void>;
  fault?(point: `before:${DvdInitialPublicationStep | "database" | "cleanup"}` | `after:${DvdInitialPublicationStep | "database" | "cleanup"}`): void | Promise<void>;
};

function publicationOptions(options: SaveOptions) {
  const { access, claim } = options;
  const current = access.archiveJobs.find(claim.id);
  if (current?.evidenceFormat !== "dvd-recovery-evidence-v1" ||
    current.archiveRequestId !== claim.archiveRequestId || current.detectedDiscId !== claim.detectedDiscId)
    throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_CONSISTENCY_FAULT");
  const disc = access.catalog.listDetectedDiscs(undefined, { ids: [current.detectedDiscId] })[0];
  if (!disc) throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_CONSISTENCY_FAULT");
  // Stable across process restarts, including before the database owns this ID.
  const originalDiscArchiveId = `dvd-${claim.id}` as OriginalDiscArchiveId;
  let databaseProjection;
  try {
    databaseProjection = access.catalog.findDvdArchiveEvidenceHeader(originalDiscArchiveId);
  } catch (error) {
    if (error instanceof DomainInvariantError)
      throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_CONSISTENCY_FAULT", { cause: error });
    throw error;
  }
  return {
    ...options, originalDiscArchiveId, sourceArchiveJobId: claim.id,
    imageFingerprint: disc.fingerprint, databaseProjection,
    authorizeMutation: async () => {
      options.signal?.throwIfAborted();
      options.assertArchiveOwnership?.();
      const job = access.archiveJobs.find(claim.id);
      const request = access.archiveRequests.find(claim.archiveRequestId);
      if (job?.status !== "completed") {
        if (job?.status !== "running" || job.claimToken !== claim.claimToken || request?.status !== "running" ||
          job.updatedAt.getTime() <= Date.now() - ARCHIVE_JOB_LEASE_DURATION_MS)
          throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST");
        await options.authorizeMutation?.();
      }
    },
  };
}

async function commitSave(options: SaveOptions, publication: Awaited<ReturnType<typeof publishDvdInitialArchive>>): Promise<ArchiveJob> {
  options.signal?.throwIfAborted();
  await options.fault?.("before:database");
  await publicationOptions(options).authorizeMutation();
  options.signal?.throwIfAborted();
  await publication.verifyPublication();
  options.signal?.throwIfAborted();
  options.assertArchiveOwnership?.();
  const completed = options.access.archiveJobs.publishDvdInitial(options.claim, {
    archivePath: publication.archivePath, recoveryScratchPath: options.recoveryScratchPath, boundaryEvidence: publication.manifest.boundaryEvidence,
    manifest: publication.manifest,
  });
  await options.fault?.("after:database");
  if (options.recoveryScratchPath === undefined) {
    await options.fault?.("before:cleanup");
    await publication.finalizePublication();
    await options.fault?.("after:cleanup");
  }
  return completed;
}


async function withOwnedClaim<T>(
  options: SaveOptions,
  imagePath: string | null,
  task: (owned: SaveOptions) => Promise<T>,
  additionalImagePaths: readonly string[] = [],
  initializeOwnership = false,
): Promise<T> {
  const identity = publicationOptions(options);
  if (options.recoveryScratchPath !== undefined &&
      imagePath !== dvdScratchInitialImagePath(options.recoveryScratchPath, options.claim.id)) {
    throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_CONSISTENCY_FAULT");
  }
  const signal = options.signal ?? new AbortController().signal;
  try {
    const ownership = options.archiveImageOwnership ??
      defaultArchiveImageOwnership;
    const withWriter = initializeOwnership
      ? ownership.withInitialPublicationWriter
      : ownership.withWriter;
    return await withWriter({
        archiveId: identity.originalDiscArchiveId,
        additionalImagePaths,
        imagePath,
        originalsLibraryPath: options.originalsLibraryPath,
        signal,
        task: async (archiveOwnership) => options.exclusion.withLock({
          fingerprint: identity.imageFingerprint,
          originalsLibraryPath: options.originalsLibraryPath,
          signal: archiveOwnership.signal,
          task: async () => {
      const run = async (claim: RunningArchiveJob) => {
        const controller = new AbortController();
        const owned = {
          ...options,
          claim,
          archiveOwnershipDescriptor: archiveOwnership.descriptor,
          assertArchiveOwnership: archiveOwnership.assertOwned,
          signal: AbortSignal.any([
            archiveOwnership.signal,
            controller.signal,
          ]),
        };
        const heartbeat = setInterval(() => {
          try {
            if (options.access.archiveJobs.find(claim.id)?.status === "completed") return;
            options.access.archiveJobs.renewDvdInitialClaim(claim);
          } catch (error) { controller.abort(error); }
        }, Math.floor(ARCHIVE_JOB_LEASE_DURATION_MS / 3));
        heartbeat.unref();
        const cancellationPoll = setInterval(() => {
          try {
            if (options.access.archiveJobs.find(claim.id)?.status === "completed") return;
            if (options.access.archiveJobs.isCancellationRequested(claim)) {
              controller.abort(new Error("Archive Request cancellation requested"));
            }
          } catch (error) { controller.abort(error); }
        }, 1_000);
        cancellationPoll.unref();
        try { return await task(owned); } finally {
          clearInterval(heartbeat);
          clearInterval(cancellationPoll);
        }
      };
      const current = options.access.archiveJobs.find(options.claim.id);
      if (current?.status === "completed") return run(options.claim);
      archiveOwnership.signal.throwIfAborted();
      if (current?.status !== "running" || current.claimToken !== options.claim.claimToken)
        throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST");
      if (current.updatedAt.getTime() > Date.now() - ARCHIVE_JOB_LEASE_DURATION_MS)
        return run(options.access.archiveJobs.renewDvdInitialClaim(options.claim));
      const writer = options.writer;
      if (!writer) throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST");
      let result: { value: T } | undefined;
      let reclaimed: RunningArchiveJob | undefined;
      let taskFailed = false;
      try {
        await writer.runner.withDeviceInactive(writer.devicePath, async () => {
          try {
            archiveOwnership.signal.throwIfAborted();
            let active: boolean;
            try {
              active = writer.runner.isActive(writer.devicePath, writer.outputPath);
            } catch (cause) {
              throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST", { cause });
            }
            if (active) throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST");
            const claim = options.access.archiveJobs.reclaimDvdInitialSave(
              options.claim, options.workerId ?? options.claim.claimedBy ?? "dvd-initial-save",
            );
            if (initializeOwnership) reclaimed = claim;
            else result = { value: await run(claim) };
          } catch (error) { taskFailed = true; throw error; }
        });
      } catch (cause) {
        if (taskFailed) throw cause;
        throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST", { cause });
      }
      if (reclaimed !== undefined) return run(reclaimed);
      if (!result) throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_OWNERSHIP_LOST");
      return result.value;
          },
        }),
      });
  } catch (cause) {
    if (cause instanceof ArchiveImageOwnershipError) {
      throw new DvdInitialSaveFault(
        cause.code === "WRITER_NOT_QUIESCENT"
          ? "DVD_INITIAL_SAVE_OWNERSHIP_LOST"
          : "DVD_INITIAL_SAVE_CONSISTENCY_FAULT",
        { cause },
      );
    }
    throw cause;
  }
}

async function saveWithExclusionHeld(
  options: SaveOptions & { proven: ProvenDvdInitialArchiveBoundary },
  expectedImagePaths: DvdInitialArchivePublicationImagePaths,
) {
  return commitSave(options, await publishDvdInitialArchive({
    ...publicationOptions(options),
    expectedImagePaths,
    proven: options.proven,
  }));
}

/** Publication faults retain intent and evidence for reconciliation. This path
 * never uses legacy published-image quarantine or terminal-failure handling. */
export async function saveDvdInitialArchiveForArchiveJob(options: SaveOptions & { proven: ProvenDvdInitialArchiveBoundary }) {
  const imagePaths = await resolveDvdInitialArchivePublicationImagePaths(
    publicationOptions(options),
    options.proven.initialCopy.imagePath,
  );
  return withOwnedClaim(
    options,
    imagePaths.stagingPath,
    owned => saveWithExclusionHeld(
      { ...owned, proven: options.proven },
      imagePaths,
    ),
    [imagePaths.archivePath],
    true,
  );
}

export async function reconcileDvdInitialArchiveForArchiveJob(options: SaveOptions) {
  const imagePaths = await readDvdInitialArchivePublicationImagePaths(
    publicationOptions(options),
  );
  return withOwnedClaim(
    options,
    imagePaths.stagingPath,
    async owned => commitSave(owned,
      await reconcileDvdInitialArchivePublication({
        ...publicationOptions(owned),
        expectedImagePaths: imagePaths,
      }),
    ),
    [imagePaths.archivePath],
  );
}

/** Full initial-copy/save workflow. Lease renewal runs independently of byte
 * progress. Exclusion lasts through helper closure, save and staging cleanup. */
export async function runDvdInitialArchiveJob(options: SaveOptions & {
  boundary: Omit<Parameters<typeof runDvdInitialArchiveBoundaryForArchiveJob>[0],
    "authorizeCopy" | "authorizeBoundaryProbe"> & {
    authorizeCopy?(signal: AbortSignal): void | Promise<void>;
    authorizeBoundaryProbe(signal: AbortSignal): void | Promise<void>;
  };
  structuralChecker?: DvdStructuralChecker;
}) {
  const signal = options.signal
    ? AbortSignal.any([options.signal, options.boundary.signal])
    : options.boundary.signal;
  const imagePaths = await resolveDvdInitialArchivePublicationImagePaths(
    publicationOptions(options),
    options.boundary.outputPath,
  );
  const saved = await withOwnedClaim(
    { ...options, signal },
    imagePaths.stagingPath,
    async owned => {
      const identity = publicationOptions(owned);
      await identity.authorizeMutation();
      const exportIdentity = owned.recoveryScratchPath === undefined ? undefined
        : readDvdRecoveryNfsExport(owned.recoveryScratchPath, identity.originalDiscArchiveId)?.identity;
      if (owned.recoveryScratchPath !== undefined && exportIdentity === undefined) {
        throw new DvdInitialSaveFault("DVD_INITIAL_SAVE_CONSISTENCY_FAULT");
      }
      const checkpointSource = exportIdentity === undefined ? undefined : createHash("sha256").update(
        JSON.stringify([identity.sourceArchiveJobId, identity.imageFingerprint, exportIdentity]),
      ).digest("hex");
      const proven = await runDvdInitialArchiveBoundaryForArchiveJob({
        ...options.boundary, checkpointSource, signal: owned.signal!,
        archiveOwnershipDescriptor: owned.archiveOwnershipDescriptor!,
        onProgress(progress) {
          owned.signal?.throwIfAborted();
          owned.assertArchiveOwnership?.();
          if (progress.copyExtent !== undefined) {
            owned.access.archiveJobs.renewDvdInitialClaim(owned.claim, progress.copyExtent);
          }
          options.boundary.onProgress(progress);
        },
        async authorizeCopy() {
          await identity.authorizeMutation();
          await options.boundary.authorizeCopy?.(owned.signal!);
          await identity.authorizeMutation();
        },
        async authorizeBoundaryProbe() {
          await identity.authorizeMutation();
          await options.boundary.authorizeBoundaryProbe(owned.signal!);
          await identity.authorizeMutation();
        },
      });
      return saveWithExclusionHeld({ ...owned, proven }, imagePaths);
    },
    [imagePaths.archivePath],
    true,
  );
  if (saved.originalDiscArchiveId !== null) {
    await runDvdStructuralCheck({
      access: options.access,
      archiveImageOwnership: options.archiveImageOwnership,
      checker: options.structuralChecker,
      originalDiscArchiveId: saved.originalDiscArchiveId,
    });
  }
  return saved;
}
