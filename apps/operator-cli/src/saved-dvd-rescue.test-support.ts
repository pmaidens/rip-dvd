import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createCorrectedDvdArchiveBoundaryEvidence,
  createUnknownArchiveIntegrityEvidence,
  type DataAccess,
  type DetectedDisc,
  type DiscCatalogChanges,
  type DiscInspection,
  type MovieCatalogEdit,
} from "@rip-dvd/data-access";
import type { DvdAudioStream } from "@rip-dvd/data-access/dvd-scan";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";
import type { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

export function rescueSidecarInput(map: unknown) {
  const rescueMapJson = JSON.stringify(map);
  return { rescueMapJson, rescueMapSha256: createHash("sha256").update(rescueMapJson).digest("hex") };
}

export const nativeRescueFixtures = process.env.RIP_DVD_TEST_SAVED_RESCUE_FIXTURES;

export function createRescueReviewCli(cli: ReturnType<typeof createOperatorWorkflowFixture>, archiveId: string) {
  return (action: string, input?: unknown, key?: string) => cli.run([
    "archive-review", action, archiveId,
    ...(key ? ["--key", key] : []),
    ...(input === undefined ? [] : ["--json", JSON.stringify(input)]),
  ]);
}

export function writeSyntheticSavedRescueInspector(directory: string, {
  secondProved = false, includeSecond = true, firstChapters = 2, secondChapters = 2,
  secondDurationSeconds = 45, sourceMaps = [], audioStreamIds = [],
}: { secondProved?: boolean; includeSecond?: boolean; firstChapters?: number; secondChapters?: number;
  secondDurationSeconds?: number; sourceMaps?: unknown[]; audioStreamIds?: number[] } = {}) {
  const path = (titleNumber: number, durationSeconds: number, chapterEnd = 2) => ({
    titleNumber, chapterEnd, durationSeconds, audioStreamIds, subtitleStreamIds: [],
    navigation: { videoTitleSetNumber: 1, titleSetTitleNumber: titleNumber, programChainNumber: titleNumber },
    sourceMap: sourceMaps[titleNumber - 1],
  });
  const second = secondProved ? path(2, secondDurationSeconds, secondChapters)
    : { titleNumber: 2, reason: "RESCUE_ANGLE_UNSUPPORTED" };
  const paths = [path(1, 2500, firstChapters), ...(includeSecond ? [second] : [])];
  writeFileSync(join(directory, "rip-dvd-preview-title"), [
    "#!/bin/sh", "cat <<'INSPECTION'", `SAVED_DVD_RESCUE_TITLES ${paths.length}`,
    ...paths.map((result) => `SAVED_DVD_RESCUE_PATH ${JSON.stringify(result)}`),
    "INSPECTION", "",
  ].join("\n"), { mode: 0o700 });
}

export function completeSyntheticSavedRescueCatalog(access: DataAccess, movie: Pick<ReturnType<typeof seedMovie>, "id" | "movie">,
  firstChapterOnly = false, { reviewOverlappingWholeTitle = false } = {},
) {
  const draft = access.discCatalog.read(movie.id);
  const [feature, extra] = draft.layout!.titles;
  const bonus = { action: "map", role: "bonus_feature", source: firstChapterOnly
    ? { kind: "chapter_range", layoutTitleId: feature!.layoutTitleId, chapterStart: 1, chapterEnd: 1 }
    : { kind: "whole_title", layoutTitleId: extra!.layoutTitleId },
  target: { createExtra: { title: "Synthetic Extra" } } } satisfies MovieCatalogEdit;
  const overlap = { ...bonus, source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
    target: { createExtra: { title: "Synthetic Whole Extra" } } } as const;
  return access.discCatalog.save({
    discRecordId: movie.id, expected: draft.expected, mutationKey: "synthetic-rescue-catalog-" + movie.id,
    kind: "movie", intent: "complete", subject: { mediaItemId: movie.movie.id },
    edits: [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: (firstChapterOnly ? extra : feature)!.layoutTitleId },
        target: { identifiedMovie: true } },
      bonus, ...(reviewOverlappingWholeTitle ? [overlap] : []),
    ],
    reviewedMovieOverlaps: reviewOverlappingWholeTitle
      ? [bonus, overlap].map(({ role, source, target }) => ({ source, target: { role, ...target } })) : undefined,
  }).completed!;
}

export async function correctSyntheticSavedRescueCatalog(
  cli: ReturnType<typeof createOperatorWorkflowFixture>, access: DataAccess, movie: ReturnType<typeof seedMovie>,
  edits: Extract<DiscCatalogChanges, { kind: "movie" }>["edits"], key: string,
) {
  const catalog = access.discCatalog.read(movie.id);
  const run = (command: string, input: unknown, mutationKey?: string) =>
    cli.run(["disc-catalog", command, movie.id, "--stdin", ...(mutationKey ? ["--key", mutationKey] : [])],
      undefined, JSON.stringify(input));
  const reopened = await run("reopen", { completedRevisionId: catalog.completed!.id, expected: catalog.expected }, key + "-reopen");
  if (reopened.exitCode !== 0) throw new Error(JSON.stringify(reopened.result));
  const correction = { kind: "movie", intent: "complete", subject: { mediaItemId: movie.movie.id },
    expected: access.discCatalog.read(movie.id).expected, edits };
  const preview = await run("preview", correction);
  if (preview.exitCode !== 0) throw new Error(JSON.stringify(preview.result));
  const { previewToken } = preview.result as { previewToken: string };
  const saved = await run("save-movie", { ...correction, previewToken, acknowledge: true }, key);
  if (saved.exitCode !== 0) throw new Error(JSON.stringify(saved.result));
  return access.discCatalog.read(movie.id).completed!;
}

export function seedSavedDvdRescue(access: DataAccess, originals: string, label = "Synthetic Retained Rescue", options?: {
  correctedExtent?: boolean;
  nativeFixture?: "proved" | "unresolved";
  titleDurationsSeconds?: readonly number[];
  titleChapters?: readonly number[];
  titleAudioStreams?: readonly (readonly DvdAudioStream[])[];
}) {
  const image = savedDvdRescueFixtureImage(options?.nativeFixture);
  const declaredByteCount = image.bytes.length + (options?.correctedExtent ? 2048 : 0);
  const movie = seedMovie(access, label, { mediaCapacityBytes: declaredByteCount,
    titleDurationsSeconds: options?.titleDurationsSeconds, titleChapters: options?.titleChapters,
    titleAudioStreams: options?.titleAudioStreams });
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
