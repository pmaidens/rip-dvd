import {
  createSavedRescueDamageReader, type DataAccess, type OriginalDiscArchiveId,
  type SavedDvdRescueEvidence, type SavedDvdRescueInspection, type SavedDvdRescueSelection,
} from "@rip-dvd/data-access";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { evidenceBinding } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";
import { parseSavedDvdRescueEvidence } from "./saved-dvd-rescue-evidence.js";
import { verifySavedDvdRescue } from "./saved-dvd-rescue.js";

const action = "handoff_saved_rescue_approval";

export function isSavedDvdRescueHandoff(input: unknown) {
  return typeof input === "object" && input !== null && "action" in input && input.action === action;
}

function within(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

function parseSelection(value: unknown) {
  const { titleNumber, effectiveAngle, chapterStart, chapterEnd, observedPlaybackDamage } = record(value,
    ["titleNumber", "effectiveAngle", "chapterStart", "chapterEnd", "observedPlaybackDamage"]);
  if (!within(titleNumber, 99) || !within(effectiveAngle, 9) || !within(chapterStart, 999) ||
    !within(chapterEnd, 999) || chapterEnd < chapterStart ||
    (observedPlaybackDamage !== undefined && typeof observedPlaybackDamage !== "boolean")) {
    invalid("Each approved selection must specify a DVD title, angle and inclusive chapter range.");
  }
  return { selection: { titleNumber, effectiveAngle, chapterStart, chapterEnd }, observedPlaybackDamage: observedPlaybackDamage === true };
}

function parseApproval(value: unknown, evidence: SavedDvdRescueEvidence) {
  if (value === undefined || value === null) invalid("Provide the operator's explicit prior Title Damage Acceptance.");
  const { accepted, operator, sourceSha256, rescueMapSha256, selections } = record(value,
    ["accepted", "operator", "sourceSha256", "rescueMapSha256", "selections"]);
  if (accepted !== true || typeof operator !== "string" || !operator.trim() || operator.length > 256 ||
    !Array.isArray(selections) || selections.length === 0 || selections.length > 99) {
    invalid("Provide explicit prior acceptance, the operator's name and one to 99 approved DVD selections.");
  }
  if (sourceSha256 !== evidence.sourceSha256 || rescueMapSha256 !== evidence.rescueMapSha256) {
    throw new ArchiveReviewError("RESCUE_PROVENANCE_MISMATCH",
      "The approved ISO and rescue map checksums must match the submitted publication evidence.");
  }
  const reviewed = selections.map(parseSelection);
  if (new Set(reviewed.map(({ selection }) => evidenceBinding(selection))).size !== reviewed.length) {
    invalid("Submit each approved DVD selection once.");
  }
  return { operator: operator.trim(), reviewed };
}

function proveSelection(inspection: SavedDvdRescueInspection, scope: ReturnType<typeof parseSelection>["selection"]) {
  const path = inspection.paths.find(({ titleNumber }) => titleNumber === scope.titleNumber);
  if (path?.state === "proved" && scope.effectiveAngle === path.effectiveAngle &&
    scope.chapterStart >= path.chapterStart && scope.chapterEnd <= path.chapterEnd) {
    const selection: SavedDvdRescueSelection = { ...scope, effectiveAngle: path.effectiveAngle, navigation: path.navigation };
    return { selection, sourceMap: path.sourceMap };
  }
  throw new ArchiveReviewError("ARCHIVE_REVIEW_CHOICE_UNAVAILABLE",
    `The saved DVD does not prove the approved playback path for Title ${scope.titleNumber}, angle ${scope.effectiveAngle}, chapters ${scope.chapterStart}–${scope.chapterEnd}.`,
    { selection: scope, reason: inspection.reason ?? (path?.state === "unresolved" ? path.reason : {
      code: "RESCUE_APPROVAL_SCOPE_UNPROVED", message: "The title, angle or chapter range falls outside the proved saved playback path.",
    }) });
}

export async function commitSavedDvdRescueHandoff(access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string) {
  const body = record(input, ["action", "evidence", "approval", "mutationKey"]);
  const key = parseMutationKey(body.mutationKey);
  const evidence = parseSavedDvdRescueEvidence(body.evidence);
  const approval = parseApproval(body.approval, evidence);
  const inputDigest = evidenceBinding([evidence, approval]);
  const prepared = access.savedDvdRescue.prepareHandoff(key, id, inputDigest, evidence);
  if (prepared.replay) return prepared.replay;

  const { archive, expected } = prepared.source;
  return verifySavedDvdRescue(archive.archivePath, evidence, expected.sourceRevision, getOriginals, (verified, assertCurrentFile) => {
    const readDamage = createSavedRescueDamageReader(verified);
    const selections = approval.reviewed.map(({ selection: scope, observedPlaybackDamage }) => {
      const { selection, sourceMap } = proveSelection(verified.inspection, scope);
      const damage = readDamage(sourceMap, selection.chapterStart, selection.chapterEnd);
      return { selection, operator: approval.operator, observedPlaybackDamage, damage };
    });
    return access.savedDvdRescue.handoff(key, id, inputDigest, expected, verified, selections, assertCurrentFile);
  });
}
