import { setTimeout } from "node:timers/promises";
import type { DataAccess, OpticalDriveId } from "@rip-dvd/data-access";

export async function inspectDvd(access: DataAccess, opticalDriveId: OpticalDriveId, volumeLabel: string, durationSeconds: number,
  mediaCapacityBytes = 4096, chapters = 2, titleCount = 1) {
  const observation = { opticalDriveId, mediaGeneration: `synthetic-${durationSeconds}`, mediaCapacityBytes };
  let { claim } = access.discInspections.beginOrResume(observation);
  if (!claim) throw new Error("Missing Disc Inspection claim");
  for (let count = 0; count < 2; count += 1) {
    await setTimeout(2505);
    claim = access.discInspections.recordSettlingObservation(claim, observation).claim;
  }
  const titles = Array.from({ length: titleCount }, (_, index) =>
    ({ number: index + 1, durationSeconds, chapters, audioStreams: [], subtitles: [] }));
  const { createDvdMetadataFingerprint } = await import("@rip-dvd/data-access/dvd-metadata-fingerprint");
  const fingerprint = createDvdMetadataFingerprint({ sizeBytes: observation.mediaCapacityBytes, volumeLabel, titles });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId, discKind: "dvd", fingerprint, volumeLabel,
    scanData: { schemaVersion: 2, contentId: fingerprint, titles },
  });
  access.discInspections.record(claim, {
    type: "metadata", volumeLabel, titleCount, chapterCount: chapters * titleCount, audioStreamCount: 0, subtitleStreamCount: 0,
    totalBytes: observation.mediaCapacityBytes,
  });
  const inspection = access.discInspections.record(claim, { type: "complete", detectedDiscId: disc.id, publishScanned: true });
  return { disc, inspection };
}
