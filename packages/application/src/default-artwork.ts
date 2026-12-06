import {
  RecordNotFoundError,
  type ArtworkCacheAccess,
  type ArtworkDefaultSlot,
  type ArtworkDiscoveryResult,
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

async function resolveDefault(
  cache: ArtworkCacheAccess,
  slot: ArtworkDefaultSlot,
  discover: ReturnType<typeof createTmdbDefaultArtworkLookup> | null,
): Promise<ArtworkAvailability> {
  let cached: AvailableArtwork | null = null;
  try {
    const checkedAt = Date.now();
    const prior = cache.findDefault(slot);
    const version = prior?.version;
    const withdrawn = version && cache.isWithdrawn(version.providerAssetId);
    cached = version && !withdrawn && await cache.hasFile(version.versionId) ? availableArtwork(version) : null;
    const fallback = withdrawn ? "withdrawn" : version && !cached ? "missing_file" : null;
    if (prior && checkedAt - prior.checkedAt < artworkDiscoveryInterval) {
      return cached ?? { state: fallback ?? (prior.result === "available" ? "missing_file" : prior.result) };
    }
    if (!discover) return cached ?? { state: fallback ?? "unconfigured" as const };

    const discovery = await discover(slot, cache.isWithdrawn, cached ? version?.providerAssetId : undefined);
    if (discovery.state === "downloaded") {
      if (cache.isWithdrawn(discovery.input.providerAssetId)) return { state: "withdrawn" as const };
      const published = await cache.publishVersion(discovery.input, discovery.bytes);
      cache.recordDefaultDiscovery(slot, { checkedAt, result: "available", versionId: published.versionId });
      return cache.isWithdrawn(published.providerAssetId) ? { state: "withdrawn" as const } : availableArtwork(published);
    }
    if (discovery.state === "no_asset" || discovery.state === "withdrawn" || discovery.state === "unsuitable") {
      cache.recordDefaultDiscovery(slot, { checkedAt, result: discovery.state, versionId: null });
    }
    if (version && cache.isWithdrawn(version.providerAssetId)) return { state: "withdrawn" as const };
    const state = discovery.state === "no_asset" && fallback ? fallback : discovery.state;
    return cached ?? { state };
  } catch {
    return cached ?? { state: "cache_unavailable" };
  }
}

export async function readDefaultArtwork(access: DataAccess, id: string | undefined, revision: string | undefined) {
  if (!id?.trim() || id.length > 256) throw new InvalidArtworkInputError("Provide a valid Disc Record ID.");
  if (revision !== undefined && (!/^\d+$/u.test(revision) || !Number.isSafeInteger(Number(revision)))) {
    throw new InvalidArtworkInputError("Provide a non-negative subject revision.");
  }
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
  const showPoster = { ...subject, kind: "poster" as const };
  async function resolvePoster() {
    if (identity?.seasonNumber != null) {
      const season = await resolveDefault(cache, { ...showPoster, seasonNumber: identity.seasonNumber }, discover);
      if (season.state === "available") return season;
      const show = await resolveDefault(cache, showPoster, discover);
      return show.state === "available" || season.state === "no_asset" ? show : season;
    }
    return resolveDefault(cache, showPoster, discover);
  }
  const [poster, logo] = await Promise.all([
    resolvePoster(), resolveDefault(cache, { ...subject, kind: "logo" }, discover),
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
