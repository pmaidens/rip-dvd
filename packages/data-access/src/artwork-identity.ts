import type { ArtworkDefaultSlot, TmdbIdentity } from "./types.js";

export function matchesArtworkPoster(
  version: ArtworkDefaultSlot,
  subject: TmdbIdentity | null,
  seasonNumber: number | null,
) {
  return version.kind === "poster" && version.mediaType === subject?.mediaType && version.tmdbId === subject.tmdbId &&
    (version.seasonNumber == null || version.seasonNumber === seasonNumber);
}
