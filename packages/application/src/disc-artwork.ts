import {
  DiscArtworkConflictError,
  matchesArtworkPoster,
  type ArtworkChoice,
  type ArtworkVersion,
  type ArtworkCacheAccess,
  type ArtworkDefaultDiscoverySlot,
  type ArtworkDefaultSlot,
  type ArtworkDiscoveryResult,
  type DataAccess,
  type DiscRecordId,
} from "@rip-dvd/data-access";

import { availableArtwork, artworkDiscoveryInterval } from "./artwork-previews.js";
import { createTmdbDefaultArtworkLookup, downloadPinnedTmdbPoster, tmdbArtworkPermitted, type ArtworkRefreshFailure } from "./tmdb-artwork.js";
import { parseMutationKey } from "./mutation-key.js";
import { tmdbCredentialFromEnvironment } from "./tmdb-catalog-adapter.js";

export class InvalidArtworkInputError extends Error {}
type AvailableArtwork = ReturnType<typeof availableArtwork>;
type OptionsRefreshFailure = ArtworkRefreshFailure | "cache_unavailable";
type ArtworkAvailability = AvailableArtwork | {
  state: Exclude<ArtworkDiscoveryResult, "available" | "retained"> | ArtworkRefreshFailure | "missing_file" | "unconfigured" |
    "cache_unavailable" | "unidentified" | "unlinked_subject" | "permission_unavailable" | "generic";
};
type ArtworkWidthAvailability = ArtworkAvailability | { checked: ArtworkAvailability; approvedAsset?: string };

async function readCachedArtwork(cache: ArtworkCacheAccess, discovery: ReturnType<ArtworkCacheAccess["findDefault"]>):
Promise<ArtworkAvailability | null> {
  if (!discovery) return null;
  const { version, result } = discovery;
  if (version) {
    if (cache.isWithdrawn(version.providerAssetId)) return { state: "withdrawn" };
    return await cache.hasFile(version.versionId) ? availableArtwork(version) : { state: "missing_file" };
  }
  return { state: result === "available" || result === "retained" ? "missing_file" : result };
}

function cachedWidthAvailability(
  discovery: ReturnType<ArtworkCacheAccess["findDefault"]>, artwork: ArtworkAvailability | null,
): ArtworkWidthAvailability | null {
  if (!discovery || !artwork || discovery.result === "available" || artwork.state === "available") return artwork;
  return { checked: artwork, approvedAsset: discovery.version?.providerAssetId };
}

async function resolveAtWidth(
  cache: ArtworkCacheAccess,
  slot: ArtworkDefaultDiscoverySlot,
  width: number,
  discover: ReturnType<typeof createTmdbDefaultArtworkLookup>["download"] | undefined,
  refreshFailure: OptionsRefreshFailure | undefined,
): Promise<ArtworkWidthAvailability> {
  let cached: ArtworkAvailability | null = null;
  try {
    const checkedAt = Date.now();
    const prior = cache.findDefault(slot, width);
    cached = await readCachedArtwork(cache, prior);
    const cachedResult = cachedWidthAvailability(prior, cached);
    if (prior && cachedResult && checkedAt - prior.checkedAt < artworkDiscoveryInterval) return cachedResult;
    if (refreshFailure && cached?.state === "available") return cached;
    if (!discover) return cachedResult ?? { state: "unconfigured" };

    const rankedVersion = cached?.state === "available" && prior?.result !== "retained" ? prior?.version : null;
    const discovery = await discover(slot, width, {
      isWithdrawn: cache.isWithdrawn,
      cachedAsset: rankedVersion?.providerAssetId,
      findPriorVersion: async (matches) => {
        const retained = prior?.result === "retained" && cached?.state === "available" ? prior.version : null;
        if (retained && matches(retained)) return retained;
        const isUsable = async (version: ArtworkVersion) => matches(version) && await cache.hasFile(version.versionId);
        return findUsableDefault(cache, slot, width, isUsable, "all");
      },
      cachedOnly: refreshFailure !== undefined,
    });
    if (discovery.state === "downloaded" || discovery.state === "published") {
      const asset = discovery.state === "published" ? discovery.version.providerAssetId : discovery.input.providerAssetId;
      if (cache.isWithdrawn(asset)) return { state: "withdrawn" as const };
      const published = discovery.state === "published" ? discovery.version : await cache.publishVersion(discovery.input, discovery.bytes);
      if (refreshFailure) {
        // A usable image can cover this read while an incomplete ranking remains eligible for discovery.
        const current = await readCachedArtwork(cache, cache.findDefault(slot, width));
        if (current?.state === "available") return current;
        return await cache.hasFile(published.versionId) ? availableArtwork(published) : { state: "missing_file" };
      }
      cache.recordDefaultDiscovery(slot, { ...discovery.range, checkedAt, result: "available", versionId: published.versionId });
    } else if (!refreshFailure && (discovery.state === "no_asset" || discovery.state === "no_matching_language" ||
        discovery.state === "withdrawn" || discovery.state === "unsuitable")) {
      // A retained rendition was checked against this width's cached choices.
      const range = discovery.retainedVersion ? { minimumWidth: width, maximumWidth: width }
        : prior ?? discovery.range ?? { minimumWidth: 1, maximumWidth: Number.MAX_SAFE_INTEGER };
      const version = discovery.retainedVersion ?? (discovery.state === "no_matching_language" ? null : rankedVersion);
      cache.recordDefaultDiscovery(slot, {
        ...range, checkedAt, result: discovery.retainedVersion ? "retained" : discovery.state,
        versionId: version?.versionId ?? null,
      });
    } else {
      const latest = cache.findDefault(slot, width);
      const current = await readCachedArtwork(cache, latest);
      const checked = cachedWidthAvailability(latest, current);
      if (checked && "checked" in checked && checked.checked.state !== "no_asset") return checked;
      return current?.state === "available" || current?.state === "withdrawn" ? current : { state: refreshFailure ?? discovery.state };
    }
    // Another read may have committed a more recent discovery while we fetched.
    const latest = cache.findDefault(slot, width);
    const current = await readCachedArtwork(cache, latest) ?? { state: "cache_unavailable" };
    return { checked: current, approvedAsset: latest?.version?.providerAssetId };
  } catch {
    if (cached?.state === "available" && await cache.hasFile(cached.media.versionId).catch(() => false)) return cached;
    return { state: "cache_unavailable" };
  }
}

async function resolveDefault(
  cache: ArtworkCacheAccess, slot: ArtworkDefaultDiscoverySlot, width: number,
  discover?: ReturnType<typeof createTmdbDefaultArtworkLookup>["download"],
  refreshFailure?: OptionsRefreshFailure,
): Promise<ArtworkAvailability> {
  const preferred = await resolveAtWidth(cache, slot, width, discover, refreshFailure);
  if ("checked" in preferred) {
    if (preferred.checked.state === "available" || !preferred.approvedAsset) return preferred.checked;
    const rendition = await findUsableDefault(cache, slot, width, async (version) =>
      version.providerAssetId === preferred.approvedAsset && await cache.hasFile(version.versionId), "all");
    return rendition ? availableArtwork(rendition) : preferred.checked;
  }
  if (preferred.state === "available" || preferred.state === "no_matching_language") return preferred;
  const cached = await findUsableDefault(cache, slot, width, (version) => cache.hasFile(version.versionId));
  return cached ? availableArtwork(cached) : preferred;
}

async function findUsableDefault(
  cache: ArtworkCacheAccess,
  slot: ArtworkDefaultDiscoverySlot,
  width: number,
  isUsable: (version: ArtworkVersion) => Promise<boolean>,
  languageScope: "preferred" | "other" | "all" = "preferred",
) {
  try {
    for (const version of cache.findDefaultFallbacks(slot, width, languageScope)) {
      if (await isUsable(version).catch(() => false)) return version;
    }
  } catch {
    // A lookup failure leaves the original availability result intact.
  }
  return null;
}

function discoveryUnavailable(state: ArtworkAvailability["state"]) {
  return state === "unconfigured" || state === "cache_unavailable" || state === "provider_unavailable" ||
    state === "rate_limited" || state === "fetch_failed";
}

type ArtworkReadInput = { revision?: string; width?: string };

function recordId(id: string | undefined) {
  if (!id?.trim() || id.length > 256) throw new InvalidArtworkInputError("Provide a valid Disc Record ID.");
  return id as DiscRecordId;
}

function compositionPermitted() {
  return tmdbArtworkPermitted() && process.env.TMDB_ARTWORK_COMPOSITION_PERMISSION === "true";
}

function readArtworkContext(access: DataAccess, id: string | undefined, { revision, width }: ArtworkReadInput) {
  const discRecordId = recordId(id);
  if (revision !== undefined && (!/^\d+$/u.test(revision) || !Number.isSafeInteger(Number(revision)))) {
    throw new InvalidArtworkInputError("Provide a non-negative subject revision.");
  }
  if (width !== undefined && (!/^\d+$/u.test(width) || Number(width) < 1 || Number(width) > 2048)) {
    throw new InvalidArtworkInputError("Provide an artwork width between 1 and 2048 device pixels.");
  }
  const review = access.discArtwork.read(discRecordId);
  if (revision !== undefined && Number(revision) !== review.preference.subjectRevision) throw new DiscArtworkConflictError("ARTWORK_SUBJECT_CHANGED");
  const { identified, subject } = review;
  const blocked = !identified ? "unidentified" : !subject ? "unlinked_subject"
    : !compositionPermitted() ? "permission_unavailable" : null;
  const { language } = access.artworkLanguage.read();
  const credential = blocked ? null : tmdbCredentialFromEnvironment();
  const provider = subject && credential ? createTmdbDefaultArtworkLookup(subject, credential, language) : null;
  return { ...review, language, blocked, provider, posterWidth: width === undefined ? 704 : Number(width) } as const;
}

type ArtworkContext = ReturnType<typeof readArtworkContext>;

function assertCurrentArtwork(access: DataAccess, context: Pick<ArtworkContext, "preference" | "subject">) {
  const { preference, subject } = context;
  const current = access.discArtwork.read(preference.discRecordId);
  if (current.preference.subjectRevision !== preference.subjectRevision ||
      current.subject?.mediaType !== subject?.mediaType || current.subject?.tmdbId !== subject?.tmdbId) {
    throw new DiscArtworkConflictError("ARTWORK_SUBJECT_CHANGED");
  }
  if (current.preference.artworkRevision !== preference.artworkRevision) {
    throw new DiscArtworkConflictError("ARTWORK_REVISION_CHANGED");
  }
}

type ArtworkRestoration = {
  state: ArtworkRefreshFailure | "restored" | "different_bytes" | "unconfigured" | "cache_unavailable";
};

async function resolvePinnedPoster(
  cache: ArtworkCacheAccess, context: ArtworkContext, versionId: string, refreshFailure: OptionsRefreshFailure | undefined,
): Promise<{ poster: ArtworkAvailability; restoration?: ArtworkRestoration }> {
  const missing = { state: "missing_file" } as const;
  const withdrawn = { state: "withdrawn" } as const;
  try {
    const version = cache.findVersion(versionId);
    if (!version || !matchesArtworkPoster(version, context.subject, context.seasonNumber)) return { poster: missing };
    if (cache.isWithdrawn(version.providerAssetId)) return { poster: withdrawn };
    if (await cache.hasFile(versionId)) return { poster: availableArtwork(version) };
    // A metadata outage can leave the exact rendition available from the CDN.
    if (refreshFailure === "rate_limited" || !context.provider) {
      return { poster: missing, restoration: { state: refreshFailure === "rate_limited" ? refreshFailure : "unconfigured" } };
    }

    const download = await downloadPinnedTmdbPoster(version);
    if (cache.isWithdrawn(version.providerAssetId)) return { poster: withdrawn };
    if (download.state !== "downloaded") {
      return { poster: missing, restoration: { state: download.state === "rate_limited" ? "rate_limited" : "fetch_failed" } };
    }
    const restore = await cache.restoreVersion(version, download.bytes);
    if (restore === "restored" && await cache.hasFile(versionId)) {
      return { poster: availableArtwork(version), restoration: { state: "restored" } };
    }
    if (cache.isWithdrawn(version.providerAssetId)) return { poster: withdrawn };
    return { poster: missing, restoration: { state: restore === "different_bytes" ? restore : "cache_unavailable" } };
  } catch {
    return { poster: { state: "cache_unavailable" } };
  }
}

async function resolveArtwork(cache: ArtworkCacheAccess, context: ArtworkContext, refreshFailure?: OptionsRefreshFailure) {
  const { preference, subject, seasonNumber, posterWidth, language, blocked } = context;
  const choice = preference.choice.kind === "default" ? { ...preference.choice, language } : preference.choice;
  const response = (poster: ArtworkAvailability, logo: ArtworkAvailability, restoration: ArtworkRestoration | null = null) => ({
    ...preference, choice, poster, logo, restoration, fallbackReason: poster.state === "available" ? null : poster.state,
    rendered: {
      posterVersionId: poster.state === "available" ? poster.media.versionId : null,
      logoVersionId: poster.state === "available" && logo.state === "available" ? logo.media.versionId : null,
    },
  });
  if (choice.kind === "generic") return response({ state: "generic" }, { state: "generic" });
  if (blocked || !subject) {
    const unavailable = { state: blocked ?? "unlinked_subject" } as const;
    return response(unavailable, unavailable);
  }

  const resolveSlot = (slot: ArtworkDefaultSlot, width: number) =>
    resolveDefault(cache, { ...slot, preferredLanguage: language }, width, context.provider?.download, refreshFailure);
  async function readPrior(slot: ArtworkDefaultSlot, width: number) {
    const version = await findUsableDefault(
      cache, { ...slot, preferredLanguage: language }, width, (candidate) => cache.hasFile(candidate.versionId), "other",
    );
    return version ? availableArtwork(version) : null;
  }
  const logoSlot = { ...subject, kind: "logo" as const };
  async function resolveLogo() {
    const width = Math.ceil(posterWidth * 0.68);
    const logo = await resolveSlot(logoSlot, width);
    return discoveryUnavailable(logo.state) ? await readPrior(logoSlot, width) ?? logo : logo;
  }
  if (choice.kind === "poster") {
    const { poster, restoration } = await resolvePinnedPoster(cache, context, choice.versionId, refreshFailure);
    return response(poster, poster.state === "available" ? await resolveLogo() : { state: poster.state }, restoration);
  }

  const showPoster = { ...subject, kind: "poster" as const };
  async function resolveAutomaticPoster() {
    if (refreshFailure) {
      const previous = await resolvePoster(showPoster, seasonNumber,
        (slot) => resolveDefault(cache, { ...slot, preferredLanguage: language }, posterWidth));
      if (previous.state === "available") return previous;
    }
    // Provider failures leave the selected language eligible for discovery on the next read.
    return resolvePoster(showPoster, seasonNumber, (slot) => resolveSlot(slot, posterWidth),
      (slot) => readPrior(slot, posterWidth));
  }
  const [poster, logo] = await Promise.all([resolveAutomaticPoster(), resolveLogo()]);
  return response(poster, logo);
}

export async function resolveDiscArtwork(access: DataAccess, id: string | undefined, input: ArtworkReadInput = {}) {
  const context = readArtworkContext(access, id, input);
  const artwork = await resolveArtwork(access.artworkCache, context);
  assertCurrentArtwork(access, context);
  return artwork;
}

export type ResolvedDiscArtwork = Awaited<ReturnType<typeof resolveDiscArtwork>>;

async function discoverPosterOptions(cache: ArtworkCacheAccess, context: ArtworkContext, subject: NonNullable<ArtworkContext["subject"]>) {
  const { provider, seasonNumber, posterWidth } = context;
  const versions: ArtworkVersion[] = [];
  let state: "checked" | "unconfigured" | "cache_unavailable" | ArtworkRefreshFailure = provider ? "checked" : "unconfigured";
  if (provider) {
    let publishFailed = false;
    // Give the chosen Season's posters first place, with Show posters also eligible.
    for (const season of seasonNumber === null ? [undefined] : [seasonNumber, undefined]) {
      const result = await provider.visitPosters(season, posterWidth, cache.isWithdrawn, async ({ input, bytes }) => {
        try {
          return await cache.publishVersion(input, bytes);
        } catch {
          if (!cache.isWithdrawn(input.providerAssetId)) publishFailed = true;
          return null;
        }
      });
      versions.push(...result.versions);
      if (result.state !== "checked") state = result.state;
      if (result.state === "rate_limited") break;
    }
    if (state === "checked" && publishFailed) state = "cache_unavailable";
  }
  const byAsset = new Map<string, AvailableArtwork>();
  const cached = cache.findPosterVersions(subject, seasonNumber).sort((left, right) =>
    Number(right.width >= posterWidth) - Number(left.width >= posterWidth) ||
    Math.abs(left.width - posterWidth) - Math.abs(right.width - posterWidth));
  for (const version of [...versions, ...cached]) {
    if (!byAsset.has(version.providerAssetId) && await cache.hasFile(version.versionId).catch(() => false)) {
      byAsset.set(version.providerAssetId, availableArtwork(version));
    }
  }
  return { state, options: [...byAsset.values()] };
}

export async function readArtworkOptions(access: DataAccess, id: string | undefined, input: ArtworkReadInput = {}) {
  const context = readArtworkContext(access, id, input);
  const { artworkCache } = access;
  const { state, options } = !context.blocked && context.subject
    ? await discoverPosterOptions(artworkCache, context, context.subject)
    : { state: context.blocked ?? "unlinked_subject" as const, options: [] as AvailableArtwork[] };
  const refreshFailure = state === "rate_limited" || state === "provider_unavailable" ||
    state === "fetch_failed" || state === "cache_unavailable" ? state : undefined;
  const artwork = await resolveArtwork(artworkCache, context, refreshFailure);
  // Show the exact effective version too, even if discovery found new bytes for its asset.
  if (artwork.poster.state === "available" && !options.some(({ media }) => media.versionId === artwork.rendered.posterVersionId)) {
    options.unshift(artwork.poster);
  }
  assertCurrentArtwork(access, context);
  return { ...artwork, discovery: { state }, options };
}

export type ArtworkOptions = Awaited<ReturnType<typeof readArtworkOptions>>;
export type ArtworkChangeAction = "select" | "use-generic" | "reset";

export function changeDiscArtwork(
  access: DataAccess, id: string | undefined, action: ArtworkChangeAction, input: Record<string, unknown>,
) {
  const discRecordId = recordId(id);
  const mutationKey = parseMutationKey(input.mutationKey);
  const { expectedSubjectRevision, expectedArtworkRevision, versionId, ...remaining } = input;
  if (Object.keys(remaining).some((field) => field !== "mutationKey") ||
      typeof expectedSubjectRevision !== "number" || !Number.isSafeInteger(expectedSubjectRevision) || expectedSubjectRevision < 0 ||
      typeof expectedArtworkRevision !== "number" || !Number.isSafeInteger(expectedArtworkRevision) || expectedArtworkRevision < 0) {
    throw new InvalidArtworkInputError("Provide the reviewed subject and artwork revisions.");
  }
  let choice: ArtworkChoice;
  if (action === "select") {
    if (typeof versionId !== "string" || !/^[a-f0-9]{64}$/u.test(versionId)) {
      throw new InvalidArtworkInputError("Provide the exact artwork version ID.");
    }
    choice = { kind: "poster", versionId };
  } else {
    if ("versionId" in input) throw new InvalidArtworkInputError("Only a poster selection takes a version ID.");
    choice = { kind: action === "use-generic" ? "generic" : "default" };
  }
  return access.discArtwork.save({ discRecordId, mutationKey, expectedSubjectRevision, expectedArtworkRevision, choice }, compositionPermitted());
}

async function resolvePoster(
  showPoster: ArtworkDefaultSlot, seasonNumber: number | null,
  resolve: (slot: ArtworkDefaultSlot) => Promise<ArtworkAvailability>,
  readPrior?: (slot: ArtworkDefaultSlot) => Promise<AvailableArtwork | null>,
): Promise<ArtworkAvailability> {
  const seasonSlot = seasonNumber === null ? null : { ...showPoster, seasonNumber };
  const season = seasonSlot && await resolve(seasonSlot);
  if (season?.state === "available") return season;
  const show = await resolve(showPoster);
  if (show.state === "available") return show;
  if (readPrior) {
    if (seasonSlot && season && discoveryUnavailable(season.state)) {
      const cached = await readPrior(seasonSlot);
      if (cached) return cached;
    }
    if (discoveryUnavailable(show.state)) {
      const cached = await readPrior(showPoster);
      if (cached) return cached;
    }
  }
  return season && season.state !== "no_asset" ? season : show;
}

export async function readCachedDiscOutcomeArtwork(access: DataAccess, discRecordId: DiscRecordId, preferredLanguage: string) {
  if (!tmdbArtworkPermitted()) return null;
  try {
    const review = access.discArtwork.read(discRecordId);
    const { subject, seasonNumber, preference } = review;
    if (!subject || preference.choice.kind === "generic") return null;
    const showPoster = { ...subject, kind: "poster" as const };
    const cache = access.artworkCache;
    async function isUsable(version: ArtworkVersion) {
      // The media route verifies the bytes. Overview polling only needs file presence.
      return !cache.isWithdrawn(version.providerAssetId) &&
        await cache.hasLocalFile(version.versionId).catch(() => false) && !cache.isWithdrawn(version.providerAssetId);
    }
    async function readPoster() {
      if (preference.choice.kind === "poster") {
        const pinned = cache.findVersion(preference.choice.versionId);
        return pinned && matchesArtworkPoster(pinned, subject, seasonNumber) && await isUsable(pinned) ? availableArtwork(pinned) : null;
      }
      // A 40 CSS pixel thumbnail can reuse a cached rendition at up to 3× density.
      for (const scope of ["preferred", "other"] as const) {
        const poster = await resolvePoster(showPoster, seasonNumber, async (slot) => {
          const version = await findUsableDefault(cache, { ...slot, preferredLanguage }, 120, isUsable, scope);
          return version ? availableArtwork(version) : { state: "no_asset" };
        });
        if (poster.state === "available") return poster;
      }
      const preview = cache.findPreview(showPoster)?.version;
      return preview && await isUsable(preview) ? availableArtwork(preview) : null;
    }
    const poster = await readPoster();
    if (!poster) return null;
    assertCurrentArtwork(access, review);
    const { versionId, url } = poster.media;
    return { versionId, url };
  } catch {
    return null;
  }
}
