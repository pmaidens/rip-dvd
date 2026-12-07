// Runs inside the prior deployment-tools image, on disposable volumes.
import assert from "node:assert/strict";
import { lstatSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { createDataAccess, createCleanReadArchiveIntegrityEvidence, encodeOutputFilesystemIdentity } from "./packages/data-access/dist/index.js";
import { createNormalDvdArchiveBoundaryEvidence } from "./packages/data-access/dist/archive-boundary.js";
import { createDvdMetadataFingerprint } from "./packages/data-access/dist/dvd-metadata-fingerprint.js";
import { DVD_TITLE_MAP_SCHEMA_VERSION } from "./packages/data-access/dist/dvd-scan.js";
import { createLegacySidecarDataAccess } from "./packages/data-access/dist/legacy-sidecars.js";

const archivePath = "/media/originals/synthetic-feature.iso";
const outputPath = "/media/movies/synthetic-published.mkv";
const sizeBytes = 4096;
const paths = {
  databasePath: process.env.RIP_DVD_DATABASE_PATH,
  originalsLibraryPath: "/media/originals",
  mediaLibraryPath: "/media/movies",
};
const access = createDataAccess(paths);

async function inspectDisc(name, volumeLabel = `Synthetic ${name}`) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-${name}`, isEnabled: true, isPresent: true,
  });
  const observation = { mediaGeneration: `synthetic-${name}`, mediaCapacityBytes: sizeBytes };
  let { claim } = access.discInspections.beginOrResume({ opticalDriveId: drive.id, ...observation });
  for (let index = 0; index < 2; index += 1) {
    await delay(2_600);
    ({ claim } = access.discInspections.recordSettlingObservation(claim, observation));
  }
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

function saveArchive({ drive, disc, inspection }, sourcePath, mutationKey, previousArchiveId) {
  if (previousArchiveId) {
    access.archiveRequests.submitRearchive({ sourceArchiveId: previousArchiveId, mutationKey });
  } else {
    access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey });
  }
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
  writeFileSync(sourcePath, Buffer.alloc(sizeBytes, 0x5a));
  const saved = access.archiveJobs.publish(claim, {
    archivePath: sourcePath, sizeBytes, boundaryEvidence, integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-copy"),
  });
  access.discInspections.clearCurrent({ opticalDriveId: drive.id });
  return saved.originalDiscArchiveId;
}

async function seedLegacy() {
  const feature = await inspectDisc("legacy-feature");
  const [featureTitle] = access.discCatalog.read(feature.inspection.discRecordId).layout.titles;
  const archiveId = saveArchive(feature, archivePath, "synthetic-archive-feature");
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

  const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Harbour" });
  const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, seasonNumber: 1, title: "Season 1" });
  const episodes = [1, 2].map((number) => access.catalog.createMediaItem({ kind: "episode", parentId: season.id,
    episodeNumber: number, title: `Synthetic Episode ${number}` }));
  const tvArchive = saveArchive(await inspectDisc("tv-first", "Synthetic TV Disc"),
    "/media/originals/synthetic-tv-first.iso", "synthetic-tv-first");
  const tvRearchive = saveArchive(await inspectDisc("tv-second", "Synthetic TV Disc"),
    "/media/originals/synthetic-tv-second.iso", "synthetic-tv-second", tvArchive);
  const tvSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: tvArchive, mediaItemId: episodes[0].id,
    sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
  const tvConflictId = "synthetic-tv-conflict";
  const historicalDrive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-historical", isPresent: true });
  const historicalDisc = access.catalog.registerDetectedDisc({ opticalDriveId: historicalDrive.id, discKind: "dvd",
    fingerprint: `dvdmeta-sha256:${"e".repeat(64)}` });
  access.catalog.updateDetectedDiscStatus(historicalDisc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(historicalDisc.id, "approved");
  const historicalPath = "/media/originals/synthetic-historical.iso";
  writeFileSync(historicalPath, Buffer.alloc(sizeBytes, 0x3c));
  const legacy = createLegacySidecarDataAccess(paths);
  let historical;
  try {
    historical = legacy.catalog.createOriginalDiscArchive({ detectedDiscId: historicalDisc.id, discKind: "dvd",
      archiveFormat: "iso", archivePath: historicalPath, fingerprint: historicalDisc.fingerprint, sizeBytes });
  } finally {
    legacy.close();
  }
  const historicalSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: historical.id, mediaItemId: movie.id,
    sourceIdentity: { kind: "main_feature" } });
  const db = new DatabaseSync(process.env.RIP_DVD_DATABASE_PATH);
  try {
    // Legacy snapshots can contain an independent Episode mapping on each archive generation.
    db.prepare(`INSERT INTO disc_selections
      (id,original_disc_archive_id,media_item_id,source_key,kind,title_number,created_at,updated_at)
      SELECT ?,?,?,source_key,kind,title_number,created_at,updated_at FROM disc_selections WHERE id=?`)
      .run(tvConflictId, tvRearchive, episodes[1].id, tvSelection.id);
    const historicalHash = `sha256:${"e".repeat(64)}`;
    db.prepare("UPDATE original_disc_archives SET fingerprint=? WHERE id=?").run(historicalHash, historical.id);
    db.prepare("UPDATE detected_discs SET fingerprint=? WHERE id=?").run(historicalHash, historicalDisc.id);
  } finally {
    db.close();
  }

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

  const artwork = await inspectDisc("artwork-upgrade", "Synthetic Artwork Feature");
  access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Artwork Feature",
    tmdbIdentity: { mediaType: "movie", tmdbId: 625 } });
  access.discInspections.clearCurrent({ opticalDriveId: artwork.drive.id });

  return {
    archiveId, featureLayoutTitleId: featureTitle.layoutTitleId,
    selectionId: selection.id, unprovedId: unproved.id, publishedJobId: published.id,
    queuedJobId: queued.id, catalogIds, artworkRecordId: artwork.inspection.discRecordId,
    tvSelectionId: tvSelection.id, tvConflictId, historicalSelectionId: historicalSelection.id,
  };
}

async function seedIntake() {
  const { disc, inspection } = await inspectDisc("fallback-work");
  return { detectedDiscId: disc.id, inspectionId: inspection.id };
}

try {
  console.log(JSON.stringify(await (process.argv[2] === "intake" ? seedIntake() : seedLegacy())));
} finally {
  access.close();
}
