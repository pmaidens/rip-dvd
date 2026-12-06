import {
  type ConsistentReadAccess, type DataAccess, type DiscCatalogChanges, type MediaItemId,
  type PreviewDiscCatalogInput, type SeasonRoster, type TmdbRosterSnapshot, type TvCatalogEdit, type TvPlacementEvidence,
} from "@rip-dvd/data-access";

import { evidenceBinding } from "./disc-intake-pagination.js";
import { readSubject, selectSeason } from "./season-workspace.js";
import { InvalidSeasonWorkspaceQueryError, parseSeasonWorkspaceQuery, type SeasonWorkspaceQuery } from "./season-workspace-query.js";
import { isBriefSilentClip } from "./catalog-title-evidence.js";
import { proposeEpisodePlacement } from "./tv-episode-placement.js";
import type { ProviderEpisode, ProviderSeason, TvSeasonProvider } from "./tv-season-provider.js";

type TvChanges = Extract<DiscCatalogChanges, { kind: "tv_show" }>;
type Episode = SeasonRoster["episodes"][number];
type SnapshotEntry = TmdbRosterSnapshot["entries"][number];
type RosterChange = {
  kind: "identity_conflict" | "missing_name" | "addition" | "metadata_changed" | "unchanged" | "missing_from_provider";
  provider: (ProviderEpisode & { order: number }) | null;
  previousProvider: SnapshotEntry | null;
  local: Pick<Episode, "id" | "title" | "episodeNumber" | "missingName"> | null;
  conflictingIds: MediaItemId[];
};

const questionMessages: Readonly<Record<string, string>> = {
  IDENTIFY_TV_SHOW: "Choose or correct the TV Show in Disc Identification.",
  MOVIE_CATALOG: "Use Movie Cataloging for this Disc Record.",
  CHOOSE_SEASON: "Which Season is on this disc? Confirm it in Disc Identification or select a Season for this pass.",
  CONFLICTING_SEASON: "Resolve the conflicting local Season details before placing Episodes.",
  INSPECTION_REQUIRED: "Complete Disc Inspection to get the DVD title layout.",
  OPEN_CORRECTION: "Open a correction draft before suggesting new dispositions.",
  CATALOG_CONTEXT_CHANGED: "The identified Show, Season or Catalog changed. Load the current suggestions.",
  LOCAL_CATALOG_ONLY: "Use the local Season Roster or enter verified Episode details manually.",
  PROVIDER_UNAVAILABLE: "The provider roster could not be loaded. Use the local Season Roster or enter verified details.",
  PROVIDER_ROSTER_GAPS: "Review the missing or unnamed provider Episodes before adopting their details.",
  PROVIDER_ORDER_UNAVAILABLE: "DVD Episode Group evidence could not be loaded.",
  DVD_GROUP_DISC_COUNT_CONFLICT: "The disc label and DVD Episode Group name different numbers of discs. Verify the edition.",
  PROVIDER_IDENTITY_CONFLICT: "Review the conflicting provider or local Episode identities.",
  PROVIDER_SEASON_IDENTITY_CHANGED: "The provider returned a different Season identity. Verify the Show and Season before using the refreshed roster.",
  LABEL_NUMBER_CHANGED: "Provider Episode numbers changed since the roster was adopted. Confirm which Episode the label refers to.",
  NO_EPISODE_TITLES: "Review the inspected titles and identify any Episodes or extras.",
  DISC_LABEL_CONTEXT_CONFLICT: "Verify the Season and disc number on the label.",
  CONFLICTING_EPISODE_ORDER: "The disc label or DVD Episode Groups disagree. Which Episode order belongs to this disc?",
  INCOMPLETE_EPISODE_RANGE: "Some Episodes named by the label are missing from the provider roster. Verify the Episode numbers.",
  TITLE_LAYOUT_DOES_NOT_MATCH_ORDER: "The DVD title count or runtimes disagree with the Episode order. Review extras and combined titles.",
  INCOMPLETE_RUNTIME_EVIDENCE: "Verify runtimes or identify the Episode order for this disc.",
  AMBIGUOUS_EPISODE_RUNTIME: "Which Episodes match the similar-length DVD titles?",
  EXTRAS_DISC_LABEL: "The disc label indicates bonus content. Review these titles for extras.",
  DVD_ORDER_UNCONFIRMED: "Verify the Episode order or use a disc label that identifies the Episodes.",
  DUPLICATE_TITLE_LAYOUT: "Some Episode-length titles have identical inspected layouts. Check for duplicate or alternate versions.",
  POSSIBLE_COMBINED_TITLE: "An inspected title could contain two consecutive Episodes. Check its content before placing it.",
  UNCLASSIFIED_TITLES: "Review the unmatched titles and map any Episodes or extras, or dismiss them.",
  RETAINED_MAPPING_CONFLICT: "A proposed Episode conflicts with a retained disposition. Review the affected titles.",
  ALTERNATE_EPISODE_SOURCE: "Review the Episode's sources on other Disc Records before adding another.",
  REVIEW_CORRECTION: "Preview and acknowledge the Cataloging correction before completing it.",
};

function question(code: string, layoutTitleIds: readonly string[] = []) {
  return { code, message: questionMessages[code] ?? questionMessages.UNCLASSIFIED_TITLES!, layoutTitleIds };
}

function readContext(access: ConsistentReadAccess, query: SeasonWorkspaceQuery) {
  const catalog = access.seasonWorkspace.readCatalog(query.discRecordId);
  const { state } = catalog;
  const identity = state.identification.identity;
  const subject = readSubject(access, state);
  const showId = subject.resolved ?? subject.proposed;
  const season = selectSeason(access.seasonWorkspace, identity, showId, query);
  const identifiedProvider = identity?.subject?.source === "tmdb" ? identity.subject.id : null;
  const localProvider = showId ? access.catalog.findTmdbIdentityByMediaItemId(showId) : null;
  const providerConflict = localProvider && (localProvider.mediaType !== "tv_show" ||
    (identifiedProvider !== null && localProvider.tmdbId !== identifiedProvider));
  const reason = identity?.kind === "movie" ? "MOVIE_CATALOG"
    : identity?.kind !== "tv_show" || subject.conflict || providerConflict
    ? "IDENTIFY_TV_SHOW" : !state.layout ? "INSPECTION_REQUIRED"
      : state.completed && !state.draft ? "OPEN_CORRECTION"
        : season?.state === "conflicting" ? "CONFLICTING_SEASON"
          : season?.number == null ? "CHOOSE_SEASON" : null;
  const roster = season?.state === "selected" && season.id ? access.seasonWorkspace.readRoster(season.id) : null;
  const observation = access.discIdentification.findObservation(state.discRecordId);
  return {
    catalog, identity, showId, season, roster, reason,
    providerId: identifiedProvider ?? localProvider?.tmdbId ?? null,
    label: observation?.volumeLabel?.trim() || observation?.detectedVolumeLabel?.trim() || null,
  };
}

type Context = ReturnType<typeof readContext>;

function reconcileRoster(access: ConsistentReadAccess, roster: SeasonRoster | null, provider: ProviderSeason | null) {
  const episodes = roster?.episodes ?? [];
  const byProvider = new Map(episodes.flatMap((item) => item.provider ? [[item.provider.tmdbEpisodeId, item] as const] : []));
  const byNumber = new Map<number, Episode[]>();
  for (const item of episodes) {
    if (item.episodeNumber === null) continue;
    const peers = byNumber.get(item.episodeNumber) ?? [];
    peers.push(item);
    byNumber.set(item.episodeNumber, peers);
  }
  const incoming = provider?.episodes ?? [];
  const seenHere = new Set(episodes.map(({ id }) => id));
  const adopted = access.seasonWorkspace.findProviderEpisodes(incoming.map(({ id }) => id));
  const otherSeasons = new Map(adopted.filter(({ id }) => !seenHere.has(id)).map(({ id, tmdbId }) => [tmdbId, id]));
  const priorEvidence = access.seasonWorkspace.readEpisodeProviderEvidence(episodes.map(({ id }) => id));
  const previous = new Map(priorEvidence.map(({ episodeId, entry }) => [episodeId, entry]));
  const providerSeasonChanged = provider !== null && priorEvidence.some(({ tmdbSeasonId }) =>
    tmdbSeasonId !== null && tmdbSeasonId !== provider.id);
  const providerIds = new Set(incoming.map(({ id }) => id));
  const uniqueProviderEntries = providerIds.size === incoming.length &&
    new Set(incoming.map(({ number }) => number)).size === incoming.length;
  const snapshotEntries: SnapshotEntry[] = [];
  const acceptedEntryIds: string[] = [];
  const renumberedProviderIds = new Set<number>();
  const previousProviderByNumber = new Map(priorEvidence.map(({ entry }) => [entry.episodeNumber, entry.tmdbEpisodeId]));
  const targets = new Map<number, { target: { episodeId: MediaItemId } | { clientRef: string }; title: string; episodeNumber: number }>();
  const review = incoming.map<RosterChange>((item, index) => {
    const local = byProvider.get(item.id);
    const conflictingId = otherSeasons.get(item.id);
    const peers = byNumber.get(item.number) ?? [];
    const invalidLocal = local && (local.episodeNumber === null || byNumber.get(local.episodeNumber)?.length !== 1 ||
      (local.seasonNumber !== null && local.seasonNumber !== roster?.season.seasonNumber));
    const conflict = providerSeasonChanged || !uniqueProviderEntries || conflictingId !== undefined || invalidLocal || (!local && peers.length > 0);
    const before = local ? previous.get(local.id) ?? null : null;
    const previousOccupant = previousProviderByNumber.get(item.number);
    if ((before && before.episodeNumber !== item.number) || (previousOccupant !== undefined && previousOccupant !== item.id)) {
      renumberedProviderIds.add(item.id);
    }
    const providerEntry = { ...item, order: index };
    if (!conflict && local?.episodeNumber != null) {
      targets.set(item.id, { target: { episodeId: local.id }, title: local.title, episodeNumber: local.episodeNumber });
    }
    if (uniqueProviderEntries && item.title) {
      const entry = {
        entryId: `tmdb-episode-${item.id}`, tmdbEpisodeId: item.id, episodeNumber: item.number,
        title: item.title, order: index, runtimeMinutes: item.runtimeMinutes,
      };
      snapshotEntries.push(entry);
      if (!conflict && !local) {
        acceptedEntryIds.push(entry.entryId);
        targets.set(item.id, { target: { clientRef: entry.entryId }, title: entry.title, episodeNumber: entry.episodeNumber });
      }
    }
    const kind = conflict ? "identity_conflict" : !item.title ? "missing_name" : !local ? "addition"
      : before && (before.episodeNumber !== item.number || before.title !== item.title) ? "metadata_changed" : "unchanged";
    return {
      kind, provider: providerEntry, previousProvider: before,
      local: local ? { id: local.id, title: local.title, episodeNumber: local.episodeNumber, missingName: local.missingName } : null,
      conflictingIds: conflict ? [...new Set([
        ...(conflictingId ? [conflictingId] : []), ...peers.filter(({ id }) => id !== local?.id).map(({ id }) => id),
      ])] : [],
    };
  }).filter(({ kind }) => kind !== "unchanged");
  for (const local of episodes) {
    if (provider && local.provider && !providerIds.has(local.provider.tmdbEpisodeId)) {
      review.push({
        kind: "missing_from_provider", provider: null, previousProvider: previous.get(local.id) ?? null,
        local: { id: local.id, title: local.title, episodeNumber: local.episodeNumber, missingName: local.missingName },
        conflictingIds: [],
      });
    }
  }
  return { snapshotEntries, acceptedEntryIds, targets, review, uniqueProviderEntries, providerSeasonChanged, renumberedProviderIds };
}

function proposeCatalog(
  access: ConsistentReadAccess, context: Context, provider: ProviderSeason | null,
  providerState: "available" | "local_only" | "unavailable",
) {
  const { catalog, roster } = context;
  const { state, carry } = catalog;
  const layout = state.layout;
  const seasonNumber = context.season?.number;
  const basic = {
    schemaVersion: 1 as const, kind: "tv_show" as const, discRecordId: state.discRecordId, expected: state.expected,
    observedLabel: context.label, identification: context.identity, season: context.season,
    providerState, manualPlacement: { workspace: "titles", identifyDisc: context.reason === "IDENTIFY_TV_SHOW" || context.reason === "CHOOSE_SEASON" },
  };
  if (context.reason || !layout || seasonNumber == null) return {
    result: { ...basic, status: "unavailable" as const, questions: [question(context.reason ?? "CHOOSE_SEASON")], titles: [],
      rosterChanges: [], proposalRef: null, acceptance: null, draft: null, providerSnapshotRef: null, rosterAdoption: null },
    proposal: null,
  };
  const questions = [];
  if (providerState === "unavailable") questions.push(question("PROVIDER_UNAVAILABLE"));
  if (providerState === "local_only") questions.push(question("LOCAL_CATALOG_ONLY"));

  const reconciled = reconcileRoster(access, roster, provider);
  const providerHasGaps = provider && (provider.episodes.length === 0 ||
    provider.episodes.some(({ number }, index) => number !== index + 1) ||
    reconciled.review.some(({ kind }) => kind === "missing_name" || kind === "missing_from_provider"));
  if (providerHasGaps) questions.push(question("PROVIDER_ROSTER_GAPS"));
  if (reconciled.providerSeasonChanged) questions.push(question("PROVIDER_SEASON_IDENTITY_CHANGED"));
  else if (reconciled.review.some(({ kind }) => kind === "identity_conflict")) questions.push(question("PROVIDER_IDENTITY_CONFLICT"));
  const unresolved = new Set(state.unresolvedLayoutTitleIds);
  const revived = new Set(state.draft?.layoutRevision === layout.revision ? state.draft.revivedTitleIds : []);
  const retainedEpisodes = new Map(carry.flatMap((item) => item.action === "map" && item.role === "episode"
    ? [[item.mediaItemId, item.source.layoutTitleId] as const] : []));
  const byTitle = new Map(carry.map((item) => [item.action === "map" ? item.source.layoutTitleId : item.layoutTitleId, item]));
  const titlesForPlacement = layout.titles.filter(({ layoutTitleId }) => {
    if (unresolved.has(layoutTitleId)) return true;
    const retained = byTitle.get(layoutTitleId);
    return retained?.action === "map" && retained.role === "episode" && retained.seasonId === roster?.season.id;
  });
  const placement = provider && reconciled.uniqueProviderEntries && !reconciled.providerSeasonChanged
    ? proposeEpisodePlacement({
      titles: titlesForPlacement, label: context.label, showTitle: context.identity!.title, seasonNumber, provider,
    }) : null;
  const coverage = access.discCatalog.readEpisodeCoverage(roster?.episodes.map(({ id }) => id) ?? [])
    .filter(({ discRecordId }) => discRecordId !== state.discRecordId);
  const edits: TvCatalogEdit[] = [];
  const titleEvidence: Record<string, readonly TvPlacementEvidence[]> = {};
  const output = new Map<string, {
    action: "map" | "dismiss" | "review";
    evidence: readonly TvPlacementEvidence[];
    episode?: { title: string; episodeNumber: number; target: { episodeId: MediaItemId } | { clientRef: string } };
  }>();
  for (const title of layout.titles) {
    const { layoutTitleId } = title;
    if (!unresolved.has(layoutTitleId) || revived.has(layoutTitleId) || !isBriefSilentClip(title)) continue;
    edits.push({ action: "dismiss", layoutTitleId, reason: "Inspected single-chapter clip of at most three seconds with no audio or subtitles." });
    titleEvidence[layoutTitleId] = [{ code: "BRIEF_SILENT_CLIP" }];
    output.set(layoutTitleId, { action: "dismiss", evidence: titleEvidence[layoutTitleId]! });
  }

  const retainedConflict = placement?.placements.some(({ title, episode }) => {
    const target = reconciled.targets.get(episode.id)?.target;
    const episodeId = target && "episodeId" in target ? target.episodeId : null;
    const retained = byTitle.get(title.layoutTitleId);
    return (retained && (retained.action !== "map" || retained.mediaItemId !== episodeId)) ||
      (episodeId && retainedEpisodes.has(episodeId) && retainedEpisodes.get(episodeId) !== title.layoutTitleId);
  });
  if (retainedConflict) questions.push(question("RETAINED_MAPPING_CONFLICT"));
  if (placement?.question) questions.push(question(placement.question,
    placement.matches.filter(({ title }) => unresolved.has(title.layoutTitleId)).map(({ title }) => title.layoutTitleId)));
  const alternatives = new Map(placement?.matches.map(({ title, episodes }) => [
    title.layoutTitleId,
    { count: episodes.length, episodes: episodes.slice(0, 20).map((episode) => {
      const local = reconciled.targets.get(episode.id);
      return {
        providerEpisodeId: episode.id, providerEpisodeNumber: episode.number,
        title: local?.title ?? episode.title, episodeNumber: local?.episodeNumber ?? null,
        runtimeMinutes: episode.runtimeMinutes,
      };
    }) },
  ]));
  if (!retainedConflict) {
    for (const { title, episode, evidence } of placement?.placements ?? []) {
      const { layoutTitleId } = title;
      const match = reconciled.targets.get(episode.id);
      if (!unresolved.has(layoutTitleId) || revived.has(layoutTitleId) || !match) continue;
      if (reconciled.renumberedProviderIds.has(episode.id) &&
        evidence.some(({ code }) => code === "DISC_LABEL_EPISODE_RANGE") &&
        !evidence.some(({ code }) => code === "TMDB_DVD_ORDER")) {
        questions.push(question("LABEL_NUMBER_CHANGED", [layoutTitleId]));
        continue;
      }
      const episodeId = "episodeId" in match.target ? match.target.episodeId : null;
      const sources = coverage.filter((item) => item.episodeId === episodeId);
      const explained = [...evidence, { code: "OTHER_DISC_COVERAGE" as const, sources }];
      const target = { title: match.title, episodeNumber: match.episodeNumber, target: match.target };
      if (sources.length) {
        output.set(layoutTitleId, { action: "review", evidence: explained, episode: target });
        questions.push(question("ALTERNATE_EPISODE_SOURCE", [layoutTitleId]));
        continue;
      }
      edits.push({ action: "map", role: "episode", source: { kind: "whole_title", layoutTitleId }, target: match.target });
      titleEvidence[layoutTitleId] = explained;
      output.set(layoutTitleId, { action: "map", evidence: explained, episode: target });
    }
  }
  const remaining = [...unresolved].filter((id) => !output.has(id) || output.get(id)?.action === "review");
  if (remaining.length && !questions.length) questions.push(question("UNCLASSIFIED_TITLES", remaining));
  if (state.completed) questions.push(question("REVIEW_CORRECTION"));
  const canComplete = remaining.length === 0 && edits.some(({ action }) => action === "map") &&
    !providerHasGaps && !state.reviewRequired && !state.completed;
  const checked = canComplete ? access.seasonWorkspace.checkTvProposal({
    catalog, layout, subjectId: context.showId, seasonId: roster?.season.id ?? null,
    complete: true, reviewedOtherSources: [],
    edits: edits.map((edit) => ({
      edit, mediaItemId: edit.action === "map" && "episodeId" in edit.target ? edit.target.episodeId : null,
    })),
  }) : null;
  if (checked?.sourceIssue) questions.push(checked.sourceIssue);
  for (const conflict of checked?.overlapConflicts ?? []) {
    questions.push(question("ALTERNATE_EPISODE_SOURCE", [conflict.layoutTitleId]));
  }
  const ready = canComplete && !checked?.sourceIssue && !checked?.overlapConflicts.length;
  const season: TvChanges["season"] = roster
    ? { seasonId: roster.season.id, expectedRosterRevision: roster.rosterRevision }
    : { seasonNumber, create: true };
  const changes: TvChanges = {
    kind: "tv_show", discRecordId: state.discRecordId, expected: state.expected,
    intent: ready ? "complete" : "save_draft", season, edits,
    ...(context.showId ? { subject: { mediaItemId: context.showId } } : { subject: { create: { title: context.identity!.title } } }),
  };
  return {
    result: {
      ...basic, status: ready ? "proposed" as const : edits.length || reconciled.acceptedEntryIds.length ? "needs_review" as const : "unavailable" as const,
      rosterChanges: reconciled.review, questions,
      titles: layout.titles.map(({ layoutTitleId, number, durationSeconds }) => {
        const options = unresolved.has(layoutTitleId) ? alternatives.get(layoutTitleId) : undefined;
        return {
          layoutTitleId, titleNumber: number, durationSeconds,
          ...(output.get(layoutTitleId) ?? { action: unresolved.has(layoutTitleId) ? "review" : "retained", evidence: [] }),
          episode: output.get(layoutTitleId)?.episode,
          alternativeCount: options?.count ?? 0, alternatives: options?.episodes ?? [],
        };
      }),
    },
    proposal: { changes, titleEvidence, snapshotEntries: reconciled.snapshotEntries, acceptedEntryIds: reconciled.acceptedEntryIds },
  };
}

export async function suggestTvCatalog(
  access: DataAccess, id: string | undefined, parameters: URLSearchParams,
  getProvider: () => Partial<TvSeasonProvider> | null,
) {
  if ([...parameters.keys()].some((key) => key !== "seasonId" && key !== "seasonNumber")) throw new InvalidSeasonWorkspaceQueryError();
  const query = parseSeasonWorkspaceQuery(id, parameters);
  const before = access.readConsistentSnapshot((snapshot) => readContext(snapshot, query));
  let provider: ProviderSeason | null = null;
  let providerState: "available" | "local_only" | "unavailable" = "local_only";
  const seasonNumber = before.season?.number;
  if (!before.reason && before.providerId !== null && seasonNumber != null) {
    providerState = "unavailable";
    try {
      provider = await getProvider()?.getSeasonRoster?.(before.providerId, seasonNumber) ?? null;
      if (provider) providerState = "available";
    } catch {
      // A provider failure leaves the local roster and manual placement available.
    }
  }

  const current = access.readConsistentSnapshot((snapshot) => {
    const context = readContext(snapshot, query);
    const coordinates = ({ catalog, showId, providerId, season, label }: Context) =>
      JSON.stringify([catalog.state.expected, showId, providerId, season, label]);
    const changed = coordinates(before) !== coordinates(context);
    if (changed) {
      return proposeCatalog(snapshot, { ...context, reason: "CATALOG_CONTEXT_CHANGED" }, null, "local_only");
    }
    return proposeCatalog(snapshot, context, provider, providerState);
  });
  const { result, proposal } = current;
  if (!proposal) return result;
  const { changes, titleEvidence, snapshotEntries, acceptedEntryIds } = proposal;
  const now = Date.now();
  const snapshotRef = provider && before.providerId !== null && seasonNumber != null
    ? access.discCatalog.recordTmdbRosterSnapshot({
      tvShowTmdbId: before.providerId, tmdbSeasonId: provider.id, seasonNumber, locale: provider.locale,
      fetchedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
      entries: snapshotEntries,
    }) : null;
  const proposalRef = access.discCatalog.recordProposal({
    ...changes,
    ...(snapshotRef && acceptedEntryIds.length ? {
      rosterChanges: { snapshot: { snapshotRef, acceptedEntryIds } },
    } : {}),
    placementEvidence: {
      snapshotRef, status: result.status, questions: result.questions, titles: titleEvidence,
      revision: evidenceBinding([provider, changes, titleEvidence, result.rosterChanges, result.questions]),
    },
  });
  const acceptance: PreviewDiscCatalogInput | null = result.status === "proposed" ? {
    kind: changes.kind, discRecordId: changes.discRecordId, intent: changes.intent,
    expected: changes.expected, season: changes.season, edits: [], proposalRef,
  } : null;
  const draft: PreviewDiscCatalogInput | null = changes.edits.length || acceptedEntryIds.length ? {
    kind: changes.kind, discRecordId: changes.discRecordId, intent: "save_draft",
    expected: changes.expected, season: changes.season, edits: [], proposalRef,
  } : null;
  return {
    ...result, proposalRef, acceptance, draft,
    providerSnapshotRef: snapshotRef,
    rosterAdoption: snapshotRef && acceptedEntryIds.length ? { snapshotRef, acceptedEntryIds } : null,
  };
}

export type TvCatalogSuggestion = Awaited<ReturnType<typeof suggestTvCatalog>>;
