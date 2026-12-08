import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { createUnknownArchiveIntegrityEvidence, type DataAccess } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";

export function seedSavedDvdRescue(access: DataAccess, originals: string, label = "Synthetic Retained Rescue") {
  const movie = seedMovie(access, label);
  access.archiveRequests.submit({ mutationKey: `synthetic-rescue-request-${movie.id}`, detectedDiscId: movie.disc.id });
  const claim = access.archiveJobs.startForInspection(movie.inspection.id, "synthetic-worker")!;
  const bytes = Buffer.alloc(4096);
  const archivePath = join(originals, `synthetic-rescue-${movie.id}.iso`);
  writeFileSync(archivePath, bytes);
  const job = access.archiveJobs.publish(claim, {
    archivePath, sizeBytes: bytes.length, integrityEvidence: createUnknownArchiveIntegrityEvidence(),
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(bytes.length),
  });
  const id = job.originalDiscArchiveId!;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const evidence = {
    schemaVersion: 1, archiveId: id, archiveJobId: job.id, sourceSha256: sha256,
    rescueMap: {
      schemaVersion: 1, archiveRequestId: job.archiveRequestId, fingerprint: movie.disc.fingerprint,
      declaredByteCount: bytes.length, sectorSizeBytes: 2048, totalSectorCount: 2,
      imageFilesystemIdentity: "1:2", recoveryPolicyVersion: "dvd-recovery-v1",
      recoveryProtocol: {
        protocolVersion: 1, declaredByteCount: bytes.length, recoveredByteCount: 2048,
        recoveryPolicyVersion: "dvd-recovery-v1", badSectorCount: 1, badAreaCount: 1, badSectorBitmapHex: "02",
      },
    },
    playbackObservation: { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1, sampleDecode: "succeeded" },
  };
  return { id, evidence, archivePath, bytes, movie };
}
