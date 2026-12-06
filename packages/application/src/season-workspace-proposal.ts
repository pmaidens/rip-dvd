import { isDiscCatalogExtraTarget } from "@rip-dvd/data-access";
import type {
  ConsistentReadAccess, DiscCatalogChanges, MediaItemId, SeasonRoster, TvPlacementEvidence,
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

export type ReadEpisodeMetadataConflicts = (episode: SeasonRoster["episodes"][number]) => ProposedEpisode["conflicts"];

export type WorkspaceProposalEdit = ProposalEdit & {
  targetEpisode: ProposedEpisode | null;
  targetName: string | null;
  targetNeedsReview: boolean;
  evidence?: readonly TvPlacementEvidence[];
};

export function readWorkspaceProposal(
  access: ConsistentReadAccess,
  catalog: ReturnType<ConsistentReadAccess["seasonWorkspace"]["readCatalog"]>,
  seasonNumber: number | null,
  roster: SeasonRoster | null,
  knownSubjectId: MediaItemId | null,
  readMetadataConflicts: ReadEpisodeMetadataConflicts,
) {
  const { state } = catalog;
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
  const requestedCreation = changes.subject && "create" in changes.subject ? changes.subject.create : null;
  const selectedSubjectId = knownSubjectId ?? requestedId;
  const selectedItem = selectedSubjectId ? access.catalog.listMediaItems({ ids: [selectedSubjectId] })[0] : undefined;
  const localProvider = selectedSubjectId ? access.catalog.findTmdbIdentityByMediaItemId(selectedSubjectId) : null;
  const identifiedProvider = identification.subject?.source === "tmdb" ? identification.subject : null;
  const conflictingProvider = identifiedProvider && localProvider &&
    (identifiedProvider.id !== localProvider.tmdbId || identifiedProvider.kind !== localProvider.mediaType);
  const invalidCreation = requestedCreation && (
    !requestedCreation.title.trim() || (requestedCreation.year != null &&
      (!Number.isSafeInteger(requestedCreation.year) || requestedCreation.year < 1800 || requestedCreation.year > 9999))
  );
  const subjectState = conflictingProvider || (knownSubjectId && changes.subject && requestedId !== knownSubjectId) ? "changed" as const
    : selectedSubjectId && (selectedItem?.kind !== identification.kind || selectedItem.parentId !== null) ? "unavailable" as const
    : invalidCreation || (!knownSubjectId && !changes.subject) ? "unavailable" as const : "available" as const;
  const subjectNeedsReview = subjectState !== "available";
  const rosterChanges = changes.kind === "tv_show" ? changes.rosterChanges : undefined;
  const snapshotInput = rosterChanges?.snapshot;
  const snapshot = snapshotInput
    ? access.seasonWorkspace.readProposedRoster(snapshotInput.snapshotRef, snapshotInput.acceptedEntryIds) : null;
  const tmdbId = identifiedProvider?.id ?? localProvider?.tmdbId;
  const snapshotState = !snapshotInput ? "not_used" as const
    : !snapshot || snapshotInput.acceptedEntryIds.length !== snapshot.entries.length ||
      snapshot.tvShowTmdbId !== tmdbId || snapshot.seasonNumber !== seasonNumber ? "unavailable" as const
    : Date.parse(snapshot.expiresAt) <= Date.now() ? "expired" as const : "available" as const;
  const placementSnapshotRef = changes.placementEvidence?.snapshotRef;
  const placementSnapshot = placementSnapshotRef ? access.seasonWorkspace.readProposedRoster(placementSnapshotRef, []) : null;
  const placementSnapshotUnavailable = Boolean(placementSnapshotRef && (!placementSnapshot ||
    placementSnapshot.tvShowTmdbId !== tmdbId || placementSnapshot.seasonNumber !== seasonNumber ||
    Date.parse(placementSnapshot.expiresAt) <= Date.now()));
  const snapshotNeedsReview = snapshotState === "expired" || snapshotState === "unavailable" || placementSnapshotUnavailable;

  const episodesById = new Map(roster?.episodes.map((episode) => [episode.id, episode]));
  const episodesByProviderId = new Map(roster?.episodes.flatMap((episode) =>
    episode.provider ? [[episode.provider.tmdbEpisodeId, episode] as const] : []));
  const proposedEpisodes: ProposedEpisode[] = [];
  for (const { clientRef, title, episodeNumber, acceptNumberedPlaceholder } of rosterChanges?.manual ?? []) {
    const reference = clientRef.trim();
    const name = title?.trim();
    const approvedNumber = Number.isSafeInteger(episodeNumber) && episodeNumber > 0;
    proposedEpisodes.push({
      clientRef: reference, id: null, name: name || `Episode ${episodeNumber}`, episodeNumber,
      missingName: !name, source: "local", provider: null,
      conflicts: [
        ...(!reference ? [{ code: "EPISODE_REFERENCE_MISSING", affectedIds: [] }] : []),
        ...(!approvedNumber ? [{ code: "EPISODE_NUMBER_INVALID", affectedIds: [] }] : []),
        ...(Boolean(name) === (acceptNumberedPlaceholder === true)
          ? [{ code: "EPISODE_NAME_REVIEW_REQUIRED", affectedIds: [] }] : []),
      ],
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
      proposedEpisodes.push({
        clientRef: entry.entryId, id: existing?.id ?? null, name: existing?.title ?? entry.title,
        episodeNumber: existing ? existing.episodeNumber : entry.episodeNumber, missingName: existing?.missingName ?? false,
        source: "tmdb", provider: { ...provenance, entry },
        conflicts: existing ? readMetadataConflicts(existing)
          : adoptedId ? [{ code: "EPISODE_PROVIDER_IDENTITY_CONFLICT", affectedIds: [adoptedId] }] : [],
      });
    }
  }
  const episodesByRef = new Map<string, ProposedEpisode[]>();
  for (const episode of proposedEpisodes) {
    const matches = episodesByRef.get(episode.clientRef);
    if (matches) matches.push(episode);
    else episodesByRef.set(episode.clientRef, [episode]);
  }
  for (const matches of episodesByRef.values()) {
    if (matches.length < 2) continue;
    const affectedIds = matches.flatMap(({ id }) => id ? [id] : []);
    for (const episode of matches) episode.conflicts.push({ code: "EPISODE_REFERENCE_CONFLICT", affectedIds });
  }
  const targetByReference = (clientRef: string) => {
    const matches = episodesByRef.get(clientRef);
    return matches?.length === 1 ? matches[0]! : null;
  };
  const entries = proposedEpisodes.filter(({ id }) => id === null)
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
    const layoutTitleId = edit.action === "map" ? edit.source.layoutTitleId : edit.layoutTitleId;
    if (!inspectedIds.has(layoutTitleId)) return [];
    const evidence = changes.placementEvidence?.titles[layoutTitleId];
    const disposition = evidence ? { ...edit, evidence } : edit;
    if (edit.action !== "map") return [{ ...disposition, targetEpisode: null, targetName: null, targetNeedsReview: false }];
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
      const name = edit.target.createExtra.title.trim();
      return [{ ...edit, targetEpisode: null, targetName: name || null, targetNeedsReview: !name }];
    }
    const target = edit.target;
    const existing = "episodeId" in target ? episodesById.get(target.episodeId) : undefined;
    const targetEpisode = "clientRef" in target ? targetByReference(target.clientRef) : existing ? {
      clientRef: existing.id, id: existing.id, name: existing.title, episodeNumber: existing.episodeNumber,
      missingName: existing.missingName, source: existing.provider ? "tmdb" as const : "local" as const, provider: null,
      conflicts: readMetadataConflicts(existing),
    } : null;
    return [{ ...disposition, targetEpisode, targetName: targetEpisode?.name ?? null,
      targetNeedsReview: !targetEpisode || targetEpisode.conflicts.length > 0 }];
  });
  const proposalSources = changes.kind === "tv_show" ? access.seasonWorkspace.checkTvProposal({
    layout: state.layout,
    seasonId: roster?.season.id ?? null,
    catalog,
    subjectId: selectedSubjectId,
    complete: changes.intent === "complete",
    reviewedOtherSources: changes.reviewedOtherSources ?? [],
    edits: changes.edits.map((edit) => ({
      edit,
      mediaItemId: edit.action !== "map" ? null : edit.role === "episode"
        ? "episodeId" in edit.target ? edit.target.episodeId : targetByReference(edit.target.clientRef)?.id ?? null
        : "mediaItemId" in edit.target ? edit.target.mediaItemId : null,
    })),
  }) : null;
  const sourceIssue = proposalSources?.sourceIssue ?? null;
  const overlapConflicts = proposalSources?.overlapConflicts ?? [];
  const needsOverlapReview = new Set(overlapConflicts.map(({ episodeId }) => episodeId));
  const overlapTitleIds = new Set(overlapConflicts.map(({ layoutTitleId }) => layoutTitleId));
  const sourceIssueTitleIds = new Set(sourceIssue?.layoutTitleIds);
  const unresolvedTargets = edits.some(({ targetNeedsReview }) => targetNeedsReview);
  const proposedSeason = changes.kind === "tv_show" && "seasonNumber" in changes.season ? changes.season.seasonNumber : null;
  const evidenceNeedsReview = subjectNeedsReview || snapshotNeedsReview ||
    (proposedSeason !== null && (!Number.isSafeInteger(proposedSeason) || proposedSeason < 0));
  const rosterNeedsReview = proposedEpisodes.some(({ conflicts }) => conflicts.length > 0);
  const automationNeedsReview = changes.placementEvidence && changes.placementEvidence.status !== "proposed";
  const status = sourceIssue || needsOverlapReview.size || evidenceNeedsReview || unresolvedTargets || rosterNeedsReview || automationNeedsReview
    ? "needs_review" as const : "proposed" as const;

  return {
    header: {
      proposalRef: recorded.id, status, subjectState, snapshotState, rosterSnapshotRef: snapshotInput?.snapshotRef ?? null,
      subject: changes.subject ?? null, season: changes.kind === "tv_show" ? changes.season : null,
      episodeCount: entries.length, sourceIssue, overlapConflictCount: overlapConflicts.length,
      ...(changes.placementEvidence ? { placement: {
        snapshotRef: placementSnapshotRef ?? null, questions: changes.placementEvidence.questions,
      } } : {}),
    },
    edits,
    entries,
    needsOverlapReview,
    overlapTitleIds,
    sourceIssueTitleIds,
    evidenceNeedsReview,
  };
}

export type WorkspaceProposal = ReturnType<typeof readWorkspaceProposal>;
