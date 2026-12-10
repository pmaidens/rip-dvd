import type { DataAccess } from "@rip-dvd/data-access";
import { createDvdMetadataFingerprint } from "@rip-dvd/data-access/dvd-metadata-fingerprint";
import { DVD_TITLE_MAP_SCHEMA_VERSION, type DvdAudioStream } from "@rip-dvd/data-access/dvd-scan";
import { beginSettledDiscInspectionForTest } from "@rip-dvd/data-access/test-support";

export function inspectSyntheticDvd(access: DataAccess, {
  driveName, durationSeconds = 2700, volumeLabel = "Synthetic feature disc", fingerprint: observedFingerprint,
  titleDurationsSeconds = [durationSeconds], titleChapters = [], titleAudioStreams = [], mediaCapacityBytes = 4096,
}: {
  driveName: string;
  durationSeconds?: number;
  volumeLabel?: string;
  fingerprint?: string;
  titleDurationsSeconds?: readonly number[];
  titleChapters?: readonly number[];
  titleAudioStreams?: readonly (readonly DvdAudioStream[])[];
  mediaCapacityBytes?: number;
}) {
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: `/dev/synthetic-${driveName}`, isEnabled: true, isPresent: true,
  });
  const titles = titleDurationsSeconds.map((durationSeconds, index) => ({
    number: index + 1, durationSeconds, chapters: titleChapters[index] ?? 2,
    audioStreams: titleAudioStreams[index] ?? [], subtitles: [],
  }));
  const fingerprint = observedFingerprint ?? createDvdMetadataFingerprint({
    sizeBytes: mediaCapacityBytes, volumeLabel, titles,
  });
  const settled = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id, mediaGeneration: `synthetic-insertion-${driveName}`, mediaCapacityBytes,
  });
  try {
    access.discInspections.record(settled.claim, {
      type: "metadata", volumeLabel, titleCount: titles.length, chapterCount: titles.reduce((total, title) => total + title.chapters, 0),
      audioStreamCount: titles.reduce((total, title) => total + title.audioStreams.length, 0),
      subtitleStreamCount: 0, totalBytes: mediaCapacityBytes,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel,
      scanData: { schemaVersion: DVD_TITLE_MAP_SCHEMA_VERSION, contentId: fingerprint, titles },
      sizeBytes: mediaCapacityBytes,
    });
    const inspection = access.discInspections.record(settled.claim, {
      type: "complete", detectedDiscId: disc.id, publishScanned: true,
    });
    return { drive, disc, inspection };
  } finally {
    settled.restoreSystemTime();
  }
}
