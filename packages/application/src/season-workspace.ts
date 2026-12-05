import {
  RecordNotFoundError,
  type ConsistentReadAccess,
  type DiscCatalogRevision,
  type DiscCatalogState,
  type EpisodeSourceCoverage,
  type MediaItemId,
  type SeasonRoster,
  type TitleDisposition,
} from "@rip-dvd/data-access";

import {
  DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor,
} from "./disc-intake-pagination.js";
import {
  InvalidSeasonWorkspaceQueryError, StaleSeasonWorkspaceCursorError, type SeasonWorkspaceQuery,
} from "./season-workspace-query.js";

type Mapping = Extract<TitleDisposition, { action: "map" }>;
type Episode = SeasonRoster["episodes"][number];

function readSubject(access: ConsistentReadAccess, { resolvedSubjectId, identification }: DiscCatalogState) {
  const identified = identification.identity;
  if (!identified) return { resolved: null, proposed: null };
  const local = resolvedSubjectId ? access.catalog.listMediaItems({ ids: [resolvedSubjectId] })[0] : undefined;
  const provider = identified.subject?.source === "tmdb" ? identified.subject : null;
  return {
    resolved: local?.kind === identified.kind && local.parentId === null ? local.id : null,
    proposed: !local && provider
      ? access.catalog.findMediaItemByTmdbIdentity({ mediaType: provider.kind, tmdbId: provider.id })?.id ?? null
      : null,
  };
}

function selectSeason(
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
  if (matches.length > 1 || (first && first.seasonNumber === null)) {
    return { state: "conflicting" as const, id: null, number, conflictingSeasonIds: matches.map(({ id }) => id) };
  }
  if (first) return { state: "selected" as const, id: first.id, number: first.seasonNumber, name: first.title };
  const unresolved = showId === null ? "subject_unresolved" : number === null ? "choose_season" : "new_season";
  return { state: unresolved, id: null, number };
}

function layoutTitleId(disposition: TitleDisposition) {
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

function indexEpisodeMappings(revision: DiscCatalogRevision | null) {
  const episodes = revision?.dispositions.filter(
    (disposition): disposition is Mapping => disposition.action === "map" && disposition.role === "episode",
  ) ?? [];
  return groupById(episodes, ({ mediaItemId }) => mediaItemId);
}

function titleRows(state: DiscCatalogState) {
  const current = state.draft ?? state.completed;
  const completed = groupById(state.completed?.dispositions ?? [], layoutTitleId);
  const draft = groupById(state.draft?.dispositions ?? [], layoutTitleId);
  const unresolved = new Set(state.unresolvedLayoutTitleIds);
  const titles = new Map(state.layout?.titles.map((title) => [title.layoutTitleId, title]));
  const ids = new Set([...titles.keys(), ...draft.keys(), ...completed.keys()]);
  return [...ids].map((id) => {
    const title = titles.get(id);
    const draftDispositions = state.draft ? draft.get(id) ?? [] : null;
    const completedDispositions = completed.get(id) ?? [];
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
      state: !title || (state.reviewRequired && effective.length)
        ? "needs_mapping_review" as const
        : unresolved.has(id) || !current || effective.length === 0 ? "unresolved" as const : "dispositioned" as const,
      draftDispositions,
      completedDispositions,
    };
  });
}

function nameDispositions(access: ConsistentReadAccess, rows: ReturnType<typeof titleRows>) {
  const ids = new Set<MediaItemId>();
  for (const row of rows) {
    for (const disposition of [...(row.draftDispositions ?? []), ...row.completedDispositions]) {
      if (disposition.action !== "map") continue;
      ids.add(disposition.mediaItemId);
      if (disposition.seasonId) ids.add(disposition.seasonId);
    }
  }
  const items = new Map(access.catalog.listMediaItems({ ids: [...ids] }).map((item) => [item.id, item]));
  const nameTarget = (disposition: TitleDisposition) => {
    if (disposition.action === "dismiss") return disposition;
    const item = items.get(disposition.mediaItemId);
    const season = disposition.seasonId ? items.get(disposition.seasonId) : undefined;
    return {
      ...disposition,
      targetName: item?.title ?? null,
      seasonNumber: season?.seasonNumber ?? null,
      episodeNumber: item?.episodeNumber ?? null,
    };
  };
  return rows.map((row) => ({
    ...row,
    draftDispositions: row.draftDispositions?.map(nameTarget) ?? null,
    completedDispositions: row.completedDispositions.map(nameTarget),
  }));
}

function pageCollection<T>(
  query: SeasonWorkspaceQuery,
  seasonId: MediaItemId | null,
  revision: string | null,
  count: number,
  read: (offset: number, end: number) => T[],
  unavailableReason: string,
) {
  const coordinates = { ...query, id: query.discRecordId, title: null };
  try {
    const cursor = readCursor(coordinates, "INVALID_ARGUMENTS");
    const evidence = revision === null ? null : { binding: revision, count, page: read };
    const { binding, ...page } = pageBoundEvidence(coordinates, cursor, evidence, unavailableReason);
    return { collection: query.collection, revision: binding, count, ...page };
  } catch (error) {
    if (!(error instanceof DiscIntakeEvidenceError)) throw error;
    if (error.code === "INVALID_ARGUMENTS") throw new InvalidSeasonWorkspaceQueryError();
    throw new StaleSeasonWorkspaceCursorError({
      discRecordId: query.discRecordId, seasonId, collection: query.collection, revision,
    });
  }
}

function episodeNumberConflicts(episodes: readonly Episode[]) {
  const numbered = new Map<number, MediaItemId[]>();
  for (const { id, episodeNumber } of episodes) {
    if (episodeNumber === null) continue;
    const existing = numbered.get(episodeNumber);
    if (existing) existing.push(id);
    else numbered.set(episodeNumber, [id]);
  }
  return numbered;
}

function episodeCode(season: number | null, episode: number | null) {
  if (season === null || episode === null) return null;
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function otherSourceKeys(sources: readonly EpisodeSourceCoverage[]) {
  return sources.map(({ discRecordId, completedRevisionId, mappingId }) =>
    JSON.stringify([discRecordId, completedRevisionId, mappingId])).sort();
}

function otherSourcesChanged(draft: readonly Mapping[], completed: readonly Mapping[], sources: readonly EpisodeSourceCoverage[]) {
  const current = otherSourceKeys(sources);
  return draft.some((mapping) => {
    if (completed.some(({ mappingId }) => mappingId === mapping.mappingId)) return false;
    const reviewed = otherSourceKeys(mapping.reviewedOtherSources ?? []);
    return reviewed.length !== current.length || reviewed.some((reference, index) => reference !== current[index]);
  });
}

function readEpisodePage(
  access: ConsistentReadAccess,
  state: DiscCatalogState,
  roster: SeasonRoster,
  episodes: readonly Episode[],
) {
  const other = access.discCatalog.readEpisodeCoverage(episodes.map(({ id }) => id))
    .filter(({ discRecordId }) => discRecordId !== state.discRecordId)
    .sort((left, right) => left.discRecordId.localeCompare(right.discRecordId) || left.mappingId.localeCompare(right.mappingId));
  const archivesByDisc = new Map<string, string[]>();
  const links = access.seasonWorkspace.readSavedArchives([...new Set(other.map(({ discRecordId }) => discRecordId))]);
  for (const { id, discRecordId } of links) {
    if (discRecordId === null) continue;
    const ids = archivesByDisc.get(discRecordId);
    if (ids) ids.push(id);
    else archivesByDisc.set(discRecordId, [id]);
  }
  const otherByEpisode = groupById(other, ({ episodeId }) => episodeId);
  const completed = indexEpisodeMappings(state.completed);
  const draft = indexEpisodeMappings(state.draft);
  const numbered = episodeNumberConflicts(roster.episodes);
  const migrationIssues = groupById(state.migrationIssues, ({ mediaItemId }) => mediaItemId);
  const refs = [...new Set(episodes.flatMap(({ provider }) => provider ? [provider.snapshotRef] : []))];
  const snapshots = new Map(access.seasonWorkspace.readRosterSnapshots(refs).map(({ id, value }) => [id, {
    tvShowTmdbId: value.tvShowTmdbId,
    seasonNumber: value.seasonNumber,
    locale: value.locale,
    fetchedAt: value.fetchedAt,
    expiresAt: value.expiresAt,
    entries: new Map(value.entries.map((entry) => [entry.tmdbEpisodeId, entry])),
  }]));
  return episodes.map((episode) => {
    const { id, title, episodeNumber, missingName, provider } = episode;
    const currentDisc = {
      completed: completed.get(id) ?? [],
      draft: state.draft ? draft.get(id) ?? [] : null,
    };
    const alternateSources = (otherByEpisode.get(id) ?? []).map((source) => ({
      ...source, savedArchiveIds: archivesByDisc.get(source.discRecordId) ?? [],
    }));
    const duplicateNumber = episodeNumber === null ? [] : (numbered.get(episodeNumber) ?? []).filter((candidate) => candidate !== id);
    const uncertainSources = migrationIssues.get(id) ?? [];
    const conflicts = [
      ...(episodeNumber === null ? [{ code: "EPISODE_NUMBER_MISSING", affectedIds: [id] }] : []),
      ...(duplicateNumber.length ? [{ code: "EPISODE_NUMBER_CONFLICT", affectedIds: [id, ...duplicateNumber] }] : []),
      ...(state.reviewRequired && (currentDisc.completed.length || currentDisc.draft?.length)
        ? [{ code: "MAPPING_REVIEW_REQUIRED", affectedIds: [id] }] : []),
      ...(otherSourcesChanged(currentDisc.draft ?? [], currentDisc.completed, alternateSources)
        ? [{ code: "ALTERNATE_SOURCES_CHANGED", affectedIds: [id] }] : []),
    ];
    const snapshot = provider ? snapshots.get(provider.snapshotRef) : undefined;
    const entry = provider ? snapshot?.entries.get(provider.tmdbEpisodeId) : undefined;
    const status = conflicts.length ? "conflicting" as const
      : currentDisc.completed.length ? "cataloged_here" as const
      : currentDisc.draft?.length ? "proposed" as const
      : alternateSources.length ? "cataloged_elsewhere" as const : "missing" as const;
    return {
      id, name: title, episodeNumber, code: episodeCode(roster.season.seasonNumber, episodeNumber),
      itemRevision: episode.updatedAt.toISOString(),
      missingName,
      metadata: {
        source: provider ? "tmdb" as const : "local" as const,
        confidence: conflicts.length ? "needs_review" as const : "locally_approved" as const,
        provider: provider && snapshot && entry ? {
          ...provider,
          tvShowTmdbId: snapshot.tvShowTmdbId,
          seasonNumber: snapshot.seasonNumber,
          locale: snapshot.locale,
          fetchedAt: snapshot.fetchedAt,
          expiresAt: snapshot.expiresAt,
          entry,
        } : null,
        localOverrides: entry ? { name: title !== entry.title, number: episodeNumber !== entry.episodeNumber } : null,
      },
      coverage: {
        status, currentDisc, alternateSources,
        otherDiscCount: new Set(alternateSources.map(({ discRecordId }) => discRecordId)).size,
        conflicts, uncertainSources,
      },
    };
  });
}

export function readSeasonWorkspace(access: ConsistentReadAccess, query: SeasonWorkspaceQuery) {
  const state = access.discCatalog.read(query.discRecordId);
  const identification = state.identification.identity;
  const subject = readSubject(access, state);
  const season = selectSeason(access.seasonWorkspace, identification, subject.resolved ?? subject.proposed, query);
  const seasonId = season?.id ?? null;
  const titles = titleRows(state);
  const migrationIssues = state.migrationIssues.map((issue) => ({ kind: "legacy_issue" as const, ...issue }));
  const roster = seasonId ? access.discCatalog.readRoster(seasonId) : null;
  const coverage = seasonId ? access.seasonWorkspace.readCoverageSummary(state.discRecordId, seasonId) : null;
  const savedArchives = access.seasonWorkspace.readSavedArchives([state.discRecordId]).map(({ id }) => ({ id }));
  const revisionValues = [state.expected, state.completed?.id, state.reviewRequired, state.migrationIssues, subject, season];
  const page = query.collection === "roster"
    ? pageCollection(query, seasonId, roster && evidenceBinding([
      ...revisionValues, roster.rosterRevision, coverage?.revision,
    ]), roster?.episodes.length ?? 0, (offset, end) => roster
      ? readEpisodePage(access, state, roster, roster.episodes.slice(offset, end)) : [], "SEASON_ROSTER_UNAVAILABLE")
    : query.collection === "dispositions"
      ? pageCollection(query, seasonId, state.layout || titles.length || migrationIssues.length ? evidenceBinding(revisionValues) : null,
        titles.length + migrationIssues.length, (offset, end) => [
          ...nameDispositions(access, titles.slice(offset, end))
            .map(({ durationSeconds, chapterCount, audioStreams, subtitles, ...disposition }) => disposition),
          ...migrationIssues.slice(Math.max(0, offset - titles.length), Math.max(0, end - titles.length)),
        ], "INSPECTION_LAYOUT_UNAVAILABLE")
      : pageCollection(query, seasonId, state.layout || titles.length ? evidenceBinding(revisionValues) : null,
        titles.length, (offset, end) => nameDispositions(access, titles.slice(offset, end)), "INSPECTION_LAYOUT_UNAVAILABLE");
  const observation = access.discIdentification.findObservation(state.discRecordId);
  return {
    schemaVersion: 1 as const,
    discRecordId: state.discRecordId,
    observedLabel: observation?.volumeLabel?.trim() || observation?.detectedVolumeLabel?.trim() || null,
    identification,
    identificationProvenance: state.identification.provenance,
    identificationRevision: state.expected.identificationRevision,
    resolvedSubjectId: subject.resolved,
    proposedSubjectId: subject.proposed,
    draftRevision: state.expected.draftRevision,
    completedRevisionId: state.completed?.id ?? null,
    layoutRevision: state.expected.layoutRevision,
    state: state.reviewRequired || migrationIssues.length ? "needs_mapping_review" as const
      : state.draft ? "draft" as const : state.completed ? "completed" as const : "not_started" as const,
    savedArchives,
    inspection: { state: state.layout ? "available" as const : "unavailable" as const },
    availability: {
      identification: identification ? "identified" as const : "identify_disc" as const,
      mapping: state.layout && identification ? "available" as const : "unavailable" as const,
      archiveReview: savedArchives.length ? "available" as const : "unavailable" as const,
    },
    season,
    roster: roster ? {
      revision: roster.rosterRevision,
      coverageRevision: coverage?.revision,
      episodeCount: roster.episodes.length,
      coveredByOtherDiscs: coverage?.coveredByOtherDiscs ?? 0,
    } : null,
    candidateCount: state.layout?.titles.length ?? 0,
    unresolvedCandidateCount: titles.filter(({ catalogCandidate, state }) => catalogCandidate && state !== "dispositioned").length,
    reviewRequiredMappingCount: titles.filter(({ state }) => state === "needs_mapping_review").length + state.migrationIssues.length,
    page,
  };
}
