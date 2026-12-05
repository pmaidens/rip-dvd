import { isDiscCatalogExtraTarget, sameEpisodeSourceCoverage } from "@rip-dvd/data-access";
import type {
  ConsistentReadAccess, DiscCatalogChanges, DiscCatalogState, EpisodeSourceCoverage, MediaItemId, SeasonRoster,
} from "@rip-dvd/data-access";

type ProviderEntry = NonNullable<ReturnType<ConsistentReadAccess["seasonWorkspace"]["readProposedRoster"]>>;
type ProposalEdit = DiscCatalogChanges["edits"][number];

interface ProposedEpisode {
  clientRef: string;
  id: MediaItemId | null;
  name: string;
  episodeNumber: number | null;
  missingName: boolean;
  source: "local" | "tmdb";
  provider: (Omit<ProviderEntry, "entries"> & { entry: ProviderEntry["entries"][number] }) | null;
  conflicts: { code: string; affectedIds: MediaItemId[] }[];
}

export type WorkspaceProposalEdit = ProposalEdit & {
  targetEpisode: ProposedEpisode | null;
  targetName: string | null;
  targetNeedsReview: boolean;
};

export function readWorkspaceProposal(
  access: ConsistentReadAccess,
  state: DiscCatalogState,
  seasonNumber: number | null,
  roster: SeasonRoster | null,
  knownSubjectId: MediaItemId | null,
) {
  const identification = state.identification.identity;
  if (!identification || !state.layout || (state.completed && !state.draft)) return null;
  const recorded = access.seasonWorkspace.findCurrentProposal({
    discRecordId: state.discRecordId,
    expected: state.expected,
    kind: identification.kind,
    season: roster ? { id: roster.season.id, rosterRevision: roster.rosterRevision }
      : seasonNumber === null ? null : { number: seasonNumber },
  });
  if (!recorded) return null;

  const changes = recorded.input;
  const requestedId = changes.subject && "mediaItemId" in changes.subject ? changes.subject.mediaItemId : null;
  const requestedItem = requestedId ? access.catalog.listMediaItems({ ids: [requestedId] })[0] : undefined;
  const subjectState = knownSubjectId && changes.subject && requestedId !== knownSubjectId ? "changed" as const
    : requestedId && (requestedItem?.kind !== identification.kind || requestedItem.parentId !== null) ? "unavailable" as const
    : !knownSubjectId && !changes.subject ? "unavailable" as const : "available" as const;
  const subjectNeedsReview = subjectState !== "available";
  const rosterChanges = changes.kind === "tv_show" ? changes.rosterChanges : undefined;
  const snapshotInput = rosterChanges?.snapshot;
  const snapshot = snapshotInput
    ? access.seasonWorkspace.readProposedRoster(snapshotInput.snapshotRef, snapshotInput.acceptedEntryIds) : null;
  const selectedSubjectId = knownSubjectId ?? requestedId;
  const tmdbId = identification.subject?.source === "tmdb" ? identification.subject.id
    : snapshot && selectedSubjectId ? access.catalog.findTmdbIdentityByMediaItemId(selectedSubjectId)?.tmdbId : null;
  const snapshotState = !snapshotInput ? "not_used" as const
    : !snapshot || snapshotInput.acceptedEntryIds.length !== snapshot.entries.length ||
      snapshot.tvShowTmdbId !== tmdbId || snapshot.seasonNumber !== seasonNumber ? "unavailable" as const
    : Date.parse(snapshot.expiresAt) <= Date.now() ? "expired" as const : "available" as const;
  const snapshotNeedsReview = snapshotState === "expired" || snapshotState === "unavailable";

  const episodesById = new Map(roster?.episodes.map((episode) => [episode.id, episode]));
  const episodesByProviderId = new Map(roster?.episodes.flatMap((episode) =>
    episode.provider ? [[episode.provider.tmdbEpisodeId, episode] as const] : []));
  const proposedEpisodes = new Map<string, ProposedEpisode>();
  for (const { clientRef, title, episodeNumber } of rosterChanges?.manual ?? []) {
    const name = title?.trim();
    proposedEpisodes.set(clientRef, {
      clientRef, id: null, name: name || `Episode ${episodeNumber}`, episodeNumber,
      missingName: !name, source: "local", provider: null, conflicts: [],
    });
  }
  if (snapshot) {
    const { entries, ...provenance } = snapshot;
    const adoptedByProviderId = new Map(access.seasonWorkspace.findProviderEpisodes(
      entries.map(({ tmdbEpisodeId }) => tmdbEpisodeId),
    ).map(({ id, tmdbId }) => [tmdbId, id]));
    for (const entry of entries) {
      const existing = episodesByProviderId.get(entry.tmdbEpisodeId);
      const adoptedId = adoptedByProviderId.get(entry.tmdbEpisodeId);
      proposedEpisodes.set(entry.entryId, {
        clientRef: entry.entryId, id: existing?.id ?? null, name: existing?.title ?? entry.title,
        episodeNumber: existing?.episodeNumber ?? entry.episodeNumber, missingName: existing?.missingName ?? false,
        source: "tmdb", provider: { ...provenance, entry },
        conflicts: !existing && adoptedId ? [{ code: "EPISODE_PROVIDER_IDENTITY_CONFLICT", affectedIds: [adoptedId] }] : [],
      });
    }
  }
  const entries = [...proposedEpisodes.values()].filter(({ id }) => id === null)
    .sort((left, right) => (left.episodeNumber ?? 0) - (right.episodeNumber ?? 0) || left.clientRef.localeCompare(right.clientRef));
  const approvedByNumber = new Map<number, MediaItemId[]>();
  for (const { id, episodeNumber } of roster?.episodes ?? []) {
    if (episodeNumber === null) continue;
    const approved = approvedByNumber.get(episodeNumber) ?? [];
    approved.push(id);
    approvedByNumber.set(episodeNumber, approved);
  }
  for (const [index, entry] of entries.entries()) {
    if (entry.episodeNumber === null) continue;
    const approved = approvedByNumber.get(entry.episodeNumber) ?? [];
    if (approved.length || entries[index - 1]?.episodeNumber === entry.episodeNumber ||
      entries[index + 1]?.episodeNumber === entry.episodeNumber) {
      entry.conflicts.push({ code: "EPISODE_NUMBER_CONFLICT", affectedIds: approved });
    }
  }

  const inspectedIds = new Set(state.layout.titles.map(({ layoutTitleId }) => layoutTitleId));
  const extraTargets = new Map(access.catalog.listMediaItems({ ids: changes.edits.flatMap((edit) =>
    edit.action === "map" && "mediaItemId" in edit.target ? [edit.target.mediaItemId] : []),
  }).map((item) => [item.id, item]));
  const edits = changes.edits.flatMap<WorkspaceProposalEdit>((edit) => {
    if (!inspectedIds.has(edit.action === "map" ? edit.source.layoutTitleId : edit.layoutTitleId)) return [];
    if (edit.action !== "map") return [{ ...edit, targetEpisode: null, targetName: null, targetNeedsReview: false }];
    if (edit.role === "main_feature") {
      return [{ ...edit, targetEpisode: null, targetName: identification.title, targetNeedsReview: false }];
    }
    if (edit.role !== "episode") {
      if ("mediaItemId" in edit.target) {
        const extra = extraTargets.get(edit.target.mediaItemId);
        return [{
          ...edit,
          targetEpisode: null,
          targetName: extra?.title ?? null,
          targetNeedsReview: !extra || !isDiscCatalogExtraTarget(extra, edit.role, selectedSubjectId, roster?.season.id ?? null),
        }];
      }
      return [{ ...edit, targetEpisode: null, targetName: edit.target.createExtra.title, targetNeedsReview: false }];
    }
    const target = edit.target;
    if ("clientRef" in target) {
      const targetEpisode = proposedEpisodes.get(target.clientRef) ?? null;
      return [{ ...edit, targetEpisode, targetName: targetEpisode?.name ?? null, targetNeedsReview: !targetEpisode }];
    }
    const existing = episodesById.get(target.episodeId);
    const targetEpisode = existing ? {
      clientRef: existing.id, id: existing.id, name: existing.title, episodeNumber: existing.episodeNumber,
      missingName: existing.missingName, source: existing.provider ? "tmdb" as const : "local" as const, provider: null, conflicts: [],
    } : null;
    return [{ ...edit, targetEpisode, targetName: targetEpisode?.name ?? null, targetNeedsReview: !targetEpisode }];
  });
  const mappedEpisodeIds = new Set(edits.flatMap(({ targetEpisode }) =>
    targetEpisode?.id ? [targetEpisode.id] : []));
  const otherSources = new Map<MediaItemId, EpisodeSourceCoverage[]>();
  for (const source of access.discCatalog.readEpisodeCoverage([...mappedEpisodeIds])) {
    if (source.discRecordId === state.discRecordId) continue;
    const members = otherSources.get(source.episodeId) ?? [];
    members.push(source);
    otherSources.set(source.episodeId, members);
  }

  const needsOverlapReview = new Set<MediaItemId>();
  const reviewedByEpisode = new Map(changes.reviewedOtherSources?.map(({ episodeId, sources }) => [episodeId, sources]));
  const completedMappingIds = new Set(state.completed?.dispositions.flatMap((item) =>
    item.action === "map" ? [item.mappingId] : []));
  const reviewMappingIds = new Set(state.reviewRequiredDispositions.flatMap((item) =>
    item.action === "map" ? [item.mappingId] : []));
  for (const edit of edits) {
    if (edit.action !== "map" || edit.role !== "episode" || !edit.targetEpisode?.id) continue;
    const id = edit.targetEpisode.id;
    const previous = state.draft?.dispositions.find((item) => item.action === "map" &&
      item.role === "episode" && item.mediaItemId === id && item.source.layoutTitleId === edit.source.layoutTitleId &&
      !reviewMappingIds.has(item.mappingId));
    if (previous?.action === "map" && completedMappingIds.has(previous.mappingId)) continue;
    const reviewed = reviewedByEpisode.get(id) ?? (previous?.action === "map" ? previous.reviewedOtherSources : undefined) ?? [];
    if (!sameEpisodeSourceCoverage(reviewed, otherSources.get(id) ?? [])) needsOverlapReview.add(id);
  }
  const unresolvedTargets = edits.some(({ targetNeedsReview }) => targetNeedsReview);
  const sourceIssue = changes.kind === "tv_show" ? access.seasonWorkspace.checkProposedTvSources({
    layout: state.layout,
    seasonId: roster?.season.id ?? null,
    previous: state.draft?.dispositions ?? [],
    reviewRequired: state.reviewRequiredDispositions,
    edits: changes.edits.map((edit) => ({
      edit,
      mediaItemId: edit.action !== "map" ? null : edit.role === "episode"
        ? "episodeId" in edit.target ? edit.target.episodeId : proposedEpisodes.get(edit.target.clientRef)?.id ?? null
        : "mediaItemId" in edit.target ? edit.target.mediaItemId : null,
    })),
  }) : null;
  const evidenceNeedsReview = subjectNeedsReview || snapshotNeedsReview;
  const status = sourceIssue || needsOverlapReview.size || evidenceNeedsReview || unresolvedTargets || entries.some(({ conflicts }) => conflicts.length)
    ? "needs_review" as const : "proposed" as const;

  return {
    header: {
      proposalRef: recorded.id, status, subjectState, snapshotState, rosterSnapshotRef: snapshotInput?.snapshotRef ?? null,
      subject: changes.subject ?? null, season: changes.kind === "tv_show" ? changes.season : null,
      episodeCount: entries.length, sourceIssue,
    },
    edits,
    entries,
    needsOverlapReview,
    evidenceNeedsReview,
  };
}

export type WorkspaceProposal = ReturnType<typeof readWorkspaceProposal>;
