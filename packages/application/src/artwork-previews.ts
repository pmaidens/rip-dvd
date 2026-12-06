import type { ArtworkCacheAccess, ArtworkVersion, TmdbIdentity } from "@rip-dvd/data-access";

import { downloadTmdbPreview, tmdbArtworkPermitted } from "./tmdb-artwork.js";
import { tmdbCredentialFromEnvironment } from "./tmdb-catalog-adapter.js";

export const artworkDiscoveryInterval = 30 * 24 * 60 * 60 * 1_000;

export function availableArtwork(version: ArtworkVersion) {
  const { versionId, contentType, width, height, provider, mediaType, tmdbId, kind, rendition, language, seasonNumber } = version;
  return {
    state: "available" as const,
    media: { versionId, url: `/api/artwork/media/${versionId}`, contentType, width, height },
    provenance: { provider, subject: { mediaType, tmdbId, ...(seasonNumber == null ? {} : { seasonNumber }) }, kind, rendition, language },
  };
}

export async function resolveArtworkPreview(cache: ArtworkCacheAccess, subject: TmdbIdentity) {
  if (!tmdbArtworkPermitted()) return { state: "permission_unavailable" as const };

  const checkedAt = Date.now();
  const prior = cache.findPreview(subject);
  const version = prior?.version;
  const withdrawn = version && cache.isWithdrawn(version.providerAssetId);
  const cached = version && !withdrawn && await cache.hasFile(version.versionId) ? availableArtwork(version) : null;
  const missing = Boolean(version && !withdrawn && !cached);
  if (prior && !missing && checkedAt - prior.checkedAt < artworkDiscoveryInterval) {
    return cached ?? { state: withdrawn ? "withdrawn" as const : "no_asset" as const };
  }

  const credential = tmdbCredentialFromEnvironment();
  if (!credential) {
    return cached ?? { state: withdrawn ? "withdrawn" as const : missing ? "missing_file" as const : "unconfigured" as const };
  }

  const result = await downloadTmdbPreview(subject, credential, cache.isWithdrawn);
  try {
    if (result.state === "downloaded") {
      if (cache.isWithdrawn(result.input.providerAssetId)) return { state: "withdrawn" as const };
      const published = await cache.publishVersion(result.input, result.bytes);
      cache.recordPreviewDiscovery(subject, checkedAt, published.versionId);
      return availableArtwork(published);
    }
    if (result.state === "no_asset" || (withdrawn && result.state === "withdrawn")) {
      cache.recordPreviewDiscovery(subject, checkedAt, null);
    }
  } catch {
    return cached ?? { state: "cache_unavailable" as const };
  }
  return cached ?? { state: withdrawn ? "withdrawn" as const :
    result.state === "no_asset" && missing ? "missing_file" as const : result.state };
}

export function readArtworkMedia(cache: ArtworkCacheAccess, versionId: string) {
  return tmdbArtworkPermitted() ? cache.readFile(versionId) : null;
}
