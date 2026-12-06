import type { DiscCatalogLayout } from "../disc-catalog.js";
import type { DvdTitle } from "../dvd-scan.js";
import type { DiscRecordId } from "../types.js";
import { catalogDigest } from "./disc-catalog-roster.js";

export function catalogLayout(id: DiscRecordId, fingerprint: string, titles: readonly DvdTitle[]): DiscCatalogLayout {
  const ordered = titles.map((title) => ({
    ...title,
    audioStreams: [...title.audioStreams].sort((a, b) => a.id - b.id),
    subtitles: [...title.subtitles].sort((a, b) => a.id - b.id),
  })).sort((left, right) => left.number - right.number);
  const revision = catalogDigest(["dvd-catalog-layout-v1", id, fingerprint, ordered]);
  return { revision, titles: ordered.map((title) => ({ ...title, layoutTitleId: catalogDigest([revision, title.number]) })) };
}
