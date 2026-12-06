// Runs inside the prior deployment-tools image, on disposable volumes.
import assert from "node:assert/strict";
import { lstatSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { createDataAccess, createCleanReadArchiveIntegrityEvidence, encodeOutputFilesystemIdentity } from "./packages/data-access/dist/index.js";
import { createNormalDvdArchiveBoundaryEvidence } from "./packages/data-access/dist/archive-boundary.js";
import { createDvdMetadataFingerprint } from "./packages/data-access/dist/dvd-metadata-fingerprint.js";
import { DVD_TITLE_MAP_SCHEMA_VERSION } from "./packages/data-access/dist/dvd-scan.js";

const archivePath = "/media/originals/synthetic-feature.iso";
const outputPath = "/media/movies/synthetic-published.mkv";
const sizeBytes = 4096;
const access = createDataAccess({
  databasePath: process.env.RIP_DVD_DATABASE_PATH,
  originalsLibraryPath: "/media/originals",
  mediaLibraryPath: "/media/movies",
});

async function inspectDisc(name) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-${name}`, isEnabled: true, isPresent: true,
  });
  const observation = { mediaGeneration: `synthetic-${name}`, mediaCapacityBytes: sizeBytes };
  let { claim } = access.discInspections.beginOrResume({ opticalDriveId: drive.id, ...observation });
  for (let index = 0; index < 2; index += 1) {
    await delay(2_600);
    ({ claim } = access.discInspections.recordSettlingObservation(claim, observation));
  }
  const volumeLabel = `Synthetic ${name}`;
  const titles = [5400, 2].map((durationSeconds, index) => ({
    number: index + 1, durationSeconds, chapters: index === 0 ? 3 : 1, audioStreams: [], subtitles: [],
  }));
  const fingerprint = createDvdMetadataFingerprint({ sizeBytes, volumeLabel, titles });
  access.discInspections.record(claim, {
    type: "metadata", volumeLabel, titleCount: 2, chapterCount: 4, audioStreamCount: 0,
    subtitleStreamCount: 0, totalBytes: sizeBytes,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel, sizeBytes,
    scanData: { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId: fingerprint, titles },
  });
  const inspection = access.discInspections.record(claim, {
    type: "complete", detectedDiscId: disc.id, publishScanned: true,
  });
  assert.ok(inspection.discRecordId);
  return { drive, disc, inspection };
}

try {
  const { drive, disc, inspection } = await inspectDisc("legacy-feature");
  const [featureTitle] = access.discCatalog.read(inspection.discRecordId).layout.titles;
  access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: "synthetic-archive-feature" });
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-archive-worker");
  const boundaryEvidence = createNormalDvdArchiveBoundaryEvidence({
    reportedSizeBytes: sizeBytes,
    endpointProof: {
      proofVersion: "dvd-normal-endpoint-proof-v1", confirmationCount: 2, firstExcludedLba: 2,
      outOfRangeEvidence: {
        classifierVersion: "scsi-read-classifier-v2", scsiStatus: 2, hostStatus: 0, driverStatus: 8,
        senseResponseCode: 0x72, senseKey: 5, asc: 0x21, ascq: 0,
      },
    },
  });
  writeFileSync(archivePath, Buffer.alloc(sizeBytes, 0x5a));
  const saved = access.archiveJobs.publish(claim, {
    archivePath, sizeBytes, boundaryEvidence, integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-copy"),
  });
  access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  const archiveId = saved.originalDiscArchiveId;
  const movie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Legacy Feature" });
  const selection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archiveId, mediaItemId: movie.id,
    sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 1 },
  });
  const unproved = access.catalog.createDiscSelection({
    originalDiscArchiveId: archiveId, mediaItemId: movie.id, sourceIdentity: { kind: "main_feature" },
  });
  const [archive] = access.catalog.listOriginalDiscArchives({ ids: [archiveId] });
  access.catalog.completeCatalogReview(archiveId, archive.updatedAt, "reviewed_with_selections");

  function enqueue(key, path) {
    const profile = access.encodingProfiles.create({
      key, displayName: key, mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" },
    });
    return access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id, outputPath: path });
  }

  const published = enqueue("synthetic-published", outputPath);
  const encode = access.encodeJobs.claimNext("synthetic-encode-worker");
  assert.equal(encode.id, published.id);
  writeFileSync(outputPath, "Synthetic published video\n");
  const cleanup = access.encodeJobs.registerPartialCleanup(encode, { publicationPending: true });
  const publication = access.encodeJobs.beginPublicationMutation(encode, cleanup);
  access.encodeJobs.completePublishedClaim(encode, publication, () => true, {
    publishedOutputValidation: {
      result: "passed", filesystemIdentity: encodeOutputFilesystemIdentity(lstatSync(outputPath)), completeness: "complete",
    },
  });
  access.encodeJobs.completePartialCleanup(publication);
  const queued = enqueue("synthetic-queued", "/media/movies/synthetic-queued.mkv");

  const catalogIds = [];
  for (const name of ["known-write", "lost-response"]) {
    const { drive: catalogDrive, inspection: catalogInspection } = await inspectDisc(name);
    // A staging release can identify a newly inspected disc while its legacy
    // archive review remains authoritative for saved archives.
    const discRecordId = catalogInspection.discRecordId;
    access.discIdentification.save({
      discRecordId, mutationKey: `synthetic-identify-${name}`, expectedDecisionRevision: 0,
      identity: { kind: "movie", title: `Synthetic ${name}`, seasonNumber: null },
    });
    access.discInspections.clearCurrent({ opticalDriveId: catalogDrive.id });
    catalogIds.push(discRecordId);
  }

  console.log(JSON.stringify({
    archiveId, featureLayoutTitleId: featureTitle.layoutTitleId,
    selectionId: selection.id, unprovedId: unproved.id, publishedJobId: published.id,
    queuedJobId: queued.id, catalogIds,
  }));
} finally {
  access.close();
}
