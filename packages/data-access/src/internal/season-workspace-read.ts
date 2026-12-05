import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { DiscCatalogExpected, DiscCatalogKind, TmdbRosterSnapshot } from "../disc-catalog.js";
import type { DiscRecordId, MediaItemId } from "../types.js";
import { readDiscCatalogArchiveLinks } from "./disc-catalog-archive-links.js";
import {
  discCatalogDispositions, discCatalogProposals, discCatalogs, discSelections, episodeRosterMetadata,
  legacyCatalogAssociation, legacyCatalogSelectionLinks, mediaItems, tmdbRosterSnapshots,
} from "./schema.js";

type Reader = Pick<ReturnType<typeof drizzle>, "select">;

const unresolvedLegacySource = and(
  eq(discSelections.isCatalogActive, true),
  sql`json_extract(${legacyCatalogSelectionLinks.outcome}, '$.status') = 'unresolved'`,
);

function legacySelectionSources(reader: Reader) {
  return reader.select({
    discRecordId: legacyCatalogAssociation.discRecordId,
    outcome: legacyCatalogSelectionLinks.outcome,
  }).from(legacyCatalogSelectionLinks)
    .innerJoin(legacyCatalogAssociation, eq(legacyCatalogAssociation.archiveId, legacyCatalogSelectionLinks.archiveId))
    .innerJoin(discSelections, eq(discSelections.id, legacyCatalogSelectionLinks.selectionId));
}

export function createSeasonWorkspaceReads(reader: Reader) {
  return {
    findSeasons(showId: MediaItemId, selector: { id: MediaItemId } | { number: number }) {
      return reader.select().from(mediaItems).where(and(
        eq(mediaItems.kind, "season"),
        eq(mediaItems.parentId, showId),
        "id" in selector ? eq(mediaItems.id, selector.id) : eq(mediaItems.seasonNumber, selector.number),
      )).orderBy(asc(mediaItems.id)).all();
    },
    readSavedArchives: (discRecordIds: readonly DiscRecordId[]) => readDiscCatalogArchiveLinks(reader, discRecordIds),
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
      const uncertain = legacySelectionSources(reader)
        .innerJoin(mediaItems, eq(mediaItems.id, discSelections.mediaItemId))
        .where(and(eq(mediaItems.parentId, seasonId), eq(mediaItems.kind, "episode"), unresolvedLegacySource))
        .orderBy(asc(legacyCatalogSelectionLinks.selectionId)).all();
      revision.update(JSON.stringify(uncertain));
      return { revision: revision.digest("hex"), coveredByOtherDiscs };
    },
    readUncertainSources(episodeIds: readonly MediaItemId[]) {
      return legacySelectionSources(reader)
        .where(and(inArray(discSelections.mediaItemId, [...episodeIds]), unresolvedLegacySource))
        .orderBy(asc(legacyCatalogSelectionLinks.selectionId)).all()
        .flatMap(({ discRecordId, outcome }) => outcome.status === "unresolved" ? [{ discRecordId, ...outcome }] : []);
    },
    findCurrentProposal(input: {
      discRecordId: DiscRecordId;
      expected: DiscCatalogExpected;
      kind: DiscCatalogKind;
      season: { id: MediaItemId; rosterRevision: string } | { number: number } | null;
    }) {
      const { discRecordId, expected, kind, season } = input;
      if (kind === "tv_show" && !season) return null;
      const changes = discCatalogProposals.input;
      const seasonFilter = season && ("id" in season
        ? sql`json_extract(${changes}, '$.season.seasonId') = ${season.id}
          and json_extract(${changes}, '$.season.expectedRosterRevision') = ${season.rosterRevision}`
        : sql`json_extract(${changes}, '$.season.seasonNumber') = ${season.number}`);
      return reader.select().from(discCatalogProposals).where(and(
        sql`json_extract(${changes}, '$.discRecordId') = ${discRecordId}`,
        sql`json_extract(${changes}, '$.kind') = ${kind}`,
        sql`json_extract(${changes}, '$.expected.identificationRevision') = ${expected.identificationRevision}`,
        sql`json_extract(${changes}, '$.expected.layoutRevision') is ${expected.layoutRevision}`,
        sql`json_extract(${changes}, '$.expected.draftRevision') is ${expected.draftRevision}`,
        seasonFilter ?? undefined,
      )).orderBy(desc(sql`rowid`)).limit(1).get() ?? null;
    },
    readProposedRoster(snapshotRef: string, entryIds: readonly string[]) {
      const row = reader.select({ value: tmdbRosterSnapshots.value }).from(tmdbRosterSnapshots)
        .where(eq(tmdbRosterSnapshots.id, snapshotRef)).get();
      if (!row) return null;
      const { entries, ...provenance } = row.value;
      const accepted = new Set(entryIds);
      return { ...provenance, snapshotRef, entries: entries.filter(({ entryId }) => accepted.has(entryId)) };
    },
    readEpisodeProviderEvidence(episodeIds: readonly MediaItemId[]) {
      const value = tmdbRosterSnapshots.value;
      const entry = sql`provider_entry.value`.mapWith((data) => JSON.parse(String(data)) as TmdbRosterSnapshot["entries"][number]);
      return reader.select({
        episodeId: episodeRosterMetadata.episodeId,
        entry,
        tvShowTmdbId: sql<number>`json_extract(${value}, '$.tvShowTmdbId')`,
        seasonNumber: sql<number>`json_extract(${value}, '$.seasonNumber')`,
        locale: sql<string>`json_extract(${value}, '$.locale')`,
        fetchedAt: sql<string>`json_extract(${value}, '$.fetchedAt')`,
        expiresAt: sql<string>`json_extract(${value}, '$.expiresAt')`,
      }).from(episodeRosterMetadata)
        .innerJoin(tmdbRosterSnapshots, eq(tmdbRosterSnapshots.id, episodeRosterMetadata.snapshotRef))
        .innerJoin(sql`json_each(${value}, '$.entries') provider_entry`,
          sql`json_extract(provider_entry.value, '$.tmdbEpisodeId') = ${episodeRosterMetadata.tmdbEpisodeId}`)
        .where(inArray(episodeRosterMetadata.episodeId, [...episodeIds])).all();
    },
  };
}

export type SeasonWorkspaceReadAccess = ReturnType<typeof createSeasonWorkspaceReads>;
