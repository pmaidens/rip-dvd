import type { ConsistentReadAccess, DiscCatalogState, DiscRecordId } from "@rip-dvd/data-access";

export function describeCataloging({ discRecordId, identification, layout, draft, completed, reviewRequired }: DiscCatalogState) {
  const state = reviewRequired ? "needs_mapping_review" as const
    : draft ? "draft" as const : completed ? "completed" as const : "not_started" as const;
  const canMap = Boolean(identification.identity && layout);
  return {
    discRecordId,
    state,
    actions: {
      start: state === "not_started" && canMap,
      resume: draft !== null && canMap,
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
