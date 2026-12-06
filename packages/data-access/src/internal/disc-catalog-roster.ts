import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { canonicalJson } from "../canonical-json.js";
import type { DiscCatalogChanges, SeasonRoster, TmdbRosterSnapshot } from "../disc-catalog.js";
import { DiscCatalogError } from "../errors.js";
import type { MediaItem, MediaItemId } from "../types.js";
import { validateTvMediaItem, type MediaItemCandidate } from "./media-item-validation.js";
import { requireRow } from "./persistence.js";
import { episodeRosterMetadata, mediaItems, mediaItemTmdbIdentities, tmdbRosterSnapshots } from "./schema.js";
import { requireNonEmpty } from "./validation.js";

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

type TvChanges = Extract<DiscCatalogChanges, { kind: "tv_show" }>;
export type InsertCatalogItem = (
  transaction: Transaction, input: MediaItemCandidate, timestamp: Date,
) => MediaItem;

export function catalogDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function readSeasonRoster(
  reader: Pick<Database, "select">, seasonId: MediaItemId, { allowUnnumbered = false }: { allowUnnumbered?: boolean } = {},
): SeasonRoster {
  const season = requireRow(reader.select().from(mediaItems).where(eq(mediaItems.id, seasonId)).get(),
    "Season", seasonId);
  if (season.kind !== "season" || (!allowUnnumbered && season.seasonNumber === null)) {
    throw new DiscCatalogError("TV_HIERARCHY_INVALID", "Select a numbered Season.", { seasonId });
  }
  const episodes = reader.select({ item: mediaItems, metadata: episodeRosterMetadata })
    .from(mediaItems)
    .leftJoin(episodeRosterMetadata, eq(mediaItems.id, episodeRosterMetadata.episodeId))
    .where(and(eq(mediaItems.parentId, seasonId), eq(mediaItems.kind, "episode")))
    .orderBy(asc(mediaItems.episodeNumber), asc(mediaItems.id)).all()
    .map(({ item, metadata }) => ({
      ...item,
      missingName: metadata?.missingName ?? false,
      provider: metadata?.tmdbEpisodeId != null && metadata.snapshotRef !== null
        ? { tmdbEpisodeId: metadata.tmdbEpisodeId, snapshotRef: metadata.snapshotRef }
        : null,
    }));
  return { season, episodes, rosterRevision: catalogDigest([season, episodes]) };
}

export function saveRosterSnapshot(database: Database, snapshot: TmdbRosterSnapshot): string {
  const fetched = Date.parse(snapshot.fetchedAt);
  const expires = Date.parse(snapshot.expiresAt);
  const uniqueIds = new Set(snapshot.entries.map((entry) => entry.entryId));
  const uniqueProviderIds = new Set(snapshot.entries.map((entry) => entry.tmdbEpisodeId));
  if (!Number.isSafeInteger(snapshot.tvShowTmdbId) || snapshot.tvShowTmdbId < 1 ||
    !Number.isSafeInteger(snapshot.seasonNumber) || snapshot.seasonNumber < 0 ||
    !snapshot.locale.trim() || !Number.isFinite(fetched) || !Number.isFinite(expires) ||
    expires <= fetched || snapshot.entries.length > 10_000 ||
    uniqueIds.size !== snapshot.entries.length || uniqueProviderIds.size !== snapshot.entries.length ||
    snapshot.entries.some((entry) => !entry.entryId.trim() || !entry.title.trim() ||
      !Number.isSafeInteger(entry.tmdbEpisodeId) || entry.tmdbEpisodeId < 1 ||
      !Number.isSafeInteger(entry.episodeNumber) || entry.episodeNumber < 1 ||
      !Number.isSafeInteger(entry.order) || entry.order < 0)) {
    throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "The TMDB roster snapshot is invalid.");
  }
  const id = catalogDigest(snapshot);
  database.insert(tmdbRosterSnapshots).values({ id, value: snapshot }).onConflictDoNothing().run();
  return id;
}

export function adoptSeasonRoster(input: {
  transaction: Transaction;
  showId: MediaItemId;
  selection: TvChanges["season"];
  changes: TvChanges["rosterChanges"];
  timestamp: Date;
  insertItem: InsertCatalogItem;
  newItemId: () => MediaItemId;
}): { seasonId: MediaItemId; rosterRevision: string; entries: Map<string, MediaItemId> } {
  const { transaction, showId, selection, changes, timestamp, insertItem, newItemId } = input;
  let roster: SeasonRoster;
  if ("seasonId" in selection) {
    roster = readSeasonRoster(transaction, selection.seasonId);
    if (roster.season.parentId !== showId) {
      throw new DiscCatalogError("TV_HIERARCHY_INVALID", "The selected Season belongs to a different TV Show.",
        { showId, seasonId: selection.seasonId });
    }
    validateTvMediaItem(roster.season.id, roster.season, transaction);
    if (roster.rosterRevision !== selection.expectedRosterRevision) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "The Season Roster changed. Review it again.",
        { seasonId: selection.seasonId, rosterRevision: roster.rosterRevision });
    }
  } else {
    const season = insertItem(transaction, {
      id: newItemId(), kind: "season", parentId: showId,
      title: `Season ${selection.seasonNumber}`, seasonNumber: selection.seasonNumber,
    }, timestamp);
    roster = readSeasonRoster(transaction, season.id);
  }
  const seasonId = roster.season.id;
  const entries = new Map<string, MediaItemId>();
  const insertEpisode = (clientRef: string, episodeNumber: number, title: string, metadata: {
    missingName: boolean; tmdbEpisodeId?: number; snapshotRef?: string;
  }) => {
    const item = insertItem(transaction, {
      id: newItemId(), kind: "episode", parentId: seasonId, title, episodeNumber,
    }, timestamp);
    transaction.insert(episodeRosterMetadata).values({ episodeId: item.id, ...metadata }).run();
    entries.set(clientRef, item.id);
  };

  if (changes?.snapshot) {
    const { snapshotRef, acceptedEntryIds, overrides = [] } = changes.snapshot;
    const accepted = new Set(acceptedEntryIds);
    const localDetails = new Map(overrides.map((entry) => [entry.entryId, entry]));
    if (localDetails.size !== overrides.length || overrides.some(({ entryId }) => !accepted.has(entryId))) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Override each accepted roster entry at most once.");
    }
    const snapshot = transaction.select().from(tmdbRosterSnapshots).where(eq(tmdbRosterSnapshots.id, snapshotRef)).get()?.value;
    const identity = transaction.select().from(mediaItemTmdbIdentities)
      .where(eq(mediaItemTmdbIdentities.mediaItemId, showId)).get();
    if (!snapshot || snapshot.tvShowTmdbId !== identity?.tmdbId ||
      snapshot.seasonNumber !== roster.season.seasonNumber || Date.parse(snapshot.expiresAt) <= timestamp.getTime()) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "Select a current TMDB roster for this Show and Season.",
        { seasonId, snapshotRef });
    }
    if (snapshot.tmdbSeasonId !== undefined) {
      const adoptedSeason = sql`json_extract(${tmdbRosterSnapshots.value}, '$.tmdbSeasonId')`;
      const conflict = transaction.select({ episodeId: episodeRosterMetadata.episodeId })
        .from(episodeRosterMetadata)
        .innerJoin(mediaItems, eq(mediaItems.id, episodeRosterMetadata.episodeId))
        .innerJoin(tmdbRosterSnapshots, eq(tmdbRosterSnapshots.id, episodeRosterMetadata.snapshotRef))
        .where(and(eq(mediaItems.parentId, seasonId), sql`${adoptedSeason} <> ${snapshot.tmdbSeasonId}`)).get();
      if (conflict) throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT",
        "The TMDB snapshot identifies a different Season from the adopted roster.", { seasonId, snapshotRef, episodeId: conflict.episodeId });
    }
    const byEntryId = new Map(snapshot.entries.map((entry) => [entry.entryId, entry]));
    for (const entryId of acceptedEntryIds) {
      const entry = byEntryId.get(entryId);
      if (!entry || entries.has(entryId)) {
        throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Select each reviewed roster entry once.", { entryId });
      }
      const existing = transaction.select({ item: mediaItems })
        .from(episodeRosterMetadata).innerJoin(mediaItems, eq(mediaItems.id, episodeRosterMetadata.episodeId))
        .where(eq(episodeRosterMetadata.tmdbEpisodeId, entry.tmdbEpisodeId)).get();
      if (existing) {
        if (localDetails.has(entryId)) {
          throw new DiscCatalogError("STALE_CATALOG_REVISION", "This Episode is already in the Season Roster. Review its local details.", { entryId });
        }
        if (existing.item.kind !== "episode" || existing.item.parentId !== seasonId) {
          throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "This TMDB Episode belongs to a different local Season.",
            { entryId, episodeId: existing.item.id, seasonId });
        }
        validateTvMediaItem(existing.item.id, existing.item, transaction);
        entries.set(entryId, existing.item.id);
      } else {
        const approved = localDetails.get(entryId) ?? entry;
        insertEpisode(entryId, approved.episodeNumber, approved.title, {
          missingName: false, tmdbEpisodeId: entry.tmdbEpisodeId, snapshotRef,
        });
      }
    }
  }
  for (const manual of changes?.manual ?? []) {
    const clientRef = requireNonEmpty(manual.clientRef, "Episode reference");
    const title = manual.title?.trim();
    if (entries.has(clientRef) || (!title && manual.acceptNumberedPlaceholder !== true) ||
      (title && manual.acceptNumberedPlaceholder === true)) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT",
        "Give each Episode a unique reference and either a name or an accepted numbered placeholder.", { clientRef });
    }
    insertEpisode(clientRef, manual.episodeNumber, title || `Episode ${manual.episodeNumber}`, { missingName: !title });
  }
  return { seasonId, rosterRevision: roster.rosterRevision, entries };
}
