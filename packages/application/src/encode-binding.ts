import {
  createEncodeWorkConflictCurrent,
  ENCODE_WORK_CONFLICT,
  type ArchiveEncodingSource,
  type ArchivePlaybackBinding,
  type ConsistentReadAccess,
  type DiscSelectionId,
  type EncodeCatalogBinding,
  type EncodeSourceDecision,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import type { ArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { describeEncodingReadiness, orderEncodingReadinessReasons } from "./encoding-readiness.js";

export type { EncodeCatalogBinding } from "@rip-dvd/data-access";

export class InvalidEncodeJobInputError extends Error {
  constructor(message = "Invalid Encode Job command") {
    super(message);
    this.name = "InvalidEncodeJobInputError";
  }
}

export function requiredEncodeId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 256) {
    throw new InvalidEncodeJobInputError();
  }
  return value.trim();
}

export function parseEncodeBinding(input: { bindingId: unknown; completedRevisionId: unknown }): EncodeCatalogBinding {
  return {
    bindingId: requiredEncodeId(input.bindingId),
    completedRevisionId: requiredEncodeId(input.completedRevisionId),
  };
}

export function parseEncodeBindingPairs(bindingIds: readonly unknown[], revisionIds: readonly unknown[]) {
  if (bindingIds.length < 1 || bindingIds.length > 100 || bindingIds.length !== revisionIds.length) {
    throw new InvalidEncodeJobInputError("Expected 1 to 100 playback binding and completed revision pairs.");
  }
  return bindingIds.map((bindingId, index) => parseEncodeBinding({ bindingId, completedRevisionId: revisionIds[index] }));
}

export interface EncodeSourceContext {
  originalsLibraryPath: string;
  ownership: ArchiveImageOwnership;
}

export function readEncodingBindingReadiness(
  snapshot: ConsistentReadAccess,
  source: ArchiveEncodingSource,
  binding: ArchivePlaybackBinding | undefined,
  context: EncodeSourceContext,
) {
  const { archiveId, playback, selectionIdsByBinding } = source;
  const { completedRevisionId } = playback.expected;
  const recovery = snapshot.catalog.findArchiveRecovery(archiveId);
  const conflict = recovery?.work == null ? null : createEncodeWorkConflictCurrent(
    recovery, snapshot.encodeJobs.listActiveWorkForArchive(archiveId),
  );
  const checkpointReadiness = playback.admissionReasons.length === 0 ? null : describeEncodingReadiness(
    snapshot, archiveId, context.ownership, context.originalsLibraryPath, false,
  );
  const state = checkpointReadiness?.applicable ? checkpointReadiness.current : null;
  let expectedSourceDecision: EncodeSourceDecision | null = null;
  if (state && binding) {
    expectedSourceDecision = {
      checkpoint: playback.expected.checkpoint,
      selectionIdentity: binding.id,
      titleIdentityId: binding.playback?.titleIdentityId ?? null,
      titleIdentityObservationId: binding.proof?.kind === "title_identity" ? binding.proof.id : null,
      reviewSetIdentity: state.reviewSetIdentity,
      catalogMappingProjectionId: state.catalogMappingProjectionId,
      assessmentIdentity: state.assessmentIdentity,
      acceptanceIdentity: playback.reviewEvidence.titleDamage?.currentDecisionId ?? null,
      reviewedContentIdentity: playback.reviewEvidence.titleDamage?.currentDecisionId === state.acceptanceIdentity
        ? state.reviewedContentIdentity : null,
    };
  }
  const sourceReasons = [
    ...(binding?.readinessReasons ?? playback.readinessReasons).map((reason) => ({ ...reason, details: {} })),
    ...(checkpointReadiness?.blockingReasons.filter(({ code, details }) =>
      code !== "SELECTION_UNIDENTIFIED" && code !== "CATALOG_REVIEW_ARCHIVE_ONLY" && !("discSelectionId" in details),
    ) ?? []),
    ...(conflict === null ? [] : [{ ...ENCODE_WORK_CONFLICT, details: { current: conflict } }]),
  ];
  const discSelectionId = binding ? selectionIdsByBinding.get(binding.id) ?? null : null;
  return {
    discSelectionId,
    current: {
      originalDiscArchiveId: archiveId,
      bindingId: binding?.id ?? null,
      completedRevisionId,
      playback: binding?.playback ?? null,
      sourceReady: sourceReasons.length === 0,
      admissionAvailable: playback.admissionReasons.length === 0,
      expectedSourceDecision,
      reviewEvidence: playback.reviewEvidence,
      ...(conflict ?? {}),
    },
    blockingReasons: orderEncodingReadinessReasons([
      ...sourceReasons,
      ...playback.admissionReasons.map((reason) => ({ ...reason, details: {} })),
    ]),
  };
}

export function createEncodingBindingReader(snapshot: ConsistentReadAccess, context: EncodeSourceContext) {
  const sources = new Map<OriginalDiscArchiveId, ArchiveEncodingSource>();
  const archivesByRevision = new Map<string, OriginalDiscArchiveId[]>();
  function source(archiveId: OriginalDiscArchiveId) {
    const cached = sources.get(archiveId);
    if (cached) return cached;
    const result = snapshot.archivePlayback.readEncodingSource(archiveId);
    sources.set(archiveId, result);
    return result;
  }

  return (pair: EncodeCatalogBinding, archiveId?: OriginalDiscArchiveId) => {
    let archives = archiveId === undefined ? archivesByRevision.get(pair.completedRevisionId) : [archiveId];
    if (!archives) {
      archives = snapshot.archivePlayback.encodingArchivesForRevision(pair.completedRevisionId);
      archivesByRevision.set(pair.completedRevisionId, archives);
    }
    for (const id of archives) {
      const current = source(id);
      const binding = current.playback.items.find(({ id }) => id === pair.bindingId);
      if (binding && current.playback.expected.completedRevisionId === pair.completedRevisionId) {
        return { ...readEncodingBindingReadiness(snapshot, current, binding, context), matches: true };
      }
    }
    const historical = snapshot.archivePlayback.findBindingHistory(pair.bindingId);
    const currentArchiveId = archiveId ?? historical?.archiveId ?? (archives.length === 1 ? archives[0] : undefined);
    const currentSource = currentArchiveId === undefined ? null : source(currentArchiveId);
    const items = currentSource?.playback.items ?? [];
    const selected = items.find((binding) =>
      binding.id === pair.bindingId ||
      (historical?.archiveId === currentArchiveId && binding.mapping.mappingId === historical?.mappingId)) ??
      (items.length === 1 ? items[0] : undefined);
    const readiness = currentSource && readEncodingBindingReadiness(snapshot, currentSource, selected, context);
    return {
      matches: false,
      current: readiness?.current ?? null,
      discSelectionId: null,
      blockingReasons: orderEncodingReadinessReasons([{
        code: "STALE_ENCODE_BINDING",
        message: "Choose a playback binding and revision from the current completed Disc Catalog.",
        details: {},
      }, ...(readiness?.blockingReasons ?? [])]),
    };
  };
}

export type EncodingBindingResolution = ReturnType<ReturnType<typeof createEncodingBindingReader>>;

export class EncodeBindingRejectedError extends Error {
  readonly code: string;

  constructor(
    readonly current: EncodingBindingResolution["current"],
    readonly blockingReasons: EncodingBindingResolution["blockingReasons"],
  ) {
    const primary = [ENCODE_WORK_CONFLICT.code, "STALE_ENCODE_BINDING", "STALE_ENCODE_SOURCE_DECISION"]
      .flatMap((code) => blockingReasons.filter((reason) => reason.code === code))[0] ?? blockingReasons[0];
    super(primary?.message ?? "The playback binding cannot schedule Encoding.");
    this.code = primary?.code ?? "ENCODE_SOURCE_UNAVAILABLE";
  }
}

export function requireEligibleEncodingBinding(
  result: EncodingBindingResolution,
  expectedSourceDecision: EncodeSourceDecision | undefined,
  expectedSelectionId?: DiscSelectionId,
): DiscSelectionId {
  const { blockingReasons, current, discSelectionId, matches } = result;
  const reasons = [...blockingReasons];
  if (matches) {
    const decision = current?.expectedSourceDecision ?? null;
    if (JSON.stringify(expectedSourceDecision ?? null) !== JSON.stringify(decision)) {
      reasons.unshift({
        code: "STALE_ENCODE_SOURCE_DECISION",
        message: "Review the current source decision before scheduling Encoding.",
        details: {},
      });
    }
    if (discSelectionId !== null && expectedSelectionId !== undefined && discSelectionId !== expectedSelectionId) {
      reasons.unshift({
        code: "ENCODE_JOB_BINDING_MISMATCH",
        message: "The current binding does not match the Encode Job's original playback and Media Item.",
        details: {},
      });
    }
    if (discSelectionId === null && reasons.length === 0) {
      reasons.push({
        code: "PLAYBACK_REVIEW_REQUIRED",
        message: "Review the exact playback path and Media Item on this saved source.",
        details: {},
      });
    }
  }
  if (discSelectionId === null || reasons.length > 0) {
    throw new EncodeBindingRejectedError(current, reasons);
  }
  return discSelectionId;
}
