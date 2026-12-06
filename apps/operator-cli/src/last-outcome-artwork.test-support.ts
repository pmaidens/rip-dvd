import type { DataAccess, DiscRecordId } from "@rip-dvd/data-access";

const posterBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mMwqiwEAAH9AR1GV+5fAAAAAElFTkSuQmCC", "base64",
);

export function identifySyntheticOutcomeDisc(access: DataAccess, discRecordId: DiscRecordId, tmdbId: number) {
  const review = {
    discRecordId, expectedDecisionRevision: 0, queryId: "synthetic-outcome-lookup", title: "Synthetic prior feature",
    subject: { kind: "movie", source: "tmdb", id: tmdbId } as const,
  };
  access.discIdentification.save({
    discRecordId, mutationKey: `synthetic-outcome-identity-${discRecordId}`, expectedDecisionRevision: 0,
    identity: { kind: "movie", title: review.title, seasonNumber: null, subject: review.subject },
    candidateReview: { queryId: review.queryId, token: access.discIdentification.signCandidate(review) },
  });
}

export async function cacheSyntheticOutcomePoster(
  access: DataAccess, tmdbId: number, { bytes = posterBytes, preview = false }: { bytes?: Uint8Array; preview?: boolean } = {},
) {
  const slot = { mediaType: "movie", tmdbId, kind: "poster" } as const;
  const version = await access.artworkCache.publishVersion({
    ...slot, provider: "tmdb", providerAssetId: `/synthetic-outcome-${tmdbId}.png`,
    rendition: "w154", language: "en", contentType: "image/png", width: 154, height: 231,
  }, bytes);
  if (preview) {
    access.artworkCache.recordPreviewDiscovery({ mediaType: slot.mediaType, tmdbId }, 1, version.versionId);
  } else {
    access.artworkCache.recordDefaultDiscovery({ ...slot, preferredLanguage: "en" }, {
      minimumWidth: 1, maximumWidth: 154, checkedAt: 1, result: "available", versionId: version.versionId,
    });
  }
  return version;
}
