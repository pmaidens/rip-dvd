import type { ConsistentReadAccess, DiscCatalogState, DiscRecordId } from "@rip-dvd/data-access";

export function describeCataloging({ discRecordId, identification, layout, draft, completed, expected, reviewRequired }: DiscCatalogState) {
  const state = reviewRequired ? "needs_mapping_review" as const
    : draft ? "draft" as const : completed ? "completed" as const : "not_started" as const;
  const prior = draft ?? completed;
  const mappingReviewReason = reviewRequired && prior && prior.identificationRevision !== expected.identificationRevision
    ? prior.identifiedSeasonNumber !== (identification.identity?.seasonNumber ?? null)
      ? "season_changed" as const : "identification_changed" as const
    : null;
  // These actions open the workspace. Its selected Season and subject checks govern mapping edits.
  const hasIdentifiedLayout = Boolean(identification.identity && layout);
  return {
    discRecordId,
    state,
    ...expected,
    completedRevisionId: completed?.id ?? null,
    mappingReviewReason,
    actions: {
      start: state === "not_started" && hasIdentifiedLayout,
      resume: draft !== null && hasIdentifiedLayout,
      view: completed !== null,
      reviewMappings: reviewRequired,
      reopen: completed !== null && draft === null,
    },
  };
}

export function observedDiscCatalogLabel(access: ConsistentReadAccess, id: DiscRecordId) {
  const observation = access.discIdentification.findObservation(id);
  return observation?.volumeLabel?.trim() || observation?.detectedVolumeLabel?.trim() || null;
}
