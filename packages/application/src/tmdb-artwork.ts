import type { ArtworkImageContentType, ArtworkVersionInput, TmdbIdentity } from "@rip-dvd/data-access";

import { createTmdbRequest, TmdbRequestError, type TmdbCredential } from "./tmdb-catalog-adapter.js";

const imageBase = "https://image.tmdb.org/t/p/";
// The dialog uses a 48 CSS pixel preview at up to twice the pixel density.
const previewWidth = 96;
const posterPath = /^\/[\w-]{1,200}\.(?:jpe?g|png|webp)$/u;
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

function configuredRendition(config: unknown) {
  const images = object(object(config)?.images);
  const sizes: unknown = images?.poster_sizes;
  if (images?.secure_base_url !== imageBase || !Array.isArray(sizes)) {
    throw new Error("Invalid TMDB image configuration.");
  }
  const widths = sizes.flatMap((size) => typeof size === "string" && /^w[1-9]\d{0,4}$/u.test(size)
    ? [Number(size.slice(1))] : []);
  const smallest = Math.min(...widths.filter((width) => width >= previewWidth));
  if (Number.isFinite(smallest)) return `w${smallest}`;
  if (sizes.includes("original")) return "original";
  throw new Error("No suitable TMDB preview rendition is configured.");
}

function posterLanguage(details: Record<string, unknown>, asset: string) {
  const posters = object(details.images)?.posters;
  if (!Array.isArray(posters)) return null;
  const match = posters.map(object).find((poster) => poster?.file_path === asset);
  const language = match?.iso_639_1;
  return typeof language === "string" && /^[a-z]{2}$/u.test(language) ? language : null;
}

export type ArtworkRefreshFailure = "provider_unavailable" | "rate_limited" | "fetch_failed";

type PreviewDownload =
  | { state: "downloaded"; input: ArtworkVersionInput; bytes: Uint8Array }
  | { state: "no_asset" | ArtworkRefreshFailure };

function providerFailure(error: unknown) {
  return error instanceof TmdbRequestError && error.status === 429 ? "rate_limited" : "provider_unavailable";
}

export async function downloadTmdbPreview(subject: TmdbIdentity, credential: TmdbCredential): Promise<PreviewDownload> {
  const request = createTmdbRequest(credential, (url, init) => fetch(url, { ...init, redirect: "error" }));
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
    if (typeof details?.poster_path !== "string" || !posterPath.test(details.poster_path)) {
      return { state: "provider_unavailable" };
    }
    asset = details.poster_path;
    language = posterLanguage(details, asset);
    rendition = configuredRendition(await request("configuration"));
  } catch (error) {
    return { state: providerFailure(error) };
  }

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
      metadata(): Promise<{ format: string; width: number; height: number; pages?: number }>;
      stats(): Promise<unknown>;
    } = sharp(bytes, { failOn: "warning" });
    const { format, width, height, pages = 1 } = await image.metadata();
    const contentType = imageContentTypes.get(format);
    if (!contentType || contentType !== response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ||
        !width || !height || pages !== 1) return { state: "fetch_failed" };
    // Decode the entire image before committing the original provider bytes.
    await image.stats();
    return { state: "downloaded", bytes, input: {
      ...subject, provider: "tmdb", kind: "poster", providerAssetId: asset, rendition, language, contentType, width, height,
    } };
  } catch {
    return { state: "fetch_failed" };
  }
}
