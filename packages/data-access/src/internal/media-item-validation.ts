import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import {
  MAX_MEDIA_ITEM_HIERARCHY_DEPTH,
  MEDIA_ITEM_KINDS,
} from "../domain-values.js";
import { DiscCatalogError, DomainInvariantError } from "../errors.js";
import type { MediaItem, MediaItemId, MediaItemKind } from "../types.js";
import { discCatalogDispositions, discCatalogRevisions, episodeRosterMetadata, legacyCatalogMigrationReceipts, mediaItems } from "./schema.js";
import { requireRow } from "./persistence.js";
import { requireNonEmpty } from "./validation.js";

type MediaItemValidationSource = Pick<
  ReturnType<typeof drizzle>,
  "get" | "select"
>;

export interface MediaItemCandidate {
  id: MediaItemId;
  parentId?: unknown;
  kind: unknown;
  title: unknown;
  year?: unknown;
  seasonNumber?: unknown;
  episodeNumber?: unknown;
}

export interface ValidatedMediaItem {
  parentId: MediaItemId | null;
  kind: MediaItemKind;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

export interface MediaItemValidationOptions {
  titleNormalization: "preserve" | "trim";
}

function mediaItemKind(value: unknown): MediaItemKind {
  if (
    typeof value !== "string" ||
    !MEDIA_ITEM_KINDS.includes(value as MediaItemKind)
  ) {
    throw new DomainInvariantError("Media Item kind is not supported");
  }
  return value as MediaItemKind;
}

function mediaItemParentId(value: unknown): MediaItemId | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new DomainInvariantError("Media Item parent must be a valid ID");
  }
  return value as MediaItemId;
}

function mediaItemTitle(
  value: unknown,
  titleNormalization: MediaItemValidationOptions["titleNormalization"],
): string {
  if (typeof value !== "string") {
    throw new DomainInvariantError("title must not be empty");
  }
  const normalized = requireNonEmpty(value, "title");
  return titleNormalization === "trim" ? normalized : value;
}

function nullableSafeInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new DomainInvariantError(
      `${field} must be a safe integer between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

function requireAcyclicParent(
  itemId: MediaItemId,
  parentId: MediaItemId | null,
  source: MediaItemValidationSource,
): number {
  if (parentId === null) {
    return 1;
  }
  const visited = new Set<MediaItemId>([itemId]);
  let currentId: MediaItemId | null = parentId;
  while (currentId !== null) {
    if (visited.has(currentId)) {
      throw new DomainInvariantError(
        "Media Item hierarchy cannot contain a cycle",
      );
    }
    if (visited.size >= MAX_MEDIA_ITEM_HIERARCHY_DEPTH) {
      throw new DomainInvariantError(
        "Media Item hierarchy exceeds the supported depth",
      );
    }
    visited.add(currentId);
    const current: { id: MediaItemId; parentId: MediaItemId | null } =
      requireRow(
        source
          .select({ id: mediaItems.id, parentId: mediaItems.parentId })
          .from(mediaItems)
          .where(eq(mediaItems.id, currentId))
          .get(),
        "media item",
        currentId,
      );
    currentId = current.parentId;
  }
  return visited.size;
}

function requireHierarchyWithinDepth(
  itemId: MediaItemId,
  parentId: MediaItemId | null,
  source: MediaItemValidationSource,
): void {
  const ancestorDepth = requireAcyclicParent(itemId, parentId, source);
  const descendantDepth = source.get<{ maximumDepth: number }>(sql`
    with recursive media_item_descendants(id, depth) as (
      select ${itemId}, 1
      union all
      select ${mediaItems.id}, media_item_descendants.depth + 1
      from ${mediaItems}
      inner join media_item_descendants
        on ${mediaItems.parentId} = media_item_descendants.id
      where media_item_descendants.depth <= ${MAX_MEDIA_ITEM_HIERARCHY_DEPTH}
    )
    select max(depth) as maximumDepth
    from media_item_descendants
  `).maximumDepth;
  if (
    ancestorDepth + descendantDepth - 1 > MAX_MEDIA_ITEM_HIERARCHY_DEPTH
  ) {
    throw new DomainInvariantError(
      "Media Item hierarchy exceeds the supported depth",
    );
  }
}

export function validateTvMediaItem(
  id: MediaItemId,
  item: ValidatedMediaItem,
  source: Pick<MediaItemValidationSource, "select">,
): void {
  const { kind, parentId, seasonNumber, episodeNumber } = item;
  const parent = (parentId: MediaItemId | null) => parentId === null ? undefined :
    source.select().from(mediaItems).where(eq(mediaItems.id, parentId)).get();
  const current = parent(id);
  const itemReference = current ? { mediaItemId: id } : {};
  const hierarchyError = (message: string) =>
    new DiscCatalogError("TV_HIERARCHY_INVALID", message, { ...itemReference, parentId });

  if (kind === "tv_show" && parentId !== null) {
    throw hierarchyError("A TV Show must be a top-level Media Item.");
  }
  if (kind === "season" || kind === "episode") {
    const owner = parent(parentId);
    const number = kind === "season" ? seasonNumber : episodeNumber;
    const show = kind === "season" ? owner : parent(owner?.parentId ?? null);
    if (number === null || !hasNumberedTvParent(kind, owner, show)) {
      throw hierarchyError(kind === "season"
        ? "A Season requires an approved number and a top-level TV Show parent."
        : "An Episode requires an approved number and a numbered Season under a TV Show.");
    }
    const conflict = source.select({ id: mediaItems.id }).from(mediaItems).where(and(
      eq(mediaItems.kind, kind), eq(mediaItems.parentId, owner.id), ne(mediaItems.id, id),
      eq(kind === "season" ? mediaItems.seasonNumber : mediaItems.episodeNumber, number),
    )).get();
    if (conflict) {
      throw new DiscCatalogError("TV_NUMBER_CONFLICT", `The selected parent already has a ${kind} numbered ${number}.`,
        { ...itemReference, conflictingMediaItemId: conflict.id, parentId, number });
    }
    if (!matchesParentSeason(item, owner)) {
      throw hierarchyError("Use the Episode's parent Season to establish its Season number.");
    }
  }
  if (current && (current.kind !== kind || current.parentId !== parentId)) {
    const child = source.select({ id: mediaItems.id }).from(mediaItems).where(and(
      eq(mediaItems.parentId, id),
      sql`${mediaItems.kind} in ('season', 'episode')`,
    )).get();
    const target = source.select({ id: discCatalogDispositions.targetId })
      .from(discCatalogDispositions)
      .leftJoin(legacyCatalogMigrationReceipts, eq(legacyCatalogMigrationReceipts.stagedDraftRevision, discCatalogDispositions.revisionId))
      .where(and(or(eq(discCatalogDispositions.targetId, id), eq(discCatalogDispositions.seasonId, id)),
        isNull(legacyCatalogMigrationReceipts.key))).get();
    const subject = source.select({ id: discCatalogRevisions.subjectId })
      .from(discCatalogRevisions)
      .leftJoin(legacyCatalogMigrationReceipts, eq(legacyCatalogMigrationReceipts.stagedDraftRevision, discCatalogRevisions.id))
      .where(and(eq(discCatalogRevisions.subjectId, id), isNull(legacyCatalogMigrationReceipts.key))).get();
    const roster = source.select({ id: episodeRosterMetadata.episodeId }).from(episodeRosterMetadata)
      .where(eq(episodeRosterMetadata.episodeId, id)).get();
    if (child || target || subject || roster) {
      throw hierarchyError("Changing this Media Item's kind or parent would invalidate its catalog links.");
    }
  }
}

function hasNumberedTvParent(
  kind: "season" | "episode", owner: MediaItem | undefined, show: MediaItem | undefined,
): owner is MediaItem {
  return !!owner && show?.kind === "tv_show" && show.parentId === null &&
    (kind === "season" || (owner.kind === "season" && owner.seasonNumber !== null));
}

function matchesParentSeason(item: ValidatedMediaItem, owner: MediaItem): boolean {
  return item.kind !== "episode" || item.seasonNumber === null || item.seasonNumber === owner.seasonNumber;
}

export function readRetainedMediaHierarchy(
  source: Pick<MediaItemValidationSource, "select">, ids: readonly MediaItemId[],
) {
  const items = new Map<MediaItemId, MediaItem>();
  let pending = [...new Set(ids)];
  // An Episode's hierarchy includes its Season and TV Show.
  for (let depth = 0; depth < 3 && pending.length; depth++) {
    const parents = new Set<MediaItemId>();
    for (let offset = 0; offset < pending.length; offset += 1000) {
      const rows = source.select().from(mediaItems).where(inArray(mediaItems.id, pending.slice(offset, offset + 1000))).all();
      for (const item of rows) {
        items.set(item.id, item);
        if (item.parentId) parents.add(item.parentId);
      }
    }
    pending = [...parents].filter((id) => !items.has(id));
  }
  const parentIds = [...new Set([...items.values()].flatMap(({ kind, parentId }) =>
    parentId && (kind === "season" || kind === "episode") ? [parentId] : []))];
  const numberExpression = sql<number | null>`case when ${mediaItems.kind} = 'season'
    then ${mediaItems.seasonNumber} else ${mediaItems.episodeNumber} end`;
  const duplicates = new Set<string>();
  for (let offset = 0; offset < parentIds.length; offset += 1000) {
    const rows = source.select({ parentId: mediaItems.parentId, kind: mediaItems.kind, number: numberExpression })
      .from(mediaItems).where(and(
        inArray(mediaItems.parentId, parentIds.slice(offset, offset + 1000)),
        inArray(mediaItems.kind, ["season", "episode"]),
      )).groupBy(mediaItems.parentId, mediaItems.kind, numberExpression).having(sql`count(*) > 1`).all();
    for (const { parentId, kind, number } of rows) duplicates.add(JSON.stringify([parentId, kind, number]));
  }
  const parentOf = ({ parentId }: MediaItem) => parentId ? items.get(parentId) : undefined;
  return {
    item: (id: MediaItemId) => items.get(id),
    parentOf,
    allowsTvNumber(item: MediaItem) {
      const { kind } = item;
      if (kind !== "season" && kind !== "episode") return true;
      const owner = parentOf(item);
      const show = kind === "episode" && owner ? parentOf(owner) : owner;
      const number = kind === "episode" ? item.episodeNumber : item.seasonNumber;
      return number !== null && hasNumberedTvParent(kind, owner, show) && matchesParentSeason(item, owner) &&
        !duplicates.has(JSON.stringify([owner.id, kind, number]));
    },
  };
}

export function validateMediaItem(
  candidate: MediaItemCandidate,
  source: MediaItemValidationSource,
  options: MediaItemValidationOptions,
): ValidatedMediaItem {
  const validated = {
    parentId: mediaItemParentId(candidate.parentId),
    kind: mediaItemKind(candidate.kind),
    title: mediaItemTitle(candidate.title, options.titleNormalization),
    year: nullableSafeInteger(candidate.year, "year", 1800, 9999),
    seasonNumber: nullableSafeInteger(
      candidate.seasonNumber,
      "seasonNumber",
      0,
    ),
    episodeNumber: nullableSafeInteger(
      candidate.episodeNumber,
      "episodeNumber",
      1,
    ),
  };
  requireHierarchyWithinDepth(candidate.id, validated.parentId, source);
  validateTvMediaItem(candidate.id, validated, source);
  return validated;
}
