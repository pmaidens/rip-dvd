import type { DataAccess } from "@rip-dvd/data-access";
import type { DvdAudioStream } from "@rip-dvd/data-access/dvd-scan";

import { inspectSyntheticDvd } from "./disc-record.test-support.js";

export function seedMovie(access: DataAccess, title: string, {
  mediaCapacityBytes, titleDurationsSeconds = [2500, 45], titleChapters, titleAudioStreams,
}: { mediaCapacityBytes?: number; titleDurationsSeconds?: readonly number[]; titleChapters?: readonly number[];
  titleAudioStreams?: readonly (readonly DvdAudioStream[])[] } = {}) {
  const { drive, disc, inspection } = inspectSyntheticDvd(access, {
    driveName: title.toLowerCase().replaceAll(" ", "-"), volumeLabel: title, titleDurationsSeconds, titleChapters,
    titleAudioStreams, mediaCapacityBytes,
  });
  const id = inspection.discRecordId!;
  access.discIdentification.save({ discRecordId: id, mutationKey: `identify-${id}`, expectedDecisionRevision: 0,
    identity: { kind: "movie", title, seasonNumber: null } });
  const movie = access.catalog.createMediaItem({ kind: "movie", title });
  const state = access.discCatalog.read(id);
  const [feature, extra] = state.layout!.titles;
  const complete = (intent: "save_draft" | "complete", mutationKey: string) => access.discCatalog.save({
    discRecordId: id, mutationKey, kind: "movie", intent, expected: access.discCatalog.read(id).expected,
    subject: { mediaItemId: movie.id },
    edits: [{ action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
      target: { identifiedMovie: true } }, { action: "dismiss", layoutTitleId: extra!.layoutTitleId, reason: "Menu" }],
  });
  return { id, drive, disc, inspection, movie, complete };
}
