import {
  createEncodeWorkConflictCurrent,
  DomainInvariantError,
  discSelectionSourceDescription,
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
  createEncodingBindingReader, InvalidEncodeJobInputError, parseEncodeBinding,
  readEncodingBindingReadiness, requiredEncodeId, requireEligibleEncodingBinding,
} from "./encode-binding.js";
import { parseEncodeSourceDecision } from "./encode-source-decision.js";
import { readMediaItemsWithAncestors } from "./media-item-ancestor-context.js";
import { mediaOutputPath, suggestedMediaOutputPath } from "./media-output-path.js";
import { parseMutationKey } from "./mutation-key.js";
import { encodeRequeueAvailability } from "./operations.js";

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
    throw new DomainInvariantError("Encode Jobs require an active DVD video Encoding Profile with supported settings.");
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

export function parseEncodeEnqueueInput(
  mediaLibraryPath: string,
  input: FreshEncodeInput & { encodingProfileId: unknown },
) {
  const catalogBinding = parseEncodeBinding(input);
  const encodingProfileId = requiredEncodeId(input.encodingProfileId) as EncodingProfileId;
  const outputPath = mediaOutputPath(input.outputPath, mediaLibraryPath);
  const priority = input.priority ?? 0;
  if (outputPath === null || !Number.isSafeInteger(priority)) {
    throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
  }
  const expectedSourceDecision = parseEncodeSourceDecision(input.expectedSourceDecision);
  return {
    catalogBinding, encodingProfileId, outputPath, priority: priority as number,
    mutationKey: parseMutationKey(input.mutationKey), expectedSourceDecision,
  };
}

export function enqueueEncodeJob(
  access: DataAccess,
  mediaLibraryPath: string,
  input: FreshEncodeInput & { encodingProfileId: unknown },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
): EncodeJob {
  const parsed = parseEncodeEnqueueInput(mediaLibraryPath, input);
  const { catalogBinding, encodingProfileId, expectedSourceDecision } = parsed;
  const replay = access.encodeJobs.replayEnqueue(parsed);
  if (replay) return replay;
  const assertBinding = (expectedSelectionId?: DiscSelectionId) => access.readConsistentSnapshot((snapshot) => {
    const read = createEncodingBindingReader(snapshot, { ownership, originalsLibraryPath: input.originalsLibraryPath ?? "" });
    const selectionId = requireEligibleEncodingBinding(read(catalogBinding), expectedSourceDecision, expectedSelectionId);
    requireSchedulingProfile(snapshot, encodingProfileId);
    return selectionId;
  });
  const discSelectionId = assertBinding();
  return access.encodeJobs.enqueue({ ...parsed, discSelectionId }, () => assertBinding(discSelectionId));
}

export function requeueEncodeJob(
  access: DataAccess,
  mediaLibraryPath: string,
  input: FreshEncodeInput & {
    encodeJobId: unknown;
    expectedRevision?: unknown;
    acknowledgeReplacement?: unknown;
  },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
): EncodeJob {
  const encodeJobId = requiredEncodeId(input.encodeJobId) as EncodeJobId;
  const catalogBinding = parseEncodeBinding(input);
  const outputPath = input.outputPath === undefined
    ? undefined : mediaOutputPath(input.outputPath, mediaLibraryPath);
  if (outputPath === null ||
    (input.priority !== undefined && !Number.isSafeInteger(input.priority))) {
    throw new InvalidEncodeJobInputError("Invalid Encode Job output path or priority");
  }
  const options = {
    catalogBinding,
    outputPath,
    priority: input.priority as number | undefined,
    mutationKey: parseMutationKey(input.mutationKey),
    expectedRevision: typeof input.expectedRevision === "string" ? input.expectedRevision : undefined,
    acknowledgeReplacement: input.acknowledgeReplacement === true,
    expectedSourceDecision: parseEncodeSourceDecision(input.expectedSourceDecision),
  };
  const replay = access.encodeJobs.replayRequeue(encodeJobId, options);
  if (replay) return replay;
  return access.encodeJobs.requeue(encodeJobId, { ...options, assertSourceDecision: () => {
    access.readConsistentSnapshot((snapshot) => {
      const job = snapshot.encodeJobs.find(encodeJobId);
      if (!job) throw new RecordNotFoundError("Encode Job", encodeJobId);
      const [selection] = snapshot.catalog.listDiscSelections({ ids: [job.discSelectionId], includeHistorical: true });
      const read = createEncodingBindingReader(snapshot, { ownership, originalsLibraryPath: input.originalsLibraryPath ?? "" });
      requireEligibleEncodingBinding(
        read(catalogBinding, selection?.originalDiscArchiveId), options.expectedSourceDecision, job.discSelectionId,
      );
      requireSchedulingProfile(snapshot, job.encodingProfileId);
      if (outputPath === undefined && mediaOutputPath(job.outputPath, mediaLibraryPath) === null) {
        throw new InvalidEncodeJobInputError("Invalid Encode Job output path");
      }
    });
  } });
}

export function previewEncodeRequeue(
  access: DataAccess,
  input: { encodeJobId: unknown; originalsLibraryPath?: string },
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  const encodeJobId = requiredEncodeId(input.encodeJobId) as EncodeJobId;
  return access.readConsistentSnapshot((snapshot) => {
    const job = snapshot.encodeJobs.find(encodeJobId);
    if (job === null) throw new RecordNotFoundError("Encode Job", encodeJobId);
    const [selection] = snapshot.catalog.listDiscSelections({ ids: [job.discSelectionId], includeHistorical: true });
    const source = selection && snapshot.archivePlayback.readEncodingSource(selection.originalDiscArchiveId);
    const binding = source && source.playback.items.find(({ id }) => source.selectionIdsByBinding.get(id) === job.discSelectionId);
    const readiness = source && readEncodingBindingReadiness(snapshot, source, binding, {
      originalsLibraryPath: input.originalsLibraryPath ?? "", ownership,
    });
    const reasons = [...(readiness?.blockingReasons ?? [])];
    if (!binding && reasons.length === 0) {
      reasons.push({ code: "ENCODE_JOB_BINDING_UNAVAILABLE",
        message: "No current binding matches this Encode Job's original playback and Media Item.", details: {} });
    }
    const [profile] = snapshot.encodingProfiles.list({ ids: [job.encodingProfileId] });
    if (!profile || !isQueueEligibleProfile(profile)) {
      reasons.push({ code: "ENCODING_PROFILE_UNAVAILABLE", message: "The original Encoding Profile is unavailable.", details: {} });
    }
    const availability = encodeRequeueAvailability(snapshot, job, true);
    reasons.push(...availability.blockingReasons.map((reason) => ({ ...reason, details: {} })));
    const replacesOutput = job.status === "completed" || job.replaceExistingOutput;
    return {
      encodeJobId: job.id,
      status: job.status,
      revision: job.updatedAt.toISOString(),
      replacesOutput,
      outputPath: replacesOutput ? job.outputPath : null,
      acknowledgementRequired: replacesOutput,
      bindingId: binding?.id ?? null,
      completedRevisionId: source?.playback.expected.completedRevisionId ?? null,
      current: readiness?.current ?? null,
      expectedSourceDecision: readiness?.current.expectedSourceDecision ?? null,
      available: reasons.length === 0,
      blockingReasons: reasons,
    };
  });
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
  hasMultipleSelections: boolean,
): string | null {
  if (!hasMultipleSelections) {
    return null;
  }
  const description = selection.label?.trim() ||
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
) {
  return access.readConsistentSnapshot((snapshot) => {
    if (encodingProfileId !== undefined) {
      requireQueueEligibleProfile(snapshot, encodingProfileId);
    }
    const bindings = snapshot.archivePlayback.listEncodingCandidates();
    const pairs = new Map(bindings.map(({ discSelectionId, ...pair }) => [discSelectionId, pair]));
    const selectionPage = snapshot.encodeJobs.listQueueDiscSelections({
      discSelectionIds: [...pairs.keys()],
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
              selection,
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
                : encodeRequeueAvailability(snapshot, requeue, true)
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
          ...pairs.get(selection.id)!,
          mediaItemId: selection.mediaItemId,
          mediaTitle: mediaItem?.title ?? "Unknown Media Item",
          mediaYear: mediaItem?.year ?? null,
          sourceDescription: discSelectionSourceDescription(
            selection.sourceIdentity,
          ),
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
              queueAvailable: logicalJob.queueAvailable,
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

export function resolveQueueLogicalJobs(
  access: DataAccess,
  bindings: readonly EncodeCatalogBinding[],
  encodingProfileId: EncodingProfileId,
  originalsLibraryPath: string,
  ownership: ArchiveImageOwnership = defaultArchiveImageOwnership,
) {
  return access.readConsistentSnapshot((snapshot) => {
    requireQueueEligibleProfile(snapshot, encodingProfileId);
    const resolve = createEncodingBindingReader(snapshot, { originalsLibraryPath, ownership });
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
    const jobsBySelection = new Map(jobs.map(({ discSelectionId, logicalJob }) => [discSelectionId, logicalJob]));
    return results.map(({ pair, current, discSelectionId, blockingReasons }) => ({
      ...pair, current, blockingReasons,
      logicalJob: discSelectionId === null || blockingReasons.length > 0
        ? null : jobsBySelection.get(discSelectionId) ?? null,
    }));
  });
}

export type EncodeQueueBindingResolution = ReturnType<typeof resolveQueueLogicalJobs>[number];
