import type { createApplicationOperations, TvCatalogSuggestion } from "@rip-dvd/application";
import type { EpisodeOverlapReview, PreviewDiscCatalogInput, TvCatalogEdit } from "@rip-dvd/data-access";

type Operations = ReturnType<typeof createApplicationOperations>;
export type Workspace = ReturnType<Operations["readSeasonWorkspace"]>;
export type Suggestion = TvCatalogSuggestion;
export type TvPass = Extract<PreviewDiscCatalogInput, { kind: "tv_show" }>;
export type Title = Extract<Workspace["page"]["items"][number], { kind: "title" }>;
export type Episode = Extract<Workspace["page"]["items"][number], { kind: "episode" }>;
export type TitleProposal = Suggestion["titles"][number];
export type ManualEpisode = NonNullable<NonNullable<TvPass["rosterChanges"]>["manual"]>[number];
export type EpisodeOverride = NonNullable<NonNullable<NonNullable<TvPass["rosterChanges"]>["snapshot"]>["overrides"]>[number];
export type EpisodeTarget = Extract<TvCatalogEdit, { action: "map"; role: "episode" }>["target"];
export type EpisodeChoice = {
  target: EpisodeTarget;
  title: string;
  number: number | null;
  overlap?: EpisodeOverlapReview;
  sourceDetails?: Episode["coverage"]["alternateSources"];
};

export type TitleChange = {
  title: Title;
  edits: TvCatalogEdit[];
  label: string;
  unresolved: boolean;
  overlap?: EpisodeOverlapReview;
  target?: EpisodeTarget;
};

export function episodeKey(target: EpisodeTarget) {
  return "episodeId" in target ? target.episodeId : target.clientRef;
}

export function episodeCode(season: number, episode: number | null) {
  return episode === null ? "Unnumbered" : `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

export function savedDispositions(title: Title) {
  return title.draftDispositions ?? title.completedDispositions;
}

export function activeDispositions(title: Title) {
  return savedDispositions(title).filter((value) => !title.reviewRequiredDispositions.some((prior) => {
    if (prior.action === "map" && value.action === "map") return prior.mappingId === value.mappingId;
    return prior.action === "dismiss" && value.action === "dismiss" && prior.layoutTitleId === value.layoutTitleId;
  }));
}

export function buildTvPass({ catalog, suggestion, useProposal, changes, manual, overrides, intent }: {
  catalog: Workspace;
  suggestion: Suggestion | null;
  useProposal: boolean;
  changes: readonly TitleChange[];
  manual: readonly ManualEpisode[];
  overrides: readonly EpisodeOverride[];
  intent: TvPass["intent"];
}): TvPass | null {
  const identification = catalog.identification;
  const seasonNumber = catalog.season?.number;
  if (identification?.kind !== "tv_show" || seasonNumber == null) return null;
  const draft = useProposal && suggestion?.draft?.kind === "tv_show" ? suggestion.draft : null;
  const resolved = catalog.resolvedSubjectId ?? catalog.proposedSubjectId;
  const snapshot = draft ? suggestion?.rosterAdoption : null;
  const edits = changes.flatMap((change) => change.edits);
  const reviewedOtherSources = changes.flatMap(({ overlap }) => overlap ? [overlap] : []);
  return {
    kind: "tv_show", discRecordId: catalog.discRecordId, intent,
    expected: { identificationRevision: catalog.identificationRevision, layoutRevision: catalog.layoutRevision,
      draftRevision: catalog.draftRevision },
    season: draft?.season ?? (catalog.roster && catalog.season?.id
      ? { seasonId: catalog.season.id, expectedRosterRevision: catalog.roster.revision }
      : { seasonNumber, create: true }),
    ...(draft ? { proposalRef: draft.proposalRef } : {
      subject: resolved ? { mediaItemId: resolved } : { create: { title: identification.title } },
    }),
    ...(manual.length || (snapshot && overrides.length) ? { rosterChanges: {
      ...(manual.length ? { manual } : {}), ...(snapshot ? { snapshot: { ...snapshot, ...(overrides.length ? { overrides } : {}) } } : {}),
    } } : {}),
    ...(reviewedOtherSources.length ? { reviewedOtherSources } : {}),
    edits,
  };
}

export function countUnresolved(catalog: Workspace, suggestions: readonly TitleProposal[], changes: readonly TitleChange[]) {
  const overwritten = new Set(changes.map(({ title }) => title.layoutTitleId));
  const automaticallyResolved = suggestions.filter(({ layoutTitleId, action }) =>
    !overwritten.has(layoutTitleId) && (action === "map" || action === "dismiss")).length;
  return catalog.unresolvedCandidateCount - automaticallyResolved + changes.reduce((delta, { title, unresolved }) =>
    delta + Number(unresolved) - Number(activeDispositions(title).length === 0), 0);
}
