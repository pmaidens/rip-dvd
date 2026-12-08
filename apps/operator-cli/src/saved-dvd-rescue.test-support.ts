import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createUnknownArchiveIntegrityEvidence, type DataAccess } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";

export function rescueSidecarInput(map: unknown) {
  const rescueMapJson = JSON.stringify(map);
  return { rescueMapJson, rescueMapSha256: createHash("sha256").update(rescueMapJson).digest("hex") };
}

export const nativeRescueFixtures = process.env.RIP_DVD_TEST_SAVED_RESCUE_FIXTURES;

export function seedSavedDvdRescue(access: DataAccess, originals: string, label = "Synthetic Retained Rescue", options?: {
  nativeFixture?: "proved" | "unresolved";
  titleDurationsSeconds?: readonly number[];
}) {
  const bytes = options?.nativeFixture
    ? readFileSync(join(nativeRescueFixtures!, `${options.nativeFixture}.iso`))
    : Buffer.alloc(4096);
  if (!options?.nativeFixture) bytes[0] = 1;
  const movie = seedMovie(access, label, { mediaCapacityBytes: bytes.length, titleDurationsSeconds: options?.titleDurationsSeconds });
  access.archiveRequests.submit({ mutationKey: `synthetic-rescue-request-${movie.id}`, detectedDiscId: movie.disc.id });
  const claim = access.archiveJobs.startForInspection(movie.inspection.id, "synthetic-worker")!;
  const archivePath = join(originals, `synthetic-rescue-${movie.id}.iso`);
  writeFileSync(archivePath, bytes);
  const job = access.archiveJobs.publish(claim, {
    archivePath, sizeBytes: bytes.length, integrityEvidence: createUnknownArchiveIntegrityEvidence(),
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(bytes.length),
  });
  const id = job.originalDiscArchiveId!;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const totalSectorCount = bytes.length / 2048;
  const bitmap = Buffer.alloc(Math.ceil(totalSectorCount / 8));
  bitmap[0] = options?.nativeFixture ? 1 : 2;
  const rescueMap = {
    schemaVersion: 1, archiveRequestId: job.archiveRequestId, fingerprint: movie.disc.fingerprint,
    declaredByteCount: bytes.length, sectorSizeBytes: 2048, totalSectorCount,
    imageFilesystemIdentity: "1:2", recoveryPolicyVersion: "dvd-recovery-v1",
    recoveryProtocol: {
      protocolVersion: 1, declaredByteCount: bytes.length, recoveredByteCount: bytes.length - 2048,
      recoveryPolicyVersion: "dvd-recovery-v1", badSectorCount: 1, badAreaCount: 1, badSectorBitmapHex: bitmap.toString("hex"),
    },
  };
  const evidence = {
    schemaVersion: 1, archiveId: id, archiveJobId: job.id, sourceSha256: sha256, ...rescueSidecarInput(rescueMap),
    playbackObservation: { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1, sampleDecode: "succeeded",
      decoder: { name: "Synthetic DVD decoder", version: "1", settings: ["default angle"] } },
  };
  return { id, evidence, rescueMap, archivePath, bytes, movie };
}
