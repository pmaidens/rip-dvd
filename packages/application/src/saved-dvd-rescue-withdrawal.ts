import { currentSavedRescueFileIdentity, type ConsistentReadAccess, type DataAccess, type OriginalDiscArchiveId } from "@rip-dvd/data-access";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { evidenceBinding } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

const action = "withdraw_saved_rescue_title_damage";

export function isSavedDvdRescueWithdrawal(input: unknown) {
  return typeof input === "object" && input !== null && "action" in input && input.action === action;
}

function withdrawalInput(input: unknown, commit = false) {
  const body = record(input, ["action", "acceptedDecisionId", "operator",
    ...(commit ? ["acknowledge", "previewToken", "mutationKey"] : [])]);
  const { acceptedDecisionId, operator } = body;
  if (typeof acceptedDecisionId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(acceptedDecisionId) ||
    typeof operator !== "string" || !operator.trim() || operator.length > 256) {
    invalid("Provide the current Title Damage Acceptance decision ID and the withdrawing operator's name.");
  }
  return { body, request: { acceptedDecisionId, operator: operator.trim() } };
}

function planWithdrawal(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId,
  request: ReturnType<typeof withdrawalInput>["request"], getOriginals?: () => string) {
  const { archive, latest, expected, available } = snapshot.savedDvdRescue.read(id);
  if (!available || !latest || latest.record.sourceRevision !== expected.sourceRevision ||
    currentSavedRescueFileIdentity(archive.archivePath, getOriginals?.() ?? "") !== latest.record.fileIdentity) {
    return { plan: null, blockingReasons: [{ code: "RESCUE_SOURCE_CHANGED", message: "The saved rescue source or its recorded evidence could not be verified." }] };
  }
  const decisions = snapshot.savedDvdRescue.readCurrentDecisions(latest.id);
  const accepted = [...decisions.values()].find((decision) => decision.id === request.acceptedDecisionId);
  if (accepted?.decision !== "accepted") {
    return { plan: null, blockingReasons: [{ code: "ACCEPTANCE_CHANGED", message: "The requested Title Damage Acceptance is no longer current." }] };
  }
  const affectedWork = snapshot.savedDvdRescue.withdrawalWork(id, accepted);
  const previewToken = evidenceBinding([action, id, expected, request, accepted, affectedWork]);
  return { plan: { reviewId: latest.id, accepted, affectedWork, previewToken }, blockingReasons: [] };
}

export function previewSavedDvdRescueWithdrawal(access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string) {
  const { request } = withdrawalInput(input);
  const { plan, blockingReasons } = access.readConsistentSnapshot((snapshot) => planWithdrawal(snapshot, id, request, getOriginals));
  return {
    schemaVersion: 1 as const, action: action as typeof action, originalDiscArchiveId: id, ...request,
    previewToken: plan?.previewToken ?? null, blockingReasons, acknowledgementRequired: plan !== null,
    acceptedDecision: plan?.accepted ?? null, affectedWork: plan?.affectedWork ?? [],
  };
}

export function commitSavedDvdRescueWithdrawal(access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string) {
  const { body, request } = withdrawalInput(input, true);
  const { acknowledge, previewToken } = body;
  if (acknowledge !== true || typeof previewToken !== "string" || !/^[a-f0-9]{64}$/.test(previewToken)) {
    invalid("Explicitly acknowledge the preview for this Title Damage Acceptance withdrawal.");
  }
  return access.savedDvdRescue.withdraw(parseMutationKey(body.mutationKey), id, { ...request, previewToken }, () => {
    const { plan, blockingReasons } = access.readConsistentSnapshot((snapshot) => planWithdrawal(snapshot, id, request, getOriginals));
    if (plan?.previewToken !== previewToken) {
      const message = "The saved rescue decision or affected work changed. Preview the withdrawal again.";
      throw new ArchiveReviewError("STALE_ARCHIVE_REVIEW", message, {
        current: { acceptedDecisionId: plan?.accepted.id ?? null, affectedWork: plan?.affectedWork ?? [] },
        affectedIds: { originalDiscArchiveId: id, acceptedDecisionId: request.acceptedDecisionId },
        reasons: blockingReasons.length > 0 ? blockingReasons : [{ code: "STALE_ARCHIVE_REVIEW", message }],
      });
    }
    return plan;
  });
}
