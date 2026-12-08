import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createUnknownArchiveIntegrityEvidence, type DataAccess, type DetectedDisc, type DiscInspection } from "@rip-dvd/data-access";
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
  const image = savedDvdRescueFixtureImage(options?.nativeFixture);
  const movie = seedMovie(access, label, { mediaCapacityBytes: image.bytes.length, titleDurationsSeconds: options?.titleDurationsSeconds });
  return { ...publishSavedDvdRescueFixture(access, originals, movie, image), movie };
}

export function savedDvdRescueFixtureImage(nativeFixture?: "proved" | "unresolved") {
  if (nativeFixture) return { bytes: readFileSync(join(nativeRescueFixtures!, `${nativeFixture}.iso`)), badLba: 0 };
  const bytes = Buffer.alloc(4096);
  bytes[0] = 1;
  return { bytes, badLba: 1 };
}

export function publishSavedDvdRescueFixture(
  access: DataAccess, originals: string,
  { disc, inspection }: { disc: DetectedDisc; inspection: DiscInspection },
  { bytes, badLba }: ReturnType<typeof savedDvdRescueFixtureImage>,
) {
  access.archiveRequests.submit({ mutationKey: `synthetic-rescue-request-${inspection.id}`, detectedDiscId: disc.id });
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
  const archivePath = join(originals, `synthetic-rescue-${inspection.id}.iso`);
  writeFileSync(archivePath, bytes);
  const job = access.archiveJobs.publish(claim, {
    archivePath, sizeBytes: bytes.length, integrityEvidence: createUnknownArchiveIntegrityEvidence(),
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(bytes.length),
  });
  const id = job.originalDiscArchiveId!;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const totalSectorCount = bytes.length / 2048;
  const bitmap = Buffer.alloc(Math.ceil(totalSectorCount / 8));
  bitmap[0] = 1 << badLba;
  const rescueMap = {
    schemaVersion: 1, archiveRequestId: job.archiveRequestId, fingerprint: disc.fingerprint,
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
  return { id, evidence, rescueMap, archivePath, bytes };
}
