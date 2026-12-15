import { describeDvdRecoveryHandoff } from "./dvd-recovery-handoff.js";
import {
  archiveBoundaryEvidenceFromRecord,
  archiveReviewSourceRevision,
  ArchivePlaybackError,
  ArchiveReviewRearchiveError,
  type ArchiveReviewRearchiveRequest,
  ArchiveReviewCompletionError,
  CORRECTED_ENCODE_REPLACEMENT_LIMIT,
  type ArchiveReviewCompletionRequest,
  type EncodeJobId,
  type EncodingProfileId,
  describeArchivePlaybackReadiness,
  type ArchivePlaybackRequest,
  type DvdTitleIdentityId,
  DomainInvariantError,
  dvdRecoveryEvidenceFormatForArchive,
  normalizeMediaItemSearchTitle,
  MutationKeyConflictError,
  RecordNotFoundError,
  SavedDvdRescueConflictError,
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
import { commitArchiveDamageDecision, describeArchiveDamageActions, previewArchiveDamageDecision } from "./archive-review-damage-decision.js";
import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { findInitialArchiveJob, readRecoveryHistory, readRecordedArchiveCheckpoint } from "./archive-investigation.js";
import { mediaOutputPath, parseMediaOutputPath } from "./media-output-path.js";
import { parseCatalogReviewCursor, readCatalogReviewPage } from "./catalog-review-page.js";
import { describeArchiveReviewChoiceAvailability } from "./catalog-review-workflow.js";
import { readArchiveDiscRecordAssociation } from "./disc-record.js";
import { inspectCatalogTitleDamage, InvalidCatalogTitleDamageInputError, StaleCatalogTitleDamageCursorError } from "./catalog-title-damage.js";
import { detailPageLimit, DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor } from "./disc-intake-pagination.js";
import { InvalidMutationKeyError, parseMutationKey } from "./mutation-key.js";
import { InvalidDvdTitleDamageAcceptancePreviewInputError } from "./dvd-title-damage-acceptance-preview.js";
import { legacyHistoryCollection, readLegacyArchiveHistory } from "./legacy-archive-history.js";

import { commitSavedDvdRescue, isSavedDvdRescueDecision, previewSavedDvdRescue, readSavedDvdRescue } from "./saved-dvd-rescue.js";
import { commitSavedDvdRescueAcceptance, isSavedDvdRescueAcceptance, previewSavedDvdRescueAcceptance } from "./saved-dvd-rescue-acceptance.js";
import { commitSavedDvdRescueHandoff, isSavedDvdRescueHandoff } from "./saved-dvd-rescue-handoff.js";
import { commitSavedDvdRescueWithdrawal, isSavedDvdRescueWithdrawal, previewSavedDvdRescueWithdrawal } from "./saved-dvd-rescue-withdrawal.js";

export const ARCHIVE_REVIEW_UNAVAILABLE = "Archive Review is temporarily unavailable.";

function validateArchiveId(value: string | undefined): OriginalDiscArchiveId {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) invalid("A valid archive ID is required.");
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
  const job = checkpointAvailability === "unavailable" ? null : findInitialArchiveJob(snapshot, archive.id, header);
  const choices = header && describeArchiveReviewChoiceAvailability(archive.id, archive.catalogReviewOutcome, job, header, recovery);
  const actions = (["archive_only", "reopen"] as const).map((action) => {
    const blocking = choices ? action === "archive_only" ? choices.archiveOnlyReasons : choices.reopenReasons
      : evidenceFormat !== null || checkpointAvailability === "unavailable" ? [checkpointUnavailable] : [];
    if (!choices && blocking.length === 0) {
      const message = snapshot.catalog.legacyArchiveReviewChoiceBlocker(archive.id, action);
      return { action, available: message === null, reasons: message === null ? [] : [{
        code: "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", message,
      }] };
    }
    return {
      action, available: blocking.length === 0,
      reasons: blocking.map((reason) => ({ ...reason, message: reason.message.replaceAll("Catalog Review", "Archive Review") })),
    };
  });
  return { header, checkpointAvailability, evidenceFormat, expected, recovery, job, actions };
}

function readCataloging(snapshot: ConsistentReadAccess, id: OriginalDiscArchiveId) {
  const { discRecordId, conflicting } = readArchiveDiscRecordAssociation(snapshot, id);
  const catalog = discRecordId ? snapshot.discCatalog.read(discRecordId) : null;
  const completedRevisionId = catalog?.completed?.id ?? null;
  const draftRevisionId = catalog?.draft?.id ?? null;
  const cataloging = {
    state: catalog?.reviewRequired ? "needs_mapping_review"
      : draftRevisionId ? "draft" : completedRevisionId ? "completed" : "missing",
    completedRevisionId,
    draftRevisionId,
    reasons: catalog?.reviewRequired ? [{
      code: "MAPPING_REVIEW_REQUIRED",
      message: "Review the Disc Catalog against the current Disc Identification and title layout.",
    }] : completedRevisionId ? [] : [{
      code: "CATALOGING_INCOMPLETE",
      message: discRecordId
        ? "Complete the Disc Catalog to review playback bindings."
        : "Resolve the Disc Record association to find its Disc Catalog.",
    }],
  };
  const association = discRecordId
    ? { state: "linked" as const, discRecordId, catalogHref: `/catalog/discs/${encodeURIComponent(discRecordId)}`, reasons: [] }
    : { state: "unresolved" as const, discRecordId: null, catalogHref: null, reasons: [{
        code: conflicting ? "DISC_RECORD_ASSOCIATION_CONFLICT" : "DISC_RECORD_ASSOCIATION_UNRESOLVED",
        message: conflicting
          ? "The saved source references multiple Disc Records. Resolve the conflicting association before using Cataloging."
          : "The saved source has no proved Disc Record association.",
      }] };
  return { association, cataloging };
}

function readAssessment<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof DomainInvariantError) && !(error instanceof TypeError)) throw error;
    return null;
  }
}

function replacementCursor(raw: string | null, id: OriginalDiscArchiveId) {
  if (raw === null) return null;
  try {
    if (raw.length > 1024) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 3) throw new Error();
    const [archiveId, binding, jobId] = decoded;
    if (archiveId !== id || typeof binding !== "string" || !/^[a-f0-9]{64}$/.test(binding) ||
      typeof jobId !== "string" || !/^[A-Za-z0-9_:-]{1,256}$/.test(jobId)) throw new Error();
    return { binding, jobId: jobId as EncodeJobId };
  } catch {
    throw new DiscIntakeEvidenceError("STALE_CURSOR");
  }
}

export function readArchiveReview(access: DataAccess, archiveId: string, params = new URLSearchParams(), getOriginals?: () => string) {
  queryFields(params, ["replacementCursor", "limit"]);
  const id = validateArchiveId(archiveId);
  const cursor = replacementCursor(params.get("replacementCursor"), id);
  const limit = limitFor(params);
  return access.readConsistentSnapshot((snapshot) => {
    const archive = requireArchive(snapshot, id);
    const source = readSource(snapshot, archive);
    const { header, expected, recovery, checkpointAvailability } = source;
    const handoff = snapshot.dvdRecoveryHandoffs?.find(id) ?? null;
    const checkpoint = expected.checkpoint;
    const { job } = source;
    const label = snapshot.catalog.listDetectedDiscVolumeLabels([archive.detectedDiscId]).get(archive.detectedDiscId) ?? null;
    const catalog = readCataloging(snapshot, id);
    const completion = snapshot.archiveReviewCompletion.read(id, cursor?.jobId, limit);
    const { playback, nextPredecessorId } = completion;
    const replacementBinding = evidenceBinding([playback.expected, playback.decisionRevision, playback.items.map(({ id }) => id)]);
    if (cursor && cursor.binding !== replacementBinding) throw new DiscIntakeEvidenceError("STALE_CURSOR");
    const nextCursor = nextPredecessorId && Buffer.from(JSON.stringify([id, replacementBinding, nextPredecessorId])).toString("base64url");
    const compatible = playback.items.filter((item) => item.state === "compatible").length;
    const binding = {
      state: compatible === 0 ? "unresolved" as const : compatible === playback.items.length ? "compatible" as const : "partial" as const,
      items: playback.items,
      reasons: playback.items.length ? [] : [{
        code: "PLAYBACK_BINDING_UNRESOLVED",
        message: playback.expected.completedRevisionId ? "This completed Disc Catalog has no mapped selections."
          : "Playback binding requires a completed Disc Catalog.",
      }],
    };
    const evidenceUnavailable = checkpointAvailability === "unavailable";
    const physical = withAuthoritativeDvdArchiveIntegrity(archive, header);
    const boundary = readAssessment(() => ({ evidence: archiveBoundaryEvidenceFromRecord(archive) }));
    const activeRearchiveRequest = snapshot.archiveRequests.listForRearchiveSources([id])
      .find((request) => request.status !== "fulfilled" && request.status !== "cancelled");
    const unavailable = [{ code: "SAVED_EVIDENCE_INVALID", message: "This saved assessment failed consistency checks. Inspect the archive details and check for a newer assessment." }];
    const writtenStructure = evidenceUnavailable ? null : readAssessment(() => snapshot.dvdStructuralAssessments.inspect(id));
    const damage = evidenceUnavailable ? null : readAssessment(() => snapshot.dvdTitleDamageAssessments.inspect(id));
    return {
      schemaVersion: 1,
      archive: { id, label, discKind: archive.discKind, format: archive.archiveFormat,
        savedAt: archive.archivedAt.toISOString(), integrity: evidenceUnavailable ? "unknown" : physical.integrity,
        sizeBytes: archive.sizeBytes, boundaryEvidence: boundary?.evidence ?? null, boundaryEvidenceUnavailable: boundary === null,
        ...(handoff === null ? {} : { publication: describeDvdRecoveryHandoff(handoff, recovery) }),
        badSectorCount: evidenceUnavailable ? null : physical.badSectorCount,
        badAreaCount: evidenceUnavailable ? null : physical.badAreaCount,
        badSectorRanges: !evidenceUnavailable && physical.integrity === "watchable_salvage" &&
          (physical.badSectorRanges?.length ?? 0) <= 32 ? physical.badSectorRanges : null },
      source: {
        detectedDiscId: archive.detectedDiscId,
        archiveJobId: job?.id ?? null,
        archiveRequestId: job?.archiveRequestId ?? null,
        discInspectionId: job?.discInspectionId ?? null,
        rearchiveSourceArchiveId: archive.rearchiveSourceArchiveId,
        activeRearchiveRequestId: activeRearchiveRequest?.id ?? null,
        continuityRisk: recovery && checkpoint ? snapshot.catalog.hasDvdSourceContinuityRisk(recovery, checkpoint.revision) : null,
      },
      ...catalog,
      rescue: readSavedDvdRescue(snapshot, id, catalog.association.discRecordId, getOriginals),
      binding: { ...binding, reviewEvidence: playback.reviewEvidence },
      rearchive: archive.rearchiveSourceArchiveId === null ? null : snapshot.archiveReviewRearchive.read(id),
      evidence: {
        format: source.evidenceFormat,
        checkpoint,
        checkpointAvailability,
        structuralAssessment: writtenStructure ?? {
          state: "unavailable" as const, assessment: null,
          unavailableReasons: evidenceUnavailable ? [checkpointUnavailable] : unavailable,
        },
        titleDamage: {
          state: damage?.state ?? "unavailable",
          assessmentId: damage?.assessment?.id ?? null,
          unavailableReasons: damage?.unavailableReasons ?? (evidenceUnavailable ? [checkpointUnavailable] : unavailable),
        },
      },
      recovery: recovery && { id: recovery.id, attemptId: recovery.attemptId, status: recovery.status,
        pauseReason: recovery.pauseReason, faultCode: recovery.faultCode },
      review: { outcome: archive.catalogReviewOutcome, reviewedAt: archive.catalogReviewedAt?.toISOString() ?? null },
      actions: [...source.actions, ...describeArchiveDamageActions(snapshot, id, playback), ...completion.actions],
      legacySourceReview: { bindings: completion.bindings, replacementChoices: completion.replacementChoices,
        profiles: completion.profiles, selectionLimit: CORRECTED_ENCODE_REPLACEMENT_LIMIT, nextCursor },
      expected: { ...expected, completedRevisionId: playback.expected.completedRevisionId },
      encodingReadiness: describeArchivePlaybackReadiness(playback),
    };
  });
}

export function listArchiveReviews(access: ConsistentReadAccess, params: URLSearchParams) {
  queryFields(params, ["view", "query", "outcome", "limit", "cursor"]);
  const view = params.get("view") ?? "needs_review";
  const outcome = params.get("outcome");
  const query = params.get("query")?.trim();
  if ((view !== "needs_review" && view !== "reviewed") ||
    (outcome !== null && (view !== "reviewed" || (outcome !== "archive_only" && outcome !== "reviewed_with_selections"))) ||
    (query !== undefined && (query.length > 256 || !normalizeMediaItemSearchTitle(query)))) invalid();
  const filters = { view, outcome: (outcome ?? undefined) as CompletedCatalogReviewOutcome | undefined, query } as const;
  const limit = limitFor(params);
  const rawCursor = params.get("cursor");
  const queue = access.catalog.readArchiveReviewQueueRevision(filters);
  const revision = evidenceBinding([filters, queue.revision]);
  const cursorMatch = rawCursor?.match(/^([a-f0-9]{64})\.(.+)$/);
  const cursor = parseCatalogReviewCursor(cursorMatch?.[2] ?? null);
  if (rawCursor && !cursor) {
    invalid("Invalid Archive Review list cursor.");
  }
  if (cursor && cursorMatch?.[1] !== revision) {
    throw new ArchiveReviewError("STALE_CURSOR", "The Archive Review list changed. Start from the first page.", { current: { revision } });
  }
  const bind = (value: string | null | undefined) => value ? `${revision}.${value}` : null;
  const page = readCatalogReviewPage(access, { ...filters, limit, cursor: cursor ?? undefined });
  const items = view === "reviewed" ? [...page.items].reverse() : page.items;
  return {
    schemaVersion: 1, view, count: queue.count, revision,
    items: items.map((archive) => ({
      id: archive.id, label: archive.discLabel, integrity: archive.integrity,
      savedAt: archive.archivedAt.toISOString(), reviewOutcome: archive.catalogReviewOutcome,
    })),
    previousCursor: bind(page.page?.previousCursor), nextCursor: bind(page.page?.nextCursor),
  };
}

function historyCollection(value: string): ArchiveReviewHistoryCollection {
  if (value !== "checkpoints" && value !== "structural-assessments" && value !== "title-damage-assessments" && value !== "decisions") invalid();
  return value;
}

function historyFilter(params: URLSearchParams, allowMutationKey = false) {
  const rawRevision = params.get("revision");
  const revision = rawRevision === null ? undefined : Number(rawRevision);
  const historyId = params.get("historyId") ?? undefined;
  const discSelectionId = params.get("discSelectionId") ?? undefined;
  if ((revision !== undefined && (!/^\d+$/.test(rawRevision!) || !Number.isSafeInteger(revision) || revision < 1)) ||
    (historyId !== undefined && !(allowMutationKey ? /^[A-Za-z0-9._:-]{1,128}$/ : /^[A-Za-z0-9_:-]{1,128}$/).test(historyId))) invalid();
  if (discSelectionId !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(discSelectionId)) invalid();
  return { revision, historyId, discSelectionId };
}

export function readArchiveReviewHistory(access: DataAccess, archiveId: string, params: URLSearchParams) {
  queryFields(params, ["collection", "cursor", "limit", "revision", "historyId", "discSelectionId"]);
  const id = validateArchiveId(archiveId);
  const collection = params.get("collection") ?? "checkpoints";
  const filter = historyFilter(params, collection === "committed-outcomes");
  if (filter.discSelectionId !== undefined && collection !== "decisions") invalid("Filter by Disc Selection in decision history.");
  if (legacyHistoryCollection(collection)) {
    if (filter.revision !== undefined) invalid();
    return access.readConsistentSnapshot((snapshot) => {
      requireArchive(snapshot, id);
      return readLegacyArchiveHistory(snapshot, id, collection, filter.historyId, limitFor(params), params.get("cursor") ?? undefined);
    });
  }
  if (collection === "recovery-passes") {
    if (filter.revision !== undefined || filter.historyId !== undefined) invalid();
    return readRecoveryHistory(access, { kind: "original-disc-archives", id, collection,
      limit: String(limitFor(params)), cursor: params.get("cursor") ?? undefined });
  }
  if (collection === "damage-previews") {
    const query = { id, collection: `archive-review:damage-previews:${filter.historyId ?? ""}`,
      title: filter.revision ?? null, limit: limitFor(params), cursor: params.get("cursor") ?? undefined };
    const cursor = readCursor(query, "INVALID_ARGUMENTS");
    return access.readConsistentSnapshot((snapshot) => {
      requireArchive(snapshot, id);
      const { checkpoint } = readRecordedArchiveCheckpoint(snapshot, id);
      const { count, items: [head] } = snapshot.damagePreviews.history(id, filter, 0, 1);
      if (filter.historyId && count === 0) throw new RecordNotFoundError("Damage Preview", filter.historyId);
      const page = pageBoundEvidence(query, cursor, {
        binding: evidenceBinding([id, filter, count, head?.id, checkpoint?.currentManifestId, checkpoint?.currentManifestDigest]),
        count,
        page: (offset, end) => snapshot.damagePreviews.history(id, filter, offset, end - offset || 1).items.map((item) => ({
          ...item, current: checkpoint !== null && checkpoint.currentManifestId === item.manifestId &&
            checkpoint.currentManifestDigest === item.manifestDigest,
        })),
      }, "DAMAGE_PREVIEW_NOT_RECORDED");
      return { schemaVersion: 1, originalDiscArchiveId: id, collection: "damage-previews" as const, count, ...page };
    });
  }
  if (collection === "bindings") {
    const query = { id, collection: `archive-review:bindings:${filter.historyId ?? ""}`,
      title: filter.revision ?? null, limit: limitFor(params), cursor: params.get("cursor") ?? undefined };
    const cursor = readCursor(query, "INVALID_ARGUMENTS");
    return access.readConsistentSnapshot((snapshot) => {
      requireArchive(snapshot, id);
      const current = snapshot.archivePlayback.read(id);
      const { count, items: [head] } = snapshot.archivePlayback.history(id, filter, 0, 1);
      if (filter.historyId !== undefined && count === 0) throw new RecordNotFoundError("Playback binding history", filter.historyId);
      const binding = evidenceBinding([query.collection, count, head?.id, current.expected, current.items, current.decisionRevision]);
      const page = pageBoundEvidence(query, cursor, {
        binding, count,
        page: (offset, end) => snapshot.archivePlayback.history(id, filter, offset, end - offset || 1).items.map((item) => ({
          ...item, revision: item.expected.checkpoint?.revision ?? null, decision: undefined,
          current: item.binding.reviewReceiptId === item.id
            ? current.items.some((binding) => binding.reviewReceiptId === item.id)
            : evidenceBinding(item.expected) === evidenceBinding(current.expected) &&
              item.decisionRevision === current.decisionRevision &&
              current.items.some((binding) => evidenceBinding(binding) === evidenceBinding(item.binding)),
        })),
      }, "ARCHIVE_REVIEW_HISTORY_UNAVAILABLE");
      return { schemaVersion: 1, originalDiscArchiveId: id, collection, count, assessment: null, ...page };
    });
  }
  const kind = historyCollection(collection);
  const query = { id, collection: `archive-review:${kind}:${filter.historyId ?? ""}${filter.discSelectionId ? `:${filter.discSelectionId}` : ""}`,
    title: filter.revision ?? null, limit: limitFor(params), cursor: params.get("cursor") ?? undefined };
  const cursor = readCursor(query, "INVALID_ARGUMENTS");
  return access.readConsistentSnapshot((snapshot) => {
    requireArchive(snapshot, id);
    const { checkpoint, availability } = readRecordedArchiveCheckpoint(snapshot, id);
    const count = snapshot.catalog.countArchiveReviewHistory(id, kind, filter);
    if (filter.historyId !== undefined && count === 0) throw new RecordNotFoundError("Archive Review history", filter.historyId);
    const [head] = snapshot.catalog.readArchiveReviewHistory(id, kind, { ...filter, offset: 0, limit: 1 });
    const structuralId = kind === "structural-assessments" && availability === "available"
      ? readAssessment(() => snapshot.dvdStructuralAssessments.inspect(id))?.currentAssessmentIdentity ?? null : null;
    const damageId = kind === "title-damage-assessments" && availability === "available"
      ? readAssessment(() => snapshot.dvdTitleDamageAssessments.inspect(id))?.currentAssessmentIdentity ?? null : null;
    const decisionId = kind === "decisions" ? snapshot.archivePlayback.read(id).reviewEvidence.titleDamage?.currentDecisionId : null;
    const binding = evidenceBinding([id, kind, filter, count, head?.id, checkpoint?.currentManifestId, structuralId, damageId, decisionId]);
    const page = pageBoundEvidence(query, cursor, {
      binding, count,
      page: (offset, end) => snapshot.catalog.readArchiveReviewHistory(id, kind, { ...filter, offset, limit: end - offset || 1 }).map((item) => ({
        ...item,
        recordedAt: item.recordedAt.toISOString(),
        current: item.id === (kind === "checkpoints" ? checkpoint?.currentManifestId : (structuralId ?? damageId ?? decisionId)),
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
        availability: source.available ? "available" as const : "unavailable" as const,
        reason: source.available ? null : source.unavailableReason === "DVD_EVIDENCE_NOT_RECORDED"
          ? "No checkpoint-bound source range evidence was recorded for this archive."
          : "Current source ranges are unavailable. Check the saved checkpoint and Archive Recovery." };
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
    const observed = availability === "available"
      ? readAssessment(() => snapshot.dvdTitleDamageAssessments.inspect(id)) : null;
    const current = observed && observed.currentAssessmentIdentity === historyId;
    const { items, ...evidence } = assessment;
    const page = pageBoundEvidence(query, decodedCursor, {
      binding: evidenceBinding([assessment.checkpoint, assessment.titleIdentityReviewSetIdentity, historyId]),
      count: items.length, page: (offset, end) => items.slice(offset, end),
    }, "TITLE_DAMAGE_ASSESSMENT_NOT_RECORDED");
    return { schemaVersion: 1, originalDiscArchiveId: id, collection: "title-assessments" as const, scope: "recorded" as const, current, assessment: evidence, ...page };
  });
}

function parseChoice(raw: unknown, commit: boolean) {
  const input = record(raw, commit ? ["action", "expected", "mutationKey", "previewToken", "acknowledge"] : ["action", "expected"]);
  if (input.action !== "archive_only" && input.action !== "reopen") invalid("Choose archive_only or reopen.");
  return { action: input.action, expected: parseSourceExpected(input.expected) } as const;
}

function parseSourceExpected(value: unknown) {
  const expected = record(value, ["archiveReviewRevision", "sourceRevision", "checkpoint", "completedRevisionId"]);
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
    archiveReviewRevision, sourceRevision,
    checkpoint: checkpoint && { manifestId: String(checkpoint.manifestId), revision: Number(checkpoint.revision), manifestDigest: String(checkpoint.manifestDigest) },
  };
}

function parseBindingExpected(value: unknown) {
  const expected = parseSourceExpected(value);
  const { completedRevisionId } = value as Record<string, unknown>;
  if (completedRevisionId !== null && (typeof completedRevisionId !== "string" || !/^[A-Za-z0-9_:-]{1,256}$/.test(completedRevisionId))) {
    invalid("Provide the reviewed completed Catalog revision.");
  }
  return { ...expected, completedRevisionId };
}

function parsePlayback(input: unknown, committing: boolean): ArchivePlaybackRequest | null {
  if (!input || typeof input !== "object" || !("action" in input) || input.action !== "bind_playback") return null;
  const body = record(input, ["action", "expected", "mappingId", "playback", ...(committing ? ["mutationKey", "acknowledge", "previewToken"] : [])]);
  const expected = parseSourceExpected(body.expected);
  const { completedRevisionId } = body.expected as Record<string, unknown>;
  if (!validReference(completedRevisionId) || !validReference(body.mappingId)) invalid("Select a mapping from a completed Catalog revision.");
  return { action: "bind_playback", expected: { ...expected, completedRevisionId }, mappingId: body.mappingId,
    playback: parsePlaybackPath(body.playback) };
}

function validReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_:-]{1,256}$/.test(value);
}

function parsePlaybackPath(value: unknown) {
  const path = record(value, ["titleNumber", "titleIdentityId", "chapterStart", "chapterEnd", "effectiveAngle"]);
  const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const { titleNumber, effectiveAngle } = path;
  const titleIdentityId = path.titleIdentityId ?? null;
  const chapterStart = path.chapterStart ?? null;
  const chapterEnd = path.chapterEnd ?? null;
  if (!positiveInteger(titleNumber) || !positiveInteger(effectiveAngle) ||
    (titleIdentityId !== null && !validReference(titleIdentityId)) ||
    ((chapterStart !== null || chapterEnd !== null) &&
      (!positiveInteger(chapterStart) || !positiveInteger(chapterEnd) || chapterEnd < chapterStart))) {
    invalid("Provide a valid title, inclusive chapter range and effective angle.");
  }
  return { titleNumber, titleIdentityId: titleIdentityId as DvdTitleIdentityId | null, effectiveAngle,
    chapterStart: chapterStart as number | null, chapterEnd: chapterEnd as number | null };
}

function parseRearchive(input: unknown, committing: boolean): ArchiveReviewRearchiveRequest | null {
  if (!input || typeof input !== "object" || !("action" in input) ||
    (input.action !== "save_rearchive_plan" && input.action !== "accept_rearchive")) return null;
  const action = input.action;
  const body = record(input, ["action", "sourceArchiveId", "expected",
    ...(action === "save_rearchive_plan" ? ["bindings"] : ["planRevision", "replacementEncodes"]),
    ...(committing ? ["mutationKey", "previewToken", "acknowledge"] : [])]);
  const sourceArchiveId = validateArchiveId(typeof body.sourceArchiveId === "string" ? body.sourceArchiveId : undefined);
  const revisions = record(body.expected, ["prior", "fresh"]);
  const expected = { prior: parseBindingExpected(revisions.prior), fresh: parseBindingExpected(revisions.fresh) };
  if (action === "save_rearchive_plan") {
    if (!Array.isArray(body.bindings) || body.bindings.length === 0) {
      invalid("Select proved playback paths for the fresh Disc Catalog.");
    }
    const bindings = body.bindings.map((value: unknown) => {
      const binding = record(value, ["mappingId", "playback"]);
      if (!validReference(binding.mappingId)) invalid("Provide a valid Catalog mapping.");
      return { mappingId: binding.mappingId, playback: parsePlaybackPath(binding.playback) };
    });
    return { action, sourceArchiveId, expected, bindings };
  }
  const { planRevision, replacementEncodes } = body;
  if (typeof planRevision !== "string" || !/^[a-f0-9]{64}$/.test(planRevision) ||
    !Array.isArray(replacementEncodes) || replacementEncodes.length > 100) {
    invalid("Provide the saved plan revision and up to 100 selected replacements.");
  }
  return { action, sourceArchiveId, expected, planRevision, replacementEncodes: replacementEncodes.map((value: unknown) => {
    const { predecessorEncodeJobId, bindingId, encodingProfileId, outputPath, priority } =
      record(value, ["predecessorEncodeJobId", "bindingId", "encodingProfileId", "outputPath", "priority"]);
    const path = parseMediaOutputPath(outputPath);
    if (!validReference(predecessorEncodeJobId) || !validReference(bindingId) || !validReference(encodingProfileId) ||
      path === null || (priority !== undefined && (typeof priority !== "number" || !Number.isSafeInteger(priority)))) {
      invalid("Each replacement needs a predecessor, fresh binding, profile and absolute MKV output path.");
    }
    return { predecessorEncodeJobId: predecessorEncodeJobId as EncodeJobId, bindingId, encodingProfileId: encodingProfileId as EncodingProfileId,
      outputPath: path, priority: priority as number | undefined };
  }) };
}

function validateReplacementDestinations(request: ArchiveReviewRearchiveRequest | ArchiveReviewCompletionRequest, getMediaLibraryPath?: () => string) {
  if (!("replacementEncodes" in request) || request.replacementEncodes.length === 0) return;
  const library = getMediaLibraryPath?.() ?? "";
  if (request.replacementEncodes.some(({ outputPath }) => mediaOutputPath(outputPath, library) === null)) {
    invalid("Replacement output paths must be inside the media library.");
  }
}

function stale(id: OriginalDiscArchiveId, current: ReturnType<typeof readSource>["expected"]) {
  return new ArchiveReviewError("STALE_ARCHIVE_REVIEW", "Archive Review evidence changed. Review the current source before deciding.", {
    current, affectedIds: { originalDiscArchiveId: id }, reasons: [{ code: "STALE_ARCHIVE_REVIEW", message: "Refresh Archive Review and preview the decision again." }],
  });
}

function previewToken(id: OriginalDiscArchiveId, choice: ReturnType<typeof parseChoice>) {
  return evidenceBinding(["archive-review-choice-v1", id, choice]);
}

function parseCompletion(input: unknown, committing: boolean): ArchiveReviewCompletionRequest | null {
  if (!input || typeof input !== "object" || !("action" in input) ||
    (input.action !== "confirm_legacy_review" && input.action !== "queue_replacements")) return null;
  const body = record(input, ["action", "expected", "replacementEncodes", ...(committing ? ["mutationKey", "acknowledge", "previewToken"] : [])]);
  const expected = parseBindingExpected(body.expected);
  const items: unknown = body.replacementEncodes;
  if (!Array.isArray(items) || items.length > CORRECTED_ENCODE_REPLACEMENT_LIMIT ||
    (input.action === "queue_replacements" && items.length === 0)) {
    invalid(`Supply an explicit replacement list of up to ${CORRECTED_ENCODE_REPLACEMENT_LIMIT} jobs. Queue replacements requires at least one job.`);
  }
  const replacementEncodes = items.map((value: unknown) => {
    const { predecessorEncodeJobId, bindingId, encodingProfileId, outputPath: requested, priority } =
      record(value, ["predecessorEncodeJobId", "bindingId", "encodingProfileId", "outputPath", "priority"]);
    const outputPath = parseMediaOutputPath(requested);
    if (!validReference(predecessorEncodeJobId) || !validReference(bindingId) || !validReference(encodingProfileId) ||
      outputPath === null || (priority !== undefined && (typeof priority !== "number" || !Number.isSafeInteger(priority)))) {
      invalid("Provide a predecessor, playback binding, profile, absolute MKV destination and optional integer priority.");
    }
    return { predecessorEncodeJobId: predecessorEncodeJobId as EncodeJobId, bindingId,
      encodingProfileId: encodingProfileId as EncodingProfileId, outputPath, ...(priority === undefined ? {} : { priority }) };
  });
  return { action: input.action, expected, replacementEncodes };
}

export function previewArchiveReview(access: DataAccess, archiveId: string, input: unknown, getMediaLibraryPath?: () => string, getOriginals?: () => string) {
  const id = validateArchiveId(archiveId);
  if (isSavedDvdRescueHandoff(input)) invalid("Submit the existing publication approval with archive-review commit and a mutation key.");
  if (isSavedDvdRescueDecision(input)) return previewSavedDvdRescue(access, id, input);
  if (isSavedDvdRescueAcceptance(input)) return previewSavedDvdRescueAcceptance(access, id, input, getOriginals);
  if (isSavedDvdRescueWithdrawal(input)) return previewSavedDvdRescueWithdrawal(access, id, input, getOriginals);
  const rearchive = parseRearchive(input, false);
  if (rearchive) return access.archiveReviewRearchive.preview(id, rearchive,
    () => validateReplacementDestinations(rearchive, getMediaLibraryPath));
  if (input && typeof input === "object" && "action" in input && "expected" in input &&
    (input.action === "accept_title_damage" || input.action === "withdraw_title_damage")) {
    return previewArchiveDamageDecision(access, id, input.action, parseBindingExpected(input.expected), input);
  }
  const completion = parseCompletion(input, false);
  if (completion) return access.archiveReviewCompletion.preview(id, completion,
    () => validateReplacementDestinations(completion, getMediaLibraryPath));
  const playback = parsePlayback(input, false);
  if (playback) return access.archivePlayback.preview(id, playback);
  const choice = parseChoice(input, false);
  return access.readConsistentSnapshot((snapshot) => {
    const source = readSource(snapshot, requireArchive(snapshot, id));
    if (evidenceBinding(source.expected) !== evidenceBinding(choice.expected)) throw stale(id, source.expected);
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

export function commitArchiveReview(access: DataAccess, archiveId: string, input: unknown, ownership?: ArchiveImageOwnership, getMediaLibraryPath?: () => string, getOriginals?: () => string) {
  const id = validateArchiveId(archiveId);
  if (isSavedDvdRescueHandoff(input)) return commitSavedDvdRescueHandoff(access, id, input, getOriginals);
  if (isSavedDvdRescueDecision(input)) return commitSavedDvdRescue(access, id, input, getOriginals);
  if (isSavedDvdRescueAcceptance(input)) return commitSavedDvdRescueAcceptance(access, id, input, getOriginals);
  if (isSavedDvdRescueWithdrawal(input)) return commitSavedDvdRescueWithdrawal(access, id, input, getOriginals);
  const rearchive = parseRearchive(input, true);
  if (rearchive) {
    const body = input as Record<string, unknown>;
    const key = parseMutationKey(body.mutationKey);
    if (body.acknowledge !== true || typeof body.previewToken !== "string" || !/^[a-f0-9]{64}$/.test(body.previewToken)) {
      invalid("Confirm the preview for this Re-archive decision.");
    }
    return access.archiveReviewRearchive.commit(id, rearchive, key, body.previewToken,
      () => validateReplacementDestinations(rearchive, getMediaLibraryPath));
  }
  if (input && typeof input === "object" && "action" in input && "expected" in input &&
    (input.action === "accept_title_damage" || input.action === "withdraw_title_damage")) {
    return commitArchiveDamageDecision(access, id, input.action, parseBindingExpected(input.expected), input, ownership);
  }
  const completion = parseCompletion(input, true);
  const body = input as Record<string, unknown>;
  if (completion) {
    const mutationKey = parseMutationKey(body.mutationKey);
    if (body.acknowledge !== true || typeof body.previewToken !== "string" || !/^[a-f0-9]{64}$/.test(body.previewToken)) {
      invalid("Confirm the preview for this Archive Review decision.");
    }
    return access.archiveReviewCompletion.commit(id, completion, mutationKey, body.previewToken,
      () => validateReplacementDestinations(completion, getMediaLibraryPath));
  }
  const playback = parsePlayback(input, true);
  if (playback) {
    const mutationKey = parseMutationKey(body.mutationKey);
    if (body.acknowledge !== true || typeof body.previewToken !== "string" || !/^[a-f0-9]{64}$/.test(body.previewToken)) {
      invalid("Confirm the preview for this playback binding.");
    }
    return access.archivePlayback.commit(id, playback, mutationKey, body.previewToken);
  }
  const choice = parseChoice(input, true);
  const mutationKey = parseMutationKey(body.mutationKey);
  if (body.acknowledge !== true || body.previewToken !== previewToken(id, choice)) invalid("Confirm the preview for this Archive Review decision.");
  const { checkpoint, sourceRevision, archiveReviewRevision } = choice.expected;
  try {
    if (checkpoint === null) {
      return access.catalog.recordLegacyArchiveReviewChoice({
        originalDiscArchiveId: id, choice: choice.action, mutationKey, sourceRevision,
        catalogRevision: new Date(archiveReviewRevision),
      });
    }
    const result = access.catalog.recordCatalogReviewEvidenceChoice({
      originalDiscArchiveId: id, choice: choice.action, mutationKey,
      catalogRevision: new Date(archiveReviewRevision),
      checkpointRevision: checkpoint.revision,
      checkpointDigest: checkpoint.manifestDigest,
      archiveReviewSource: { sourceRevision, manifestId: checkpoint.manifestId },
    });
    return {
      schemaVersion: 1, originalDiscArchiveId: id,
      decision: { id: result.choiceId, action: result.choice, checkpoint: { ...result.checkpoint, manifestId: checkpoint.manifestId },
        recovery: result.recovery, recordedAt: result.recordedAt.toISOString() },
      review: { outcome: result.resultingArchive.catalogReviewOutcome, revision: result.resultingArchive.updatedAt.toISOString() },
      affectedIds: { originalDiscArchiveId: id },
    };
  } catch (error) {
    if (error instanceof MutationKeyConflictError) throw error;
    if (!(error instanceof StaleCatalogRevisionError) && !(error instanceof DomainInvariantError)) throw error;
    const source = access.readConsistentSnapshot((snapshot) => readSource(snapshot, requireArchive(snapshot, id)));
    if (error instanceof StaleCatalogRevisionError) throw stale(id, source.expected);
    const action = source.actions.find((item) => item.action === choice.action);
    throw new ArchiveReviewError("ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", "This decision is unavailable for the current Archive Review evidence.", {
      current: source.expected,
      reasons: action?.reasons.length ? action.reasons : [checkpointUnavailable],
    });
  }
}

export function describeArchiveReviewError(error: unknown) {
  if (error instanceof ArchiveReviewError || error instanceof ArchivePlaybackError || error instanceof ArchiveReviewRearchiveError ||
    error instanceof ArchiveReviewCompletionError) return { code: error.code, message: error.message, ...error.details };
  if (error instanceof SavedDvdRescueConflictError) return { code: error.code, message: error.message };
  if (error instanceof DiscIntakeEvidenceError) return { code: error.code, message: error.message };
  if (error instanceof InvalidMutationKeyError) return { code: "INVALID_MUTATION_KEY", message: error.message };
  if (error instanceof MutationKeyConflictError) return { code: "MUTATION_KEY_CONFLICT", message: error.message };
  if (error instanceof RecordNotFoundError) return { code: "NOT_FOUND", message: "The archive or requested Archive Review evidence was not found." };
  if (error instanceof InvalidArchiveEvidenceInputError || error instanceof InvalidCatalogTitleDamageInputError ||
    error instanceof InvalidDvdTitleDamageAcceptancePreviewInputError) {
    return { code: "INVALID_ARGUMENTS", message: error.message };
  }
  if (error instanceof StaleCatalogTitleDamageCursorError) return { code: "STALE_CURSOR", message: error.message, current: error.current };
  return undefined;
}
