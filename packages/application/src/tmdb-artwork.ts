import type { ArtworkImageContentType, ArtworkVersionInput, TmdbIdentity } from "@rip-dvd/data-access";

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
  if (Number.isFinite(smallest)) return `w${smallest}`;
  if (sizes.includes("original")) return "original";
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

type ArtworkDownload =
  | { state: "downloaded"; input: ArtworkVersionInput; bytes: Uint8Array }
  | { state: "no_asset" | "unsuitable" | ArtworkRefreshFailure };

function providerFailure(error: unknown) {
  return error instanceof TmdbRequestError && error.status === 429 ? "rate_limited" : "provider_unavailable";
}

function artworkRequest(credential: TmdbCredential) {
  return createTmdbRequest(credential, (url, init) => fetch(url, { ...init, redirect: "error" }));
}

export async function downloadTmdbPreview(subject: TmdbIdentity, credential: TmdbCredential): Promise<ArtworkDownload> {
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
    language = posterLanguage(details, asset);
    rendition = configuredRendition(await request("configuration"), "poster", previewWidth);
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
): Promise<ArtworkDownload> {
  try {
    const response = await fetch(`${imageBase}${rendition}${asset}`, {
      headers: { Accept: "image/jpeg, image/png, image/webp" }, signal: AbortSignal.timeout(5_000), redirect: "error",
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

type RankedImage = {
  asset: string;
  language: string | null;
  tier: number;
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
    if (tier < 0 || width <= 0 || height <= 0) return [];
    return [{ asset, language, tier, rating: numberOrZero(image?.vote_average), votes: numberOrZero(image?.vote_count),
      resolution: width * height }];
  }).sort((left, right) => left.tier - right.tier || right.rating - left.rating || right.votes - left.votes ||
    right.resolution - left.resolution || (left.asset < right.asset ? -1 : left.asset > right.asset ? 1 : 0));
}

// The selected disc is at most 352 CSS pixels wide. The logo uses 68% of that width.
const intakeRenditionWidth = { poster: 704, logo: 479 };

export function createTmdbDefaultArtworkLookup(
  subject: TmdbIdentity, credential: TmdbCredential, preferredLanguage: string,
) {
  const request = artworkRequest(credential);
  const resource = `${subject.mediaType === "movie" ? "movie" : "tv"}/${subject.tmdbId}`;
  async function details(path: string) {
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

  let workDetails: ReturnType<typeof details> | undefined;
  let configuration: Promise<unknown> | undefined;
  const work = () => workDetails ??= details(resource);

  return async function download(
    slot: Pick<ArtworkVersionInput, "kind" | "seasonNumber">,
    isWithdrawn: (asset: string) => boolean,
    cachedAsset: string | undefined,
  ): Promise<ArtworkDownload | { state: "withdrawn" }> {
    const { kind, seasonNumber } = slot;
    let candidates: RankedImage[];
    let rendition: string;
    try {
      const selected = seasonNumber == null ? await work() : await details(`${resource}/season/${seasonNumber}`);
      if (!selected) return { state: "no_asset" };
      const images = object(selected.images)?.[kind === "poster" ? "posters" : "logos"];
      if (!Array.isArray(images)) throw new Error("Invalid TMDB artwork candidates.");
      if (images.length === 0) return { state: "no_asset" };
      const original = seasonNumber == null ? selected.original_language : (await work().catch(() => null))?.original_language;
      const languages = [preferredLanguage, null, ...(languageTag(original) ? [original] : []), "en"];
      const ranked = rankedImages(images, languages);
      // A provider omission alone does not withdraw a previously permitted image.
      if (cachedAsset && !isWithdrawn(cachedAsset) && !ranked.some(({ asset }) => asset === cachedAsset)) {
        return { state: "no_asset" };
      }
      candidates = ranked.filter(({ asset }) => !isWithdrawn(asset));
      if (candidates.length === 0) return { state: ranked.length ? "withdrawn" : "no_asset" };
      rendition = configuredRendition(await (configuration ??= request("configuration")), kind, intakeRenditionWidth[kind]);
    } catch (error) {
      return { state: providerFailure(error) };
    }

    let result: ArtworkDownload = { state: "unsuitable" };
    // A corrupt or opaque rendition can be followed by another ranked candidate.
    for (const { asset, language } of candidates.slice(0, 3)) {
      const candidate = await downloadTmdbImage({ ...subject, ...slot }, asset, language, rendition);
      if (candidate.state === "downloaded" || candidate.state === "rate_limited") return candidate;
      if (candidate.state === "fetch_failed") result = candidate;
    }
    return result;
  };
}
