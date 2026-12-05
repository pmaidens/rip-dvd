import type { ArtworkCacheAccess, ArtworkVersion, TmdbIdentity } from "@rip-dvd/data-access";

import { downloadTmdbPreview, tmdbArtworkPermitted } from "./tmdb-artwork.js";
import { tmdbCredentialFromEnvironment } from "./tmdb-catalog-adapter.js";

const discoveryInterval = 30 * 24 * 60 * 60 * 1_000;

function available(version: ArtworkVersion) {
  const { versionId, contentType, width, height, provider, mediaType, tmdbId, kind, rendition, language } = version;
  return {
    state: "available" as const,
    media: { versionId, url: `/api/artwork/media/${versionId}`, contentType, width, height },
    provenance: { provider, subject: { mediaType, tmdbId }, kind, rendition, language },
  };
}

export async function resolveArtworkPreview(cache: ArtworkCacheAccess, subject: TmdbIdentity) {
  if (!tmdbArtworkPermitted()) return { state: "permission_unavailable" as const };

  const checkedAt = Date.now();
  const prior = cache.findPreview(subject);
  const version = prior?.version;
  const cached = version && await cache.hasFile(version.versionId) ? available(version) : null;
  const missing = Boolean(version && !cached);
  if (prior && !missing && checkedAt - prior.checkedAt < discoveryInterval) {
    return cached ?? { state: "no_asset" as const };
  }

  const credential = tmdbCredentialFromEnvironment();
  if (!credential) {
    return cached ?? { state: missing ? "missing_file" as const : "unconfigured" as const };
  }

  const result = await downloadTmdbPreview(subject, credential);
  try {
    if (result.state === "downloaded") {
      const published = await cache.publishVersion(result.input, result.bytes);
      cache.recordPreviewDiscovery(subject, checkedAt, published.versionId);
      return available(published);
    }
    if (result.state === "no_asset") cache.recordPreviewDiscovery(subject, checkedAt, null);
  } catch {
    return cached ?? { state: "cache_unavailable" as const };
  }
  return cached ?? { state: result.state === "no_asset" && missing ? "missing_file" as const : result.state };
}

export function readArtworkMedia(cache: ArtworkCacheAccess, versionId: string) {
  return tmdbArtworkPermitted() ? cache.readFile(versionId) : null;
}
