import {
  canonicalPublicationJson, DomainInvariantError, DvdCheckpointReadFault, MAX_DVD_TITLES, RecordNotFoundError,
  StaleDvdTitleDamageAcceptanceWithdrawalError, StaleDvdTitleDamageDecisionError,
  type ArchiveDamageReviewScope, type ArchivePlaybackExpected, type ArchivePlaybackSnapshot, type ConsistentReadAccess, type DataAccess,
  type DvdTitleDamageDecision, type DvdTitleDamageDecisionId, type DvdTitleIdentityId, type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import { ArchiveImageOwnershipError, defaultArchiveImageOwnership, type ArchiveImageOwnership } from "@rip-dvd/worker-runtime";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { describeCatalogReviewWorkflow } from "./catalog-review-workflow.js";
import { serializeDvdTitleDamageDecision } from "./dvd-title-damage-acceptance.js";
import { archiveDamageBindingReasons, archiveDamageWorkflowReasons, previewDvdTitleDamageAcceptance } from "./dvd-title-damage-acceptance-preview.js";
import { isDvdTitleDamageAcceptancePreviewToken } from "./dvd-title-damage-acceptance-preview-token.js";
import { damageWithdrawalReasons, previewDvdTitleDamageAcceptanceWithdrawal } from "./dvd-title-damage-acceptance-withdrawal.js";
import { isDvdTitleDamageAcceptanceWithdrawalPreviewToken } from "./dvd-title-damage-acceptance-withdrawal-preview-token.js";
import { parseMutationKey } from "./mutation-key.js";

export type ArchiveDamageAction = "accept_title_damage" | "withdraw_title_damage";

const invalidEvidence = {
  code: "SAVED_EVIDENCE_INVALID",
  message: "The stored assessment failed consistency checks. Inspect the saved evidence and check for a newer assessment.",
};

class DamageDecisionBlocked extends Error {
  constructor(readonly reason: { code: string; message: string }) { super(reason.message); }
}

function readDamageDecisionPlan<T>(read: () => T) {
  try {
    return { plan: read(), blocker: null };
  } catch (error) {
    if (error instanceof DamageDecisionBlocked) return { plan: null, blocker: error.reason };
    if (error instanceof DomainInvariantError || error instanceof TypeError) return { plan: null, blocker: invalidEvidence };
    throw error;
  }
}

function requireSettledReconciliation(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId) {
  const recovery = snapshot.catalog.findArchiveRecovery(id);
  const reconciliation = recovery && snapshot.dvdRecoveryReconciliations.findLatestForRecovery(recovery.id);
  if (reconciliation && reconciliation.status !== "completed") throw new DamageDecisionBlocked({
    code: reconciliation.failureCode ?? "CONSISTENCY_FAULT",
    message: "Archive Recovery checkpoint reconciliation must complete before recording a damage decision.",
  });
}

function reference(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_:-]{1,256}$/.test(value)) invalid("Provide a valid decision or evidence ID.");
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) invalid("Provide a reviewed evidence digest.");
  return value;
}

function uniqueList<T>(value: unknown, parse: (value: unknown) => T, key: (item: T) => string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DVD_TITLES) invalid("Provide a bounded list of reviewed items.");
  const items = value.map(parse).sort((left, right) => key(left).localeCompare(key(right)));
  if (new Set(items.map(key)).size !== items.length) invalid("Each item can be reviewed only once.");
  return items;
}

function damageInput(action: ArchiveDamageAction, raw: unknown, commit: boolean): Record<string, unknown> & { operator: string } {
  const common = ["action", "expected", "operator", ...(commit ? ["mutationKey", "previewToken", "acknowledge"] : [])];
  const fields = action === "accept_title_damage" ? ["excludedTitleIdentityIds", "mainFeatureResolutions",
    ...(commit ? ["evidence", "damageAcknowledgement"] : [])] : ["acceptedDecisionId"];
  const body = record(raw, [...common, ...fields]);
  if (typeof body.operator !== "string" || !body.operator.trim() || body.operator.trim().length > 128) {
    invalid("Enter an operator name of up to 128 characters.");
  }
  return { ...body, operator: body.operator.trim() };
}

function acceptanceScope(body: Record<string, unknown>) {
  const excludedTitleIdentityIds = uniqueList(body.excludedTitleIdentityIds,
    (value) => reference(value) as DvdTitleIdentityId, (id) => id);
  const mainFeatureResolutions: ArchiveDamageReviewScope["mainFeatureResolutions"] = uniqueList(body.mainFeatureResolutions, (value) => {
    const resolution = record(value, ["bindingId", "titleIdentityId"]);
    return { bindingId: reference(resolution.bindingId), titleIdentityId: reference(resolution.titleIdentityId) as DvdTitleIdentityId };
  }, ({ bindingId }) => bindingId);
  return { excludedTitleIdentityIds, mainFeatureResolutions };
}

function stale(id: OriginalDiscArchiveId, current: ArchivePlaybackExpected, expected: ArchivePlaybackExpected) {
  const { completedRevisionId, ...source } = current;
  const { completedRevisionId: reviewedRevision, ...reviewedSource } = expected;
  const staleCatalog = completedRevisionId !== reviewedRevision && canonicalPublicationJson(source) === canonicalPublicationJson(reviewedSource);
  return new ArchiveReviewError(staleCatalog ? "STALE_CATALOG_REVISION" : "STALE_ARCHIVE_REVIEW", staleCatalog
    ? "The completed Disc Catalog changed. Preview the decision again."
    : "The saved source, reviewed evidence or affected work changed. Preview the decision again.", {
    current, affectedIds: { originalDiscArchiveId: id },
  });
}

function readReviewedPlayback(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId, expected: ArchivePlaybackExpected) {
  if (!snapshot.catalog.listOriginalDiscArchives({ ids: [id] }).length) throw new RecordNotFoundError("Original Disc Archive", id);
  const playback = snapshot.archivePlayback.read(id);
  if (canonicalPublicationJson(playback.expected) !== canonicalPublicationJson(expected)) throw stale(id, playback.expected, expected);
  return playback;
}

export function describeArchiveDamageActions(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId, playback: ArchivePlaybackSnapshot) {
  const damage = playback.reviewEvidence.titleDamage;
  const { plan: workflow, blocker } = readDamageDecisionPlan(() => {
    requireSettledReconciliation(snapshot, id);
    return damage ? describeCatalogReviewWorkflow(snapshot, id) : null;
  });
  const acceptance = blocker ? [blocker]
    : workflow ? [...archiveDamageWorkflowReasons(workflow), ...archiveDamageBindingReasons(playback)]
    : [{ code: "UNSUPPORTED_EVIDENCE_FORMAT", message: "Title Damage Acceptance requires dvd-recovery-evidence-v1." }];
  const withdrawal = blocker ? [blocker]
    : damageWithdrawalReasons(workflow !== null, damage?.state ?? "unavailable", damage?.currentDecisionId ?? null);
  return [
    { action: "accept_title_damage" as const, available: acceptance.length === 0, reasons: acceptance },
    { action: "withdraw_title_damage" as const, available: withdrawal.length === 0, reasons: withdrawal },
  ];
}

export function previewArchiveDamageDecision(
  access: DataAccess, id: OriginalDiscArchiveId, action: ArchiveDamageAction, expected: ArchivePlaybackExpected, raw: unknown,
) {
  const body = damageInput(action, raw, false);
  const { operator } = body;
  const readPlayback = (snapshot: ConsistentReadAccess) => {
    const playback = readReviewedPlayback(snapshot, id, expected);
    requireSettledReconciliation(snapshot, id);
    return playback;
  };
  const base = { schemaVersion: 1 as const, originalDiscArchiveId: id, expected, operator, affectedIds: { originalDiscArchiveId: id } };
  if (action === "withdraw_title_damage") {
    const acceptedDecisionId = reference(body.acceptedDecisionId);
    const { plan, blocker } = readDamageDecisionPlan(() => previewDvdTitleDamageAcceptanceWithdrawal(access, id, { acceptedDecisionId }, {
      expected, operator, readDamage: (snapshot) => readPlayback(snapshot).reviewEvidence.titleDamage,
    }));
    return { ...base, action, acceptedDecisionId, previewToken: plan?.previewToken ?? null, requiresAcknowledgement: plan?.available ?? false,
      blockingReasons: blocker ? [blocker] : plan?.action.reasons ?? [], acceptedDecision: plan?.acceptedDecision ?? null,
      affectedWork: plan?.affectedWork ?? [], effects: plan?.effects ?? { queuedClaimsBlocked: false, runningWorkContinues: true, existingOutputsChanged: false } };
  }
  const { excludedTitleIdentityIds, mainFeatureResolutions } = acceptanceScope(body);
  const { plan, blocker } = readDamageDecisionPlan(() => previewDvdTitleDamageAcceptance(access, id,
    { excludedTitleIdentityIds }, { operator, mainFeatureResolutions, readPlayback }));
  return { ...base, action, excludedTitleIdentityIds, mainFeatureResolutions,
    previewToken: plan?.previewToken ?? null, requiresAcknowledgement: plan?.available ?? false,
    damageAcknowledgementRequired: plan?.acknowledgementRequired ?? false, blockingReasons: blocker ? [blocker] : plan?.action.reasons ?? [],
    evidence: { assessmentIdentity: plan?.assessmentIdentity ?? null, reviewSetIdentity: plan?.reviewSetIdentity ?? null,
      catalogMappingProjectionId: plan?.catalogMappingProjectionId ?? null, reviewedContentIdentity: plan?.reviewedContentIdentity ?? null },
    content: plan?.allContent ?? [], bindings: plan && "archiveReview" in plan ? plan.archiveReview?.bindings ?? [] : [],
    affectedWork: plan?.affectedWork ?? [],
    mainFeatureChoices: plan && "archiveReviewMainFeatureChoices" in plan ? plan.archiveReviewMainFeatureChoices ?? [] : [],
    assessment: plan?.assessmentSnapshot ?? null,
  };
}

export async function commitArchiveDamageDecision(
  access: DataAccess, id: OriginalDiscArchiveId, action: ArchiveDamageAction, expected: ArchivePlaybackExpected, raw: unknown,
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  const body = damageInput(action, raw, true);
  const { operator } = body;
  const mutationKey = parseMutationKey(body.mutationKey);
  if (body.acknowledge !== true) invalid("Confirm the reviewed decision.");
  const { previewToken } = body;
  const common = { mutationKey, operator, originalDiscArchiveId: id, archiveReviewExpected: expected };
  const finish = (decision: DvdTitleDamageDecision) => ({ schemaVersion: 1 as const, originalDiscArchiveId: id, action,
    decision: serializeDvdTitleDamageDecision(decision), affectedWork: decision.snapshot.affectedWork,
    effects: action === "withdraw_title_damage"
      ? { queuedClaimsBlocked: true, runningWorkContinues: true, existingOutputsChanged: false }
      : { encodingQueued: false, watchabilityProved: false, outputValidationWaived: false },
  });

  async function recordOwned(replay: () => DvdTitleDamageDecision | undefined, write: () => DvdTitleDamageDecision) {
    const replayed = replay();
    if (replayed) return finish(replayed);
    access.readConsistentSnapshot((snapshot) => readReviewedPlayback(snapshot, id, expected));
    try {
      const decision = await access.withDvdCheckpoint<DvdTitleDamageDecision | null>(id, ownership, async () => null, (checkpoint) => {
        if (checkpoint.id !== expected.checkpoint?.manifestId || checkpoint.revision !== expected.checkpoint.revision ||
          checkpoint.manifestDigest !== expected.checkpoint.manifestDigest) throw stale(id, access.archivePlayback.read(id).expected, expected);
        return write();
      }, { passive: true });
      if (decision) return finish(decision);
      throw new ArchiveReviewError("ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", "The saved checkpoint could not be verified under image ownership.");
    } catch (error) {
      const committed = replay();
      if (committed) return finish(committed);
      if (error instanceof StaleDvdTitleDamageDecisionError || error instanceof StaleDvdTitleDamageAcceptanceWithdrawalError ||
        (error instanceof DvdCheckpointReadFault && error.code === "DVD_EVIDENCE_CHANGED_DURING_READ")) {
        throw stale(id, access.archivePlayback.read(id).expected, expected);
      }
      if (error instanceof DvdCheckpointReadFault || error instanceof ArchiveImageOwnershipError) {
        throw new ArchiveReviewError("ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", "Could not verify the saved checkpoint under image ownership.", {
          reasons: [{ code: error.code, message: "Resolve the source ownership or checkpoint condition and preview again." }],
        });
      }
      if (error instanceof DomainInvariantError) invalid(error.message);
      throw error;
    }
  }

  if (action === "withdraw_title_damage") {
    if (!isDvdTitleDamageAcceptanceWithdrawalPreviewToken(previewToken)) invalid("Provide the reviewed withdrawal token.");
    const input = { ...common, previewToken, acceptedDecisionId: reference(body.acceptedDecisionId) as DvdTitleDamageDecisionId };
    return recordOwned(() => access.catalog.replayDvdTitleDamageWithdrawal(input), () => access.catalog.withdrawDvdTitleDamageAcceptance(input));
  }

  if (!isDvdTitleDamageAcceptancePreviewToken(previewToken) || !expected.checkpoint) invalid("Provide the reviewed acceptance token and checkpoint.");
  if (body.damageAcknowledgement !== undefined && typeof body.damageAcknowledgement !== "boolean") invalid("Damage acknowledgement must be boolean.");
  const evidence = record(body.evidence, ["assessmentIdentity", "reviewSetIdentity", "catalogMappingProjectionId", "reviewedContentIdentity"]);
  const { excludedTitleIdentityIds, mainFeatureResolutions } = acceptanceScope(body);
  const input = { ...common, previewToken, checkpoint: { revision: expected.checkpoint.revision, digest: expected.checkpoint.manifestDigest },
    excludedTitleIdentityIds, mainFeatureResolutions: [], archiveReviewMainFeatureResolutions: mainFeatureResolutions,
    assessmentIdentity: reference(evidence.assessmentIdentity), reviewSetIdentity: digest(evidence.reviewSetIdentity),
    catalogMappingProjectionId: digest(evidence.catalogMappingProjectionId), reviewedContentIdentity: digest(evidence.reviewedContentIdentity),
    damageAcknowledgement: body.damageAcknowledgement === true,
  };
  return recordOwned(() => access.catalog.replayDvdTitleDamageDecision(input), () => access.catalog.recordDvdTitleDamageDecision(input));
}
