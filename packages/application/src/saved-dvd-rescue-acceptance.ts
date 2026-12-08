import {
  currentSavedRescueFileIdentity,
  savedRescueDamageImpact,
  type ConsistentReadAccess,
  type DataAccess,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { evidenceBinding } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

const action = "accept_saved_rescue_title_damage";

export function isSavedDvdRescueAcceptance(input: unknown) {
  return typeof input === "object" && input !== null && "action" in input && input.action === action;
}

function acceptanceInput(input: unknown, commit = false) {
  const body = record(input, ["action", "mappingId", "operator", "observedPlaybackDamage",
    ...(commit ? ["acknowledge", "previewToken", "mutationKey"] : [])]);
  const { mappingId, operator, observedPlaybackDamage } = body;
  if (typeof mappingId !== "string" || !mappingId.trim() || mappingId.length > 128 ||
    typeof operator !== "string" || !operator.trim() || operator.length > 256 ||
    (observedPlaybackDamage !== undefined && typeof observedPlaybackDamage !== "boolean")) {
    invalid("Provide a Catalog mapping, the operator's name, and optional confirmation of observed playback damage.");
  }
  return { body, request: { mappingId, operator: operator.trim(), observedPlaybackDamage: observedPlaybackDamage === true } };
}

function reviewAcceptance(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId,
  request: ReturnType<typeof acceptanceInput>["request"], getOriginals?: () => string) {
  const archive = snapshot.savedDvdRescue.read(id).archive;
  const current = snapshot.archivePlayback.readEncodingSource(id);
  const binding = current?.playback.items.find(({ mapping }) => mapping.mappingId === request.mappingId);
  const source = binding && current?.savedRescueByBinding?.get(binding.id);
  const blockingReasons = binding?.readinessReasons.filter(({ code }) => code !== "TITLE_DAMAGE_REVIEW_REQUIRED") ?? [];
  if (source && savedRescueDamageImpact(source.damage) === "unaffected") {
    blockingReasons.push({ code: "TITLE_DAMAGE_ACCEPTANCE_NOT_REQUIRED", message: "This selection is eligible without Title Damage Acceptance." });
  }
  if (source && currentSavedRescueFileIdentity(archive.archivePath, getOriginals?.() ?? "") !== source.fileIdentity) {
    blockingReasons.push({ code: "RESCUE_SOURCE_CHANGED", message: "The saved rescue source could not be verified." });
  }
  if (!source && blockingReasons.length === 0) {
    blockingReasons.push({ code: "PLAYBACK_BINDING_UNRESOLVED", message: "Choose a proved playback path in the completed Disc Catalog." });
  }
  const previewToken = source && blockingReasons.length === 0 ? evidenceBinding([
    action, id, current?.playback.expected, binding!.id, request, source.evidence, source.selection, source.acceptance?.id, source.decisionId,
  ]) : null;
  return { binding, source, previewToken, blockingReasons, expected: current?.playback.expected ?? null };
}

export function previewSavedDvdRescueAcceptance(access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string) {
  const { request } = acceptanceInput(input);
  const { source, previewToken, blockingReasons, expected } = access.readConsistentSnapshot((snapshot) =>
    reviewAcceptance(snapshot, id, request, getOriginals));
  return { schemaVersion: 1 as const, action: action as typeof action, originalDiscArchiveId: id, ...request, previewToken, blockingReasons, expected,
    acknowledgementRequired: previewToken !== null, affectedIds: { originalDiscArchiveId: id, mappingId: request.mappingId },
    evidence: source?.evidence ?? null, selection: source?.selection ?? null,
    damage: source?.damage ?? null, damageImpact: source ? savedRescueDamageImpact(source.damage) : "unknown" as const };
}

export function commitSavedDvdRescueAcceptance(access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string) {
  const { body, request } = acceptanceInput(input, true);
  const { acknowledge, previewToken } = body;
  if (acknowledge !== true || typeof previewToken !== "string" || !/^[a-f0-9]{64}$/.test(previewToken)) {
    invalid("Explicitly acknowledge the preview for this saved rescue selection.");
  }
  return access.savedDvdRescue.accept(parseMutationKey(body.mutationKey), id, { ...request, previewToken }, () => {
    const review = access.readConsistentSnapshot((snapshot) => reviewAcceptance(snapshot, id, request, getOriginals));
    if (!review.source || !review.binding || review.previewToken !== previewToken) {
      throw new ArchiveReviewError("STALE_ARCHIVE_REVIEW", "The reviewed rescue evidence or Catalog binding changed. Preview again.",
        { blockingReasons: review.blockingReasons });
    }
    return { source: review.source, bindingId: review.binding.id };
  });
}
