import {
  RecordNotFoundError,
  dvdTitleDamageDecisionSelectionIds,
  type ArchivePlaybackExpected,
  type ArchivePlaybackReviewEvidence,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscSelectionId,
  type DvdTitleDamageDecisionId,
  type EncodeJobId,
  type EncodeJobStatus,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";

import { serializeDvdTitleDamageDecision } from
  "./dvd-title-damage-acceptance.js";
import {
  createDvdTitleDamageAcceptanceWithdrawalPreviewToken,
  isDvdTitleDamageAcceptanceWithdrawalPreviewToken,
} from "./dvd-title-damage-acceptance-withdrawal-preview-token.js";
import { parseRequiredText } from "./input-validation.js";
import { parseMutationKey } from "./mutation-key.js";

export class InvalidDvdTitleDamageAcceptanceWithdrawalInputError
  extends Error {}

const invalidInput = (message: string) =>
  new InvalidDvdTitleDamageAcceptanceWithdrawalInputError(message);

function inputRecord(value: unknown, allowed: readonly string[]) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidDvdTitleDamageAcceptanceWithdrawalInputError(
      "Title Damage Acceptance withdrawal input must be an object.",
    );
  }
  const record = value as Record<string, unknown>;
  const allowedFields = new Set(allowed);
  if (Object.keys(record).some((key) => !allowedFields.has(key))) {
    throw new InvalidDvdTitleDamageAcceptanceWithdrawalInputError(
      "Title Damage Acceptance withdrawal input contains an unknown field.",
    );
  }
  return record;
}

function previewInput(value: unknown) {
  const record = inputRecord(value, ["acceptedDecisionId"]);
  return {
    acceptedDecisionId: parseRequiredText(
      record.acceptedDecisionId,
      "acceptedDecisionId",
      invalidInput,
    ) as DvdTitleDamageDecisionId,
  };
}

function withdrawalInput(value: unknown) {
  const record = inputRecord(value, [
    "mutationKey",
    "operator",
    "previewToken",
    "acceptedDecisionId",
  ]);
  if (!isDvdTitleDamageAcceptanceWithdrawalPreviewToken(record.previewToken)) {
    throw new InvalidDvdTitleDamageAcceptanceWithdrawalInputError(
      "A valid Title Damage Acceptance withdrawal preview token is required.",
    );
  }
  return {
    mutationKey: parseMutationKey(record.mutationKey),
    operator: parseRequiredText(record.operator, "operator", invalidInput),
    previewToken: record.previewToken,
    acceptedDecisionId: parseRequiredText(
      record.acceptedDecisionId,
      "acceptedDecisionId",
      invalidInput,
    ) as DvdTitleDamageDecisionId,
  };
}

function affectedWorkView(job: {
  id: EncodeJobId;
  discSelectionId: DiscSelectionId;
  status: EncodeJobStatus;
}) {
  return {
    id: job.id,
    discSelectionId: job.discSelectionId,
    status: job.status,
  };
}

export function damageWithdrawalReasons(
  supported: boolean,
  state: NonNullable<ArchivePlaybackReviewEvidence["titleDamage"]>["state"],
  currentDecisionId: string | null,
  requestedId = currentDecisionId,
) {
  if (!supported) return [{ code: "UNSUPPORTED_EVIDENCE_FORMAT", message: "Title Damage Acceptance withdrawal requires dvd-recovery-evidence-v1." }];
  if (state === "withdrawn") return [{ code: "ACCEPTANCE_WITHDRAWN", message: "The current Title Damage Acceptance is already withdrawn." }];
  if (state === "expired" || state === "binding_review_required") return [{ code: "ACCEPTANCE_EXPIRED", message: "The latest Title Damage Acceptance is no longer current." }];
  if (state === "not_required") return [{ code: "ACCEPTANCE_NOT_REQUIRED", message: "The current exact set did not require damage acceptance." }];
  if (state !== "accepted" || !currentDecisionId) return [{ code: "ACCEPTANCE_NOT_RECORDED", message: "No current Title Damage Acceptance can be withdrawn." }];
  if (currentDecisionId !== requestedId) return [{ code: "ACCEPTANCE_CHANGED",
    message: "The requested Title Damage Acceptance decision is not current.", details: { currentAcceptedDecisionId: currentDecisionId } }];
  return [];
}

export function previewDvdTitleDamageAcceptanceWithdrawal(
  access: DataAccess,
  originalDiscArchiveId: OriginalDiscArchiveId,
  value: unknown,
  archiveReview?: { expected: ArchivePlaybackExpected; operator: string;
    readDamage: (snapshot: ConsistentReadAccess) => ArchivePlaybackReviewEvidence["titleDamage"] },
) {
  const input = previewInput(value);
  const plan = access.readConsistentSnapshot((snapshot) => {
    const archive = snapshot.catalog.listOriginalDiscArchives({
      ids: [originalDiscArchiveId],
    })[0];
    if (archive === undefined) {
      throw new RecordNotFoundError(
        "Original Disc Archive",
        originalDiscArchiveId,
      );
    }
    const damage = archiveReview?.readDamage(snapshot);
    const evidence = snapshot.catalog.findDvdArchiveEvidenceHeader(
      originalDiscArchiveId,
    );
    const inspection = archiveReview ? null : snapshot.catalog.inspectDvdTitleDamageDecision(
      originalDiscArchiveId,
    );
    const current = damage?.currentDecisionId ?? null;
    const inspectedDecision = archiveReview ? current && snapshot.catalog.findArchiveReviewDecision(originalDiscArchiveId, current)
      : inspection?.current;
    const accepted = inspectedDecision && "decision" in inspectedDecision && inspectedDecision.decision === "accepted"
      ? inspectedDecision : null;
    const jobs = accepted === null
      ? []
      : snapshot.encodeJobs.listDvdTitleDamageAcceptanceWithdrawalWork({
        discSelectionIds: dvdTitleDamageDecisionSelectionIds(accepted),
      });
    return { evidence, state: damage?.state ?? inspection?.state ?? "unavailable" as const, accepted, jobs };
  });
  const acceptedDecision = plan.accepted === null
    ? null
    : serializeDvdTitleDamageDecision(plan.accepted);
  const affectedWork = plan.jobs.map(affectedWorkView)
    .sort((left, right) => left.id.localeCompare(right.id));
  const reasons = damageWithdrawalReasons(plan.evidence !== null, plan.state, plan.accepted?.id ?? null, input.acceptedDecisionId);
  const available = reasons.length === 0 && plan.accepted !== null;
  const previewToken = available
    ? createDvdTitleDamageAcceptanceWithdrawalPreviewToken()
    : null;
  if (previewToken !== null && plan.accepted !== null) {
    access.catalog.recordDvdTitleDamageAcceptanceWithdrawalPreviewDecision({
      previewToken,
      originalDiscArchiveId,
      acceptedDecisionId: plan.accepted.id,
      affectedWork,
      archiveReviewExpected: archiveReview?.expected,
      operator: archiveReview?.operator,
    });
  }
  return {
    schemaVersion: 1 as const,
    evidenceFormat: plan.evidence === null
      ? null
      : "dvd-recovery-evidence-v1" as const,
    available,
    previewToken,
    action: {
      available,
      reasons,
      expectedInputs: available
        ? ["mutationKey", "operator", "previewToken", "acceptedDecisionId"]
        : ["acceptedDecisionId"],
    },
    acceptedDecision,
    affectedWork,
    effects: {
      queuedClaimsBlocked: available,
      runningWorkContinues: true,
      existingOutputsChanged: false,
    },
  };
}

export function withdrawDvdTitleDamageAcceptance(
  access: DataAccess,
  originalDiscArchiveId: OriginalDiscArchiveId,
  value: unknown,
) {
  const input = withdrawalInput(value);
  const decision = access.catalog.withdrawDvdTitleDamageAcceptance({
    ...input,
    originalDiscArchiveId,
  });
  return {
    schemaVersion: 1 as const,
    decision: serializeDvdTitleDamageDecision(decision),
    affectedWork: decision.snapshot.affectedWork,
    queuedClaimsBlocked: true as const,
    runningWorkContinues: true as const,
    existingOutputsChanged: false as const,
  };
}

export type DvdTitleDamageAcceptanceWithdrawalPreview = ReturnType<
  typeof previewDvdTitleDamageAcceptanceWithdrawal
>;
