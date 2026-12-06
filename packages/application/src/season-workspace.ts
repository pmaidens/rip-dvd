import {
  RecordNotFoundError,
  sameEpisodeSourceCoverage,
  type ConsistentReadAccess,
  type DiscCatalogState,
  type DiscRecordId,
  type EpisodeSourceCoverage,
  type MediaItemId,
  type SeasonRoster,
  type TitleDisposition,
} from "@rip-dvd/data-access";

import {
  DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor, type PageCursor,
} from "./disc-intake-pagination.js";
import {
  InvalidSeasonWorkspaceQueryError, StaleSeasonWorkspaceCursorError, type SeasonWorkspaceQuery,
} from "./season-workspace-query.js";
import {
  readWorkspaceProposal, type WorkspaceProposal, type WorkspaceProposalEdit,
  type ReadEpisodeMetadataConflicts,
} from "./season-workspace-proposal.js";

import { describeCataloging, observedDiscCatalogLabel } from "./disc-catalog-lifecycle.js";

type Mapping = Extract<TitleDisposition, { action: "map" }>;
type Episode = SeasonRoster["episodes"][number];

export function readSubject(access: ConsistentReadAccess, { resolvedSubjectId, identification }: DiscCatalogState) {
  const identified = identification.identity;
  if (!identified) return { resolved: null, proposed: null, conflict: null };
  const local = resolvedSubjectId ? access.catalog.listMediaItems({ ids: [resolvedSubjectId] })[0] : undefined;
  const provider = identified.subject?.source === "tmdb" ? identified.subject : null;
  const matched = !resolvedSubjectId && provider
    ? access.catalog.findMediaItemByTmdbIdentity({ mediaType: provider.kind, tmdbId: provider.id }) : null;
  const item = resolvedSubjectId ? local : matched;
  const candidateId = resolvedSubjectId ?? matched?.id ?? null;
  return {
    resolved: local?.kind === identified.kind && local.parentId === null ? local.id : null,
    proposed: matched?.id ?? null,
    conflict: candidateId && (item?.kind !== identified.kind || item.parentId !== null)
      ? { code: "CATALOG_SUBJECT_UNAVAILABLE", mediaItemId: candidateId } as const : null,
  };
}

function readProposedContext(
  access: ConsistentReadAccess,
  state: DiscCatalogState,
  query: SeasonWorkspaceQuery,
  knownShowId: MediaItemId | null,
) {
  const identification = state.identification.identity;
  if (identification?.kind !== "tv_show" || (state.completed && !state.draft)) return null;
  const seasonNumber = query.seasonNumber ?? identification.seasonNumber;
  if (knownShowId && (seasonNumber !== null || query.seasonId !== undefined)) return null;
  const context = access.seasonWorkspace.findProposedSeasonContext({
    discRecordId: state.discRecordId, expected: state.expected, knownShowId,
    seasonId: query.seasonId, seasonNumber,
  });
  if (!context) return null;
  const roster = context.seasonId ? access.seasonWorkspace.readRoster(context.seasonId) : null;
  return { ...context, roster };
}

export function selectSeason(
  reads: ConsistentReadAccess["seasonWorkspace"],
  identity: DiscCatalogState["identification"]["identity"],
  showId: MediaItemId | null,
  query: SeasonWorkspaceQuery,
) {
  if (identity?.kind !== "tv_show") {
    if (query.seasonId !== undefined || query.seasonNumber !== undefined) throw new InvalidSeasonWorkspaceQueryError();
    return null;
  }
  const number = query.seasonNumber ?? identity.seasonNumber;
  const selector = query.seasonId ? { id: query.seasonId } : number === null ? null : { number };
  const matches = showId && selector ? reads.findSeasons(showId, selector) : [];
  const [first] = matches;
  if (query.seasonId && !first) throw new RecordNotFoundError("Season for the identified TV Show", query.seasonId);
  const peers = query.seasonId && showId && first?.seasonNumber != null
    ? reads.findSeasons(showId, { number: first.seasonNumber }) : matches;
  if (peers.length > 1 || (first && first.seasonNumber === null)) {
    return {
      state: "conflicting" as const,
      id: query.seasonId && first ? first.id : null,
      name: query.seasonId ? first?.title ?? null : null,
      number: first ? first.seasonNumber : number,
      conflictingSeasonIds: peers.map(({ id }) => id),
    };
  }
  if (first) return { state: "selected" as const, id: first.id, number: first.seasonNumber, name: first.title };
  const unresolved = showId === null ? "subject_unresolved" : number === null ? "choose_season" : "new_season";
  return { state: unresolved, id: null, number };
}

function layoutTitleId(disposition: TitleDisposition | WorkspaceProposalEdit) {
  return disposition.action === "map" ? disposition.source.layoutTitleId : disposition.layoutTitleId;
}

function groupById<T>(items: readonly T[], key: (item: T) => string) {
  const indexed = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const existing = indexed.get(id);
    if (existing) existing.push(item);
    else indexed.set(id, [item]);
  }
  return indexed;
}

function indexEpisodeMappings(dispositions: readonly TitleDisposition[]) {
  const episodes = dispositions.filter(
    (disposition): disposition is Mapping => disposition.action === "map" && disposition.role === "episode",
  );
  return groupById(episodes, ({ mediaItemId }) => mediaItemId);
}

function titleRows(state: DiscCatalogState, proposal: WorkspaceProposal) {
  const completed = groupById(state.completed?.dispositions ?? [], layoutTitleId);
  const draft = groupById(state.draft?.dispositions ?? [], layoutTitleId);
  const proposed = groupById(proposal?.edits ?? [], layoutTitleId);
  const review = groupById(state.reviewRequiredDispositions, layoutTitleId);
  const unresolved = new Set(state.unresolvedLayoutTitleIds);
  const titles = new Map(state.layout?.titles.map((title) => [title.layoutTitleId, title]));
  const ids = new Set([...titles.keys(), ...draft.keys(), ...completed.keys(), ...review.keys()]);
  return [...ids].map((id) => {
    const title = titles.get(id);
    const draftDispositions = state.draft ? draft.get(id) ?? [] : null;
    const completedDispositions = completed.get(id) ?? [];
    const proposedDispositions = proposed.get(id) ?? [];
    const reviewRequiredDispositions = review.get(id) ?? [];
    const effective = draftDispositions ?? completedDispositions;
    return {
      kind: "title" as const,
      layoutTitleId: id,
      titleNumber: title?.number ?? null,
      name: title ? `Title ${title.number}` : "Previously Cataloged Title",
      durationSeconds: title?.durationSeconds ?? null,
      chapterCount: title?.chapters ?? null,
      audioStreams: title?.audioStreams ?? null,
      subtitles: title?.subtitles ?? null,
      catalogCandidate: title !== undefined,
      state: reviewRequiredDispositions.length || proposal?.overlapTitleIds.has(id) || proposal?.sourceIssueTitleIds.has(id) ||
        proposedDispositions.some((edit) =>
        proposal?.evidenceNeedsReview || edit.targetNeedsReview ||
        (edit.targetEpisode?.id && proposal?.needsOverlapReview.has(edit.targetEpisode.id)))
        ? "needs_mapping_review" as const
        : unresolved.has(id) || effective.length === 0
          ? proposedDispositions.length ? "proposed" as const : "unresolved" as const
          : "dispositioned" as const,
      draftDispositions,
      completedDispositions,
      proposedDispositions,
      reviewRequiredDispositions,
    };
  });
}

function describeDispositions(access: ConsistentReadAccess, id: DiscRecordId, rows: ReturnType<typeof titleRows>) {
  const ids = new Set<MediaItemId>();
  const proposalRefs = new Set<string>();
  for (const row of rows) {
    for (const disposition of [...(row.draftDispositions ?? []), ...row.completedDispositions, ...row.reviewRequiredDispositions]) {
      if (disposition.evidence.kind === "proposal") proposalRefs.add(disposition.evidence.proposalRef);
      if (disposition.action !== "map") continue;
      ids.add(disposition.mediaItemId);
      if (disposition.seasonId) ids.add(disposition.seasonId);
    }
  }
  const items = new Map(access.catalog.listMediaItems({ ids: [...ids] }).map((item) => [item.id, item]));
  const recorded = new Map(access.seasonWorkspace.readRecordedPlacementEvidence(id, [...proposalRefs]));
  const describe = (disposition: TitleDisposition) => {
    const placementEvidence = disposition.evidence.kind === "proposal"
      ? recorded.get(disposition.evidence.proposalRef)?.[layoutTitleId(disposition)] ?? [] : [];
    if (disposition.action === "dismiss") return { ...disposition, placementEvidence };
    const item = items.get(disposition.mediaItemId);
    const season = disposition.seasonId ? items.get(disposition.seasonId) : undefined;
    return {
      ...disposition,
      placementEvidence,
      targetName: item?.title ?? null,
      seasonNumber: season?.seasonNumber ?? null,
      episodeNumber: item?.episodeNumber ?? null,
    };
  };
  return rows.map((row) => ({
    ...row,
    draftDispositions: row.draftDispositions?.map(describe) ?? null,
    completedDispositions: row.completedDispositions.map(describe),
    reviewRequiredDispositions: row.reviewRequiredDispositions.map(describe),
  }));
}

function workspaceCoordinates(query: SeasonWorkspaceQuery) {
  return { ...query, id: query.discRecordId, title: null };
}

function workspaceCursor(query: SeasonWorkspaceQuery): PageCursor | "different_target" | null {
  try {
    return readCursor(workspaceCoordinates(query), "INVALID_ARGUMENTS");
  } catch (error) {
    if (!(error instanceof DiscIntakeEvidenceError)) throw error;
    if (error.code === "INVALID_ARGUMENTS") throw new InvalidSeasonWorkspaceQueryError();
    return "different_target";
  }
}

function staleWorkspaceCursor(query: SeasonWorkspaceQuery, seasonId: MediaItemId | null, revision: string | null) {
  return new StaleSeasonWorkspaceCursorError({
    discRecordId: query.discRecordId, seasonId, collection: query.collection, revision,
  });
}

function pageCollection<T>(
  query: SeasonWorkspaceQuery,
  cursor: ReturnType<typeof workspaceCursor>,
  seasonId: MediaItemId | null,
  revision: string | null,
  count: number,
  read: (offset: number, end: number) => T[],
  unavailableReason: string,
) {
  if (cursor === "different_target") throw staleWorkspaceCursor(query, seasonId, revision);
  try {
    const evidence = revision === null ? null : { binding: revision, count, page: read };
    const { binding, ...page } = pageBoundEvidence(workspaceCoordinates(query), cursor, evidence, unavailableReason);
    return { collection: query.collection, revision: binding, count, ...page };
  } catch (error) {
    if (!(error instanceof DiscIntakeEvidenceError)) throw error;
    throw staleWorkspaceCursor(query, seasonId, revision);
  }
}

function indexEpisodeMetadataConflicts(
  roster: SeasonRoster | null, conflictingSubjectId: MediaItemId | null, conflictingSeasonIds: readonly MediaItemId[],
): ReadEpisodeMetadataConflicts {
  if (!roster) return () => [];
  const numbered = new Map<number, MediaItemId[]>();
  for (const { id, episodeNumber } of roster.episodes) {
    if (episodeNumber === null) continue;
    const existing = numbered.get(episodeNumber);
    if (existing) existing.push(id);
    else numbered.set(episodeNumber, [id]);
  }
  return ({ id, episodeNumber, seasonNumber }) => {
    const duplicates = episodeNumber === null ? [] : (numbered.get(episodeNumber) ?? []).filter((candidate) => candidate !== id);
    return [
      ...(episodeNumber === null ? [{ code: "EPISODE_NUMBER_MISSING", affectedIds: [id] }] : []),
      ...(duplicates.length ? [{ code: "EPISODE_NUMBER_CONFLICT", affectedIds: [id, ...duplicates] }] : []),
      ...(seasonNumber !== null && seasonNumber !== roster.season.seasonNumber
        ? [{ code: "EPISODE_SEASON_NUMBER_CONFLICT", affectedIds: [id, roster.season.id] }] : []),
      ...(conflictingSubjectId ? [{ code: "EPISODE_SUBJECT_CONFLICT", affectedIds: [id, conflictingSubjectId] }] : []),
      ...(conflictingSeasonIds.length ? [{ code: "EPISODE_SEASON_CONFLICT", affectedIds: [id, ...conflictingSeasonIds] }] : []),
    ];
  };
}

function episodeCode(season: number | null, episode: number | null) {
  if (season === null || episode === null) return null;
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function otherSourcesChanged(draft: readonly Mapping[], completed: readonly Mapping[], sources: readonly EpisodeSourceCoverage[]) {
  return draft.some((mapping) => {
    if (completed.some(({ mappingId }) => mappingId === mapping.mappingId)) return false;
    return !sameEpisodeSourceCoverage(mapping.reviewedOtherSources ?? [], sources);
  });
}

function readEpisodePage(
  access: ConsistentReadAccess,
  state: DiscCatalogState,
  roster: SeasonRoster,
  episodes: readonly Episode[],
  proposal: WorkspaceProposal,
  readMetadataConflicts: ReadEpisodeMetadataConflicts,
  archivesByDisc: ReadonlyMap<string, readonly string[]>,
) {
  if (episodes.length === 0) return [];
  const other = access.discCatalog.readEpisodeCoverage(episodes.map(({ id }) => id))
    .filter(({ discRecordId }) => discRecordId !== state.discRecordId)
    .sort((left, right) => left.discRecordId.localeCompare(right.discRecordId) || left.mappingId.localeCompare(right.mappingId));
  const otherByEpisode = groupById(other, ({ episodeId }) => episodeId);
  const discLabels = new Map([...new Set(other.map(({ discRecordId }) => discRecordId))]
    .map((id) => [id, observedDiscCatalogLabel(access, id)]));
  const completed = indexEpisodeMappings(state.completed?.dispositions ?? []);
  const draft = indexEpisodeMappings(state.draft?.dispositions ?? []);
  const review = indexEpisodeMappings(state.reviewRequiredDispositions);
  const proposed = groupById(proposal?.edits.flatMap((edit) =>
    edit.targetEpisode?.id
      ? [{ ...edit, episodeId: edit.targetEpisode.id }]
      : []) ?? [], ({ episodeId }) => episodeId);
  const migrationIssues = groupById(
    access.seasonWorkspace.readUncertainSources(episodes.map(({ id }) => id)), ({ mediaItemId }) => mediaItemId,
  );
  const providerEvidence = new Map(access.seasonWorkspace.readEpisodeProviderEvidence(
    episodes.filter(({ provider }) => provider !== null).map(({ id }) => id),
  ).map(({ episodeId, ...evidence }) => [episodeId, evidence]));
  return episodes.map((episode) => {
    const { id, title, episodeNumber, missingName, provider } = episode;
    const currentDisc = {
      completed: completed.get(id) ?? [],
      draft: state.draft ? draft.get(id) ?? [] : null,
      proposed: proposed.get(id) ?? [],
      needsReview: review.get(id) ?? [],
    };
    const recordedSources = otherByEpisode.get(id) ?? [];
    const alternateSources = recordedSources.map((source) => ({
      ...source, discLabel: discLabels.get(source.discRecordId) ?? null,
      savedArchiveIds: archivesByDisc.get(source.discRecordId) ?? [],
    }));
    const uncertainSources = migrationIssues.get(id) ?? [];
    const metadataConflicts = readMetadataConflicts(episode);
    const conflicts = [
      ...metadataConflicts,
      ...(currentDisc.needsReview.length
        ? [{ code: "MAPPING_REVIEW_REQUIRED", affectedIds: [id] }] : []),
      ...(proposal?.needsOverlapReview.has(id) || otherSourcesChanged(currentDisc.draft ?? [], currentDisc.completed, recordedSources)
        ? [{ code: "ALTERNATE_SOURCES_CHANGED", affectedIds: [id] }] : []),
      ...(proposal?.evidenceNeedsReview && currentDisc.proposed.length
        ? [{
          code: proposal.header.subjectState === "available" ? "PROPOSAL_ROSTER_EVIDENCE_UNAVAILABLE" : "PROPOSAL_SUBJECT_CHANGED",
          affectedIds: [id],
        }] : []),
      ...(proposal?.header.sourceIssue?.episodeId === id ||
        currentDisc.proposed.some((edit) => proposal?.sourceIssueTitleIds.has(layoutTitleId(edit)))
        ? [{ code: "PROPOSAL_SOURCE_OVERLAP", affectedIds: [id] }] : []),
    ];
    const evidence = providerEvidence.get(id);
    const status = conflicts.length ? "conflicting" as const
      : currentDisc.completed.length ? "cataloged_here" as const
      : currentDisc.draft?.length || currentDisc.proposed.length ? "proposed" as const
      : alternateSources.length ? "cataloged_elsewhere" as const : "missing" as const;
    return {
      kind: "episode" as const,
      id, name: title, episodeNumber, code: episodeCode(roster.season.seasonNumber, episodeNumber),
      itemRevision: episode.updatedAt.toISOString(),
      missingName,
      metadata: {
        source: provider ? "tmdb" as const : "local" as const,
        confidence: metadataConflicts.length ? "needs_review" as const : "locally_approved" as const,
        ambiguity: metadataConflicts,
        provider: provider && evidence ? { ...provider, ...evidence } : null,
        localOverrides: evidence ? {
          name: title !== evidence.entry.title, number: episodeNumber !== evidence.entry.episodeNumber,
        } : null,
      },
      coverage: {
        status, currentDisc, alternateSources,
        otherDiscCount: new Set(alternateSources.map(({ discRecordId }) => discRecordId)).size,
        conflicts, uncertainSources,
      },
    };
  });
}

function proposedEpisodeRows(proposal: NonNullable<WorkspaceProposal>, seasonNumber: number | null, offset: number, end: number) {
  const planByEntry = groupById(proposal.edits.filter(({ targetEpisode }) => targetEpisode?.id === null),
    ({ targetEpisode }) => targetEpisode!.clientRef);
  return proposal.entries.slice(offset, end).map((entry) => {
    const titleEdits = planByEntry.get(entry.clientRef) ?? [];
    const sourceNeedsReview = titleEdits.some((edit) => proposal.sourceIssueTitleIds.has(layoutTitleId(edit)));
    return {
      kind: "proposed_episode" as const,
      ...entry,
      code: episodeCode(seasonNumber, entry.episodeNumber),
      coverage: {
        status: proposal.evidenceNeedsReview || entry.conflicts.length || sourceNeedsReview
          ? "conflicting" as const : "proposed" as const,
        titleEdits,
      },
    };
  });
}

export function readSeasonWorkspace(access: ConsistentReadAccess, query: SeasonWorkspaceQuery) {
  const cursor = workspaceCursor(query);
  const catalog = access.seasonWorkspace.readCatalog(query.discRecordId);
  const { state } = catalog;
  const identification = state.identification.identity;
  const subject = readSubject(access, state);
  const identifiedSubjectId = subject.resolved ?? subject.proposed ?? subject.conflict?.mediaItemId ?? null;
  const context = readProposedContext(access, state, query, identifiedSubjectId);
  const proposedSubjectId = subject.proposed ?? (subject.resolved === null ? context?.showId ?? null : null);
  const selected = query.seasonId === undefined && query.seasonNumber === undefined && context
    ? { ...query, seasonId: context.seasonId ?? undefined, seasonNumber: context.seasonNumber ?? undefined }
    : query;
  let season: ReturnType<typeof selectSeason>;
  try {
    season = selectSeason(access.seasonWorkspace, identification, identifiedSubjectId ?? proposedSubjectId, selected);
  } catch (error) {
    if (cursor && (error instanceof RecordNotFoundError || error instanceof InvalidSeasonWorkspaceQueryError)) {
      throw staleWorkspaceCursor(query, null, null);
    }
    throw error;
  }
  const seasonId = season?.id ?? null;
  const roster = seasonId ? context?.roster?.season.id === seasonId ? context.roster : access.seasonWorkspace.readRoster(seasonId) : null;
  const showId = identifiedSubjectId ?? proposedSubjectId;
  const seasons = identification?.kind === "tv_show" && showId && !subject.conflict
    ? access.seasonWorkspace.listSeasons(showId, 100).flatMap(({ number, name }) => number === null ? [] : [{ number, name }]) : [];
  const readMetadataConflicts = indexEpisodeMetadataConflicts(
    roster, subject.conflict?.mediaItemId ?? null, season?.conflictingSeasonIds ?? [],
  );
  const seasonNumber = season?.state !== "conflicting" ? season?.number ?? null : null;
  const proposal = season?.state === "conflicting" ? null
    : readWorkspaceProposal(access, catalog, seasonNumber, roster, identifiedSubjectId ?? proposedSubjectId, readMetadataConflicts);
  const titles = query.collection === "roster" ? [] : describeDispositions(access, state.discRecordId, titleRows(state, proposal));
  const migrationIssues = state.migrationIssues.map((issue) => ({ kind: "legacy_issue" as const, ...issue }));
  const coverage = seasonId ? access.seasonWorkspace.readCoverageSummary(state.discRecordId, seasonId) : null;
  const savedArchives = state.archiveIds.map((id) => ({ id }));
  const revisionValues = [
    state.expected, state.completed?.id, state.reviewRequiredDispositions, state.migrationIssues, subject, proposedSubjectId, season,
    proposal?.header, proposal?.entries, proposal?.edits, [...(proposal?.needsOverlapReview ?? [])],
  ];
  const approvedCount = roster?.episodes.length ?? 0;
  const proposedCount = proposal?.entries.length ?? 0;
  const titleRevision = query.collection !== "roster" && (state.layout || titles.length ||
    (query.collection === "dispositions" && migrationIssues.length)) ? evidenceBinding([...revisionValues, titles]) : null;
  const page = query.collection === "roster"
    ? pageCollection(query, cursor, seasonId, roster || proposedCount ? evidenceBinding([
      ...revisionValues, roster?.rosterRevision, coverage?.revision,
    ]) : null, approvedCount + proposedCount, (offset, end) => [
      ...(roster && coverage ? readEpisodePage(
        access, state, roster, roster.episodes.slice(offset, end), proposal, readMetadataConflicts,
        coverage.archivesByDisc,
      ) : []),
      ...(proposal && end > approvedCount
        ? proposedEpisodeRows(proposal, seasonNumber, Math.max(0, offset - approvedCount), end - approvedCount) : []),
    ], "SEASON_ROSTER_UNAVAILABLE")
    : query.collection === "dispositions"
      ? pageCollection(query, cursor, seasonId, titleRevision,
        titles.length + migrationIssues.length, (offset, end) => [
          ...titles.slice(offset, end)
            .map(({ durationSeconds, chapterCount, audioStreams, subtitles, ...disposition }) => disposition),
          ...migrationIssues.slice(Math.max(0, offset - titles.length), Math.max(0, end - titles.length)),
        ], "INSPECTION_LAYOUT_UNAVAILABLE")
      : pageCollection(query, cursor, seasonId, titleRevision,
        titles.length, (offset, end) => titles.slice(offset, end), "INSPECTION_LAYOUT_UNAVAILABLE");
  return {
    schemaVersion: 1 as const,
    ...describeCataloging(state),
    observedLabel: observedDiscCatalogLabel(access, state.discRecordId),
    identification,
    identificationProvenance: state.identification.provenance,
    identificationRevision: state.expected.identificationRevision,
    resolvedSubjectId: subject.resolved,
    proposedSubjectId,
    subjectConflict: subject.conflict,
    draftRevision: state.expected.draftRevision,
    completedRevisionId: state.completed?.id ?? null,
    layoutRevision: state.expected.layoutRevision,
    savedArchives,
    inspection: { state: state.layout ? "available" as const : "unavailable" as const },
    availability: {
      identification: identification ? "identified" as const : "identify_disc" as const,
      mapping: !state.layout || !identification || subject.conflict || season?.state === "conflicting" ? "unavailable" as const
        : state.completed && !state.draft ? "open_correction" as const : "available" as const,
      archiveReview: savedArchives.length ? "available" as const : "unavailable" as const,
    },
    season,
    seasons,
    proposal: proposal?.header ?? null,
    roster: roster ? {
      revision: roster.rosterRevision,
      coverageRevision: coverage?.revision,
      episodeCount: roster.episodes.length,
      coveredByOtherDiscs: coverage?.coveredByOtherDiscs ?? 0,
    } : null,
    candidateCount: state.layout?.titles.length ?? 0,
    unresolvedCandidateCount: state.unresolvedLayoutTitleIds.length,
    reviewRequiredMappingCount: state.reviewRequiredDispositions.filter(({ action }) => action === "map").length,
    unresolvedLegacySelectionCount: migrationIssues.length,
    page,
  };
}
