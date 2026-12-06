import {
  RecordNotFoundError,
  type ArtworkCacheAccess,
  type ArtworkDefaultSlot,
  type ArtworkDiscoveryResult,
  type ArtworkVersion,
  type DataAccess,
  type DiscIdentificationSubject,
  type DiscRecordId,
} from "@rip-dvd/data-access";

import { availableArtwork, artworkDiscoveryInterval } from "./artwork-previews.js";
import { createTmdbDefaultArtworkLookup, tmdbArtworkPermitted, type ArtworkRefreshFailure } from "./tmdb-artwork.js";
import { tmdbCredentialFromEnvironment } from "./tmdb-catalog-adapter.js";

export class InvalidArtworkInputError extends Error {}
export class ArtworkSubjectChangedError extends Error {
  constructor() {
    super("Disc Identification changed. Read artwork for the current subject revision.");
  }
}

function readSubject(access: DataAccess, subject: DiscIdentificationSubject | undefined) {
  if (!subject) return null;
  if (subject.source === "tmdb") return { mediaType: subject.kind, tmdbId: subject.id };
  const linked = access.catalog.findTmdbIdentityByMediaItemId(subject.id);
  return linked?.mediaType === subject.kind ? linked : null;
}

type AvailableArtwork = ReturnType<typeof availableArtwork>;
type ArtworkAvailability = AvailableArtwork | {
  state: Exclude<ArtworkDiscoveryResult, "available"> | ArtworkRefreshFailure | "missing_file" | "unconfigured" |
    "cache_unavailable" | "unidentified" | "unlinked_subject" | "permission_unavailable";
};

async function readCachedArtwork(cache: ArtworkCacheAccess, discovery: ReturnType<ArtworkCacheAccess["findDefault"]>):
Promise<ArtworkAvailability | null> {
  if (!discovery) return null;
  const { version, result } = discovery;
  if (version) {
    if (cache.isWithdrawn(version.providerAssetId)) return { state: "withdrawn" };
    return await cache.hasFile(version.versionId) ? availableArtwork(version) : { state: "missing_file" };
  }
  return { state: result === "available" ? "missing_file" : result };
}

async function resolveAtWidth(
  cache: ArtworkCacheAccess,
  slot: ArtworkDefaultSlot,
  width: number,
  discover: ReturnType<typeof createTmdbDefaultArtworkLookup> | null,
): Promise<ArtworkAvailability> {
  let cached: ArtworkAvailability | null = null;
  try {
    const checkedAt = Date.now();
    const prior = cache.findDefault(slot, width);
    cached = await readCachedArtwork(cache, prior);
    if (prior && cached && checkedAt - prior.checkedAt < artworkDiscoveryInterval) {
      return cached;
    }
    if (!discover) return cached ?? { state: "unconfigured" };

    const discovery = await discover(slot, width, cache.isWithdrawn,
      cached?.state === "available" ? prior?.version?.providerAssetId : undefined);
    if (discovery.state === "downloaded") {
      if (cache.isWithdrawn(discovery.input.providerAssetId)) return { state: "withdrawn" as const };
      const published = await cache.publishVersion(discovery.input, discovery.bytes);
      cache.recordDefaultDiscovery(slot, { ...discovery.range, checkedAt, result: "available", versionId: published.versionId });
    } else if (discovery.state === "no_asset" || discovery.state === "withdrawn" || discovery.state === "unsuitable") {
      const { minimumWidth, maximumWidth } = prior ?? discovery.range ?? { minimumWidth: 1, maximumWidth: Number.MAX_SAFE_INTEGER };
      cache.recordDefaultDiscovery(slot, { minimumWidth, maximumWidth, checkedAt, result: discovery.state, versionId: null });
    } else {
      const current = await readCachedArtwork(cache, cache.findDefault(slot, width));
      return current?.state === "available" || current?.state === "withdrawn" ? current : { state: discovery.state };
    }
    // Another read may have committed a more recent discovery while we fetched.
    return await readCachedArtwork(cache, cache.findDefault(slot, width)) ?? { state: "cache_unavailable" };
  } catch {
    if (cached?.state === "available" && await cache.hasFile(cached.media.versionId).catch(() => false)) return cached;
    return { state: "cache_unavailable" };
  }
}

async function resolveDefault(
  cache: ArtworkCacheAccess, slot: ArtworkDefaultSlot, width: number,
  discover: ReturnType<typeof createTmdbDefaultArtworkLookup> | null,
): Promise<ArtworkAvailability> {
  const preferred = await resolveAtWidth(cache, slot, width, discover);
  if (preferred.state === "available") return preferred;
  try {
    for (const version of cache.findDefaultFallbacks(slot, width)) {
      if (await cache.hasFile(version.versionId).catch(() => false)) return availableArtwork(version);
    }
  } catch {
    // A fallback cache failure leaves the preferred rendition's reason intact.
  }
  return preferred;
}

async function resolvePoster(
  showPoster: ArtworkDefaultSlot, seasonNumber: number | null,
  resolve: (slot: ArtworkDefaultSlot) => Promise<ArtworkAvailability>,
): Promise<ArtworkAvailability> {
  if (seasonNumber !== null) {
    const season = await resolve({ ...showPoster, seasonNumber });
    if (season.state === "available") return season;
    const show = await resolve(showPoster);
    return show.state === "available" || season.state === "no_asset" ? show : season;
  }
  return resolve(showPoster);
}

export async function readCachedDiscOutcomeArtwork(access: DataAccess, discRecordId: DiscRecordId) {
  if (!tmdbArtworkPermitted()) return null;
  try {
    const decision = access.discIdentification.find(discRecordId);
    const subject = readSubject(access, decision?.identity?.subject);
    if (!decision?.identity || !subject) return null;
    const cache = access.artworkCache;
    async function isUsable(version: ArtworkVersion) {
      // The media route verifies the bytes. Overview polling only needs file presence.
      return !cache.isWithdrawn(version.providerAssetId) &&
        await cache.hasLocalFile(version.versionId).catch(() => false) && !cache.isWithdrawn(version.providerAssetId);
    }
    const poster = await resolvePoster({ ...subject, kind: "poster" }, decision.identity.seasonNumber, async (slot) => {
      // A 40 CSS pixel thumbnail can reuse existing renditions at up to 3× density.
      for (const version of cache.findDefaultFallbacks(slot, 120)) {
        if (await isUsable(version)) return availableArtwork(version);
      }
      return { state: "no_asset" };
    });
    let artwork = poster.state === "available" ? poster : null;
    if (!artwork) {
      const preview = cache.findPreview(subject)?.version;
      if (preview && await isUsable(preview)) artwork = availableArtwork(preview);
    }
    if (!artwork || access.discIdentification.find(discRecordId)?.subjectRevision !== decision.subjectRevision) {
      return null;
    }
    const { versionId, url } = artwork.media;
    return { versionId, url };
  } catch {
    return null;
  }
}

export async function readDefaultArtwork(
  access: DataAccess, id: string | undefined, { revision, width }: { revision?: string; width?: string } = {},
) {
  if (!id?.trim() || id.length > 256) throw new InvalidArtworkInputError("Provide a valid Disc Record ID.");
  if (revision !== undefined && (!/^\d+$/u.test(revision) || !Number.isSafeInteger(Number(revision)))) {
    throw new InvalidArtworkInputError("Provide a non-negative subject revision.");
  }
  if (width !== undefined && (!/^\d+$/u.test(width) || Number(width) < 1 || Number(width) > 2048)) {
    throw new InvalidArtworkInputError("Provide an artwork width between 1 and 2048 device pixels.");
  }
  const posterWidth = width === undefined ? 704 : Number(width);
  const logoWidth = Math.ceil(posterWidth * 0.68);
  const discRecordId = id as DiscRecordId;
  const decision = access.discIdentification.find(discRecordId);
  if (!decision) throw new RecordNotFoundError("Disc Record", discRecordId);
  const { identity, subjectRevision } = decision;
  if (revision !== undefined && Number(revision) !== subjectRevision) throw new ArtworkSubjectChangedError();

  const language = "en";
  const response = { schemaVersion: 1 as const, discRecordId, subjectRevision, choice: { kind: "default" as const, language } };
  const subject = readSubject(access, identity?.subject);
  if (!identity || !subject || !tmdbArtworkPermitted() || process.env.TMDB_ARTWORK_COMPOSITION_PERMISSION !== "true") {
    const state: ArtworkAvailability["state"] = !identity ? "unidentified" : !subject ? "unlinked_subject" : "permission_unavailable";
    return { ...response, poster: { state }, logo: { state }, rendered: { posterVersionId: null, logoVersionId: null } };
  }

  const credential = tmdbCredentialFromEnvironment();
  const discover = credential ? createTmdbDefaultArtworkLookup(subject, credential, language) : null;
  const cache = access.artworkCache;
  const [poster, logo] = await Promise.all([
    resolvePoster({ ...subject, kind: "poster" }, identity.seasonNumber, (slot) => resolveDefault(cache, slot, posterWidth, discover)),
    resolveDefault(cache, { ...subject, kind: "logo" }, logoWidth, discover),
  ]);
  if (access.discIdentification.find(discRecordId)?.subjectRevision !== subjectRevision) {
    throw new ArtworkSubjectChangedError();
  }
  return {
    ...response, poster, logo,
    rendered: {
      posterVersionId: poster.state === "available" ? poster.media.versionId : null,
      logoVersionId: poster.state === "available" && logo.state === "available" ? logo.media.versionId : null,
    },
  };
}

export type DefaultArtwork = Awaited<ReturnType<typeof readDefaultArtwork>>;
