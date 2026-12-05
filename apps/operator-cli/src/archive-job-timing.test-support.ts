import { expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence, createCorrectedDvdArchiveBoundaryEvidence } from "@rip-dvd/data-access";
import { beginSettledDiscInspectionForTest, createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { writeCommittedArchiveEvidence } from "./archive-evidence.test-support.js";

export async function startTimingAttempt(sizeBytes = 2048) {
  const fixture = createOperatorWorkflowFixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.250Z"));
  const access = fixture.openAccess();
  const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-timing", isEnabled: true, isPresent: true });
  const disc = access.catalog.registerDetectedDisc({ opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-timing-disc" });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  expect((await fixture.run(["submit-archive-request", "--key", "synthetic-timing-request", "--detected-disc-id", disc.id])).exitCode).toBe(0);
  expect((await fixture.run(["inspect", "archive-jobs"])).result).toMatchObject({ items: [] });
  const settled = beginSettledDiscInspectionForTest(access, { opticalDriveId: drive.id, mediaGeneration: "synthetic-generation", mediaCapacityBytes: sizeBytes });
  access.discInspections.record(settled.claim, { type: "metadata", volumeLabel: null, titleCount: 0, chapterCount: 0, audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: sizeBytes });
  const inspection = access.discInspections.record(settled.claim, { type: "complete", detectedDiscId: disc.id });
  settled.restoreSystemTime();
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
  return { fixture, access, claim };
}

export async function saveTimingArchive({ unavailable = false, recoveryCompleted = false, correctedExtentSectors }: {
  unavailable?: boolean;
  recoveryCompleted?: boolean;
  correctedExtentSectors?: number;
} = {}) {
  const acceptedSectors = correctedExtentSectors ?? 1;
  const sizeBytes = acceptedSectors * 2048;
  const reportedSizeBytes = correctedExtentSectors ? sizeBytes * 2 : sizeBytes;
  const started = await startTimingAttempt(reportedSizeBytes);
  const { fixture, access, claim } = started;
  vi.setSystemTime(new Date("2026-01-01T00:00:05.999Z"));
  const completed = access.archiveJobs.publish(claim, {
    archivePath: join(fixture.originalsLibraryPath, "synthetic.iso"), sizeBytes,
    boundaryEvidence: correctedExtentSectors ? createCorrectedDvdArchiveBoundaryEvidence({
      reportedSizeBytes, publishedSizeBytes: sizeBytes, firstExcludedLba: acceptedSectors, maximumReferencedLba: acceptedSectors - 1,
      outOfRangeEvidence: {
        classifierVersion: "scsi-read-classifier-v2", scsiStatus: 3, hostStatus: 0, driverStatus: 0x28,
        senseResponseCode: 0x70, senseKey: 5, asc: 0x21, ascq: 0,
      },
    }) : createNormalDvdArchiveBoundaryEvidenceForTest(sizeBytes),
    integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
  });
  const archive = access.catalog.listOriginalDiscArchives({ ids: [completed.originalDiscArchiveId!] })[0]!;
  const checkpoint = await writeCommittedArchiveEvidence(fixture, {
    archive,
    corrected: correctedExtentSectors !== undefined,
    ranges: recoveryCompleted ? [] : [{ startLba: 0, sectorCount: 1, classification: "skipped_untested" }],
    existingPublication: {
      fixtureId: "synthetic-saved-timing",
      marker: {
        ...(recoveryCompleted ? {} : { archiveRecovery: { id: "synthetic-timing-recovery", workStatus: "claimed" } }),
        // The checkpoint's exact source attempt differs from the other linked job.
        archiveJobTiming: { startedAt: unavailable ? 9e15 : Date.parse("2026-01-01T00:01:00.250Z"), completedAt: Date.parse("2026-01-01T00:01:09.999Z") },
      },
    },
  });
  if (recoveryCompleted) {
    const sqlite = new DatabaseSync(fixture.databasePath);
    try {
      sqlite.prepare(`INSERT INTO archive_recoveries (id, original_disc_archive_id, attempt_id, attempt_ordinal, status, created_at, updated_at)
        VALUES ('synthetic-timing-recovery', ?, 'synthetic-completed-recovery-attempt', 1, 'completed', 1, 1)`).run(archive.id);
    } finally { sqlite.close(); }
  }
  const sourceJobId = "synthetic-saved-timing-evidence-job";
  return { ...started, archive: checkpoint.archive, sourceJobId, evidenceDirectory: checkpoint.directory };
}

