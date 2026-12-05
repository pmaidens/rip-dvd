import type {
  ArchiveJob,
  ConsistentReadAccess,
  DiscInspection,
  OpticalDrive,
} from "@rip-dvd/data-access";
import { DomainInvariantError } from "@rip-dvd/data-access";
import { describeArchiveJobTiming } from "./archive-job-timing.js";

function describeJob(job: ArchiveJob, observedAt: Date) {
  return {
    id: job.id,
    archiveRequestId: job.archiveRequestId,
    discInspectionId: job.discInspectionId,
    status: job.status,
    phase: job.progressPhase,
    progress: job.status === "running" && job.progressPhase !== "preparing" ? {
      percent: Math.min(99, Math.max(0, Math.floor(job.progressPercent))),
      etaSeconds: job.progressEtaSeconds,
    } : null,
    timing: describeArchiveJobTiming(job, observedAt),
  };
}

function describeInspection(inspection: DiscInspection) {
  const hashing = inspection.status === "running" && inspection.phase === "hashing_content";
  return {
    id: inspection.id,
    status: inspection.status,
    phase: inspection.phase,
    retryRequested: inspection.manualRetryRequestedAt !== null,
    rateBytesPerSecond: hashing ? inspection.bytesPerSecond : null,
    etaSeconds: hashing ? inspection.etaSeconds : null,
  };
}

function readInsertedDisc(access: ConsistentReadAccess, inspection: DiscInspection, observedAt: Date) {
  const disc = inspection.detectedDiscId === null ? undefined :
    access.catalog.listDetectedDiscs(undefined, { ids: [inspection.detectedDiscId] })[0];
  const unavailable: ("archive_request" | "original_disc_archive" | "archive_recovery" | "checkpoint")[] = [];
  function readRelated<T>(kind: (typeof unavailable)[number], read: () => T): T | null {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof DomainInvariantError)) throw error;
      unavailable.push(kind);
      return null;
    }
  }

  const request = disc === undefined ? null : readRelated("archive_request", () =>
    access.archiveRequests.findRelevantForDetectedDisc(disc.id, { includeArchivedDiscContinuation: true }));
  const latestJob = request ? access.archiveJobs.listLatestForRequests([request.id])[0] : undefined;
  const fulfilledArchiveId = request?.status === "fulfilled" && latestJob?.status === "completed"
    ? latestJob.originalDiscArchiveId : null;
  const archiveId = fulfilledArchiveId ?? request?.rearchiveSourceArchiveId ?? (disc?.status === "archived"
    ? readRelated("original_disc_archive", () => access.catalog.findOriginalDiscArchiveIdForDetectedDisc(disc.id)) : null);
  if (archiveId === null && disc?.status === "archived" && !unavailable.includes("original_disc_archive")) {
    unavailable.push("original_disc_archive");
  }
  const checkpoint = archiveId ? readRelated("checkpoint", () => access.catalog.findDvdArchiveEvidenceHeader(archiveId)) : null;
  const recovery = archiveId ? readRelated("archive_recovery", () => access.catalog.findArchiveRecovery(archiveId)) : null;

  // A request can follow the same disc to another insertion. Its old attempt's
  // progress cannot. A saved archive has its own durable initial attempt.
  const currentJob = latestJob?.discInspectionId === inspection.id && request?.status !== "pending"
    ? latestJob : null;
  let initialJob: ArchiveJob | null = null;
  if (checkpoint) {
    initialJob = access.archiveJobs.find(checkpoint.sourceArchiveJobId);
  } else if (archiveId && !unavailable.includes("checkpoint")) {
    const published = access.archiveJobs.listForArchive(archiveId).reverse().find(({ status }) => status === "completed");
    if (recovery || published?.evidenceFormat != null) unavailable.push("checkpoint");
    else initialJob = published ?? null;
  }

  return {
    state: "inserted" as const,
    observedAt: inspection.updatedAt.toISOString(),
    label: disc?.volumeLabel ?? inspection.volumeLabel,
    inspection: describeInspection(inspection),
    detectedDisc: disc ? { id: disc.id } : null,
    archiveRequest: request ? {
      id: request.id, status: request.status, rearchiveSourceArchiveId: request.rearchiveSourceArchiveId,
    } : null,
    archiveJob: currentJob ? describeJob(currentJob, observedAt) : null,
    originalDiscArchive: archiveId ? { id: archiveId, initialJob: initialJob ? describeJob(initialJob, observedAt) : null } : null,
    archiveRecovery: recovery ? { id: recovery.id, attemptId: recovery.attemptId, status: recovery.status } : null,
    checkpoint: checkpoint ? { id: checkpoint.currentManifestId, revision: checkpoint.currentManifestRevision } : null,
    unavailable,
  };
}

function driveNames(drives: readonly OpticalDrive[]): string[] {
  const labels = drives.map((drive) => drive.displayName?.trim() || "Optical Drive");
  const counts = new Map<string, number>();
  for (const label of labels) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const usedNames = new Set(counts.keys());
  return labels.map((label, index) => {
    if (counts.get(label.toLowerCase()) === 1) return label;
    const numbered = `${label} (drive ${index + 1})`;
    let name = numbered;
    let suffix = 2;
    while (usedNames.has(name.toLowerCase())) name = `${numbered} (${suffix++})`;
    usedNames.add(name.toLowerCase());
    return name;
  });
}

function readInsertion(
  access: ConsistentReadAccess,
  drive: OpticalDrive,
  inspection: DiscInspection | undefined,
  emptyObservedAt: Date | undefined,
  observedAt: Date,
) {
  if (drive.isPresent && drive.isEnabled) {
    if (inspection) {
      const awaitingCapacity = (inspection.phase === "settling" || inspection.phase === "retry_wait") &&
        inspection.mediaCapacityBytes === null && inspection.settlingBaselineCapacityBytes === null;
      if (!awaitingCapacity) return readInsertedDisc(access, inspection, observedAt);
      // The worker may start settling before it can tell an empty drive from
      // a new insertion. Keep the confirmed empty observation during that probe.
      if (!emptyObservedAt || inspection.phase !== "settling" || inspection.status !== "running") {
        return { state: "unknown" as const, inspection: describeInspection(inspection) };
      }
    }
    if (emptyObservedAt) return { state: "empty" as const, observedAt: emptyObservedAt.toISOString() };
  }
  return { state: "unknown" as const, inspection: null };
}

export function readDiscIntakeOverview(access: ConsistentReadAccess) {
  const observedAt = new Date();
  const drives = access.catalog.listOpticalDrives().sort((left, right) =>
    left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id));
  const names = driveNames(drives);
  const inspections = new Map(access.discInspections.list({ currentOnly: true })
    .map((inspection) => [inspection.opticalDriveId, inspection]));
  const emptyObservations = access.catalog.listOpticalDriveEmptyObservations();

  return {
    schemaVersion: 1 as const,
    observedAt: observedAt.toISOString(),
    drives: drives.map((drive, index) => ({
      id: drive.id,
      name: names[index]!,
      hardwareName: [drive.vendor, drive.product].filter(Boolean).join(" ") || null,
      configuration: { enabled: drive.isEnabled },
      connection: {
        state: drive.isPresent ? "connected" as const : "disconnected" as const,
        lastSeenAt: drive.lastSeenAt.toISOString(),
      },
      insertion: readInsertion(access, drive, inspections.get(drive.id), emptyObservations.get(drive.id), observedAt),
    })),
  };
}

export type DiscIntakeOverview = ReturnType<typeof readDiscIntakeOverview>;
export type DiscIntakeDrive = DiscIntakeOverview["drives"][number];
