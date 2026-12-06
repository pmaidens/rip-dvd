import type {
  CatalogMetadataLookup,
  CatalogMetadataSearchCandidate,
  CatalogMetadataSelection,
  CatalogMetadataSeason,
  CatalogMetadataTvDetails,
} from "./catalog-automation.js";

type CatalogMetadataFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type TmdbCredential =
  | { kind: "api_key"; apiKey: string }
  | { kind: "bearer_token"; bearerToken: string };

export interface DiscIdentificationProviderCandidate extends CatalogMetadataSearchCandidate {
  aliases?: string[];
  originalDate?: string | null;
  popularity?: number | null;
}

export interface DiscIdentificationProviderDetails {
  aliases: string[];
  runtimeMinutes: number | null;
  seasonNumbers: number[] | null;
}

export interface DiscIdentificationProvider {
  searchIdentification(query: string, signal: AbortSignal): Promise<DiscIdentificationProviderCandidate[]>;
  getIdentificationDetails(candidate: CatalogMetadataSelection, signal: AbortSignal): Promise<DiscIdentificationProviderDetails | null>;
}

export class DiscIdentificationRateLimitError extends Error {
  constructor(readonly delayMs: number) { super("TMDB rate limited Disc Identification"); }
}

function rateLimitDelay(header: string | null, now = Date.now()) {
  const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - now;
  return Number.isFinite(delay) ? Math.min(Math.max(5_000, delay), 8_640_000_000_000_000 - now) : 30_000;
}

function originalDate(value: unknown) {
  return yearFromDate(value) === null ? null : textValue(value);
}

function identificationDetails(value: unknown, kind: CatalogMetadataSelection["kind"]): DiscIdentificationProviderDetails {
  const details = record(value);
  if (!details) throw new Error("TMDB returned invalid identification details");
  const movie = kind === "movie";
  const alternatives = record(details.alternative_titles);
  const titles = movie ? alternatives?.titles : alternatives?.results;
  const aliases = [
    textValue(movie ? details.title : details.name),
    textValue(movie ? details.original_title : details.original_name),
    ...(Array.isArray(titles) ? titles.slice(0, 100).map((title) => textValue(record(title)?.title)) : []),
  ].filter((title): title is string => title !== null);
  const runtime = movie ? integer(details.runtime) : null;
  return {
    aliases,
    runtimeMinutes: runtime !== null && runtime > 0 ? runtime : null,
    seasonNumbers: !movie && Array.isArray(details.seasons) ? details.seasons.flatMap((season) => {
      const number = integer(record(season)?.season_number);
      return number !== null && number >= 0 ? [number] : [];
    }) : null,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

function textValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function yearFromDate(value: unknown): number | null {
  const text = textValue(value);
  if (!text) return null;
  const match = /^(\d{4})-\d{2}-\d{2}$/.exec(text);
  const year = Number(match?.[1]);
  return Number.isSafeInteger(year) && year >= 1800 && year <= 9999
    ? year
    : null;
}

function candidate(value: unknown): CatalogMetadataSearchCandidate | null {
  const item = record(value);
  const id = integer(item?.id);
  const mediaType = item?.media_type;
  if (!item || id === null || id < 1) return null;
  if (mediaType !== "movie" && mediaType !== "tv") return null;
  const movie = mediaType === "movie";
  const originalTitle = textValue(movie ? item.original_title : item.original_name);
  const title = textValue(movie ? item.title : item.name) ?? originalTitle;
  return title === null ? null : {
    id,
    kind: movie ? "movie" : "tv_show",
    title,
    year: yearFromDate(movie ? item.release_date : item.first_air_date),
    ...(originalTitle && originalTitle !== title ? { titleVariant: originalTitle } : {}),
  };
}

function tvDetails(value: unknown): CatalogMetadataTvDetails {
  const result = record(value);
  if (!result || !Array.isArray(result.seasons)) {
    throw new Error("TMDB returned invalid TV details");
  }
  const seasons = result.seasons.map((value) => {
    const season = record(value);
    const seasonNumber = integer(season?.season_number);
    if (seasonNumber === null || seasonNumber < 0) {
      throw new Error("TMDB returned invalid TV details");
    }
    return { seasonNumber };
  });
  if (new Set(seasons.map(({ seasonNumber }) => seasonNumber)).size !==
    seasons.length) {
    throw new Error("TMDB returned duplicate TV seasons");
  }
  return { seasons };
}

function seasonDetails(value: unknown): CatalogMetadataSeason {
  const result = record(value);
  const seasonNumber = integer(result?.season_number);
  const title = textValue(result?.name);
  if (
    !result || seasonNumber === null || seasonNumber < 0 ||
    title === null || !Array.isArray(result.episodes)
  ) {
    throw new Error("TMDB returned invalid season details");
  }
  const episodes = result.episodes.map((value) => {
    const episode = record(value);
    const episodeNumber = integer(episode?.episode_number);
    const episodeTitle = textValue(episode?.name);
    const runtime = episode?.runtime === null
      ? null
      : integer(episode?.runtime);
    if (
      episodeNumber === null || episodeNumber < 1 ||
        episodeTitle === null ||
        (episode?.runtime !== null && runtime === null) ||
        (runtime !== null && runtime < 1)
    ) {
      throw new Error("TMDB returned invalid season episode details");
    }
    return {
      episodeNumber,
      title: episodeTitle,
      runtimeMinutes: runtime,
    };
  });
  if (
    episodes.length === 0 ||
    episodes.some(({ episodeNumber }, index) => episodeNumber !== index + 1)
  ) {
    throw new Error("TMDB season episodes are not a complete ordered sequence");
  }
  return { seasonNumber, title, episodes };
}

export function tmdbCredentialFromEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): TmdbCredential | null {
  const bearerToken = environment.TMDB_API_TOKEN?.trim();
  const apiKey = environment.TMDB_API_KEY?.trim();
  return bearerToken
    ? { kind: "bearer_token", bearerToken }
    : apiKey
    ? { kind: "api_key", apiKey }
    : null;
}

export function configuredTmdbCatalogLookup() {
  const credential = tmdbCredentialFromEnvironment();
  return credential ? createTmdbCatalogLookup(credential) : null;
}

export class TmdbRequestError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null = null) {
    super(`TMDB request failed with status ${status}`);
  }
}

export function createTmdbRequest(
  credential: TmdbCredential,
  fetcher: CatalogMetadataFetch = fetch,
) {
  return async (path: string, parameters?: Record<string, string | undefined>, signal?: AbortSignal) => {
    const url = new URL(path, "https://api.themoviedb.org/3/");
    url.searchParams.set("language", "en-US");
    for (const [name, value] of Object.entries(parameters ?? {})) {
      if (value === undefined) url.searchParams.delete(name);
      else url.searchParams.set(name, value);
    }
    if (credential.kind === "api_key") {
      url.searchParams.set("api_key", credential.apiKey);
    }
    const response = await fetcher(url, {
      headers: {
        Accept: "application/json",
        ...(credential.kind === "bearer_token"
          ? { Authorization: `Bearer ${credential.bearerToken}` }
          : {}),
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new TmdbRequestError(response.status, response.headers.get("retry-after"));
    return response.json() as Promise<unknown>;
  };
}

export function createTmdbCatalogLookup(
  credential: TmdbCredential,
  fetcher: CatalogMetadataFetch = fetch,
): CatalogMetadataLookup & DiscIdentificationProvider {
  const request = createTmdbRequest(credential, fetcher);

  async function identificationRequest(path: string, parameters: Record<string, string>, signal: AbortSignal) {
    try {
      return await request(path, parameters, signal);
    } catch (error) {
      if (error instanceof TmdbRequestError && error.status === 429) {
        throw new DiscIdentificationRateLimitError(rateLimitDelay(error.retryAfter));
      }
      throw error;
    }
  }

  async function searchResults(query: string, signal?: AbortSignal) {
    const parameters = { query, include_adult: "false", page: "1" };
    const result = record(signal ? await identificationRequest("search/multi", parameters, signal)
      : await request("search/multi", parameters));
    if (!result || !Array.isArray(result.results)) throw new Error("TMDB returned invalid search results");
    return result.results.slice(0, 20);
  }

  return {
    async search(query) {
      return (await searchResults(query)).flatMap((value) => candidate(value) ?? []);
    },
    async searchIdentification(query, signal) {
      return (await searchResults(query, signal)).flatMap((value) => {
        const parsed = candidate(value);
        const item = record(value);
        if (!parsed || !item) return [];
        const { popularity } = item;
        return [{
          ...parsed,
          originalDate: originalDate(parsed.kind === "movie" ? item.release_date : item.first_air_date),
          popularity: typeof popularity === "number" && Number.isFinite(popularity) && popularity >= 0 ? popularity : null,
        }];
      });
    },
    async getIdentificationDetails({ kind, id }, signal) {
      try {
        const result = await identificationRequest(`${kind === "movie" ? "movie" : "tv"}/${id}`, {
          append_to_response: "alternative_titles",
        }, signal);
        return identificationDetails(result, kind);
      } catch (error) {
        if (error instanceof TmdbRequestError && error.status === 404) return null;
        throw error;
      }
    },
    async getTvDetails(id) {
      return tvDetails(await request(`tv/${id}`));
    },
    async getTvSeason(id, seasonNumber) {
      return seasonDetails(await request(`tv/${id}/season/${seasonNumber}`));
    },
  };
}
