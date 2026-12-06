import type { ArtworkImageContentType, ArtworkVersion, ArtworkVersionInput, ArtworkWidthRange, TmdbIdentity } from "@rip-dvd/data-access";

import { createTmdbRequest, TmdbRequestError, type TmdbCredential } from "./tmdb-catalog-adapter.js";

const imageBase = "https://image.tmdb.org/t/p/";
// The dialog uses a 48 CSS pixel preview at up to twice the pixel density.
const previewWidth = 96;
const imagePath = /^\/[\w-]{1,200}\.(?:jpe?g|png|webp)$/u;
const imageContentTypes = new Map<string, ArtworkImageContentType>([
  ["jpeg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"],
]);

export function tmdbArtworkPermitted() {
  return process.env.TMDB_ARTWORK_PERMISSION === "true";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function configuredRendition(config: unknown, kind: ArtworkVersionInput["kind"], requiredWidth: number) {
  const images = object(object(config)?.images);
  const sizes: unknown = kind === "poster" ? images?.poster_sizes : images?.logo_sizes;
  if (images?.secure_base_url !== imageBase || !Array.isArray(sizes)) {
    throw new Error("Invalid TMDB image configuration.");
  }
  const widths = sizes.flatMap((size) => typeof size === "string" && /^w[1-9]\d{0,4}$/u.test(size)
    ? [Number(size.slice(1))] : []);
  const smallest = Math.min(...widths.filter((width) => width >= requiredWidth));
  if (Number.isFinite(smallest)) {
    return { rendition: `w${smallest}`, minimumWidth: Math.max(0, ...widths.filter((width) => width < smallest)) + 1,
      maximumWidth: smallest };
  }
  if (sizes.includes("original")) {
    return { rendition: "original", minimumWidth: Math.max(0, ...widths) + 1, maximumWidth: Number.MAX_SAFE_INTEGER };
  }
  throw new Error("No suitable TMDB artwork rendition is configured.");
}

function posterLanguage(details: Record<string, unknown>, asset: string) {
  const posters = object(details.images)?.posters;
  if (!Array.isArray(posters)) return null;
  const match = posters.map(object).find((poster) => poster?.file_path === asset);
  const language = match?.iso_639_1;
  return typeof language === "string" && /^[a-z]{2}$/u.test(language) ? language : null;
}

export type ArtworkRefreshFailure = "provider_unavailable" | "rate_limited" | "fetch_failed";

type DownloadedArtwork = { state: "downloaded"; input: ArtworkVersionInput; bytes: Uint8Array };
type PublishedArtwork = { state: "published"; version: ArtworkVersion };
type ArtworkDownloadFailure = {
  state: "no_asset" | "no_matching_language" | "unsuitable" | "withdrawn" | ArtworkRefreshFailure;
  retainedVersion?: ArtworkVersion;
};
type ArtworkDownload = DownloadedArtwork | ArtworkDownloadFailure;

function providerFailure(error: unknown) {
  return error instanceof TmdbRequestError && error.status === 429 ? "rate_limited" : "provider_unavailable";
}

function artworkRequest(credential: TmdbCredential) {
  return createTmdbRequest(credential, (url, init) => fetch(url, { ...init, redirect: "error" }));
}

export async function downloadTmdbPreview(
  subject: TmdbIdentity, credential: TmdbCredential, isWithdrawn: (asset: string) => boolean,
): Promise<ArtworkDownload> {
  const request = artworkRequest(credential);
  let asset: string;
  let language: string | null;
  let rendition: string;
  try {
    const resource = subject.mediaType === "movie" ? "movie" : "tv";
    const details = object(await request(`${resource}/${subject.tmdbId}`, {
      append_to_response: "images", include_image_language: "en,null",
    }).catch((error: unknown) => {
      if (error instanceof TmdbRequestError && error.status === 404) return { poster_path: null };
      throw error;
    }));
    if (details?.poster_path === null) return { state: "no_asset" };
    if (typeof details?.poster_path !== "string" || !imagePath.test(details.poster_path)) {
      return { state: "provider_unavailable" };
    }
    asset = details.poster_path;
    if (isWithdrawn(asset)) return { state: "withdrawn" };
    language = posterLanguage(details, asset);
    ({ rendition } = configuredRendition(await request("configuration"), "poster", previewWidth));
  } catch (error) {
    return { state: providerFailure(error) };
  }

  return downloadTmdbImage({ ...subject, kind: "poster" }, asset, language, rendition);
}

async function downloadTmdbImage(
  slot: TmdbIdentity & Pick<ArtworkVersionInput, "kind" | "seasonNumber">,
  asset: string,
  language: string | null,
  rendition: string,
  deadline?: AbortSignal,
): Promise<ArtworkDownload> {
  try {
    const timeout = AbortSignal.timeout(5_000);
    const response = await fetch(`${imageBase}${rendition}${asset}`, {
      headers: { Accept: "image/jpeg, image/png, image/webp" },
      signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout, redirect: "error",
    });
    if (response.status === 429) return { state: "rate_limited" };
    if (response.status !== 200) return { state: "fetch_failed" };
    const bytes = new Uint8Array(await response.arrayBuffer());
    // @ts-expect-error Sharp 0.35.0 omits its bundled declarations from package exports.
    const { default: sharp } = await import("sharp");
    const image: {
      metadata(): Promise<{ format: string; width: number; height: number; pages?: number; hasAlpha?: boolean }>;
      stats(): Promise<{ channels: { min: number; max: number }[] }>;
    } = sharp(bytes, { failOn: "warning" });
    const { format, width, height, pages = 1, hasAlpha } = await image.metadata();
    const contentType = imageContentTypes.get(format);
    if (!contentType || contentType !== response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ||
        !width || !height || pages !== 1) return { state: "fetch_failed" };
    // Decode the entire image before committing the original provider bytes.
    const stats = await image.stats();
    if (slot.kind === "logo") {
      const alpha = stats.channels.at(-1);
      if (!hasAlpha || !alpha || alpha.min === 255 || alpha.max === 0) return { state: "unsuitable" };
    }
    return { state: "downloaded", bytes, input: {
      ...slot, provider: "tmdb", providerAssetId: asset, rendition, language, contentType, width, height,
    } };
  } catch {
    return { state: "fetch_failed" };
  }
}

export function downloadPinnedTmdbPoster(version: ArtworkVersion) {
  // Only immutable cache metadata can supply the exact provider rendition.
  if (!imagePath.test(version.providerAssetId) || !/^(?:original|w[1-9]\d{0,4})$/u.test(version.rendition)) {
    return { state: "fetch_failed" as const };
  }
  const { mediaType, tmdbId, kind, seasonNumber } = version;
  return downloadTmdbImage({ mediaType, tmdbId, kind, seasonNumber }, version.providerAssetId, version.language, version.rendition);
}

type RankedImage = {
  asset: string;
  language: string | null;
  tier: number | null;
  rating: number;
  votes: number;
  resolution: number;
};

function languageTag(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]{2}$/u.test(value);
}

function numberOrZero(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function rankedImages(images: unknown[], languages: (string | null)[]) {
  return images.flatMap((value): RankedImage[] => {
    const image = object(value);
    const asset = image?.file_path;
    const language = image?.iso_639_1;
    if (typeof asset !== "string" || !imagePath.test(asset) || !(language === null || languageTag(language))) return [];
    const tier = languages.indexOf(language);
    const width = numberOrZero(image?.width);
    const height = numberOrZero(image?.height);
    if (width <= 0 || height <= 0) return [];
    return [{ asset, language, tier: tier < 0 ? null : tier,
      rating: numberOrZero(image?.vote_average), votes: numberOrZero(image?.vote_count),
      resolution: width * height }];
  }).sort((left, right) => (left.tier ?? languages.length) - (right.tier ?? languages.length) ||
    right.rating - left.rating || right.votes - left.votes ||
    right.resolution - left.resolution || (left.asset < right.asset ? -1 : left.asset > right.asset ? 1 : 0));
}

export function createTmdbDefaultArtworkLookup(
  subject: TmdbIdentity, credential: TmdbCredential, preferredLanguage: string,
) {
  const request = artworkRequest(credential);
  const resource = `${subject.mediaType === "movie" ? "movie" : "tv"}/${subject.tmdbId}`;
  async function fetchDetails(path: string) {
    try {
      // A language filter would hide original-language images before we can rank them.
      const response = object(await request(path, { append_to_response: "images", language: undefined }));
      if (response) return response;
      throw new Error("Invalid TMDB artwork discovery.");
    } catch (error) {
      if (error instanceof TmdbRequestError && error.status === 404) return null;
      throw error;
    }
  }

  const detailsByPath = new Map<string, ReturnType<typeof fetchDetails>>();
  function details(path: string) {
    const previous = detailsByPath.get(path);
    if (previous) return previous;
    const pending = fetchDetails(path);
    detailsByPath.set(path, pending);
    return pending;
  }

  let configuration: Promise<unknown> | undefined;
  const publishedPosters = new Map<string, ArtworkVersion>();
  const posterKey = (seasonNumber: number | null | undefined, rendition: string, asset: string) =>
    JSON.stringify([seasonNumber ?? null, rendition, asset]);
  const sizing = async (kind: ArtworkVersionInput["kind"], width: number) =>
    configuredRendition(await (configuration ??= request("configuration")), kind, width);

  type Slot = Pick<ArtworkVersionInput, "kind" | "seasonNumber">;

  async function discover({ kind, seasonNumber }: Slot, cachedOnly = false) {
    const read = cachedOnly ? (path: string) => detailsByPath.get(path) : details;
    const selected = await read(seasonNumber == null ? resource : `${resource}/season/${seasonNumber}`);
    if (!selected) return [];
    const images = object(selected.images)?.[kind === "poster" ? "posters" : "logos"];
    if (!Array.isArray(images)) throw new Error("Invalid TMDB artwork candidates.");
    if (images.length === 0) return [];
    const original = seasonNumber == null ? selected.original_language : (await read(resource))?.original_language;
    const languages = new Set([preferredLanguage, null, ...(languageTag(original) ? [original] : []), "en"]);
    return rankedImages(images, [...languages]);
  }

  async function download(
    slot: Pick<ArtworkVersionInput, "kind" | "seasonNumber">,
    requiredWidth: number,
    { isWithdrawn, cachedAsset, findPriorVersion, cachedOnly }: {
      isWithdrawn: (asset: string) => boolean;
      cachedAsset?: string;
      findPriorVersion: (matches: (version: ArtworkVersion) => boolean) => Promise<ArtworkVersion | null>;
      cachedOnly: boolean;
    },
  ): Promise<((DownloadedArtwork | PublishedArtwork) & { range: ArtworkWidthRange }) |
    (ArtworkDownloadFailure & { range?: ArtworkWidthRange })> {
    const { kind, seasonNumber } = slot;
    if (cachedOnly && (kind === "logo" || !configuration)) return { state: "fetch_failed" };
    let ranked: RankedImage[];
    let candidates: RankedImage[];
    let sized: ReturnType<typeof configuredRendition>;
    async function unavailable(reason: "no_asset" | "withdrawn" | "unsuitable"): Promise<ArtworkDownloadFailure> {
      if (cachedOnly) return { state: "fetch_failed" };
      // An omitted asset can still cover this read. A returned asset has a current language tag.
      const excluded = new Set(ranked.filter(({ tier }) => tier === null).map(({ asset }) => asset));
      if (cachedAsset && !excluded.has(cachedAsset)) return { state: reason };
      const retainedVersion = await findPriorVersion((version) => !excluded.has(version.providerAssetId));
      if (retainedVersion) return { state: reason, retainedVersion };
      if (cachedAsset || (ranked.length > 0 && reason === "no_asset")) return { state: "no_matching_language" };
      return { state: reason };
    }
    try {
      ranked = await discover(slot, cachedOnly);
      // An omission alone leaves a previously ranked rendition in place for this preference.
      if (cachedAsset && !isWithdrawn(cachedAsset) && !ranked.some(({ asset }) => asset === cachedAsset)) {
        return { state: "no_asset" };
      }
      const eligible = ranked.filter(({ tier }) => tier !== null);
      if (!eligible.length) return unavailable("no_asset");
      candidates = eligible.filter(({ asset }) => !isWithdrawn(asset));
      if (candidates.length === 0) return unavailable("withdrawn");
      if (kind === "logo") candidates = candidates.filter(({ asset }) => /\.(png|webp)$/u.test(asset));
      if (candidates.length === 0) return unavailable("unsuitable");
      sized = await sizing(kind, requiredWidth);
    } catch (error) {
      return { state: providerFailure(error) };
    }

    const { rendition, ...range } = sized;
    const deadline = AbortSignal.timeout(12_000);
    let fetchFailures = 0;
    for (const { asset, language } of candidates) {
      if (deadline.aborted || fetchFailures === 3) return { state: "fetch_failed" };
      if (isWithdrawn(asset)) continue;
      const published = kind === "poster" ? publishedPosters.get(posterKey(seasonNumber, rendition, asset)) : undefined;
      if (published) return { state: "published", version: published, range };
      if (cachedOnly) continue;
      const candidate = await downloadTmdbImage({ ...subject, ...slot }, asset, language, rendition, deadline);
      if (candidate.state === "downloaded") return { ...candidate, range };
      if (candidate.state === "rate_limited") return candidate;
      if (candidate.state === "fetch_failed") fetchFailures += 1;
    }
    return fetchFailures ? { state: "fetch_failed" } : { ...await unavailable("unsuitable"), range };
  }

  async function visitPosters(
    seasonNumber: number | undefined, width: number, isWithdrawn: (asset: string) => boolean,
    accept: (downloaded: DownloadedArtwork) => Promise<ArtworkVersion | null>,
  ): Promise<{ state: "checked" | ArtworkRefreshFailure; versions: ArtworkVersion[] }> {
    const slot = { ...subject, kind: "poster" as const, seasonNumber };
    let ranked: RankedImage[];
    let rendition: string;
    try {
      ranked = await discover(slot);
      if (!ranked.some(({ asset }) => !isWithdrawn(asset))) return { state: "checked", versions: [] };
      ({ rendition } = await sizing("poster", width));
    } catch (error) {
      return { state: providerFailure(error), versions: [] };
    }

    const seen = new Set<string>();
    const candidates = ranked.filter(({ asset }) => {
      if (seen.has(asset) || isWithdrawn(asset)) return false;
      seen.add(asset);
      return true;
    });
    const queue = candidates.entries();
    const versions = new Array<ArtworkVersion | null>(candidates.length).fill(null);
    const deadline = AbortSignal.timeout(12_000);
    let rateLimited = false;
    let failed = false;
    async function fetchNextPosters() {
      while (!deadline.aborted && !rateLimited) {
        const next = queue.next();
        if (next.done) return;
        const [index, { asset, language }] = next.value;
        const result = await downloadTmdbImage(slot, asset, language, rendition, deadline);
        if (result.state === "downloaded") {
          const version = await accept(result);
          versions[index] = version;
          if (version) publishedPosters.set(posterKey(seasonNumber, rendition, asset), version);
        }
        if (result.state === "rate_limited") rateLimited = true;
        if (result.state === "fetch_failed") failed = true;
      }
    }
    await Promise.all(Array.from({ length: Math.min(candidates.length, 3) }, fetchNextPosters));
    const state = rateLimited ? "rate_limited" : failed || deadline.aborted ? "fetch_failed" : "checked";
    return { state, versions: versions.filter((version) => version !== null) };
  }

  return { download, visitPosters };
}
