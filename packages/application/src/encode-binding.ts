import {
  createEncodeWorkConflictCurrent,
  currentSavedRescueFileIdentity,
  savedRescueDamageImpact,
  ENCODE_WORK_CONFLICT,
  type ArchiveEncodingSource,
  type ArchivePlaybackBinding,
  type ArchivePlaybackExpected,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscSelectionId,
  type EncodeCatalogBinding,
  type EncodeJobId,
  type EncodingProfileId,
  type EncodeSourceDecision,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import type { ArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { observeRecoveryCheckpoint, type RecoveryCheckpointObservation } from "./archive-recovery-controls.js";
import { describeEncodingReadiness, orderEncodingReadinessReasons } from "./encoding-readiness.js";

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

export function unavailableEncodingProfile(id: EncodingProfileId) {
  return {
    code: "ENCODING_PROFILE_UNAVAILABLE",
    message: "Encode Jobs require an active DVD video Encoding Profile with supported settings.",
    details: { encodingProfileId: id },
  };
}

export const unreadableEncodingBinding = {
  code: "CONSISTENCY_FAULT",
  message: "The current playback binding could not be verified.",
  details: {},
};

export const encodeJobBindingMismatch = {
  code: "ENCODE_JOB_BINDING_MISMATCH",
  message: "The current binding does not match the Encode Job's original playback and Media Item.",
  details: {},
};

export interface EncodeSourceContext {
  originalsLibraryPath: string;
  ownership: ArchiveImageOwnership;
  observations?: ReadonlyMap<string, RecoveryCheckpointObservation>;
}

type Checkpoint = NonNullable<ArchivePlaybackExpected["checkpoint"]>;
type EncodingSourceCheckpoint = { originalDiscArchiveId: OriginalDiscArchiveId; checkpoint: Checkpoint | null };

export function encodeCheckpointKey(archiveId: OriginalDiscArchiveId, checkpoint: Checkpoint) {
  return JSON.stringify([archiveId, checkpoint.manifestId, checkpoint.revision, checkpoint.manifestDigest]);
}

export async function observeEncodingCheckpoints(
  access: DataAccess,
  context: EncodeSourceContext,
  sources: readonly (EncodingSourceCheckpoint | null)[],
): Promise<EncodeSourceContext> {
  const checkpoints = new Map(sources.flatMap((source) => source?.checkpoint
    ? [[encodeCheckpointKey(source.originalDiscArchiveId, source.checkpoint), {
      originalDiscArchiveId: source.originalDiscArchiveId,
      currentManifestId: source.checkpoint.manifestId,
      currentManifestRevision: source.checkpoint.revision,
      currentManifestDigest: source.checkpoint.manifestDigest,
    }] as const] : []));
  if (checkpoints.size === 0) return context;
  const observations = new Map<string, RecoveryCheckpointObservation>();
  const entries = [...checkpoints];
  for (let offset = 0; offset < entries.length; offset += 4) {
    await Promise.all(entries.slice(offset, offset + 4).map(async ([key, header]) => {
      observations.set(key, await observeRecoveryCheckpoint(access, header, context.ownership));
    }));
  }
  return { ...context, observations };
}

export function describeEncodingBindings(
  snapshot: ConsistentReadAccess,
  source: ArchiveEncodingSource,
  context: EncodeSourceContext,
) {
  const { archiveId, playback, selectionIdsByBinding } = source;
  const { completedRevisionId, checkpoint } = playback.expected;
  const recovery = snapshot.catalog.findArchiveRecovery(archiveId);
  const conflict = recovery?.work == null ? null : createEncodeWorkConflictCurrent(
    recovery, snapshot.encodeJobs.listActiveWorkForArchive(archiveId),
  );
  const observation = checkpoint && context.observations?.get(encodeCheckpointKey(archiveId, checkpoint));
  const checkpointReadiness = playback.admissionReasons.length === 0 ? null : describeEncodingReadiness(
    snapshot, archiveId, context.ownership, context.originalsLibraryPath, observation === "verified",
  );
  const state = checkpointReadiness?.applicable ? checkpointReadiness.current : null;
  const sourceReasons = [
    ...(checkpointReadiness?.blockingReasons.filter(({ code, details }) =>
      code !== "SELECTION_UNIDENTIFIED" && code !== "CATALOG_REVIEW_ARCHIVE_ONLY" && !("discSelectionId" in details),
    ) ?? []),
    ...(conflict === null ? [] : [{ ...ENCODE_WORK_CONFLICT, details: { current: conflict } }]),
  ];
  if (checkpoint && observation !== "verified" && checkpointReadiness?.ownership?.stableRead.available) {
    sourceReasons.push(observation === "writer"
      ? { code: "WRITER_NOT_QUIESCENT", message: "The archive writer is not quiescent.", details: {} }
      : { code: "CONSISTENCY_FAULT", message: "The current archive checkpoint could not be confirmed for Encoding.", details: {} });
  }
  return (binding?: ArchivePlaybackBinding) => {
    const rescue = binding && source.savedRescueByBinding?.get(binding.id);
    let expectedSourceDecision: EncodeSourceDecision | null = null;
    if (state && binding) {
      expectedSourceDecision = {
        checkpoint,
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
    if (rescue && binding && (rescue.acceptance || savedRescueDamageImpact(rescue.damage) === "unaffected")) {
      expectedSourceDecision = {
        checkpoint: null, selectionIdentity: binding.id, titleIdentityId: null, titleIdentityObservationId: null,
        reviewSetIdentity: rescue.evidence.receiptId, catalogMappingProjectionId: completedRevisionId,
        assessmentIdentity: null, acceptanceIdentity: rescue.acceptance?.id ?? null, reviewedContentIdentity: null,
      };
    }
    const reasons = [
      ...(binding?.readinessReasons ?? playback.readinessReasons).map((reason) => ({ ...reason, details: {} })),
      ...sourceReasons,
    ];
    if (rescue) {
      const [archive] = snapshot.catalog.listOriginalDiscArchives({ ids: [archiveId] });
      if (!archive || currentSavedRescueFileIdentity(archive.archivePath, context.originalsLibraryPath) !== rescue.fileIdentity) {
        reasons.push({ code: "RESCUE_SOURCE_CHANGED", message: "The saved rescue source could not be verified.", details: {} });
      }
    }
    const discSelectionId = binding ? selectionIdsByBinding.get(binding.id) ?? null : null;
    return {
      discSelectionId,
      current: {
        originalDiscArchiveId: archiveId,
        bindingId: binding?.id ?? null,
        completedRevisionId,
        checkpoint,
        playback: binding?.playback ?? null,
        sourceReady: reasons.length === 0,
        admissionAvailable: playback.admissionReasons.length === 0,
        expectedSourceDecision,
        reviewEvidence: playback.reviewEvidence,
        ...(conflict ?? {}),
      },
      blockingReasons: orderEncodingReadinessReasons([
        ...reasons,
        ...playback.admissionReasons.map((reason) => ({ ...reason, details: {} })),
      ]),
    };
  };
}

export function createEncodingBindingReader(snapshot: ConsistentReadAccess, context: EncodeSourceContext) {
  const sources = new Map<OriginalDiscArchiveId, ArchiveEncodingSource | null>();
  const readinessByArchive = new Map<OriginalDiscArchiveId, ReturnType<typeof describeEncodingBindings>>();
  function readiness(current: ArchiveEncodingSource, binding?: ArchivePlaybackBinding) {
    let describe = readinessByArchive.get(current.archiveId);
    if (!describe) {
      describe = describeEncodingBindings(snapshot, current, context);
      readinessByArchive.set(current.archiveId, describe);
    }
    return describe(binding);
  }

  const revisions = new Map<string, ReturnType<ConsistentReadAccess["archivePlayback"]["encodingContextForRevision"]>>();
  function source(archiveId: OriginalDiscArchiveId) {
    const cached = sources.get(archiveId);
    if (cached !== undefined) return cached;
    const result = snapshot.archivePlayback.readEncodingSource(archiveId);
    sources.set(archiveId, result);
    return result;
  }

  let currentBindingArchives: Map<string, OriginalDiscArchiveId> | undefined;
  function archiveForCurrentBinding(bindingId: string) {
    // Current automatic bindings may not have retained history yet.
    // Build the lookup only for an unknown revision and reuse it across the batch.
    if (!currentBindingArchives) {
      currentBindingArchives = new Map();
      for (const id of snapshot.archivePlayback.listArchivesWithCompletedCatalog()) {
        for (const item of source(id)?.playback.items ?? []) {
          currentBindingArchives.set(item.id, id);
        }
      }
    }
    return currentBindingArchives.get(bindingId);
  }

  return (pair: EncodeCatalogBinding, archiveId?: OriginalDiscArchiveId) => {
    let revision = revisions.get(pair.completedRevisionId);
    if (revision === undefined) {
      revision = snapshot.archivePlayback.encodingContextForRevision(pair.completedRevisionId);
      revisions.set(pair.completedRevisionId, revision);
    }
    const archives = archiveId === undefined ? revision?.archiveIds ?? [] : [archiveId];
    for (const id of archives) {
      const current = source(id);
      if (!current) continue;
      const binding = current.playback.items.find(({ id }) => id === pair.bindingId);
      if (binding && current.playback.expected.completedRevisionId === pair.completedRevisionId) {
        return { ...readiness(current, binding), targetKnown: true, matches: true, affectedIds: pair };
      }
    }
    const historical = snapshot.archivePlayback.findBindingHistory(pair.bindingId);
    const currentArchiveId = archiveId ?? historical?.archiveId ??
      (revision === null
        ? archiveForCurrentBinding(pair.bindingId)
        : archives.find((id) => source(id)?.playback.items.some((binding) => binding.id === pair.bindingId)));
    const currentSource = currentArchiveId === undefined ? null : source(currentArchiveId);
    const items = currentSource?.playback.items ?? [];
    const selected = items.find((binding) =>
      binding.id === pair.bindingId ||
      (historical?.archiveId === currentArchiveId && binding.mapping.mappingId === historical?.mappingId)) ??
      (items.length === 1 ? items[0] : undefined);
    const currentReadiness = currentSource && readiness(currentSource, selected);
    const projectionFault = currentArchiveId === undefined
      ? archives.some((id) => source(id) === null) : currentSource === null;
    const draftReasons = revision?.completed === false ? [{
      code: "PLAYBACK_BINDING_UNRESOLVED",
      message: "Playback binding requires a completed Disc Catalog revision.",
      details: { currentCompletedRevisionId: revision.currentCompletedRevisionId },
    }] : [];
    return {
      targetKnown: revision !== null || currentArchiveId !== undefined,
      matches: false,
      affectedIds: pair,
      current: currentReadiness?.current ?? null,
      discSelectionId: null,
      blockingReasons: orderEncodingReadinessReasons([projectionFault ? unreadableEncodingBinding : {
        code: "STALE_ENCODE_BINDING",
        message: "Choose a playback binding and revision from the current completed Disc Catalog.",
        details: {},
      }, ...draftReasons, ...(currentReadiness?.blockingReasons ?? [])]),
    };
  };
}

export type EncodingBindingResolution = ReturnType<ReturnType<typeof createEncodingBindingReader>>;

export class EncodeBindingRejectedError extends Error {
  readonly code: string;

  constructor(
    readonly current: EncodingBindingResolution["current"],
    readonly blockingReasons: EncodingBindingResolution["blockingReasons"],
    readonly affectedIds?: EncodeCatalogBinding & { encodeJobId?: EncodeJobId },
  ) {
    const primary = blockingReasons.find(({ code }) => code === ENCODE_WORK_CONFLICT.code) ??
      blockingReasons.find(({ code }) => code === "STALE_ENCODE_BINDING" || code === "STALE_ENCODE_SOURCE_DECISION") ??
      blockingReasons[0];
    super(primary?.message ?? "The playback binding cannot schedule Encoding.");
    this.code = primary?.code ?? "ENCODE_SOURCE_UNAVAILABLE";
  }
}

export function requireEligibleEncodingBinding(
  result: EncodingBindingResolution,
  expectedSourceDecision: EncodeSourceDecision | undefined,
  expectedSelectionId?: DiscSelectionId,
  encodeJobId?: EncodeJobId,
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
      reasons.unshift(encodeJobBindingMismatch);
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
    throw new EncodeBindingRejectedError(current, reasons, {
      ...result.affectedIds,
      ...(encodeJobId === undefined ? {} : { encodeJobId }),
    });
  }
  return discSelectionId;
}
