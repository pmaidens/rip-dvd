import { suggestedMediaOutputRelativePath } from "../media-output-name.js";
import type { ArchivePlaybackSnapshot, CatalogMapping } from "../archive-playback.js";
import { and, asc, desc, eq, exists, inArray, lte, sql, type SQLWrapper } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";
import { alias } from "drizzle-orm/sqlite-core";

import { ACTIVE_ENCODE_WORK_STATUSES } from "../archive-recovery-work.js";
import { canonicalJson } from "../canonical-json.js";
import { isDiscCatalogExtraTarget } from "../disc-catalog.js";
import { matchingDiscIdentificationCandidate } from "../disc-identification-lookup.js";
import { normalizeMediaItemSearchTitle } from "../media-item-title-search.js";
import type {
  DiscCatalogAccess, DiscCatalogChanges, DiscCatalogCompletionPreview, DiscCatalogExpected, DiscCatalogLayout, DiscCatalogReadAccess,
  DiscCatalogRevision, DiscCatalogState, EpisodeSourceCoverage, LegacyCatalogMigrationUnit, MovieCatalogCompletionTitle,
  PreviewDiscCatalogInput, TitleDisposition,
} from "../disc-catalog.js";
import { decodeDvdTitleMap } from "../dvd-scan.js";
import { DiscCatalogError, RecordNotFoundError } from "../errors.js";
import type { DiscIdentificationDecision, DiscRecordId, MediaItem, MediaItemId, OriginalDiscArchiveId, TmdbIdentity } from "../types.js";
import { carryArtworkPreference } from "./artwork-preferences.js";
import { catalogLayout } from "./disc-catalog-layout.js";
import { readDiscCatalogArchiveLinks } from "./disc-catalog-archive-links.js";
import { applyDispositions, dispositionTitleId, reviewAlternateSources, unresolvedTitles } from "./disc-catalog-dispositions.js";
import { adoptSeasonRoster, catalogDigest, readSeasonRoster, saveRosterSnapshot, type InsertCatalogItem } from "./disc-catalog-roster.js";
import { readRetainedMediaHierarchy, validateTvMediaItem } from "./media-item-validation.js";
import { newId, requireRow } from "./persistence.js";
import {
  detectedDiscs, discCatalogDispositions, discCatalogIdentificationSubjects, discCatalogProposals,
  discCatalogRevisions, discCatalogs, discInspections, discInspectionScans, discRecords, discSelections, encodeJobs, mediaItems,
  dvdArchiveEvidenceHeaders, dvdTitleIdentityObservations, dvdTitleIdentitySelectionBindings,
  legacyCatalogAssociation, legacyCatalogLayouts, legacyCatalogMigrationReceipts, legacyCatalogSelectionLinks, mediaItemTmdbIdentities, mutationInvocations,
  originalDiscArchives, tmdbRosterSnapshots,
} from "./schema.js";
import { runKeyedWrite } from "./keyed-write.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

function catalogItem(reader: Reader, id: MediaItemId): MediaItem {
  return requireRow(reader.select().from(mediaItems).where(eq(mediaItems.id, id)).get(), "Media Item", id);
}

function findMoviesByTitle(reader: Reader, title: string) {
  const normalized = normalizeMediaItemSearchTitle(title);
  return reader.select().from(mediaItems).where(and(eq(mediaItems.kind, "movie"), sql`
    ${mediaItems.parentId} is null and (
      ${mediaItems.title} = ${title} or
      (${normalized} <> '' and rip_dvd_normalize_media_item_title(${mediaItems.title}) = ${normalized})
    )
  `)).orderBy(asc(mediaItems.id)).limit(2).all();
}

function providerSubjectId(reader: Reader, identity: TmdbIdentity): MediaItemId | undefined {
  return reader.select({ id: mediaItemTmdbIdentities.mediaItemId }).from(mediaItemTmdbIdentities)
    .where(and(eq(mediaItemTmdbIdentities.mediaType, identity.mediaType), eq(mediaItemTmdbIdentities.tmdbId, identity.tmdbId))).get()?.id;
}

function inferredMovieSubject(reader: Reader, state: DiscCatalogState): {
  selection: DiscCatalogChanges["subject"];
  ambiguousIds: MediaItemId[];
} {
  const identity = state.identification.identity;
  if (identity?.kind !== "movie") return { selection: undefined, ambiguousIds: [] };
  const provider = identity.subject?.source === "tmdb" ? identity.subject : null;
  const resolvedId = state.resolvedSubjectId ?? (provider && providerSubjectId(reader, { mediaType: provider.kind, tmdbId: provider.id }));
  if (resolvedId) return { selection: { mediaItemId: resolvedId }, ambiguousIds: [] };
  const matches = provider ? [] : findMoviesByTitle(reader, identity.title);
  if (matches.length > 1) return { selection: undefined, ambiguousIds: matches.map(({ id }) => id) };
  if (matches[0]) return { selection: { mediaItemId: matches[0].id }, ambiguousIds: [] };
  const year = matchingDiscIdentificationCandidate(state.identification)?.year ?? null;
  return {
    selection: { create: { title: identity.title, ...(year !== null && year >= 1800 && year <= 9999 && Number.isSafeInteger(year) && { year }) } },
    ambiguousIds: [],
  };
}

function latestLayoutScan(reader: Reader, id: DiscRecordId | SQLWrapper) {
  const scan = sql<unknown>`coalesce(${discInspectionScans.scanData}, ${detectedDiscs.scanData})`;
  return reader.select({ scan }).from(discInspections)
    .leftJoin(discInspectionScans, eq(discInspectionScans.discInspectionId, discInspections.id))
    .leftJoin(detectedDiscs, and(eq(detectedDiscs.id, discInspections.detectedDiscId),
      eq(detectedDiscs.discKind, "dvd"), lte(detectedDiscs.detectedAt, discInspections.completedAt)))
    .where(and(eq(discInspections.discRecordId, id), sql`${scan} is not null`))
    .orderBy(desc(discInspections.completedAt), desc(discInspections.id)).limit(1);
}

function layoutFromScan(id: DiscRecordId, fingerprint: string, scan: unknown) {
  const decoded = decodeDvdTitleMap(typeof scan === "string" ? JSON.parse(scan) : scan);
  return decoded?.titles.length ? catalogLayout(id, fingerprint, decoded.titles) : null;
}

export function readDiscCatalogLayout(reader: Reader, id: DiscRecordId): DiscCatalogLayout | null {
  const observation = reader.select({
    fingerprint: discRecords.dvdMetadataFingerprint,
    scan: sql<unknown>`(${latestLayoutScan(reader, discRecords.id)})`,
  }).from(discRecords).where(eq(discRecords.id, id)).get();
  const layout = observation && layoutFromScan(id, observation.fingerprint, observation.scan);
  if (layout) return layout;
  return reader.select().from(legacyCatalogLayouts).where(eq(legacyCatalogLayouts.discRecordId, id)).get()?.value ?? null;
}

export function readRevision(reader: Reader, id: DiscRecordId, revisionId: string | null): DiscCatalogRevision | null {
  if (!revisionId) return null;
  const revision = reader.select().from(discCatalogRevisions)
    .where(and(eq(discCatalogRevisions.discRecordId, id), eq(discCatalogRevisions.id, revisionId))).get();
  if (!revision) return null;
  const { createdAt, discRecordId, completed, reason, ...retained } = revision;
  const dispositions = reader.select({ value: discCatalogDispositions.value })
    .from(discCatalogDispositions).where(eq(discCatalogDispositions.revisionId, revisionId))
    .orderBy(asc(discCatalogDispositions.ordinal)).all().map(({ value }) => value);
  return { ...retained, dispositions };
}

export function insertCatalogRevision(
  transaction: Transaction, discRecordId: DiscRecordId,
  revision: DiscCatalogRevision, completed: boolean, timestamp: Date, reason?: string,
): void {
  const { dispositions, ...header } = revision;
  transaction.insert(discCatalogRevisions).values({
    ...header, discRecordId, completed, createdAt: timestamp, reason,
  }).run();
  for (const [ordinal, value] of dispositions.entries()) {
    transaction.insert(discCatalogDispositions).values({
      revisionId: revision.id, ordinal, value,
      targetId: value.action === "map" ? value.mediaItemId : null,
      seasonId: value.action === "map" ? value.seasonId : null,
      episodeId: value.action === "map" && value.role === "episode" ? value.mediaItemId : null,
    }).run();
  }
}

export function episodeCoverage(reader: Reader, ids: readonly MediaItemId[]): EpisodeSourceCoverage[] {
  if (!ids.length) return [];
  return reader.select({
    discRecordId: discCatalogs.discRecordId, completedRevisionId: discCatalogDispositions.revisionId,
    value: discCatalogDispositions.value,
  }).from(discCatalogDispositions)
    .innerJoin(discCatalogs, eq(discCatalogs.completedRevisionId, discCatalogDispositions.revisionId))
    .where(inArray(discCatalogDispositions.episodeId, [...new Set(ids)])).all()
    .flatMap(({ value, ...revision }) => value.action === "map"
      ? [{ ...revision, mappingId: value.mappingId, episodeId: value.mediaItemId }]
      : []);
}

function requireExpected(current: DiscCatalogState, expected: DiscCatalogExpected): void {
  if (canonicalJson(current.expected) !== canonicalJson(expected)) {
    throw new DiscCatalogError("STALE_CATALOG_REVISION", "Cataloging changed while you were reviewing it. Reload the Disc Catalog.",
      { discRecordId: current.discRecordId, current: current.expected, completedRevisionId: current.completed?.id ?? null });
  }
}


export interface DiscCatalogProposalScope {
  discRecordId: DiscRecordId;
  expected: DiscCatalogExpected;
  kind: DiscCatalogChanges["kind"];
}

export function discCatalogProposalScope({ discRecordId, expected, kind }: DiscCatalogProposalScope) {
  const changes = discCatalogProposals.input;
  return and(
    sql`json_extract(${changes}, '$.discRecordId') = ${discRecordId}`,
    sql`json_extract(${changes}, '$.kind') = ${kind}`,
    sql`json_extract(${changes}, '$.expected.identificationRevision') = ${expected.identificationRevision}`,
    sql`json_extract(${changes}, '$.expected.layoutRevision') is ${expected.layoutRevision}`,
    sql`json_extract(${changes}, '$.expected.draftRevision') is ${expected.draftRevision}`,
  );
}

export function findDiscCatalogProposal(reader: Reader, input: DiscCatalogProposalScope & {
  season: { id: MediaItemId; rosterRevision: string } | { number: number } | null;
}, providerPlacementOnly = false) {
  const { kind, season } = input;
  if (kind === "tv_show" && !season) return null;
  const changes = discCatalogProposals.input;
  const seasonFilter = season && ("id" in season
    ? sql`json_extract(${changes}, '$.season.seasonId') = ${season.id}
      and json_extract(${changes}, '$.season.expectedRosterRevision') = ${season.rosterRevision}`
    : sql`json_extract(${changes}, '$.season.seasonNumber') = ${season.number}`);
  return reader.select().from(discCatalogProposals).where(and(
    discCatalogProposalScope(input),
    seasonFilter ?? undefined,
    providerPlacementOnly ? sql`json_extract(${changes}, '$.placementEvidence.snapshotRef') is not null` : undefined,
  )).orderBy(desc(sql`rowid`)).limit(1).get() ?? null;
}

function resolveProposal(reader: Reader, input: PreviewDiscCatalogInput, state: DiscCatalogState) {
  const { proposalRef } = input;
  const manual = input.edits.map((edit) => ({ edit, evidence: { kind: "manual" as const } }));
  if (!proposalRef) return { changes: input, edits: manual };
  const proposal = reader.select().from(discCatalogProposals).where(eq(discCatalogProposals.id, proposalRef)).get()?.input;
  if (!proposal || proposal.discRecordId !== input.discRecordId || proposal.kind !== input.kind ||
    canonicalJson(proposal.expected) !== canonicalJson(input.expected) ||
    (input.subject && canonicalJson(input.subject) !== canonicalJson(proposal.subject)) ||
    (proposal.kind === "tv_show" && input.kind === "tv_show" &&
      (canonicalJson(proposal.season) !== canonicalJson(input.season) ||
        (input.rosterChanges && !sameProposedRoster(proposal.rosterChanges?.snapshot, input.rosterChanges.snapshot))))) {
    throw new DiscCatalogError("STALE_CATALOG_REVISION", "Review a proposal for the current Disc Catalog and Season.",
      { proposalRef });
  }
  if (proposal.kind === "movie" && proposal.subject) {
    const { selection } = inferredMovieSubject(reader, state);
    if (canonicalJson(selection) !== canonicalJson(proposal.subject)) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "Review the proposal for the current identified Movie.",
        { proposalRef, current: state.expected });
    }
  }
  const snapshotRef = proposal.placementEvidence?.snapshotRef;
  if (snapshotRef && proposal.kind === "tv_show") {
    const { season: selected } = proposal;
    const season = "seasonId" in selected ? { id: selected.seasonId, rosterRevision: selected.expectedRosterRevision }
      : { number: selected.seasonNumber };
    const latest = findDiscCatalogProposal(reader, { ...proposal, season }, true);
    if (latest?.input.placementEvidence?.revision !== proposal.placementEvidence?.revision) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "Episode placement evidence changed. Review the current suggestion.",
        { proposalRef, currentProposalRef: latest?.id ?? null, current: input.expected });
    }
    const snapshot = reader.select().from(tmdbRosterSnapshots).where(eq(tmdbRosterSnapshots.id, snapshotRef)).get()?.value;
    if (!snapshot || Date.parse(snapshot.expiresAt) <= Date.now()) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "Refresh the expired Episode placement evidence.",
        { proposalRef, currentProposalRef: latest?.id ?? null, current: input.expected });
    }
  }
  const edits = proposal.edits.filter((prior) => !input.edits.some((edit) => {
    if (edit.action === "remove_disposition") return false;
    if (edit.action !== "map" || prior.action !== "map") {
      const title = edit.action === "map" ? edit.source.layoutTitleId : edit.layoutTitleId;
      return (prior.action === "map" ? prior.source.layoutTitleId : prior.layoutTitleId) === title;
    }
    return canonicalJson(prior.source) === canonicalJson(edit.source) &&
      (input.kind !== "movie" || (prior.role === edit.role && canonicalJson(prior.target) === canonicalJson(edit.target)));
  })).map((edit) => ({ edit, evidence: { kind: "proposal" as const, proposalRef } }));
  const changes = {
    ...proposal, intent: input.intent,
    ...(proposal.kind === "tv_show" && input.kind === "tv_show" && input.rosterChanges
      ? { rosterChanges: input.rosterChanges } : {}),
    reviewedOtherSources: input.reviewedOtherSources ?? proposal.reviewedOtherSources,
    reviewedMovieOverlaps: input.reviewedMovieOverlaps ?? proposal.reviewedMovieOverlaps,
  };
  return { changes, edits: [...edits, ...manual] };
}

type SnapshotAdoption = NonNullable<Extract<DiscCatalogChanges, { kind: "tv_show" }>["rosterChanges"]>["snapshot"];

function sameProposedRoster(proposed: SnapshotAdoption, reviewed: SnapshotAdoption) {
  return proposed?.snapshotRef === reviewed?.snapshotRef &&
    canonicalJson(proposed?.acceptedEntryIds ?? []) === canonicalJson(reviewed?.acceptedEntryIds ?? []);
}

function completionEffects(
  reader: Reader, current: DiscCatalogState, changes: DiscCatalogChanges,
  edits: ReturnType<typeof resolveProposal>["edits"],
): Omit<DiscCatalogCompletionPreview, "previewToken" | "affectedBindings" | "futureOutputs"> {
  const completed = requireRow(current.completed ?? undefined, "completed Disc Catalog", current.discRecordId);
  const retained = [...completed.dispositions, ...(current.draft?.dispositions ?? [])];
  const targets = new Set(retained.flatMap((item) => item.action === "map" ? [item.mediaItemId] : []));
  targets.add(completed.subjectId);
  if (current.resolvedSubjectId) targets.add(current.resolvedSubjectId);
  const selectedSubject = changes.subject ?? (changes.kind === "movie" ? inferredMovieSubject(reader, current).selection : undefined);
  if (selectedSubject && "mediaItemId" in selectedSubject) targets.add(selectedSubject.mediaItemId);
  if (changes.kind === "tv_show" && "seasonId" in changes.season) targets.add(changes.season.seasonId);
  for (const { edit } of edits) {
    if (edit.action !== "map") continue;
    if ("mediaItemId" in edit.target) targets.add(edit.target.mediaItemId);
    if ("episodeId" in edit.target) targets.add(edit.target.episodeId);
  }
  const media = new Map<MediaItemId, MediaItem>();
  let pending = [...targets];
  while (pending.length) {
    const rows = reader.select().from(mediaItems).where(inArray(mediaItems.id, pending)).all();
    pending = [];
    for (const item of rows) media.set(item.id, item);
    for (const { parentId } of rows) if (parentId && !media.has(parentId)) pending.push(parentId);
  }
  const affectedSources = current.archiveIds.length ? reader.select({
    archiveId: originalDiscArchives.id, archiveRevision: originalDiscArchives.updatedAt,
    checkpointDigest: dvdArchiveEvidenceHeaders.currentManifestDigest,
    selectionId: discSelections.id, sourceKey: discSelections.sourceKey, targetId: discSelections.mediaItemId,
    titleObservationId: dvdTitleIdentityObservations.id, bindingState: dvdTitleIdentitySelectionBindings.state,
    archiveTitleNumber: dvdTitleIdentityObservations.displayTitleNumber,
    chapterStart: dvdTitleIdentityObservations.chapterStart, chapterEnd: dvdTitleIdentityObservations.chapterEnd,
    effectiveAngle: dvdTitleIdentityObservations.angleNumber, legacyLink: legacyCatalogSelectionLinks.outcome,
  }).from(originalDiscArchives)
    .leftJoin(dvdArchiveEvidenceHeaders, eq(dvdArchiveEvidenceHeaders.originalDiscArchiveId, originalDiscArchives.id))
    .leftJoin(discSelections, and(eq(discSelections.originalDiscArchiveId, originalDiscArchives.id), eq(discSelections.isCatalogActive, true)))
    .leftJoin(legacyCatalogSelectionLinks, eq(legacyCatalogSelectionLinks.selectionId, discSelections.id))
    .leftJoin(dvdTitleIdentitySelectionBindings, eq(dvdTitleIdentitySelectionBindings.discSelectionId, discSelections.id))
    .leftJoin(dvdTitleIdentityObservations, eq(dvdTitleIdentityObservations.id, dvdTitleIdentitySelectionBindings.lastObservationId))
    .where(inArray(originalDiscArchives.id, [...current.archiveIds]))
    .orderBy(asc(originalDiscArchives.id), asc(discSelections.id)).all()
    .map(({ archiveRevision, ...source }) => ({ ...source, archiveRevision: archiveRevision.toISOString() })) : [];
  const roster = changes.kind === "tv_show" ? changes.rosterChanges?.snapshot : undefined;
  const selectedEntries = roster ? new Set(roster.acceptedEntryIds) : null;
  const proposedRosterEntries = roster ? reader.select().from(tmdbRosterSnapshots)
    .where(eq(tmdbRosterSnapshots.id, roster.snapshotRef)).get()?.value.entries
    .filter((entry) => selectedEntries?.has(entry.entryId)) ?? [] : [];
  const affectedWork = current.archiveIds.length ? reader.select({
    id: encodeJobs.id, discSelectionId: encodeJobs.discSelectionId, status: encodeJobs.status, outputPath: encodeJobs.outputPath,
  }).from(encodeJobs).innerJoin(discSelections, eq(discSelections.id, encodeJobs.discSelectionId))
    .where(and(inArray(discSelections.originalDiscArchiveId, [...current.archiveIds]),
      inArray(encodeJobs.status, [...ACTIVE_ENCODE_WORK_STATUSES])))
    .orderBy(asc(encodeJobs.id)).all() : [];
  return {
    completedRevisionId: completed.id, expected: current.expected, archiveIds: current.archiveIds,
    previousDispositions: completed.dispositions, affectedSources, proposedRosterEntries, affectedWork,
    catalogChanges: { ...changes, subject: selectedSubject, edits: edits.map(({ edit }) => edit) } as DiscCatalogChanges,
    mediaItems: [...media.values()].sort((a, b) => a.id.localeCompare(b.id)).map(({
      id, parentId, kind, title, year, seasonNumber, episodeNumber,
    }) => ({ id, parentId, kind, title, year, seasonNumber, episodeNumber })),
  };
}

const completionPreviewOperation = "disc_catalog.preview_completion";

function validImportedTarget(
  hierarchy: ReturnType<typeof readRetainedMediaHierarchy>,
  mapping: Extract<TitleDisposition, { action: "map" }>,
  revision: DiscCatalogRevision,
): boolean {
  const item = hierarchy.item(mapping.mediaItemId);
  if (!item || (revision.kind === "tv_show" && mapping.source.kind !== "whole_title")) return false;
  const season = mapping.seasonId ? hierarchy.item(mapping.seasonId) : null;
  if (mapping.seasonId && (season?.kind !== "season" || season.parentId !== revision.subjectId)) return false;
  if ((season && !hierarchy.allowsTvNumber(season)) || (item.kind === "episode" && !hierarchy.allowsTvNumber(item))) return false;
  if (mapping.role === "main_feature") return item.kind === "movie" && item.id === revision.subjectId;
  if (mapping.role === "episode") return item.kind === "episode" && season != null && item.parentId === season.id;
  if (mapping.role === "other" && item.kind === "movie" && item.id === revision.subjectId &&
    mapping.source.kind === "chapter_range") return true;
  return item.kind === mapping.role &&
    (item.parentId === revision.subjectId || (season != null && item.parentId === season.id));
}

export function reviewContext(
  reader: Reader, active: DiscCatalogRevision, layout: DiscCatalogLayout | null,
  resolvedSubjectId: MediaItemId | null, identification: Pick<DiscIdentificationDecision, "identity" | "subjectRevision">,
  checkStagedSources: (reader: Reader, receipt: LegacyCatalogMigrationUnit) => boolean,
) {
  const layoutIds = new Set(layout?.titles.map((title) => title.layoutTitleId));
  const currentSeason = identification.identity?.seasonNumber ?? null;
  const identificationChanged = active.identificationRevision !== String(identification.subjectRevision);
  const correctedSeason = identificationChanged && currentSeason !== active.identifiedSeasonNumber ? currentSeason : null;
  const seasons = correctedSeason === null ? [] : reader.select({ id: mediaItems.id }).from(mediaItems)
    .where(and(eq(mediaItems.parentId, active.subjectId), eq(mediaItems.kind, "season"),
      eq(mediaItems.seasonNumber, correctedSeason))).all();
  const seasonId = seasons.length === 1 ? seasons[0]!.id : null;
  const staged = reader.select({ outcome: legacyCatalogMigrationReceipts.outcome }).from(legacyCatalogMigrationReceipts)
    .where(eq(legacyCatalogMigrationReceipts.stagedDraftRevision, active.id)).get()?.outcome;
  const imported = resolvedSubjectId !== active.subjectId ? [] : active.dispositions.flatMap((item) =>
    item.action === "map" && item.evidence.kind === "legacy" && layoutIds.has(dispositionTitleId(item))
      ? [item.mediaItemId, ...(item.seasonId ? [item.seasonId] : [])] : []);
  const hierarchy = imported.length && (!staged || checkStagedSources(reader, staged))
    ? readRetainedMediaHierarchy(reader, imported) : null;
  const fits = (item: TitleDisposition) =>
    resolvedSubjectId === active.subjectId && layoutIds.has(dispositionTitleId(item)) &&
    (item.action !== "map" || (
      (correctedSeason === null || (seasonId !== null && item.seasonId === seasonId)) &&
      (item.evidence.kind !== "legacy" ||
        (hierarchy !== null && validImportedTarget(hierarchy, item, active)))
    ));
  const carry: TitleDisposition[] = [];
  const review = [...active.reviewRequiredDispositions];
  for (const disposition of active.dispositions) {
    (fits(disposition) ? carry : review).push(disposition);
  }
  return { carry, review };
}

function identificationBeforeReview(reader: Reader, active: DiscCatalogRevision | null, identificationRevision: string) {
  if (!active) return null;
  if (active.identificationRevision !== identificationRevision) return active;
  if (!active.reviewRequiredDispositions.length || !active.previousRevisionId) return null;

  // Partial saves adopt the current identification revision but can leave some
  // dispositions for review. Follow those drafts to the last earlier context.
  const previousContext = sql`with recursive prior as (
    select * from ${discCatalogRevisions} where ${discCatalogRevisions.id} = ${active.previousRevisionId}
    union all
    select parent.* from ${discCatalogRevisions} as parent
    join prior on parent.id = prior.previous_revision_id
    where prior.identification_revision = ${identificationRevision}
      and json_array_length(prior.review_required_dispositions) > 0
  ) select id from prior where identification_revision <> ${identificationRevision}`;
  return reader.select({
    kind: discCatalogRevisions.kind,
    subjectId: discCatalogRevisions.subjectId,
    identifiedSeasonNumber: discCatalogRevisions.identifiedSeasonNumber,
  }).from(discCatalogRevisions).where(eq(discCatalogRevisions.id, sql`(${previousContext})`)).get() ?? null;
}

function mappingReviewReason(
  reader: Reader, active: DiscCatalogRevision | null, identification: DiscIdentificationDecision, resolvedSubjectId: MediaItemId | null,
): DiscCatalogState["mappingReviewReason"] {
  const prior = identificationBeforeReview(reader, active, String(identification.subjectRevision));
  if (!prior) return null;
  const { identity } = identification;
  if (prior.kind !== "tv_show" || identity?.kind !== "tv_show" || prior.identifiedSeasonNumber === identity.seasonNumber) {
    return "identification_changed";
  }
  const provider = identity.subject?.source === "tmdb" ? identity.subject : null;
  const subjectId = resolvedSubjectId ?? (provider && providerSubjectId(reader, { mediaType: provider.kind, tmdbId: provider.id }));
  if (identity.subject || subjectId) {
    return subjectId === prior.subjectId ? "season_changed" : "identification_changed";
  }
  // Compare the manual label for the explanation only. Carrying mappings
  // forward still requires the resolved Media Item in reviewContext.
  const previous = reader.select({ title: mediaItems.title }).from(mediaItems).where(eq(mediaItems.id, prior.subjectId)).get();
  return previous?.title === identity.title ? "season_changed" : "identification_changed";
}

export function createDiscCatalogAccess(database: Database, dependencies: {
  findIdentification: (id: DiscRecordId, reader: Reader) => DiscIdentificationDecision | null;
  insertItem: InsertCatalogItem;
  checkStagedSources: (reader: Reader, receipt: LegacyCatalogMigrationUnit) => boolean;
  ensureTmdbIdentity: (transaction: Transaction, item: MediaItem, identity: TmdbIdentity, timestamp: Date) => void;
  readArchivePlayback: (id: OriginalDiscArchiveId, reader: Reader) => ArchivePlaybackSnapshot;
  retainArchivePlayback: (transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date, previous: ArchivePlaybackSnapshot) => void;
  materializeUnaffectedRescue: (transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date) => void;
}): DiscCatalogAccess & {
  readFrom(id: DiscRecordId, reader: Reader): DiscCatalogState;
  snapshot: DiscCatalogReadAccess & {
    readWithCarry(id: DiscRecordId): { state: DiscCatalogState; carry: TitleDisposition[] };
  };
} {
  function readWithCarry(id: DiscRecordId, reader: Reader): { state: DiscCatalogState; carry: TitleDisposition[] } {
    const identification = dependencies.findIdentification(id, reader);
    if (!identification) throw new RecordNotFoundError("Disc Record", id);
    const identificationRevision = String(identification.subjectRevision);
    const layout = readDiscCatalogLayout(reader, id);
    const head = reader.select().from(discCatalogs).where(eq(discCatalogs.discRecordId, id)).get();
    const pinned = reader.select().from(discCatalogIdentificationSubjects)
      .where(and(eq(discCatalogIdentificationSubjects.discRecordId, id),
        eq(discCatalogIdentificationSubjects.subjectRevision, identification.subjectRevision))).get();
    const identified = identification.identity?.subject;
    const resolvedSubjectId = pinned?.mediaItemId ?? (identified?.source === "catalog" ? identified.id : null);
    const draft = readRevision(reader, id, head?.draftRevision ?? null);
    const completed = readRevision(reader, id, head?.completedRevisionId ?? null);
    const active = draft ?? completed;
    const { carry, review } = active
      ? reviewContext(reader, active, layout, resolvedSubjectId ?? (identification.identity ? null : active.subjectId),
        identification, dependencies.checkStagedSources)
      : { carry: [], review: [] };
    const migrationIssues = reader.select({ outcome: legacyCatalogSelectionLinks.outcome })
      .from(legacyCatalogSelectionLinks)
      .innerJoin(legacyCatalogAssociation, eq(legacyCatalogAssociation.archiveId, legacyCatalogSelectionLinks.archiveId))
      .innerJoin(discSelections, eq(discSelections.id, legacyCatalogSelectionLinks.selectionId))
      .where(and(eq(legacyCatalogAssociation.discRecordId, id), eq(discSelections.isCatalogActive, true)))
      .orderBy(asc(legacyCatalogSelectionLinks.selectionId))
      .all().flatMap(({ outcome }) => outcome.status === "unresolved" ? [outcome] : []);
    const archiveIds = readDiscCatalogArchiveLinks(reader, [id]).map((archive) => archive.id);
    const state = {
      discRecordId: id, identification, resolvedSubjectId, layout, draft, completed, archiveIds,
      expected: { identificationRevision, layoutRevision: layout?.revision ?? null, draftRevision: draft?.id ?? null },
      reviewRequired: review.length > 0 || (!completed && migrationIssues.length > 0) || (active !== null && (active.identificationRevision !== identificationRevision ||
        active.layoutRevision !== layout?.revision)),
      mappingReviewReason: mappingReviewReason(reader, active, identification, resolvedSubjectId),
      reviewRequiredDispositions: review,
      unresolvedLayoutTitleIds: unresolvedTitles(layout, carry),
      migrationIssues,
    };
    return { state, carry };
  }

  const read = (id: DiscRecordId, reader: Reader) => readWithCarry(id, reader).state;

  function resolveSubject(
    state: DiscCatalogState, changes: DiscCatalogChanges, transaction: Transaction, timestamp: Date,
  ): MediaItem {
    const identity = state.identification.identity;
    if (!identity || identity.kind !== changes.kind) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Save the matching Disc Identification before Cataloging.");
    }
    const provider = identity.subject?.source === "tmdb" ? identity.subject : undefined;
    const resolvedId = state.resolvedSubjectId ?? (provider && providerSubjectId(transaction, { mediaType: provider.kind, tmdbId: provider.id }));
    const inferred = !changes.subject && !resolvedId && changes.kind === "movie" ? inferredMovieSubject(transaction, state) : null;
    if (inferred?.ambiguousIds.length) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Select the matching local Movie in Disc Identification.",
        { mediaItemIds: inferred.ambiguousIds });
    }
    const selected = changes.subject ?? inferred?.selection;
    const selectedId = selected && "mediaItemId" in selected ? selected.mediaItemId : undefined;
    if (resolvedId && selected && selectedId !== resolvedId) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Use Disc Identification to change the selected subject.",
        { mediaItemId: resolvedId });
    }
    const itemId = resolvedId ?? selectedId;
    const creation = selected && "create" in selected ? selected.create : undefined;
    const item = itemId ? catalogItem(transaction, itemId) : creation ? dependencies.insertItem(transaction, {
      ...creation, kind: changes.kind, id: newId<MediaItemId>(),
    }, timestamp) : null;
    if (changes.kind === "movie" && selected && !resolvedId && item && item.title !== identity.title) {
      const identifiedTitle = normalizeMediaItemSearchTitle(identity.title);
      if (!identifiedTitle || normalizeMediaItemSearchTitle(item.title) !== identifiedTitle) {
        throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Use Disc Identification to change the selected Movie.");
      }
    }
    if (!item || item.kind !== changes.kind || item.parentId !== null) {
      throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Confirm a local Media Item of the identified kind.");
    }
    if (provider) {
      dependencies.ensureTmdbIdentity(transaction, item, { mediaType: provider.kind, tmdbId: provider.id }, timestamp);
    }
    if (state.resolvedSubjectId === null) {
      const revision = state.identification.subjectRevision + 1;
      const pin = { subjectRevision: revision, mediaItemId: item.id };
      transaction.insert(discCatalogIdentificationSubjects).values({ discRecordId: state.discRecordId, ...pin })
        .onConflictDoUpdate({ target: discCatalogIdentificationSubjects.discRecordId, set: pin }).run();
      transaction.update(discRecords).set({
        identificationSubjectRevision: revision,
        identificationDecisionRevision: state.identification.decisionRevision + 1,
      }).where(eq(discRecords.id, state.discRecordId)).run();
      // Binding a local Catalog item leaves the identified work and Season unchanged.
      carryArtworkPreference(transaction, state.discRecordId, state.identification.subjectRevision, revision);
    }
    return item;
  }

  const readLegacySelection: DiscCatalogReadAccess["readLegacySelection"] = (id) =>
    database.select().from(legacyCatalogSelectionLinks).where(eq(legacyCatalogSelectionLinks.selectionId, id)).get()?.outcome ?? null;
  const activeRevision = alias(discCatalogRevisions, "active_catalog_revision");
  const catalogUpdatedAt = sql<Date>`coalesce(${activeRevision.createdAt}, ${discRecords.createdAt})`.mapWith(discRecords.createdAt);
  const migrationIssue = database.select({ id: legacyCatalogSelectionLinks.selectionId })
    .from(legacyCatalogSelectionLinks)
    .innerJoin(legacyCatalogAssociation, eq(legacyCatalogAssociation.archiveId, legacyCatalogSelectionLinks.archiveId))
    .innerJoin(discSelections, eq(discSelections.id, legacyCatalogSelectionLinks.selectionId))
    .where(and(eq(legacyCatalogAssociation.discRecordId, discRecords.id), eq(discSelections.isCatalogActive, true),
      sql`json_extract(${legacyCatalogSelectionLinks.outcome}, '$.status') = 'unresolved'`));
  const activeRevisionJoin = and(eq(activeRevision.discRecordId, discRecords.id),
    eq(activeRevision.id, sql`coalesce(${discCatalogs.draftRevision}, ${discCatalogs.completedRevisionId})`));
  const hasCatalogHead = sql`${activeRevision.id} is not null or ${exists(migrationIssue)}`;
  const listCatalogHeads: DiscCatalogReadAccess["listCatalogHeads"] = () =>
    database.select({ id: discRecords.id, updatedAt: catalogUpdatedAt }).from(discRecords)
      .leftJoin(discCatalogs, eq(discCatalogs.discRecordId, discRecords.id))
      .leftJoin(activeRevision, activeRevisionJoin).where(hasCatalogHead)
      .orderBy(desc(catalogUpdatedAt), asc(discRecords.id)).all();

  const listCatalogAttention: DiscCatalogReadAccess["listCatalogAttention"] = () => {
    const dispositions = database.select({ ordinal: discCatalogDispositions.ordinal }).from(discCatalogDispositions)
      .where(eq(discCatalogDispositions.revisionId, activeRevision.id));
    const imported = database.select({ ordinal: discCatalogDispositions.ordinal }).from(discCatalogDispositions)
      .where(and(eq(discCatalogDispositions.revisionId, activeRevision.id),
        sql`json_extract(${discCatalogDispositions.value}, '$.evidence.kind') = 'legacy'`));
    const immediatelyDue = sql`(
      ${discCatalogs.draftRevision} is not null or ${activeRevision.id} is null
      or ${activeRevision.identificationRevision} <> cast(${discRecords.identificationSubjectRevision} as text)
      or json_array_length(${activeRevision.reviewRequiredDispositions}) > 0
    )`;
    const rows = database.select({
      id: discRecords.id,
      identity: discRecords.identificationIdentity,
      subjectRevision: discRecords.identificationSubjectRevision,
      pinnedSubjectId: discCatalogIdentificationSubjects.mediaItemId,
      activeSubjectId: activeRevision.subjectId,
      revisionId: activeRevision.id,
      layoutRevision: activeRevision.layoutRevision,
      fingerprint: discRecords.dvdMetadataFingerprint,
      immediatelyDue: sql<boolean>`${immediatelyDue}`.mapWith(Boolean),
      scan: sql<unknown>`case when not ${immediatelyDue} then (${latestLayoutScan(database, discRecords.id)}) end`,
      legacyLayoutRevision: sql<string | null>`json_extract(${legacyCatalogLayouts.value}, '$.revision')`,
      hasDispositions: sql<boolean>`${exists(dispositions)}`.mapWith(Boolean),
      hasImportedMappings: sql<boolean>`${exists(imported)}`.mapWith(Boolean),
    }).from(discRecords)
      .leftJoin(discCatalogs, eq(discCatalogs.discRecordId, discRecords.id))
      .leftJoin(activeRevision, activeRevisionJoin)
      .leftJoin(discCatalogIdentificationSubjects, and(eq(discCatalogIdentificationSubjects.discRecordId, discRecords.id),
      eq(discCatalogIdentificationSubjects.subjectRevision, discRecords.identificationSubjectRevision)))
      .leftJoin(legacyCatalogLayouts, eq(legacyCatalogLayouts.discRecordId, discRecords.id))
      .where(hasCatalogHead)
      .orderBy(desc(catalogUpdatedAt), asc(discRecords.id)).all();

    return rows.filter((row) => {
      if (row.immediatelyDue) return true;
      const layout = layoutFromScan(row.id, row.fingerprint, row.scan);
      if ((layout?.revision ?? row.legacyLayoutRevision) !== row.layoutRevision) return true;
      const identified = row.identity?.subject;
      const subjectId = row.pinnedSubjectId ?? (identified?.source === "catalog" ? identified.id : null)
        ?? (row.identity ? null : row.activeSubjectId);
      if (subjectId !== row.activeSubjectId && row.hasDispositions) return true;
      // Native completions validated their dispositions against the saved layout. Imported
      // mappings can also depend on mutable Media Item hierarchy and retained source proof.
      if (!row.hasImportedMappings) return false;
      const active = readRevision(database, row.id, row.revisionId);
      return active !== null && reviewContext(database, active, layout ?? readDiscCatalogLayout(database, row.id),
        subjectId, row, dependencies.checkStagedSources).review.length > 0;
    }).map(({ id, identity }) => ({ id, title: identity?.title ?? null }));
  };
  // A completed revision can carry mappings first staged in an earlier draft.
  // Read the receipt from its ancestry, since later staging can replace live links.
  function revisionLineage(revisionId: string | SQLWrapper) {
    const ancestor = alias(discCatalogRevisions, "catalog_ancestor");
    return sql`with recursive lineage(id) as (
      select ${revisionId}
      union all
      select ${ancestor.previousRevisionId} from ${discCatalogRevisions} as ${sql.identifier("catalog_ancestor")}
      join lineage on ${ancestor.id} = lineage.id where ${ancestor.previousRevisionId} is not null
    ) select id from lineage`;
  }
  function migrationReceiptInLineage(revisionId: string | SQLWrapper) {
    return sql`coalesce(${legacyCatalogMigrationReceipts.stagedDraftRevision},
      json_extract(${legacyCatalogMigrationReceipts.outcome}, '$.completedRevisionId')) in (${revisionLineage(revisionId)})`;
  }
  function writeRevision(transaction: Transaction, state: DiscCatalogState, changes: ReturnType<typeof resolveProposal>["changes"],
    edits: ReturnType<typeof resolveProposal>["edits"], timestamp: Date) {
    if (edits.length > 512) throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "Submit at most 512 disposition edits per pass.");
    if (!state.layout) throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "This Disc Record needs a completed DVD inspection with title evidence.");
    const layout = state.layout;
    if (state.completed && !state.draft) {
      throw new DiscCatalogError("STALE_CATALOG_REVISION", "Open a correction draft before editing the completed Disc Catalog.",
        { completedRevisionId: state.completed.id });
    }
    const complete = changes.intent === "complete";
    const subject = resolveSubject(state, changes, transaction, timestamp);
    if (changes.kind === "tv_show" && "placementEvidence" in changes && changes.placementEvidence?.snapshotRef) {
      const snapshot = transaction.select().from(tmdbRosterSnapshots)
        .where(eq(tmdbRosterSnapshots.id, changes.placementEvidence.snapshotRef)).get()?.value;
      const provider = transaction.select().from(mediaItemTmdbIdentities)
        .where(eq(mediaItemTmdbIdentities.mediaItemId, subject.id)).get();
      const seasonNumber = "seasonNumber" in changes.season ? changes.season.seasonNumber
        : catalogItem(transaction, changes.season.seasonId).seasonNumber;
      if (!snapshot || provider?.mediaType !== "tv_show" || provider.tmdbId !== snapshot.tvShowTmdbId ||
        seasonNumber !== snapshot.seasonNumber) {
        throw new DiscCatalogError("STALE_CATALOG_REVISION", "The TV Show or Season of the Episode placement evidence changed.", {
          showId: subject.id, seasonId: "seasonId" in changes.season ? changes.season.seasonId : null,
          seasonNumber, snapshotRef: changes.placementEvidence.snapshotRef, current: state.expected,
        });
      }
    }
    const season = changes.kind === "tv_show" ? adoptSeasonRoster({
      transaction, showId: subject.id, selection: changes.season, changes: changes.rosterChanges,
      timestamp, insertItem: dependencies.insertItem, newItemId: newId<MediaItemId>,
    }) : null;
    const seasonId = season?.seasonId ?? null;
    const { carry, review } = state.draft
      ? reviewContext(transaction, state.draft, layout, subject.id, state.identification, dependencies.checkStagedSources)
      : { carry: [], review: [] };
    const dispositions = applyDispositions({
      kind: changes.kind, layout, previous: carry, edits, seasonId, reviewedMovieOverlaps: changes.reviewedMovieOverlaps,
      resolveTarget(edit) {
        if (edit.role === "main_feature") {
          if (changes.kind !== "movie" || edit.target.identifiedMovie !== true || edit.source.kind !== "whole_title") {
            throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "The feature must target the identified Movie.");
          }
          return subject.id;
        }
        if (edit.role === "episode") {
          const id = "episodeId" in edit.target ? edit.target.episodeId : season?.entries.get(edit.target.clientRef);
          const episode = id ? catalogItem(transaction, id) : null;
          if (!episode || episode.kind !== "episode" || episode.parentId !== seasonId ||
            changes.kind !== "tv_show" || edit.source.kind !== "whole_title") {
            throw new DiscCatalogError("TV_HIERARCHY_INVALID", "Map a whole title to an Episode in the selected Season.",
              { seasonId, episodeId: id });
          }
          validateTvMediaItem(episode.id, episode, transaction);
          return episode.id;
        }
        const extra = "mediaItemId" in edit.target ? catalogItem(transaction, edit.target.mediaItemId) :
          dependencies.insertItem(transaction, {
            ...edit.target.createExtra, id: newId<MediaItemId>(), kind: edit.role, parentId: seasonId ?? subject.id,
          }, timestamp);
        if (!isDiscCatalogExtraTarget(extra, edit.role, subject.id, seasonId)) {
          throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Select an extra with the declared role under the identified work or selected Season.",
            { mediaItemId: extra.id, subjectId: subject.id, seasonId });
        }
        return extra.id;
      },
    });
    const unresolved = unresolvedTitles(layout, dispositions);
    const unresolvedIds = new Set(unresolved);
    const revivedTitleIds = changes.kind === "tv_show" ? [...new Set([
      ...(state.draft?.layoutRevision === layout.revision ? state.draft.revivedTitleIds ?? [] : []),
      ...edits.flatMap(({ edit }) => edit.action === "remove_disposition" ? [edit.layoutTitleId] : []),
    ])].filter((id) => unresolvedIds.has(id)) : [];
    if (complete && unresolved.length) {
      throw new DiscCatalogError("CATALOGING_INCOMPLETE", "Map or dismiss every unresolved Catalog Candidate before completing.",
        { layoutTitleIds: unresolved });
    }
    const ids = dispositions.flatMap((item) =>
      item.action === "map" && item.role === "episode" ? [item.mediaItemId] : []);
    const reviewed = reviewAlternateSources({
      dispositions, completed: state.completed?.dispositions ?? [], previousDraft: carry, complete,
      coverage: episodeCoverage(transaction, ids).filter((other) => other.discRecordId !== state.discRecordId),
      submitted: changes.reviewedOtherSources ?? [],
    });
    const resolved = new Set(reviewed.map(dispositionTitleId));
    const reviewRequiredDispositions = complete ? [] : review.filter((item) => !resolved.has(dispositionTitleId(item)));
    const latest = requireRow(dependencies.findIdentification(state.discRecordId, transaction) ?? undefined,
      "Disc Record", state.discRecordId);
    const revision: DiscCatalogRevision = {
      id: newId(), previousRevisionId: state.draft?.id ?? null, kind: changes.kind, subjectId: subject.id,
      identificationRevision: String(latest.subjectRevision), identifiedSeasonNumber: latest.identity?.seasonNumber ?? null,
      layoutRevision: layout.revision, dispositions: reviewed, reviewRequiredDispositions, revivedTitleIds,
    };
    insertCatalogRevision(transaction, state.discRecordId, revision, complete, timestamp);
    const head = {
      draftRevision: complete ? null : revision.id,
      completedRevisionId: complete ? revision.id : state.completed?.id ?? null,
    };
    transaction.insert(discCatalogs).values({ discRecordId: state.discRecordId, ...head })
      .onConflictDoUpdate({ target: discCatalogs.discRecordId, set: head }).run();
    return { ...read(state.discRecordId, transaction), seasonId };
  }

  function previewEffects(reader: Reader, state: DiscCatalogState, changes: DiscCatalogChanges, edits: ReturnType<typeof resolveProposal>["edits"]) {
    return {
      ...completionEffects(reader, state, changes, edits),
      priorBindings: state.archiveIds.map((archiveId) => ({ archiveId, before: dependencies.readArchivePlayback(archiveId, reader) })),
    };
  }

  function proposedEffects(reader: Reader, next: DiscCatalogState, plan: ReturnType<typeof previewEffects>) {
    const { priorBindings, ...effects } = plan;
    const mappings = (next.completed?.dispositions ?? []).filter((item): item is CatalogMapping => item.action === "map");
    const media = new Map<MediaItemId, MediaItem>();
    for (const mapping of mappings) {
      let id: MediaItemId | null = mapping.mediaItemId;
      while (id && !media.has(id)) {
        const item = catalogItem(reader, id);
        media.set(id, item);
        id = item.parentId;
      }
    }
    const titleNumbers = new Map(next.layout?.titles.map(({ layoutTitleId, number }) => [layoutTitleId, number]));
    const outputs = mappings.map(({ source, role, mediaItemId }) => ({
      source, role, titleNumber: titleNumbers.get(source.layoutTitleId) ?? null, relativePath: suggestedMediaOutputRelativePath({
        item: media.get(mediaItemId)!, mediaItemsById: media, selectionQualifier: null,
      }),
    }));
    const paths = new Map<string, number>();
    for (const { relativePath } of outputs) {
      if (relativePath) paths.set(relativePath, (paths.get(relativePath) ?? 0) + 1);
    }
    const futureOutputs = outputs.map((output) => ({ ...output, requiresDistinctName: output.relativePath !== null &&
      (paths.get(output.relativePath) ?? 0) > 1 }));
    const completed = next.completed;
    const outputByMappingId = new Map(mappings.map(({ mappingId }, index) => [mappingId, futureOutputs[index]!]));
    const movieTitles: MovieCatalogCompletionTitle[] | undefined = completed?.kind === "movie" ? completed.dispositions.map((item) => {
      const layoutTitleId = dispositionTitleId(item);
      const titleNumber = requireRow(titleNumbers.get(layoutTitleId), "inspected title", layoutTitleId);
      if (item.action === "dismiss") return { action: "dismiss", titleNumber, reason: item.reason };
      const { kind, title, year } = requireRow(media.get(item.mediaItemId), "Media Item", item.mediaItemId);
      const output = requireRow(outputByMappingId.get(item.mappingId), "planned output", item.mappingId);
      return {
        action: "map", titleNumber, role: item.role, label: item.label, source: item.source, target: { kind, title, year },
        suggestedOutputName: output.relativePath, requiresDistinctName: output.requiresDistinctName,
      };
    }) : undefined;
    return { ...effects,
      ...(movieTitles ? { movieTitles } : {}),
      affectedBindings: priorBindings.map(({ archiveId, before }) => ({
        archiveId, before,
        after: dependencies.readArchivePlayback(archiveId, reader).items.map(({
          state, playback, proof, reasons, readinessReasons, mapping, mediaTitle, inspectedTitleNumber,
        }) => ({
          state, playback, proof, reasons, readinessReasons, source: mapping.source, role: mapping.role,
          ...(completed?.kind === "movie" && { mediaTitle, inspectedTitleNumber }),
        })),
      })),
      futureOutputs,
    };
  }

  const listCompletedRevisions: DiscCatalogReadAccess["listCompletedRevisions"] = (id, { revisionId, legacySelectionId }) => {
    const matchingSelection = legacySelectionId === undefined ? undefined : exists(database.select({ ordinal: discCatalogDispositions.ordinal })
      .from(discCatalogDispositions)
      .where(and(eq(discCatalogDispositions.revisionId, discCatalogRevisions.id), sql`exists (
        select 1 from ${legacyCatalogMigrationReceipts}, json_each(${legacyCatalogMigrationReceipts.outcome}, '$.selections') as selection
        where ${migrationReceiptInLineage(discCatalogRevisions.id)}
          and json_extract(selection.value, '$.status') = 'linked'
          and json_extract(selection.value, '$.selectionId') = ${legacySelectionId}
          and json_extract(selection.value, '$.mappingId') = json_extract(${discCatalogDispositions.value}, '$.mappingId')
      )`)));
    return database.select({ id: discCatalogRevisions.id, createdAt: discCatalogRevisions.createdAt })
      .from(discCatalogRevisions)
      .where(and(eq(discCatalogRevisions.discRecordId, id), eq(discCatalogRevisions.completed, true),
        revisionId === undefined ? undefined : eq(discCatalogRevisions.id, revisionId), matchingSelection))
      .orderBy(desc(discCatalogRevisions.createdAt), asc(discCatalogRevisions.id)).all();
  };
  const readMigrationHistory: DiscCatalogReadAccess["readMigrationHistory"] = (revisionId) => {
    const outcomes = database.select({ outcome: legacyCatalogMigrationReceipts.outcome })
      .from(legacyCatalogMigrationReceipts)
      .where(migrationReceiptInLineage(revisionId))
      .orderBy(asc(legacyCatalogMigrationReceipts.key), asc(legacyCatalogMigrationReceipts.revision))
      .all().flatMap(({ outcome }) => outcome.selections);
    return [...new Map(outcomes.map((outcome) => [canonicalJson(outcome), outcome])).values()];
  };
  const readMovieSubject = (state: DiscCatalogState) => inferredMovieSubject(database, state);
  return {
    readLegacySelection, listCatalogHeads, listCatalogAttention, listCompletedRevisions, readMigrationHistory, readMovieSubject,
    readFrom: read,
    snapshot: {
      readLegacySelection, listCatalogHeads, listCatalogAttention, listCompletedRevisions, readMigrationHistory, readMovieSubject,
      read: (id) => read(id, database),
      readWithCarry: (id) => readWithCarry(id, database),
      readRevision: (id, revisionId) => readRevision(database, id, revisionId),
      readRoster: (id) => readSeasonRoster(database, id),
      readEpisodeCoverage: (ids) => episodeCoverage(database, ids),
    },
    read: (id) => database.transaction((reader) => read(id, reader)),
    readRevision: (id, revisionId) => database.transaction((reader) => readRevision(reader, id, revisionId)),
    readRoster: (id) => database.transaction((reader) => readSeasonRoster(reader, id)),
    readEpisodeCoverage: (ids) => episodeCoverage(database, ids),
    recordProposal(input) {
      const id = catalogDigest(input);
      database.insert(discCatalogProposals).values({ id, input }).onConflictDoNothing().run();
      return id;
    },
    recordTmdbRosterSnapshot: (snapshot) => saveRosterSnapshot(database, snapshot),
    reopen({ mutationKey, ...input }) {
      return runKeyedWrite(database, mutationKey, "disc_catalog.reopen", input, (transaction, timestamp) => {
        const state = read(input.discRecordId, transaction);
        requireExpected(state, input.expected);
        if (!state.completed || state.completed.id !== input.completedRevisionId || state.draft) {
          throw new DiscCatalogError("STALE_CATALOG_REVISION", "Reopen the current completed Disc Catalog without an existing draft.",
            { discRecordId: state.discRecordId, current: state.expected, completedRevisionId: state.completed?.id ?? null });
        }
        const draft = { ...state.completed, id: newId(), previousRevisionId: state.completed.id };
        insertCatalogRevision(transaction, input.discRecordId, draft, false, timestamp, input.reason?.trim());
        transaction.update(discCatalogs).set({ draftRevision: draft.id })
          .where(eq(discCatalogs.discRecordId, input.discRecordId)).run();
        return read(input.discRecordId, transaction);
      });
    },
    previewCompletion(input) {
      return database.transaction((transaction) => {
        const state = read(input.discRecordId, transaction);
        requireExpected(state, input.expected);
        if (input.intent !== "complete" || !state.completed || !state.draft) {
          throw new DiscCatalogError("STALE_CATALOG_REVISION", "Open a correction draft before reviewing completion.");
        }
        if (state.identification.identity?.kind !== input.kind) {
          throw new DiscCatalogError("CATALOG_IDENTITY_CONFLICT", "Save the matching Disc Identification before Cataloging.");
        }
        const { changes, edits } = resolveProposal(transaction, input, state);
        const prior = previewEffects(transaction, state, changes, edits);
        // Use the same Cataloging transaction logic to resolve newly created
        // targets and Episode numbers, then discard its provisional writes.
        const rollback = Symbol("preview rollback");
        let effects: DiscCatalogCompletionPreview | undefined;
        const previewToken = newId();
        try {
          transaction.transaction((savepoint) => {
            const next = writeRevision(savepoint, state, changes, edits, new Date());
            effects = { ...proposedEffects(savepoint, next, prior), previewToken };
            throw rollback;
          });
        } catch (error) {
          if (error !== rollback) throw error;
        }
        if (!effects) throw new Error("The correction preview did not resolve.");
        const { previewToken: token, ...reviewedEffects } = effects;
        transaction.insert(mutationInvocations).values({
          key: token, operation: completionPreviewOperation, semanticInput: canonicalJson(input),
          outcome: catalogDigest(reviewedEffects), createdAt: new Date(),
        }).run();
        return effects;
      }, { behavior: "immediate" });
    },
    save(input) {
      const { mutationKey, previewToken, acknowledge, ...write } = input;
      return runKeyedWrite(database, mutationKey, "disc_catalog.save", input, (transaction, timestamp) => {
        const state = read(input.discRecordId, transaction);
        requireExpected(state, input.expected);
        const { changes, edits } = resolveProposal(transaction, write, state);
        const complete = changes.intent === "complete";
        const prior = complete && state.completed ? previewEffects(transaction, state, changes, edits) : null;
        const preview = prior && previewToken ? transaction.select().from(mutationInvocations)
          .where(eq(mutationInvocations.key, previewToken)).get() : undefined;
        const stalePreview = () => new DiscCatalogError("STALE_CATALOG_REVISION",
          "Preview and acknowledge the current correction before completing Cataloging.",
          { completedRevisionId: state.completed?.id ?? null, draftRevision: state.draft?.id ?? null });
        if (prior) {
          if (!preview || acknowledge !== true || preview.operation !== completionPreviewOperation ||
            preview.semanticInput !== canonicalJson(write)) throw stalePreview();
          for (const { archiveId, before } of prior.priorBindings) {
            dependencies.retainArchivePlayback(transaction, archiveId, timestamp, before);
          }
        }
        const next = writeRevision(transaction, state, changes, edits, timestamp);
        if (prior && preview) {
          if (preview.outcome !== catalogDigest(proposedEffects(transaction, next, prior))) throw stalePreview();
          transaction.delete(mutationInvocations).where(eq(mutationInvocations.key, preview.key)).run();
        }
        if (complete) {
          for (const archiveId of next.archiveIds) dependencies.materializeUnaffectedRescue(transaction, archiveId, timestamp);
        }
        return next;
      });
    },
  };
}
