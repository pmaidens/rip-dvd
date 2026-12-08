import {
  createEncodeWorkConflictCurrent,
  discSelectionSourceDescription,
  encodeRequeueRevision,
  encodingProfileQueueBlockingReasons,
  ENCODE_WORK_CONFLICT,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscSelection,
  type DiscSelectionId,
  type EncodeCatalogBinding,
  type EncodeQueueHistoryGroup,
  type EncodeJob,
  type EncodeJobId,
  type EncodingProfile,
  type EncodingProfileId,
  RecordNotFoundError,
} from "@rip-dvd/data-access";

import { defaultArchiveImageOwnership, type ArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import {
  createEncodingBindingReader, describeEncodingBindings, encodeCheckpointKey, encodeJobBindingMismatch, EncodeBindingRejectedError,
  InvalidEncodeJobInputError, observeEncodingCheckpoints, parseEncodeBinding,
  requiredEncodeId, requireEligibleEncodingBinding, unavailableEncodingProfile, unreadableEncodingBinding, type EncodeSourceContext,
} from "./encode-binding.js";
import { parseEncodeSourceDecision } from "./encode-source-decision.js";
import { inspectEncodingReadiness } from "./encoding-readiness.js";
import { readMediaItemsWithAncestors } from "./media-item-ancestor-context.js";
import { encodeRequeueOutputBlockingReason, mediaOutputPath, parseMediaOutputPath, suggestedMediaOutputPath } from "./media-output-path.js";
import { parseMutationKey } from "./mutation-key.js";
import { encodeRequeueAvailability, encodeRequeueDestinationBlocker } from "./operations.js";

const ENCODE_SELECTION_PAGE_SIZE = 100;
const ENCODE_PROFILE_PAGE_SIZE = 100;

function isQueueEligibleProfile(profile: EncodingProfile): boolean {
  return encodingProfileQueueBlockingReasons(profile).length === 0;
}

function requireQueueEligibleProfile(
  snapshot: ConsistentReadAccess,
  encodingProfileId: EncodingProfileId,
): void {
  if (snapshot.encodingProfiles.list({
    ids: [encodingProfileId],
    mediaDomain: "dvd_video",
    activeOnly: true,
  }).filter(isQueueEligibleProfile).length !== 1) {
    throw new RecordNotFoundError(
      "eligible DVD video Encoding Profile",
      encodingProfileId,
    );
  }
}

function requireSchedulingProfile(snapshot: ConsistentReadAccess, id: EncodingProfileId) {
  const [profile] = snapshot.encodingProfiles.list({ ids: [id] });
  if (!profile) throw new RecordNotFoundError("Encoding Profile", id);
  if (!isQueueEligibleProfile(profile)) {
    throw new EncodeBindingRejectedError(null, [unavailableEncodingProfile(id)]);
  }
}

export { EncodeBindingRejectedError, InvalidEncodeJobInputError, parseEncodeBindingPairs } from "./encode-binding.js";

interface FreshEncodeInput {
  bindingId: unknown;
  completedRevisionId: unknown;
  outputPath?: unknown;
  priority?: unknown;
  mutationKey: unknown;
  expectedSourceDecision?: unknown;
  originalsLibraryPath?: string;
}

export function parseEncodeEnqueueInput(input: FreshEncodeInput & { encodingProfileId: unknown }) {
  const catalogBinding = parseEncodeBinding(input);
  const encodingProfileId = requiredEncodeId(input.encodingProfileId) as EncodingProfileId;
  const outputPath = parseMediaOutputPath(input.outputPath);
  const priority = input.priority === undefined ? 0 : input.priority;
  if (outputPath === null || !Number.isSafeInteger(priority)) {
    throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
  }
  const expectedSourceDecision = parseEncodeSourceDecision(input.expectedSourceDecision);
  return {
    catalogBinding, encodingProfileId, outputPath, priority: priority as number,
    mutationKey: parseMutationKey(input.mutationKey), expectedSourceDecision,
  };
}

export async function enqueueEncodeJob(
  access: DataAccess,
  mediaLibraryPath: string,
  input: FreshEncodeInput & { encodingProfileId: unknown },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
): Promise<EncodeJob> {
  const parsed = parseEncodeEnqueueInput(input);
  const { catalogBinding, encodingProfileId, expectedSourceDecision } = parsed;
  const replay = access.encodeJobs.replayEnqueue(parsed);
  if (replay) return replay;
  const context = { ownership, originalsLibraryPath: input.originalsLibraryPath ?? "" };
  const read = (source: EncodeSourceContext) => access.readConsistentSnapshot((snapshot) =>
    createEncodingBindingReader(snapshot, source)(catalogBinding));
  let verified: EncodeSourceContext;
  let discSelectionId: DiscSelectionId;
  try {
    const initial = read(context);
    if (!initial.targetKnown) throw new RecordNotFoundError("Playback binding", catalogBinding.bindingId);
    verified = await observeEncodingCheckpoints(access, context, [initial.current]);
    discSelectionId = requireEligibleEncodingBinding(verified === context ? initial : read(verified), expectedSourceDecision);
  } catch (error) {
    // A concurrent keyed enqueue can commit before its binding goes stale.
    const committed = access.encodeJobs.replayEnqueue(parsed);
    if (committed) return committed;
    throw error;
  }
  return access.encodeJobs.enqueue({ ...parsed, discSelectionId }, () => access.readConsistentSnapshot((snapshot) => {
    requireEligibleEncodingBinding(createEncodingBindingReader(snapshot, verified)(catalogBinding), expectedSourceDecision, discSelectionId);
    requireSchedulingProfile(snapshot, encodingProfileId);
    if (mediaOutputPath(parsed.outputPath, mediaLibraryPath) === null) {
      throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
    }
  }));
}

export async function requeueEncodeJob(
  access: DataAccess,
  mediaLibraryPath: string,
  input: FreshEncodeInput & {
    encodeJobId: unknown;
    expectedRevision?: unknown;
    acknowledgeReplacement?: unknown;
  },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
): Promise<EncodeJob> {
  const encodeJobId = requiredEncodeId(input.encodeJobId) as EncodeJobId;
  const catalogBinding = parseEncodeBinding(input);
  const outputPath = input.outputPath === undefined
    ? undefined : parseMediaOutputPath(input.outputPath);
  if (outputPath === null ||
    (input.priority !== undefined && !Number.isSafeInteger(input.priority))) {
    throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
  }
  const { expectedRevision, acknowledgeReplacement } = input;
  if ((expectedRevision !== undefined &&
        (typeof expectedRevision !== "string" || expectedRevision.trim().length === 0 || expectedRevision.length > 256)) ||
      (acknowledgeReplacement !== undefined && typeof acknowledgeReplacement !== "boolean")) {
    throw new InvalidEncodeJobInputError("Invalid Encode Job replacement preview or acknowledgement.");
  }
  const options = {
    catalogBinding,
    outputPath,
    priority: input.priority as number | undefined,
    mutationKey: parseMutationKey(input.mutationKey),
    expectedRevision,
    acknowledgeReplacement: acknowledgeReplacement === true,
    expectedSourceDecision: parseEncodeSourceDecision(input.expectedSourceDecision),
  };
  const replay = access.encodeJobs.replayRequeue(encodeJobId, options);
  if (replay) return replay;
  const context = { ownership, originalsLibraryPath: input.originalsLibraryPath ?? "" };
  function read(snapshot: ConsistentReadAccess, source: EncodeSourceContext) {
    const job = snapshot.encodeJobs.find(encodeJobId);
    if (!job) throw new RecordNotFoundError("Encode Job", encodeJobId);
    const [selection] = snapshot.catalog.listDiscSelections({ ids: [job.discSelectionId], includeHistorical: true });
    const resolve = createEncodingBindingReader(snapshot, source);
    return { job, binding: resolve(catalogBinding, selection?.originalDiscArchiveId) };
  }
  let verified: EncodeSourceContext;
  try {
    const initial = access.readConsistentSnapshot((snapshot) => read(snapshot, context));
    verified = await observeEncodingCheckpoints(access, context, [initial.binding.current]);
  } catch (error) {
    const committed = access.encodeJobs.replayRequeue(encodeJobId, options);
    if (committed) return committed;
    throw error;
  }
  return access.encodeJobs.requeue(encodeJobId, {
    ...options,
    assertSourceDecision: () => access.readConsistentSnapshot((snapshot) => {
      const { job, binding } = read(snapshot, verified);
      requireEligibleEncodingBinding(binding, options.expectedSourceDecision, job.discSelectionId, job.id);
      requireSchedulingProfile(snapshot, job.encodingProfileId);
    }),
    assertOutputPath: (target) => {
      const blocker = encodeRequeueOutputBlockingReason(target, mediaLibraryPath);
      if (blocker) {
        if (outputPath === target) {
          throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
        }
        throw new EncodeBindingRejectedError(null, [{ ...blocker, details: {} }], { ...catalogBinding, encodeJobId });
      }
    },
  });
}

export async function previewEncodeRequeue(
  access: DataAccess,
  input: { encodeJobId: unknown; bindingId?: unknown; completedRevisionId?: unknown;
    mediaLibraryPath: string; originalsLibraryPath?: string },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  const encodeJobId = requiredEncodeId(input.encodeJobId) as EncodeJobId;
  const requested = input.bindingId === undefined && input.completedRevisionId === undefined
    ? null : parseEncodeBinding({ bindingId: input.bindingId, completedRevisionId: input.completedRevisionId });
  const read = (context: EncodeSourceContext) => access.readConsistentSnapshot((snapshot) => {
    const job = snapshot.encodeJobs.find(encodeJobId);
    if (job === null) throw new RecordNotFoundError("Encode Job", encodeJobId);
    const [selection] = snapshot.catalog.listDiscSelections({ ids: [job.discSelectionId], includeHistorical: true });
    const source = requested === null && selection
      ? snapshot.archivePlayback.readEncodingSource(selection.originalDiscArchiveId) : null;
    const candidates = source?.playback.items.filter(({ id }) => source.selectionIdsByBinding.get(id) === job.discSelectionId) ?? [];
    const binding = candidates.find(({ id }) => id === job.catalogBinding?.bindingId) ?? candidates[0];
    const readiness = requested === null
      ? source && describeEncodingBindings(snapshot, source, context)(binding)
      : createEncodingBindingReader(snapshot, context)(requested, selection?.originalDiscArchiveId);
    const reasons = [...(readiness?.blockingReasons ?? [])];
    if (!readiness && selection) {
      reasons.push(unreadableEncodingBinding);
    } else if (readiness?.discSelectionId != null && readiness.discSelectionId !== job.discSelectionId) {
      reasons.push(encodeJobBindingMismatch);
    } else if (readiness?.discSelectionId == null && reasons.length === 0) {
      reasons.push({
        code: "ENCODE_JOB_BINDING_UNAVAILABLE",
        message: "No current binding matches this Encode Job's original playback and Media Item.", details: {},
      });
    }
    const [profile] = snapshot.encodingProfiles.list({ ids: [job.encodingProfileId] });
    if (!profile || !isQueueEligibleProfile(profile)) {
      reasons.push(unavailableEncodingProfile(job.encodingProfileId));
    }
    const availability = encodeRequeueAvailability(snapshot, job, input.mediaLibraryPath);
    reasons.push(...availability.blockingReasons.map((reason) => ({ ...reason, details: {} })));
    const replacesOutput = job.status === "completed" || job.replaceExistingOutput;
    return {
      schemaVersion: 1,
      encodeJobId: job.id,
      status: job.status,
      revision: encodeRequeueRevision(job),
      replacesOutput,
      outputPath: replacesOutput ? job.outputPath : null,
      acknowledgementRequired: replacesOutput,
      bindingId: readiness?.current?.bindingId ?? null,
      completedRevisionId: readiness?.current?.completedRevisionId ?? null,
      current: readiness?.current ?? null,
      expectedSourceDecision: readiness?.current?.expectedSourceDecision ?? null,
      available: reasons.length === 0,
      blockingReasons: reasons,
    };
  });
  const context = { originalsLibraryPath: input.originalsLibraryPath ?? "", ownership };
  const initial = read(context);
  const verified = await observeEncodingCheckpoints(access, context, [initial.current]);
  return verified === context ? initial : read(verified);
}

export function cancelEncodeJob(
  access: DataAccess,
  input: { encodeJobId: unknown; mutationKey: unknown },
): EncodeJob {
  return access.encodeJobs.requestCancellation(
    requiredEncodeId(input.encodeJobId) as EncodeJobId,
    parseMutationKey(input.mutationKey),
  );
}

export function serializeJob(job: EncodeJob) {
  return {
    id: job.id,
    discSelectionId: job.discSelectionId,
    catalogBinding: job.catalogBinding ?? null,
    encodingProfileId: job.encodingProfileId,
    outputPath: job.outputPath,
    status: job.status,
    priority: job.priority,
    progressPhase: job.progressPhase,
    progressPercent: job.progressPercent,
    progressEtaSeconds: job.progressEtaSeconds,
    claimedAt: job.claimedAt?.toISOString() ?? null,
    startedAt: job.startedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? null,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}

function outputPathSelectionQualifier(
  selection: DiscSelection,
  label: string | null,
  hasMultipleSelections: boolean,
): string | null {
  if (!hasMultipleSelections) {
    return null;
  }
  const description = label?.trim() ||
    discSelectionSourceDescription(selection.sourceIdentity);
  return `${description} ${selection.id.slice(-8)}`;
}

export function readQueueOptions(
  access: DataAccess,
  selectionOffset: number,
  profileOffset: number,
  mediaLibraryPath: string,
  historyGroup: EncodeQueueHistoryGroup,
  query?: string,
  encodingProfileId?: EncodingProfileId,
  getOriginals?: () => string,
) {
  return access.readConsistentSnapshot((snapshot) => {
    if (encodingProfileId !== undefined) {
      requireQueueEligibleProfile(snapshot, encodingProfileId);
    }
    const candidates = snapshot.archivePlayback.listEncodingCandidates();
    const decisions = new Map<string, NonNullable<ReturnType<typeof parseEncodeSourceDecision>>>();
    const resolve = candidates.some(({ savedRescue }) => savedRescue)
      ? createEncodingBindingReader(snapshot, { ownership: defaultArchiveImageOwnership, originalsLibraryPath: getOriginals?.() ?? "" })
      : null;
    const bindings = candidates.filter((candidate) => {
      if (!candidate.savedRescue) return true;
      const result = resolve!(candidate);
      const decision = result.current?.expectedSourceDecision;
      if (!decision || result.blockingReasons.length > 0) return false;
      decisions.set(candidate.bindingId, decision);
      return true;
    });
    const bindingsById = new Map(bindings.map((binding) => [binding.bindingId, binding]));
    const selectionPage = snapshot.encodeJobs.listQueueDiscSelections({
      bindings,
      historyGroup,
      encodingProfileId,
      query,
      limit: ENCODE_SELECTION_PAGE_SIZE,
      offset: selectionOffset,
    });
    const selections = selectionPage.selections.map(({ selection }) => selection);
    const eligibleProfiles: EncodingProfile[] = [];
    for (
      let offset = 0;
      eligibleProfiles.length <= profileOffset + ENCODE_PROFILE_PAGE_SIZE;
      offset += ENCODE_PROFILE_PAGE_SIZE
    ) {
      const batch = snapshot.encodingProfiles.list({
        mediaDomain: "dvd_video",
        activeOnly: true,
        limit: ENCODE_PROFILE_PAGE_SIZE,
        offset,
      });
      eligibleProfiles.push(...batch.filter(isQueueEligibleProfile));
      if (batch.length < ENCODE_PROFILE_PAGE_SIZE) break;
    }
    const profileRecords = eligibleProfiles.slice(
      profileOffset,
      profileOffset + ENCODE_PROFILE_PAGE_SIZE + 1,
    );
    const hasNextProfile = profileRecords.length > ENCODE_PROFILE_PAGE_SIZE;
    const profiles = profileRecords.slice(0, ENCODE_PROFILE_PAGE_SIZE);
    const mediaItemIds = [
      ...new Set(selections.map((selection) => selection.mediaItemId)),
    ];
    const mediaItems = readMediaItemsWithAncestors(
      snapshot.catalog,
      mediaItemIds,
    );
    const mediaItemsById = new Map(mediaItems.map((item) => [item.id, item]));
    const mediaItemIdsWithMultipleSelections = new Set(
      snapshot.catalog.listMediaItemMaintenance({ ids: mediaItemIds })
        .filter((item) => item.discSelectionReferenceCount > 1)
        .map((item) => item.mediaItemId),
    );
    return {
      historyGroup,
      query: query ?? "",
      counts: selectionPage.counts,
      selections: selectionPage.selections.map((queueSelection) => {
        const selection = queueSelection.selection;
        const { bindingId, completedRevisionId, label, sourceDescription } = bindingsById.get(queueSelection.bindingId!)!;
        const recovery = snapshot.catalog.findArchiveRecovery(
          selection.originalDiscArchiveId,
        );
        const recoveryConflict = recovery?.work === null ||
            recovery === null
          ? null
          : {
            ...ENCODE_WORK_CONFLICT,
            current: createEncodeWorkConflictCurrent(
              recovery,
              snapshot.encodeJobs.listActiveWorkForArchive(recovery.originalDiscArchiveId),
            ),
          };
        const mediaItem = mediaItemsById.get(selection.mediaItemId);
        const priorCompletedJob = queueSelection.priorCompletedJob;
        const priorCompletedProfile = queueSelection.priorCompletedProfile;
        const logicalJob = queueSelection.logicalJob;
        const suggestedOutputPath = mediaItem === undefined
          ? null
          : suggestedMediaOutputPath({
            item: mediaItem,
            mediaItemsById,
            mediaLibraryPath,
            selectionQualifier: outputPathSelectionQualifier(
              selection, label,
              mediaItemIdsWithMultipleSelections.has(selection.mediaItemId),
            ),
          });
        const requeue = logicalJob === null ? null :
          snapshot.encodeJobs.find(logicalJob.id);
        const suggestedPathReserved = suggestedOutputPath !== null &&
          snapshot.encodeJobs.hasReservedOutputPath(suggestedOutputPath);
        const enqueueRequiredInputs = [
          "mutationKey", "bindingId", "completedRevisionId", "encodingProfileId", "outputPath",
        ];
        const expectedSourceDecision = decisions.get(bindingId);
        if (expectedSourceDecision) enqueueRequiredInputs.push("expectedSourceDecision");
        const unavailableAction = (
          name: "enqueue" | "requeue",
          requiredInputs: string[],
          reason: string,
        ) => ({
          name,
          eligible: false,
          requiredInputs,
          reason,
          blockingReasons: [{ code: "INVALID_TRANSITION", message: reason }],
        });
        const queueAction = recoveryConflict !== null
          ? {
            name: logicalJob === null ? "enqueue" as const : "requeue" as const,
            eligible: false,
            requiredInputs: logicalJob === null
              ? enqueueRequiredInputs
              : ["mutationKey", "encodeJobId", "bindingId", "completedRevisionId"],
            reason: recoveryConflict.message,
            blockingReasons: [recoveryConflict],
          }
          : encodingProfileId === undefined
          ? unavailableAction(
            "enqueue", enqueueRequiredInputs, "Select an Encoding Profile.",
          )
          : logicalJob !== null
            ? { name: "requeue", ...(
              requeue === null
                ? unavailableAction(
                  "requeue",
                  ["mutationKey", "encodeJobId", "bindingId", "completedRevisionId"],
                  "Encode Job is unavailable.",
                )
                : encodeRequeueAvailability(snapshot, requeue, mediaLibraryPath)
            ) }
            : suggestedOutputPath === null
              ? unavailableAction(
                "enqueue",
                enqueueRequiredInputs,
                "A valid output path is unavailable.",
              )
              : suggestedPathReserved
                ? {
                  name: "enqueue",
                  eligible: false,
                  requiredInputs: enqueueRequiredInputs,
                  reason: "Suggested output path is reserved; choose another path.",
                  blockingReasons: [{
                    code: "INVALID_TRANSITION",
                    message: "Suggested output path is reserved; choose another path.",
                  }],
                  alternate: {
                    name: "enqueue-with-output-path",
                    eligible: true,
                    requiredInputs: enqueueRequiredInputs,
                    reason: "Choose an unreserved output path inside the media library.",
                    blockingReasons: [],
                  },
                }
              : {
                name: "enqueue",
                eligible: true,
                requiredInputs: enqueueRequiredInputs,
                reason: null,
                blockingReasons: [],
              };
        return {
          id: selection.id,
          bindingId,
          completedRevisionId,
          mediaItemId: selection.mediaItemId,
          mediaTitle: mediaItem?.title ?? "Unknown Media Item",
          mediaYear: mediaItem?.year ?? null,
          sourceDescription,
          ...(expectedSourceDecision ? { expectedSourceDecision } : {}),
          ...(recoveryConflict === null
            ? {}
            : { currentWork: recoveryConflict.current }),
          hasCompletedEncode: queueSelection.hasCompletedEncode,
          priorCompletedJob:
            priorCompletedJob === null || priorCompletedProfile === null
              ? null
              : {
                id: priorCompletedJob.id,
                status: priorCompletedJob.status,
                profile: {
                  id: priorCompletedProfile.id,
                  displayName: priorCompletedProfile.displayName,
                  version: priorCompletedProfile.version,
                },
              },
          logicalJob: logicalJob === null
            ? null
            : {
              id: logicalJob.id,
              encodingProfileId: logicalJob.encodingProfileId,
              outputPath: logicalJob.outputPath,
              status: logicalJob.status,
              queueAvailable: queueAction.eligible,
            },
          suggestedOutputPath,
          queueAction,
        };
      }),
      profiles: profiles.map((profile) => ({
        id: profile.id,
        displayName: profile.displayName,
        version: profile.version,
      })),
      page: {
        offset: selectionOffset,
        limit: ENCODE_SELECTION_PAGE_SIZE,
        total: selectionPage.total,
        hasPrevious: selectionOffset > 0,
        hasNext: selectionOffset + selections.length < selectionPage.total,
      },
      profilePage: {
        offset: profileOffset,
        limit: ENCODE_PROFILE_PAGE_SIZE,
        hasPrevious: profileOffset > 0,
        hasNext: hasNextProfile,
      },
    };
  });
}

export async function resolveQueueLogicalJobs(
  access: DataAccess,
  bindings: readonly EncodeCatalogBinding[],
  encodingProfileId: EncodingProfileId,
  mediaLibraryPath: string,
  originalsLibraryPath: string,
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  const read = (context: EncodeSourceContext) => access.readConsistentSnapshot((snapshot) => {
    requireSchedulingProfile(snapshot, encodingProfileId);
    const resolve = createEncodingBindingReader(snapshot, context);
    const resolutions = new Map<string, ReturnType<typeof resolve>>();
    const results = bindings.map((pair) => {
      const key = JSON.stringify([pair.bindingId, pair.completedRevisionId]);
      const resolution = resolutions.get(key) ?? resolve(pair);
      resolutions.set(key, resolution);
      return { pair, ...resolution };
    });
    const jobs = snapshot.encodeJobs.resolveQueueLogicalJobs({
      discSelectionIds: results.flatMap(({ discSelectionId, blockingReasons }) =>
        discSelectionId !== null && blockingReasons.length === 0 ? [discSelectionId] : []),
      encodingProfileId,
    });
    const jobsBySelection = new Map(jobs.map(({ discSelectionId, logicalJob }) => [discSelectionId, {
      logicalJob,
      outputBlocker: logicalJob?.queueAvailable
        ? encodeRequeueDestinationBlocker(snapshot, logicalJob, mediaLibraryPath) : null,
    }]));
    return results.map(({ pair, current, discSelectionId, blockingReasons }) => {
      const resolvedJob = discSelectionId === null || blockingReasons.length > 0
        ? undefined : jobsBySelection.get(discSelectionId);
      const { logicalJob = null, outputBlocker } = resolvedJob ?? {};
      return {
        ...pair, current,
        logicalJob: outputBlocker && logicalJob ? { ...logicalJob, queueAvailable: false } : logicalJob,
        blockingReasons: outputBlocker ? [...blockingReasons, { ...outputBlocker, details: {} }] : blockingReasons,
      };
    });
  });
  const context = { originalsLibraryPath, ownership };
  const initial = read(context);
  const verified = await observeEncodingCheckpoints(access, context, initial.map(({ current }) => current));
  return verified === context ? initial : read(verified);
}

export type EncodeQueueBindingResolution = Awaited<ReturnType<typeof resolveQueueLogicalJobs>>[number];

export async function inspectEncodingReadinessWithBindings(
  access: DataAccess,
  archiveId: string,
  originalsLibraryPath: string,
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  const historical = await inspectEncodingReadiness(access, archiveId, originalsLibraryPath, ownership);
  const checkpoint = historical.applicable ? historical.current.checkpoint : null;
  const context: EncodeSourceContext = { originalsLibraryPath, ownership };
  if (checkpoint?.verified) {
    context.observations = new Map([[encodeCheckpointKey(historical.current.originalDiscArchiveId, checkpoint), "verified"]]);
  }
  const catalog = access.readConsistentSnapshot((snapshot) => {
    const source = snapshot.archivePlayback.readEncodingSource(historical.current.originalDiscArchiveId);
    if (!source) return { current: null, blockingReasons: [unreadableEncodingBinding], bindings: [] };
    const describe = describeEncodingBindings(snapshot, source, context);
    const summary = describe();
    return {
      current: summary.current,
      blockingReasons: summary.blockingReasons,
      bindings: source.playback.items.map((binding) => {
        const { current, blockingReasons } = describe(binding);
        return { current, blockingReasons };
      }),
    };
  });
  return { ...historical, catalog };
}
