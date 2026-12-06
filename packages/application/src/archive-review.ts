import {
  archiveReviewSourceRevision,
  DomainInvariantError,
  dvdRecoveryEvidenceFormatForArchive,
  normalizeMediaItemSearchTitle,
  MutationKeyConflictError,
  RecordNotFoundError,
  StaleCatalogRevisionError,
  withAuthoritativeDvdArchiveIntegrity,
  type ArchiveReviewHistoryCollection,
  type ConsistentReadAccess,
  type CompletedCatalogReviewOutcome,
  type DataAccess,
  type OriginalDiscArchive,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import type { ArchiveImageOwnership } from "@rip-dvd/worker-runtime";

import { inspectArchiveEvidence, InvalidArchiveEvidenceInputError } from "./archive-evidence.js";
import { findInitialArchiveJob, readRecoveryHistory, readRecordedArchiveCheckpoint } from "./archive-investigation.js";
import { parseCatalogReviewCursor, readCatalogReviewPage } from "./catalog-review-page.js";
import { describeCatalogReviewWorkflow } from "./catalog-review-workflow.js";
import { inspectCatalogTitleDamage, InvalidCatalogTitleDamageInputError, StaleCatalogTitleDamageCursorError } from "./catalog-title-damage.js";
import { detailPageLimit, DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor } from "./disc-intake-pagination.js";
import { InvalidMutationKeyError, parseMutationKey } from "./mutation-key.js";

export const ARCHIVE_REVIEW_UNAVAILABLE = "Archive Review is temporarily unavailable.";

export class ArchiveReviewError extends Error {
  constructor(
    readonly code: "INVALID_ARGUMENTS" | "STALE_CURSOR" | "STALE_ARCHIVE_REVIEW" | "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function invalid(message = "Invalid Archive Review arguments."): never {
  throw new ArchiveReviewError("INVALID_ARGUMENTS", message);
}

function validateArchiveId(value: string): OriginalDiscArchiveId {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) invalid("A valid archive ID is required.");
  return value as OriginalDiscArchiveId;
}

function queryFields(params: URLSearchParams, fields: readonly string[]) {
  if ([...params.keys()].some((key) => !fields.includes(key) || params.getAll(key).length !== 1 || !params.get(key))) {
    invalid();
  }
}

function limitFor(params: URLSearchParams) {
  const raw = params.get("limit");
  if (raw !== null && !/^\d{1,3}$/.test(raw)) invalid("Limit must be an integer from 1 to 100.");
  return detailPageLimit(raw ?? undefined);
}

function requireArchive(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId) {
  const [archive] = snapshot.catalog.listOriginalDiscArchives({ ids: [id] });
  if (!archive) throw new RecordNotFoundError("Original Disc Archive", id);
  return archive;
}

const unsupported = {
  code: "UNSUPPORTED_ARCHIVE_EVIDENCE_FORMAT",
  message: "These decisions require a committed DVD Recovery checkpoint. Use the existing Catalog Review controls for legacy archives.",
};
const checkpointUnavailable = {
  code: "DVD_CHECKPOINT_UNAVAILABLE",
  message: "The committed checkpoint cannot be read. Inspect the saved archive and Recovery before recording a decision.",
};

function readSource(snapshot: ConsistentReadAccess, archive: OriginalDiscArchive) {
  const { checkpoint: header, availability: checkpointAvailability } = readRecordedArchiveCheckpoint(snapshot, archive.id);
  const archiveJobs = snapshot.archiveJobs.listForArchive(archive.id);
  const evidenceFormat = dvdRecoveryEvidenceFormatForArchive(header, archiveJobs);
  const checkpoint = header && {
    manifestId: header.currentManifestId,
    revision: header.currentManifestRevision,
    manifestDigest: header.currentManifestDigest,
  };
  const expected = {
    archiveReviewRevision: archive.updatedAt.toISOString(),
    sourceRevision: archiveReviewSourceRevision(archive, header),
    checkpoint,
  };
  const recovery = snapshot.catalog.findArchiveRecovery(archive.id);
  const damageDecision = checkpoint && snapshot.catalog.inspectDvdTitleDamageDecision(archive.id);
  const workflow = checkpoint && describeCatalogReviewWorkflow(snapshot, archive.id);
  const actions = (["archive_only", "reopen"] as const).map((action) => {
    const availability = workflow?.actions.find((item) => item.action === action);
    return {
      action,
      available: availability?.available ?? false,
      reasons: availability?.reasons ?? [
        evidenceFormat !== null || checkpointAvailability === "unavailable" ? checkpointUnavailable : unsupported,
      ],
    };
  });
  return { header, checkpointAvailability, evidenceFormat, expected, recovery, damageDecision, actions };
}

function readCataloging(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId) {
  const discRecordIds = snapshot.catalog.findArchiveDiscRecordIds(id);
  const [discRecordId] = discRecordIds.length === 1 ? discRecordIds : [];
  const catalog = discRecordId ? snapshot.discCatalog.read(discRecordId) : null;
  const completedRevisionId = catalog?.completed?.id ?? null;
  const draftRevisionId = catalog?.draft?.id ?? null;
  const cataloging = {
    state: completedRevisionId ? "completed" : draftRevisionId ? "draft" : "missing",
    completedRevisionId,
    draftRevisionId,
    reasons: completedRevisionId ? [] : [{
      code: "CATALOGING_INCOMPLETE",
      message: discRecordId
        ? "Complete the Disc Catalog to review playback bindings."
        : "Resolve the Disc Record association to find its Disc Catalog.",
    }],
  };
  const association = discRecordId
    ? { state: "linked" as const, discRecordId, catalogHref: `/catalog/discs/${encodeURIComponent(discRecordId)}`, reasons: [] }
    : { state: "unresolved" as const, discRecordId: null, catalogHref: null, reasons: [{
        code: discRecordIds.length > 1 ? "DISC_RECORD_ASSOCIATION_CONFLICT" : "DISC_RECORD_ASSOCIATION_UNRESOLVED",
        message: discRecordIds.length > 1
          ? "The saved source references multiple Disc Records. Resolve the conflicting association before using Cataloging."
          : "The saved source has no proved Disc Record association.",
      }] };
  const binding = { state: "unresolved" as const, reasons: [{
    code: "PLAYBACK_BINDING_UNRESOLVED",
    message: completedRevisionId
      ? "No compatible playback binding has been proved for this source."
      : "Playback binding requires a completed Disc Catalog.",
  }] };
  return { association, cataloging, binding };
}

export function readArchiveReview(access: DataAccess, archiveId: string, params = new URLSearchParams()) {
  queryFields(params, []);
  const id = validateArchiveId(archiveId);
  return access.readConsistentSnapshot((snapshot) => {
    const archive = requireArchive(snapshot, id);
    const source = readSource(snapshot, archive);
    const { header, expected, recovery, checkpointAvailability } = source;
    const checkpoint = expected.checkpoint;
    const job = checkpointAvailability === "unavailable" ? null : findInitialArchiveJob(snapshot, id, header);
    const label = snapshot.catalog.listDetectedDiscVolumeLabels([archive.detectedDiscId]).get(archive.detectedDiscId) ?? null;
    const catalog = readCataloging(snapshot, id);
    const evidenceUnavailable = checkpointAvailability === "unavailable";
    const physical = withAuthoritativeDvdArchiveIntegrity(archive, header);
    const damage = evidenceUnavailable ? null : snapshot.dvdTitleDamageAssessments.inspect(id);
    return {
      schemaVersion: 1,
      archive: { id, label, discKind: archive.discKind, format: archive.archiveFormat,
        savedAt: archive.archivedAt.toISOString(), integrity: evidenceUnavailable ? "unknown" : physical.integrity,
        sizeBytes: archive.sizeBytes },
      source: {
        detectedDiscId: archive.detectedDiscId,
        archiveJobId: job?.id ?? null,
        archiveRequestId: job?.archiveRequestId ?? null,
        discInspectionId: job?.discInspectionId ?? null,
        rearchiveSourceArchiveId: archive.rearchiveSourceArchiveId,
        continuityRisk: recovery && checkpoint ? snapshot.catalog.hasDvdSourceContinuityRisk(recovery, checkpoint.revision) : null,
      },
      ...catalog,
      evidence: {
        format: source.evidenceFormat,
        checkpoint,
        checkpointAvailability,
        structuralAssessment: evidenceUnavailable
          ? { state: "unavailable" as const, assessment: null, unavailableReasons: [checkpointUnavailable] }
          : snapshot.dvdStructuralAssessments.inspect(id),
        titleDamage: {
          state: damage?.state ?? "unavailable",
          assessmentId: damage?.assessment?.id ?? null,
          unavailableReasons: damage?.unavailableReasons ?? [checkpointUnavailable],
        },
      },
      recovery: recovery && { id: recovery.id, attemptId: recovery.attemptId, status: recovery.status,
        pauseReason: recovery.pauseReason, faultCode: recovery.faultCode },
      review: { outcome: archive.catalogReviewOutcome, reviewedAt: archive.catalogReviewedAt?.toISOString() ?? null,
        damageDecision: source.damageDecision },
      actions: source.actions,
      expected,
      encodingReadiness: { state: "blocked" as const, reasons: [
        ...catalog.cataloging.reasons, ...catalog.binding.reasons,
        ...(archive.catalogReviewOutcome === "archive_only" ? [{
          code: "CATALOG_REVIEW_ARCHIVE_ONLY", message: "Reopen Archive Review before using this saved source for Encoding.",
        }] : []),
      ] },
    };
  });
}

export function listArchiveReviews(access: DataAccess, params: URLSearchParams) {
  queryFields(params, ["view", "query", "outcome", "limit", "cursor"]);
  const view = params.get("view") ?? "needs_review";
  const outcome = params.get("outcome");
  const query = params.get("query")?.trim();
  if ((view !== "needs_review" && view !== "reviewed") ||
    (outcome !== null && (view !== "reviewed" || (outcome !== "archive_only" && outcome !== "reviewed_with_selections"))) ||
    (query !== undefined && (query.length > 256 || !normalizeMediaItemSearchTitle(query)))) invalid();
  const filters = { view, outcome: (outcome ?? undefined) as CompletedCatalogReviewOutcome | undefined, query } as const;
  const limit = limitFor(params);
  const filterRevision = evidenceBinding(filters);
  const rawCursor = params.get("cursor");
  if (rawCursor && !rawCursor.startsWith(`${filterRevision}.`)) {
    throw new ArchiveReviewError("STALE_CURSOR", "Start from the first page for these Archive Review filters.");
  }
  const cursor = parseCatalogReviewCursor(rawCursor?.slice(filterRevision.length + 1) ?? null);
  if (cursor === null) invalid("Invalid Archive Review list cursor.");
  const bind = (value: string | null | undefined) => value ? `${filterRevision}.${value}` : null;
  return access.readConsistentSnapshot((snapshot) => {
    const page = readCatalogReviewPage(snapshot, { ...filters, limit, cursor });
    const count = snapshot.catalog.countCatalogReviewArchives(filters);
    const [head] = snapshot.catalog.listCatalogReviewArchives({ ...filters, limit: 1 });
    return {
      schemaVersion: 1, view, count,
      revision: evidenceBinding([filterRevision, count, head?.id, head?.updatedAt]),
      items: page.items.map((archive) => ({
        id: archive.id, label: archive.discLabel, integrity: archive.integrity,
        savedAt: archive.archivedAt.toISOString(), reviewOutcome: archive.catalogReviewOutcome,
      })),
      previousCursor: bind(page.page?.previousCursor), nextCursor: bind(page.page?.nextCursor),
    };
  });
}

function historyCollection(value: string): ArchiveReviewHistoryCollection {
  if (value !== "checkpoints" && value !== "structural-assessments" && value !== "title-damage-assessments" && value !== "decisions") invalid();
  return value;
}

function historyFilter(params: URLSearchParams) {
  const rawRevision = params.get("revision");
  const revision = rawRevision === null ? undefined : Number(rawRevision);
  const historyId = params.get("historyId") ?? undefined;
  if ((revision !== undefined && (!/^\d+$/.test(rawRevision!) || !Number.isSafeInteger(revision) || revision < 1)) ||
    (historyId !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(historyId))) invalid();
  return { revision, historyId };
}

export function readArchiveReviewHistory(access: DataAccess, archiveId: string, params: URLSearchParams) {
  queryFields(params, ["collection", "cursor", "limit", "revision", "historyId"]);
  const id = validateArchiveId(archiveId);
  const filter = historyFilter(params);
  const collection = params.get("collection") ?? "checkpoints";
  if (collection === "recovery-passes") {
    if (filter.revision !== undefined || filter.historyId !== undefined) invalid();
    return readRecoveryHistory(access, { kind: "original-disc-archives", id, collection,
      limit: String(limitFor(params)), cursor: params.get("cursor") ?? undefined });
  }
  const kind = historyCollection(collection);
  const query = { id, collection: `archive-review:${kind}:${filter.historyId ?? ""}`,
    title: filter.revision ?? null, limit: limitFor(params), cursor: params.get("cursor") ?? undefined };
  const cursor = readCursor(query, "INVALID_ARGUMENTS");
  return access.readConsistentSnapshot((snapshot) => {
    requireArchive(snapshot, id);
    const { checkpoint, availability } = readRecordedArchiveCheckpoint(snapshot, id);
    const count = snapshot.catalog.countArchiveReviewHistory(id, kind, filter);
    if (filter.historyId !== undefined && count === 0) throw new RecordNotFoundError("Archive Review history", filter.historyId);
    const [head] = snapshot.catalog.readArchiveReviewHistory(id, kind, { ...filter, offset: 0, limit: 1 });
    const structuralId = kind === "structural-assessments" && availability === "available"
      ? snapshot.dvdStructuralAssessments.inspect(id).currentAssessmentIdentity : null;
    const damageId = kind === "title-damage-assessments" && availability === "available"
      ? snapshot.dvdTitleDamageAssessments.inspect(id).currentAssessmentIdentity : null;
    const binding = evidenceBinding([id, kind, filter, count, head?.id, checkpoint?.currentManifestId, structuralId, damageId]);
    const page = pageBoundEvidence(query, cursor, {
      binding, count,
      page: (offset, end) => snapshot.catalog.readArchiveReviewHistory(id, kind, { ...filter, offset, limit: end - offset || 1 }).map((item) => ({
        ...item,
        recordedAt: item.recordedAt.toISOString(),
        current: item.id === (kind === "checkpoints" ? checkpoint?.currentManifestId : (structuralId ?? damageId)),
        ...(kind === "decisions" ? { decision: snapshot.catalog.findArchiveReviewDecision(id, item.id) } : {}),
      })),
    }, "ARCHIVE_REVIEW_HISTORY_UNAVAILABLE");
    const assessment = kind === "structural-assessments" && filter.historyId
      ? snapshot.catalog.findArchiveReviewStructuralAssessment(id, filter.historyId) : null;
    return { schemaVersion: 1, originalDiscArchiveId: id, collection: kind, count, assessment, ...page };
  });
}

export async function readArchiveReviewDamage(
  access: DataAccess,
  archiveId: string,
  params: URLSearchParams,
  ownership?: ArchiveImageOwnership,
) {
  queryFields(params, ["collection", "cursor", "limit", "historyId"]);
  const id = validateArchiveId(archiveId);
  const collection = params.get("collection") ?? "title-assessments";
  if (collection !== "title-assessments" && collection !== "source-ranges") invalid();
  const limit = limitFor(params);
  const { historyId } = historyFilter(params);
  const cursor = params.get("cursor") ?? undefined;
  if (historyId === undefined) {
    if (collection === "source-ranges") {
      const evidence = await inspectArchiveEvidence(access, id, { limit, cursor }, ownership);
      if (evidence.unavailableReason === "DVD_EVIDENCE_CURSOR_STALE") {
        throw new ArchiveReviewError("STALE_CURSOR", "The saved checkpoint changed. Start from the first page.", {
          current: evidence.revision,
        });
      }
      const { ranges, ...source } = evidence;
      return { ...source, collection: "source-ranges" as const, scope: "current" as const, items: ranges ?? [],
        availability: source.available ? "available" as const : "unavailable" as const, reason: source.unavailableReason };
    }
    const evidence = inspectCatalogTitleDamage(access, id, { limit, cursor });
    return { ...evidence, collection: "title-assessments" as const, scope: evidence.state === "outdated" ? "historical" as const : "current" as const };
  }

  const query = { id, collection: `archive-review:${collection}:${historyId}`, title: null, limit, cursor };
  const decodedCursor = readCursor(query, "INVALID_ARGUMENTS");
  return access.readConsistentSnapshot((snapshot) => {
    requireArchive(snapshot, id);
    const { checkpoint, availability } = readRecordedArchiveCheckpoint(snapshot, id);
    if (collection === "source-ranges") {
      const evidence = snapshot.catalog.readArchiveReviewRecordedRanges(id, historyId);
      if (!evidence) throw new RecordNotFoundError("Archive Review checkpoint", historyId);
      const { ranges, ...revision } = evidence;
      const page = pageBoundEvidence(query, decodedCursor, {
        binding: evidenceBinding(revision), count: ranges.length, page: (offset, end) => ranges.slice(offset, end),
      }, "DVD_EVIDENCE_NOT_RECORDED");
      return { schemaVersion: 1, originalDiscArchiveId: id, collection: "source-ranges" as const, scope: "recorded" as const, revision,
        current: checkpoint?.currentManifestId === historyId, ...page };
    }
    const assessment = snapshot.catalog.findArchiveReviewTitleDamageAssessment(id, historyId);
    if (!assessment) throw new RecordNotFoundError("Title Damage Assessment", historyId);
    const current = availability === "available" && snapshot.dvdTitleDamageAssessments.inspect(id).currentAssessmentIdentity === historyId;
    const { items, ...evidence } = assessment;
    const page = pageBoundEvidence(query, decodedCursor, {
      binding: evidenceBinding([assessment.checkpoint, assessment.titleIdentityReviewSetIdentity, historyId]),
      count: items.length, page: (offset, end) => items.slice(offset, end),
    }, "TITLE_DAMAGE_ASSESSMENT_NOT_RECORDED");
    return { schemaVersion: 1, originalDiscArchiveId: id, collection: "title-assessments" as const, scope: "recorded" as const, current, assessment: evidence, ...page };
  });
}

function record(value: unknown, fields: readonly string[]) {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))) invalid();
  return value as Record<string, unknown>;
}

function parseChoice(raw: unknown, commit: boolean) {
  const input = record(raw, commit ? ["action", "expected", "mutationKey", "previewToken", "acknowledge"] : ["action", "expected"]);
  if (input.action !== "archive_only" && input.action !== "reopen") invalid("Choose archive_only or reopen.");
  const expected = record(input.expected, ["archiveReviewRevision", "sourceRevision", "checkpoint"]);
  const { archiveReviewRevision, sourceRevision } = expected;
  if (typeof archiveReviewRevision !== "string" ||
    !Number.isFinite(Date.parse(archiveReviewRevision)) ||
    new Date(archiveReviewRevision).toISOString() !== archiveReviewRevision ||
    typeof sourceRevision !== "string" || !/^[a-f0-9]{64}$/.test(sourceRevision)) invalid("Invalid reviewed source revision.");
  const checkpoint = expected.checkpoint === null ? null : record(expected.checkpoint, ["manifestId", "revision", "manifestDigest"]);
  if (checkpoint !== null && (typeof checkpoint.manifestId !== "string" || !/^[A-Za-z0-9_:-]{1,256}$/.test(checkpoint.manifestId) ||
    typeof checkpoint.revision !== "number" || !Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 1 ||
    typeof checkpoint.manifestDigest !== "string" || !/^[a-f0-9]{64}$/.test(checkpoint.manifestDigest))) invalid("Invalid reviewed checkpoint.");
  return {
    action: input.action,
    expected: {
      archiveReviewRevision, sourceRevision,
      checkpoint: checkpoint && { manifestId: String(checkpoint.manifestId), revision: Number(checkpoint.revision), manifestDigest: String(checkpoint.manifestDigest) },
    },
  } as const;
}

function stale(current: unknown) {
  return new ArchiveReviewError("STALE_ARCHIVE_REVIEW", "Archive Review evidence changed. Review the current source before deciding.", {
    current, reasons: [{ code: "STALE_ARCHIVE_REVIEW", message: "Refresh Archive Review and preview the decision again." }],
  });
}

function previewToken(id: OriginalDiscArchiveId, choice: ReturnType<typeof parseChoice>) {
  return evidenceBinding(["archive-review-choice-v1", id, choice]);
}

export function previewArchiveReview(access: DataAccess, archiveId: string, input: unknown) {
  const id = validateArchiveId(archiveId);
  const choice = parseChoice(input, false);
  return access.readConsistentSnapshot((snapshot) => {
    const source = readSource(snapshot, requireArchive(snapshot, id));
    if (evidenceBinding(source.expected) !== evidenceBinding(choice.expected)) throw stale(source.expected);
    const decision = source.actions.find(({ action }) => action === choice.action)!;
    return {
      schemaVersion: 1, originalDiscArchiveId: id, ...choice,
      previewToken: decision.available ? previewToken(id, choice) : null,
      requiresAcknowledgement: decision.available,
      blockingReasons: decision.reasons,
      affectedIds: { originalDiscArchiveId: id },
      effects: { reviewOutcome: choice.action === "archive_only" ? "archive_only" : "needs_review" },
    };
  });
}

export function commitArchiveReview(access: DataAccess, archiveId: string, input: unknown) {
  const id = validateArchiveId(archiveId);
  const choice = parseChoice(input, true);
  const body = input as Record<string, unknown>;
  const mutationKey = parseMutationKey(body.mutationKey);
  if (body.acknowledge !== true || body.previewToken !== previewToken(id, choice)) invalid("Confirm the preview for this Archive Review decision.");
  const { checkpoint, sourceRevision, archiveReviewRevision } = choice.expected;
  try {
    const result = access.catalog.recordCatalogReviewEvidenceChoice({
      originalDiscArchiveId: id, choice: choice.action, mutationKey,
      catalogRevision: new Date(archiveReviewRevision),
      checkpointRevision: checkpoint?.revision ?? 0,
      checkpointDigest: checkpoint?.manifestDigest ?? "",
      archiveReviewSource: { sourceRevision, manifestId: checkpoint?.manifestId ?? null },
    });
    return {
      schemaVersion: 1, originalDiscArchiveId: id,
      decision: { id: result.choiceId, action: result.choice, checkpoint: { ...result.checkpoint, manifestId: checkpoint?.manifestId ?? null },
        recovery: result.recovery, recordedAt: result.recordedAt.toISOString() },
      review: { outcome: result.resultingArchive.catalogReviewOutcome, revision: result.resultingArchive.updatedAt.toISOString() },
      affectedIds: { originalDiscArchiveId: id },
    };
  } catch (error) {
    if (error instanceof MutationKeyConflictError) throw error;
    if (!(error instanceof StaleCatalogRevisionError) && !(error instanceof DomainInvariantError)) throw error;
    const source = access.readConsistentSnapshot((snapshot) => readSource(snapshot, requireArchive(snapshot, id)));
    if (error instanceof StaleCatalogRevisionError) throw stale(source.expected);
    const action = source.actions.find((item) => item.action === choice.action);
    throw new ArchiveReviewError("ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", "This decision is unavailable for the current Archive Review evidence.", {
      current: source.expected,
      reasons: action?.reasons.length ? action.reasons : [checkpointUnavailable],
    });
  }
}

export function describeArchiveReviewError(error: unknown) {
  if (error instanceof ArchiveReviewError) return { code: error.code, message: error.message, ...error.details };
  if (error instanceof DiscIntakeEvidenceError) return { code: error.code, message: error.message };
  if (error instanceof InvalidMutationKeyError) return { code: "INVALID_MUTATION_KEY", message: error.message };
  if (error instanceof MutationKeyConflictError) return { code: "MUTATION_KEY_CONFLICT", message: error.message };
  if (error instanceof RecordNotFoundError) return { code: "NOT_FOUND", message: "The archive or requested Archive Review evidence was not found." };
  if (error instanceof InvalidArchiveEvidenceInputError || error instanceof InvalidCatalogTitleDamageInputError) {
    return { code: "INVALID_ARGUMENTS", message: error.message };
  }
  if (error instanceof StaleCatalogTitleDamageCursorError) return { code: "STALE_CURSOR", message: error.message, current: error.current };
  return undefined;
}
