import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createCorrectedDvdArchiveBoundaryEvidence,
  createUnknownArchiveIntegrityEvidence,
  type DataAccess,
  type DetectedDisc,
  type DiscInspection,
} from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";

export function rescueSidecarInput(map: unknown) {
  const rescueMapJson = JSON.stringify(map);
  return { rescueMapJson, rescueMapSha256: createHash("sha256").update(rescueMapJson).digest("hex") };
}

export const nativeRescueFixtures = process.env.RIP_DVD_TEST_SAVED_RESCUE_FIXTURES;

export function writeSyntheticSavedRescueInspector(directory: string, { secondProved = false, includeSecond = true,
  sourceMaps = [] }: { secondProved?: boolean; includeSecond?: boolean; sourceMaps?: unknown[] } = {}) {
  const path = (titleNumber: number, durationSeconds: number) => ({
    titleNumber, chapterEnd: 2, durationSeconds, audioStreamIds: [], subtitleStreamIds: [],
    navigation: { videoTitleSetNumber: 1, titleSetTitleNumber: titleNumber, programChainNumber: titleNumber },
    sourceMap: sourceMaps[titleNumber - 1],
  });
  const second = secondProved ? path(2, 45) : { titleNumber: 2, reason: "RESCUE_ANGLE_UNSUPPORTED" };
  const paths = [path(1, 2500), ...(includeSecond ? [second] : [])];
  writeFileSync(join(directory, "rip-dvd-preview-title"), [
    "#!/bin/sh", "cat <<'INSPECTION'", `SAVED_DVD_RESCUE_TITLES ${paths.length}`,
    ...paths.map((result) => `SAVED_DVD_RESCUE_PATH ${JSON.stringify(result)}`),
    "INSPECTION", "",
  ].join("\n"), { mode: 0o700 });
}

export function completeSyntheticSavedRescueCatalog(access: DataAccess, movie: ReturnType<typeof seedMovie>, firstChapterOnly = false) {
  const draft = access.discCatalog.read(movie.id);
  const [feature, extra] = draft.layout!.titles;
  return access.discCatalog.save({
    discRecordId: movie.id, expected: draft.expected, mutationKey: "synthetic-rescue-catalog-" + movie.id,
    kind: "movie", intent: "complete", subject: { mediaItemId: movie.movie.id },
    edits: [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: (firstChapterOnly ? extra : feature)!.layoutTitleId },
        target: { identifiedMovie: true } },
      { action: "map", role: "bonus_feature", source: firstChapterOnly
        ? { kind: "chapter_range", layoutTitleId: feature!.layoutTitleId, chapterStart: 1, chapterEnd: 1 }
        : { kind: "whole_title", layoutTitleId: extra!.layoutTitleId },
        target: { createExtra: { title: "Synthetic Extra" } } },
    ],
  }).completed!;
}

export function seedSavedDvdRescue(access: DataAccess, originals: string, label = "Synthetic Retained Rescue", options?: {
  correctedExtent?: boolean;
  nativeFixture?: "proved" | "unresolved";
  titleDurationsSeconds?: readonly number[];
}) {
  const image = savedDvdRescueFixtureImage(options?.nativeFixture);
  const declaredByteCount = image.bytes.length + (options?.correctedExtent ? 2048 : 0);
  const movie = seedMovie(access, label, { mediaCapacityBytes: declaredByteCount, titleDurationsSeconds: options?.titleDurationsSeconds });
  return { ...publishSavedDvdRescueFixture(access, originals, movie, image, declaredByteCount), movie };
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
  declaredByteCount = bytes.length,
) {
  const savedSectorCount = bytes.length / 2048;
  const normalBoundary = createNormalDvdArchiveBoundaryEvidenceForTest(bytes.length);
  const correctedBoundary = declaredByteCount > bytes.length ? createCorrectedDvdArchiveBoundaryEvidence({
    reportedSizeBytes: declaredByteCount,
    publishedSizeBytes: bytes.length,
    firstExcludedLba: savedSectorCount,
    maximumReferencedLba: savedSectorCount - 1,
    outOfRangeEvidence: normalBoundary.endpointProof.outOfRangeEvidence,
  }) : null;
  access.archiveRequests.submit({ mutationKey: `synthetic-rescue-request-${inspection.id}`, detectedDiscId: disc.id });
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
  const archivePath = join(originals, `synthetic-rescue-${inspection.id}.iso`);
  writeFileSync(archivePath, bytes);
  const job = access.archiveJobs.publish(claim, {
    archivePath, sizeBytes: bytes.length, integrityEvidence: createUnknownArchiveIntegrityEvidence(),
    boundaryEvidence: correctedBoundary ?? normalBoundary,
  });
  const id = job.originalDiscArchiveId!;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const bitmap = Buffer.alloc(Math.ceil(savedSectorCount / 8));
  bitmap[0] = 1 << badLba;
  const rescueMap = {
    schemaVersion: correctedBoundary ? 3 : 1, archiveRequestId: job.archiveRequestId, fingerprint: disc.fingerprint,
    declaredByteCount, sectorSizeBytes: 2048, totalSectorCount: declaredByteCount / 2048,
    imageFilesystemIdentity: "1:2", recoveryPolicyVersion: "dvd-recovery-v1",
    ...(correctedBoundary ? {
      imageByteCount: bytes.length,
      boundaryFailureProtocol: {
        ...correctedBoundary.outOfRangeEvidence,
        protocolVersion: 1, category: "out_of_range", declaredByteCount,
        retainedImageByteCount: bytes.length, firstFailingLba: savedSectorCount,
        informationLba: savedSectorCount, requestedLba: savedSectorCount, requestedBlockCount: 1, retryOrdinal: 1,
        boundaryProofVersion: "dvd-sector-boundary-proof-v1", candidateConfirmationCount: 2, precedingSectorLba: savedSectorCount - 1,
      },
    } : {}),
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
