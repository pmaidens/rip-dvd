import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";
import { alias } from "drizzle-orm/sqlite-core";

import type {
  DiscCatalogExpected, DiscCatalogKind, DiscCatalogState, EpisodeOverlapReview, LegacyCatalogMigrationUnit, TitleDisposition, TmdbRosterSnapshot,
} from "../disc-catalog.js";
import { DiscCatalogError } from "../errors.js";
import type { DiscRecordId, MediaItemId, OriginalDiscArchiveId } from "../types.js";
import { readDiscCatalogArchiveLinks } from "./disc-catalog-archive-links.js";
import { checkProposedTvSources, evaluateAlternateSources, unresolvedTitles } from "./disc-catalog-dispositions.js";
import { readSeasonRoster } from "./disc-catalog-roster.js";
import { episodeCoverage, reviewContext } from "./disc-catalog-store.js";
import {
  discCatalogDispositions, discCatalogProposals, discCatalogs, discSelections, episodeRosterMetadata,
  legacyCatalogAssociation, legacyCatalogSelectionLinks, mediaItems, tmdbRosterSnapshots,
} from "./schema.js";

type Reader = Pick<ReturnType<typeof drizzle>, "select">;

type ProposalScope = { discRecordId: DiscRecordId; expected: DiscCatalogExpected; kind: DiscCatalogKind };

function proposalScope({ discRecordId, expected, kind }: ProposalScope) {
  const changes = discCatalogProposals.input;
  return and(
    sql`json_extract(${changes}, '$.discRecordId') = ${discRecordId}`,
    sql`json_extract(${changes}, '$.kind') = ${kind}`,
    sql`json_extract(${changes}, '$.expected.identificationRevision') = ${expected.identificationRevision}`,
    sql`json_extract(${changes}, '$.expected.layoutRevision') is ${expected.layoutRevision}`,
    sql`json_extract(${changes}, '$.expected.draftRevision') is ${expected.draftRevision}`,
  );
}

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

export function createSeasonWorkspaceReads(
  reader: Reader,
  readCatalog: (discRecordId: DiscRecordId) => { state: DiscCatalogState; carry: readonly TitleDisposition[] },
  checkStagedSources: (reader: Reader, receipt: LegacyCatalogMigrationUnit) => boolean,
) {
  return {
    readCatalog,
    readRoster: (id: MediaItemId) => readSeasonRoster(reader, id, { allowUnnumbered: true }),
    checkTvProposal(input: Omit<Parameters<typeof checkProposedTvSources>[0], "previous"> & {
      catalog: ReturnType<typeof readCatalog>;
      subjectId: MediaItemId | null;
      reviewedOtherSources: readonly EpisodeOverlapReview[];
      complete: boolean;
    }) {
      const { catalog, subjectId, reviewedOtherSources, complete, ...proposal } = input;
      const { draft, completed, identification, resolvedSubjectId } = catalog.state;
      const previous = !draft ? [] : resolvedSubjectId === subjectId ? catalog.carry
        : reviewContext(reader, draft, proposal.layout, subjectId, identification, checkStagedSources).carry;
      const { dispositions, sourceIssue } = checkProposedTvSources({ ...proposal, previous });
      if (!dispositions) return { sourceIssue, overlapConflicts: [] };
      const missing = complete ? unresolvedTitles(proposal.layout, dispositions) : [];
      if (missing.length) return {
        sourceIssue: {
          code: "CATALOGING_INCOMPLETE", message: "Map or dismiss the remaining Catalog Candidates before completing.",
          layoutTitleIds: missing, episodeId: null,
        },
        overlapConflicts: [],
      };
      const ids = dispositions.flatMap((item) => item.action === "map" && item.role === "episode" ? [item.mediaItemId] : []);
      const coverage = episodeCoverage(reader, ids).filter(({ discRecordId }) => discRecordId !== identification.discRecordId);
      try {
        const reviews = evaluateAlternateSources({
          dispositions, completed: completed?.dispositions ?? [], previousDraft: previous,
          coverage, submitted: reviewedOtherSources, complete,
        });
        return { sourceIssue: null, overlapConflicts: reviews.filter(({ matches }) => !matches) };
      } catch (error) {
        if (!(error instanceof DiscCatalogError)) throw error;
        return {
          sourceIssue: { code: error.code, message: error.message, layoutTitleIds: [], episodeId: null },
          overlapConflicts: [],
        };
      }
    },
    findSeasons(showId: MediaItemId, selector: { id: MediaItemId } | { number: number }) {
      return reader.select().from(mediaItems).where(and(
        eq(mediaItems.kind, "season"),
        eq(mediaItems.parentId, showId),
        "id" in selector ? eq(mediaItems.id, selector.id) : eq(mediaItems.seasonNumber, selector.number),
      )).orderBy(asc(mediaItems.id)).all();
    },
    readCoverageSummary(discRecordId: DiscRecordId, seasonId: MediaItemId) {
      const coverage = reader.select({
        episodeId: mediaItems.id,
        otherDiscs: sql<string>`json_group_array(distinct ${discCatalogs.discRecordId})
          filter (where ${discCatalogs.discRecordId} <> ${discRecordId})`
          .mapWith((value) => JSON.parse(String(value)) as DiscRecordId[]),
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
      const otherDiscIds = new Set<DiscRecordId>();
      for (const { episodeId, otherDiscs, references } of coverage) {
        revision.update(JSON.stringify([episodeId, references]));
        if (otherDiscs.length) coveredByOtherDiscs++;
        for (const id of otherDiscs) otherDiscIds.add(id);
      }
      const links = readDiscCatalogArchiveLinks(reader, [...otherDiscIds]);
      const archivesByDisc = new Map<DiscRecordId, OriginalDiscArchiveId[]>();
      for (const { id, discRecordId: sourceDiscId } of links) {
        const archives = archivesByDisc.get(sourceDiscId);
        if (archives) archives.push(id);
        else archivesByDisc.set(sourceDiscId, [id]);
      }
      const uncertain = legacySelectionSources(reader)
        .innerJoin(mediaItems, eq(mediaItems.id, discSelections.mediaItemId))
        .where(and(eq(mediaItems.parentId, seasonId), eq(mediaItems.kind, "episode"), unresolvedLegacySource))
        .orderBy(asc(legacyCatalogSelectionLinks.selectionId)).all();
      revision.update(JSON.stringify([links, uncertain]));
      return { revision: revision.digest("hex"), coveredByOtherDiscs, archivesByDisc };
    },
    readUncertainSources(episodeIds: readonly MediaItemId[]) {
      return legacySelectionSources(reader)
        .where(and(inArray(discSelections.mediaItemId, [...episodeIds]), unresolvedLegacySource))
        .orderBy(asc(legacyCatalogSelectionLinks.selectionId)).all()
        .flatMap(({ discRecordId, outcome }) => outcome.status === "unresolved" ? [{ discRecordId, ...outcome }] : []);
    },
    findProposedSeasonContext(input: Omit<ProposalScope, "kind"> & {
      knownShowId: MediaItemId | null;
      seasonId?: MediaItemId;
      seasonNumber: number | null;
    }) {
      const changes = discCatalogProposals.input;
      const show = alias(mediaItems, "proposed_tv_show");
      const season = alias(mediaItems, "proposed_tv_season");
      const showChoice = sql<MediaItemId | null>`json_extract(${changes}, '$.subject.mediaItemId')`;
      const seasonNumber = sql<number | null>`coalesce(${season.seasonNumber}, json_extract(${changes}, '$.season.seasonNumber'))`;
      return reader.select({
        showId: show.id,
        seasonId: season.id,
        seasonNumber,
      }).from(discCatalogProposals)
        .leftJoin(show, and(eq(show.id, sql`coalesce(${input.knownShowId}, ${showChoice})`),
          eq(show.kind, "tv_show"), isNull(show.parentId)))
        .leftJoin(season, and(eq(season.parentId, show.id), eq(season.kind, "season"),
          eq(season.id, sql`json_extract(${changes}, '$.season.seasonId')`)))
        .where(and(
          proposalScope({ ...input, kind: "tv_show" }),
          input.knownShowId ? sql`(${showChoice} is null or ${showChoice} = ${input.knownShowId})` : undefined,
          input.seasonId ? eq(season.id, input.seasonId) : input.seasonNumber === null ? undefined
            : sql`${seasonNumber} = ${input.seasonNumber}`,
          sql`${seasonNumber} is not null`,
        )).orderBy(desc(sql`${discCatalogProposals}.rowid`)).limit(1).get() ?? null;
    },
    findCurrentProposal(input: ProposalScope & {
      season: { id: MediaItemId; rosterRevision: string } | { number: number } | null;
    }) {
      const { kind, season } = input;
      if (kind === "tv_show" && !season) return null;
      const changes = discCatalogProposals.input;
      const seasonFilter = season && ("id" in season
        ? sql`json_extract(${changes}, '$.season.seasonId') = ${season.id}
          and json_extract(${changes}, '$.season.expectedRosterRevision') = ${season.rosterRevision}`
        : sql`json_extract(${changes}, '$.season.seasonNumber') = ${season.number}`);
      return reader.select().from(discCatalogProposals).where(and(
        proposalScope(input),
        seasonFilter ?? undefined,
      )).orderBy(desc(sql`rowid`)).limit(1).get() ?? null;
    },
    findProviderEpisodes(tmdbIds: readonly number[]) {
      return reader.select({ id: episodeRosterMetadata.episodeId, tmdbId: episodeRosterMetadata.tmdbEpisodeId })
        .from(episodeRosterMetadata).where(inArray(episodeRosterMetadata.tmdbEpisodeId, [...tmdbIds])).all();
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
        tmdbSeasonId: sql<number | null>`json_extract(${value}, '$.tmdbSeasonId')`,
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
