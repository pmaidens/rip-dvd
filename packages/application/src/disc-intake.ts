import type {
  ArchiveJob,
  ConsistentReadAccess,
  DiscInspection,
  OpticalDrive,
} from "@rip-dvd/data-access";
import { describeArchiveJobTiming } from "./archive-job-timing.js";
import { readDetectedDiscArchiveRequest } from "./operations.js";

function describeJob(job: ArchiveJob, observedAt: Date) {
  return {
    id: job.id,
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

function readInsertedDisc(access: ConsistentReadAccess, inspection: DiscInspection, observedAt: Date) {
  const disc = inspection.detectedDiscId === null ? undefined :
    access.catalog.listDetectedDiscs(undefined, { ids: [inspection.detectedDiscId] })[0];
  const { request, unavailable } = disc === undefined ? { request: null, unavailable: false } :
    readDetectedDiscArchiveRequest(access, disc.id);
  const latestJob = request ? access.archiveJobs.listLatestForRequests([request.id])[0] : undefined;
  const fulfilledArchiveId = request?.status === "fulfilled" && latestJob?.status === "completed"
    ? latestJob.originalDiscArchiveId : null;
  const archiveId = fulfilledArchiveId ?? (disc?.status === "archived"
    ? access.catalog.findOriginalDiscArchiveIdForDetectedDisc(disc.id) : null);
  const checkpoint = archiveId ? access.catalog.findDvdArchiveEvidenceHeader(archiveId) : null;
  const recovery = archiveId ? access.catalog.findArchiveRecovery(archiveId) : null;

  // A request can follow the same disc to another insertion. Its old attempt's
  // progress cannot. A saved archive has its own durable source attempt.
  const currentJob = latestJob?.discInspectionId === inspection.id && request?.status !== "pending"
    ? latestJob : undefined;
  const savedJob = archiveId && (!currentJob || currentJob.status === "completed")
    ? checkpoint ? access.archiveJobs.find(checkpoint.sourceArchiveJobId) :
      access.archiveJobs.listForArchive(archiveId).reverse().find(({ status }) => status === "completed")
    : undefined;
  const job = savedJob ?? currentJob;

  return {
    state: "inserted" as const,
    observedAt: inspection.updatedAt.toISOString(),
    label: disc?.volumeLabel ?? inspection.volumeLabel,
    inspection: {
      id: inspection.id,
      status: inspection.status,
      phase: inspection.phase,
      retryRequested: inspection.manualRetryRequestedAt !== null,
      rateBytesPerSecond: inspection.status === "running" && inspection.phase === "hashing_content"
        ? inspection.bytesPerSecond : null,
      etaSeconds: inspection.status === "running" && inspection.phase === "hashing_content"
        ? inspection.etaSeconds : null,
    },
    detectedDisc: disc ? { id: disc.id } : null,
    archiveRequest: request ? { id: request.id, status: request.status } : null,
    archiveRequestUnavailable: unavailable,
    archiveJob: job ? describeJob(job, observedAt) : null,
    originalDiscArchive: archiveId ? { id: archiveId } : null,
    archiveRecovery: recovery ? { id: recovery.id, attemptId: recovery.attemptId, status: recovery.status } : null,
    checkpoint: checkpoint ? { id: checkpoint.currentManifestId, revision: checkpoint.currentManifestRevision } : null,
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
    if (inspection) return readInsertedDisc(access, inspection, observedAt);
    if (emptyObservedAt) return { state: "empty" as const, observedAt: emptyObservedAt.toISOString() };
  }
  return { state: "unknown" as const };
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
