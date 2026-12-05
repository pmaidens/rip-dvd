import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { union } from "drizzle-orm/sqlite-core";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { DiscRecordId, MediaItemId } from "../types.js";
import {
  detectedDiscs, discCatalogDispositions, discCatalogs, legacyCatalogAssociation, mediaItems, originalDiscArchives,
  tmdbRosterSnapshots,
} from "./schema.js";

type Reader = Pick<ReturnType<typeof drizzle>, "select">;

export function createSeasonWorkspaceReads(reader: Reader) {
  return {
    findSeasons(showId: MediaItemId, selector: { id: MediaItemId } | { number: number }) {
      return reader.select().from(mediaItems).where(and(
        eq(mediaItems.kind, "season"),
        eq(mediaItems.parentId, showId),
        "id" in selector ? eq(mediaItems.id, selector.id) : eq(mediaItems.seasonNumber, selector.number),
      )).orderBy(asc(mediaItems.id)).all();
    },
    readSavedArchives(discRecordIds: readonly DiscRecordId[]) {
      const detectedDiscArchives = reader.select({ id: originalDiscArchives.id, discRecordId: detectedDiscs.discRecordId })
        .from(detectedDiscs)
        .innerJoin(originalDiscArchives, eq(originalDiscArchives.detectedDiscId, detectedDiscs.id))
        .where(inArray(detectedDiscs.discRecordId, [...discRecordIds]));
      const migratedArchives = reader.select({ id: legacyCatalogAssociation.archiveId, discRecordId: legacyCatalogAssociation.discRecordId })
        .from(legacyCatalogAssociation)
        .where(inArray(legacyCatalogAssociation.discRecordId, [...discRecordIds]));
      return union(detectedDiscArchives, migratedArchives).orderBy(asc(sql`id`)).all();
    },
    readCoverageSummary(discRecordId: DiscRecordId, seasonId: MediaItemId) {
      const coverage = reader.select({
        episodeId: mediaItems.id,
        otherDiscs: sql<number>`count(distinct case when ${discCatalogs.discRecordId} <> ${discRecordId}
          then ${discCatalogs.discRecordId} end)`,
        references: sql<string>`group_concat(
          json_array(${discCatalogs.discRecordId}, ${discCatalogs.completedRevisionId},
            json_extract(${discCatalogDispositions.value}, '$.mappingId'))
          order by ${discCatalogs.discRecordId}, ${discCatalogDispositions.ordinal})`,
      }).from(mediaItems)
        .innerJoin(discCatalogDispositions, eq(discCatalogDispositions.episodeId, mediaItems.id))
        .innerJoin(discCatalogs, eq(discCatalogs.completedRevisionId, discCatalogDispositions.revisionId))
        .where(and(eq(mediaItems.parentId, seasonId), eq(mediaItems.kind, "episode")))
        .groupBy(mediaItems.id)
        .orderBy(asc(mediaItems.id))
        .all();
      const revision = createHash("sha256");
      let coveredByOtherDiscs = 0;
      for (const { episodeId, otherDiscs, references } of coverage) {
        revision.update(JSON.stringify([episodeId, references]));
        if (otherDiscs !== 0) coveredByOtherDiscs++;
      }
      return { revision: revision.digest("hex"), coveredByOtherDiscs };
    },
    readRosterSnapshots(refs: readonly string[]) {
      return reader.select().from(tmdbRosterSnapshots).where(inArray(tmdbRosterSnapshots.id, [...refs])).all();
    },
  };
}

export type SeasonWorkspaceReadAccess = ReturnType<typeof createSeasonWorkspaceReads>;
