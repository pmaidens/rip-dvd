import type { DiscRecordId, MediaItemId } from "@rip-dvd/data-access";

import { validId } from "./disc-intake-pagination.js";

export const DISC_CATALOG_UNAVAILABLE = "The Disc Catalog is unavailable.";

const options = ["seasonId", "seasonNumber", "collection", "limit", "cursor"];
const collections = ["roster", "titles", "dispositions"] as const;

export class InvalidSeasonWorkspaceQueryError extends Error {
  constructor() {
    super("Provide a valid Disc Record ID, at most one Season selector, and valid collection and page options.");
  }
}

export class StaleSeasonWorkspaceCursorError extends Error {
  constructor(readonly current: {
    discRecordId: DiscRecordId;
    seasonId: MediaItemId | null;
    collection: SeasonWorkspaceQuery["collection"];
    revision: string | null;
  }) {
    super("The Season workspace changed or this cursor belongs to a different page collection. Start from the first page.");
  }
}

type Collection = typeof collections[number];

export interface SeasonWorkspaceQuery {
  discRecordId: DiscRecordId;
  seasonId?: MediaItemId;
  seasonNumber?: number;
  collection: Collection;
  limit: number;
  cursor?: string;
}

function unsignedInteger(value: string) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
}

export function parseSeasonWorkspaceQuery(id: string | undefined, parameters: URLSearchParams): SeasonWorkspaceQuery {
  const seasonId = parameters.get("seasonId");
  const season = parameters.get("seasonNumber");
  const seasonNumber = season === null ? undefined : unsignedInteger(season);
  const collection = parameters.get("collection") ?? "roster";
  const limitValue = parameters.get("limit");
  const limit = limitValue === null ? 20 : unsignedInteger(limitValue);
  const cursor = parameters.get("cursor") ?? undefined;
  if (!validId(id) || [...parameters.keys()].some((key) => !options.includes(key) || parameters.getAll(key).length > 1) ||
    (seasonId !== null && (!validId(seasonId) || season !== null)) || Number.isNaN(seasonNumber) ||
    !collections.some((value) => value === collection) || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
    (cursor !== undefined && (cursor.length === 0 || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)))) {
    throw new InvalidSeasonWorkspaceQueryError();
  }
  return {
    discRecordId: id as DiscRecordId,
    seasonId: (seasonId ?? undefined) as MediaItemId | undefined,
    seasonNumber,
    collection: collection as Collection,
    limit,
    cursor,
  };
}
