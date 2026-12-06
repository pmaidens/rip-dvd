import { createHash } from "node:crypto";

import {
  archiveDamageBindings,
  type ArchiveDamageReviewScope,
  type ArchivePlaybackSnapshot,
  type ConsistentReadAccess,
  DomainInvariantError,
  MAX_DVD_TITLES,
  RecordNotFoundError,
  type DataAccess,
  type ArchiveRecoveryAttemptId,
  type ArchiveRecoveryId,
  type DiscSelectionId,
  type DiscSelection,
  type DvdTitleDamageAssessmentItem,
  type DvdTitleDamageAcceptancePreviewDecisionInput,
  type DvdTitleIdentityId,
  type DvdTitleIdentityReviewSetItem,
  type EncodeJob,
  type MediaItem,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";

import {
  describeCatalogReviewWorkflow,
  type CatalogReviewWorkflow,
  type CatalogReviewWorkflowAction,
  type CatalogReviewWorkflowReason,
} from "./catalog-review-workflow.js";
import { createDvdTitleDamageAcceptancePreviewToken } from
  "./dvd-title-damage-acceptance-preview-token.js";
import { readMediaItemsWithAncestors } from
  "./media-item-ancestor-context.js";

const MAX_EXCLUSIONS = MAX_DVD_TITLES;
const MAX_AFFECTED_ENCODE_JOBS = MAX_DVD_TITLES * 8;

export class InvalidDvdTitleDamageAcceptancePreviewInputError extends Error {}

function parsePreviewInput(value: unknown): {
  excludedTitleIdentityIds: unknown;
  mainFeatureResolutions: unknown;
} {
  if (
    typeof value !== "object" || value === null || Array.isArray(value)
  ) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "Title Damage Acceptance preflight input must be an object.",
    );
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) =>
    key !== "excludedTitleIdentityIds" && key !== "mainFeatureResolutions"
  )) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "Title Damage Acceptance preflight input contains an unknown field.",
    );
  }
  return {
    excludedTitleIdentityIds: record.excludedTitleIdentityIds,
    mainFeatureResolutions: record.mainFeatureResolutions,
  };
}

function parseExcludedTitleIdentityIds(
  value: unknown,
): readonly DvdTitleIdentityId[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_EXCLUSIONS) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      `excludedTitleIdentityIds must be an array with at most ${MAX_EXCLUSIONS} entries.`,
    );
  }
  const ids = value.map((candidate) => {
    if (
      typeof candidate !== "string" || candidate.length === 0 ||
      candidate.length > 128
    ) {
      throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
        "Each excluded Title Identity must be a non-empty string.",
      );
    }
    return candidate as DvdTitleIdentityId;
  });
  if (new Set(ids).size !== ids.length) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "Excluded Title Identities must be unique.",
    );
  }
  return [...ids].sort();
}

interface MainFeatureResolution {
  discSelectionId: DiscSelectionId;
  titleIdentityId: DvdTitleIdentityId;
}

function parseMainFeatureResolutions(value: unknown): MainFeatureResolution[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DVD_TITLES) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      `mainFeatureResolutions must be an array with at most ${MAX_DVD_TITLES} entries.`,
    );
  }
  const resolutions = value.map((candidate) => {
    if (
      typeof candidate !== "object" || candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
        "Each main-feature resolution must identify one Disc Selection and Title Identity.",
      );
    }
    const record = candidate as Record<string, unknown>;
    if (
      Object.keys(record).some((key) =>
        key !== "discSelectionId" && key !== "titleIdentityId"
      ) || typeof record.discSelectionId !== "string" ||
      record.discSelectionId.length === 0 ||
      record.discSelectionId.length > 128 ||
      typeof record.titleIdentityId !== "string" ||
      record.titleIdentityId.length === 0 ||
      record.titleIdentityId.length > 128
    ) {
      throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
        "Each main-feature resolution must identify one Disc Selection and Title Identity.",
      );
    }
    return {
      discSelectionId: record.discSelectionId as DiscSelectionId,
      titleIdentityId: record.titleIdentityId as DvdTitleIdentityId,
    };
  });
  if (new Set(resolutions.map(({ discSelectionId }) => discSelectionId)).size !==
      resolutions.length) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "Each main-feature Disc Selection may be resolved only once.",
    );
  }
  return resolutions.sort((left, right) =>
    left.discSelectionId.localeCompare(right.discSelectionId)
  );
}

function actionFor(
  actions: readonly CatalogReviewWorkflowAction[],
): CatalogReviewWorkflowAction {
  const action = actions.find((candidate) =>
    candidate.action === "damage_decision"
  );
  if (action === undefined) {
    throw new DomainInvariantError(
      "Catalog Review workflow is missing Title Damage Acceptance preflight availability",
    );
  }
  return action;
}

export function archiveDamageWorkflowReasons(workflow: CatalogReviewWorkflow) {
  return actionFor(workflow.actions).reasons.filter(({ code }) => code !== "MAPPING_REVIEW_REQUIRED" && code !== "SELECTION_UNIDENTIFIED");
}

export function archiveDamageBindingReasons(playback: Pick<ArchivePlaybackSnapshot, "expected" | "items">) {
  if (!playback.expected.completedRevisionId) return [{
    code: "CATALOGING_INCOMPLETE", message: "Complete the Disc Catalog before recording a damage decision.",
  }];
  if (!playback.items.length || playback.items.some(({ playback, proof }) => !playback || proof?.kind !== "title_identity")) return [{
    code: "PLAYBACK_BINDING_UNRESOLVED", message: "Prove the playback path for every mapped selection before reviewing damage.",
  }];
  return [];
}

function uniqueReasons(
  reasons: readonly CatalogReviewWorkflowReason[],
): CatalogReviewWorkflowReason[] {
  const seen = new Set<string>();
  return reasons.filter(({ code }) => {
    if (seen.has(code)) return false;
    seen.add(code);
    return true;
  });
}

function orderedReasons(
  reasons: readonly CatalogReviewWorkflowReason[],
  recoveryState:
    | NonNullable<CatalogReviewWorkflow["current"]["recovery"]>["state"]
    | null,
): CatalogReviewWorkflowReason[] {
  const priority: Partial<Record<
    CatalogReviewWorkflowReason["code"],
    number
  >> = {
    ARCHIVE_NOT_SAVED: 0,
    CONSISTENCY_FAULT: 0,
    RECOVERY_ACTIVE: recoveryState === "running" ? 1 : 3,
    RECOVERY_STOPPING: 1,
    ASSESSMENT_PENDING: 2,
    ASSESSMENT_OUTDATED: 2,
    CATALOG_REVIEW_ARCHIVE_ONLY: 3,
    MAPPING_REVIEW_REQUIRED: 3,
    SELECTION_UNIDENTIFIED: 3,
  };
  return reasons.map((reason, index) => ({ reason, index })).sort(
    (left, right) =>
      (priority[left.reason.code] ?? 3) -
        (priority[right.reason.code] ?? 3) || left.index - right.index,
  ).map(({ reason }) => reason);
}

function assessmentRequiresAcknowledgement(
  assessment: DvdTitleDamageAssessmentItem,
): boolean {
  return assessment.mappingCoverage.state !== "complete" ||
    assessment.unrecoveredUniqueSourceSectorCount > 0 ||
    assessment.sourceContinuityRiskSectorCount > 0;
}

function orderedCurrentItems(
  items: readonly DvdTitleIdentityReviewSetItem[],
): DvdTitleIdentityReviewSetItem[] {
  return items.filter((item) => item.presentAtCurrentCheckpoint).sort(
    (left, right) =>
      left.observation.displayTitleNumber -
        right.observation.displayTitleNumber ||
      left.observation.angleNumber - right.observation.angleNumber ||
      left.titleIdentityId.localeCompare(right.titleIdentityId),
  );
}

function mediaItemView(
  item: MediaItem,
  mediaItemById: ReadonlyMap<MediaItem["id"], MediaItem>,
) {
  const season = item.kind === "episode" && item.parentId !== null
    ? mediaItemById.get(item.parentId) ?? null
    : null;
  const tvShow = season?.kind === "season" && season.parentId !== null
    ? mediaItemById.get(season.parentId) ?? null
    : null;
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    year: item.year,
    seasonNumber: item.seasonNumber,
    episodeNumber: item.episodeNumber,
    episodicContext: item.kind === "episode"
      ? {
        tvShow: tvShow?.kind === "tv_show"
          ? {
            id: tvShow.id,
            title: tvShow.title,
            year: tvShow.year,
          }
          : null,
        season: season?.kind === "season"
          ? {
            id: season.id,
            title: season.title,
            year: season.year,
            seasonNumber: season.seasonNumber,
          }
          : null,
      }
      : null,
  };
}

function affectedWorkView(job: EncodeJob) {
  return {
    id: job.id,
    discSelectionId: job.discSelectionId,
    status: job.status,
  };
}

function resolvedMappingSourceIdentity(
  item: DvdTitleIdentityReviewSetItem,
  selection: DiscSelection,
) {
  const { observation } = item;
  return {
    resolution: "title_identity_binding" as const,
    displayTitleNumber: observation.displayTitleNumber,
    navigation: observation.navigation,
    selectedPath: observation.selectedPath,
    angleNumber: observation.angleNumber,
    angleCount: observation.angleCount,
    chapterStart: selection.sourceIdentity.kind === "dvd_chapters"
      ? selection.sourceIdentity.chapterStart
      : observation.chapterStart,
    chapterEnd: selection.sourceIdentity.kind === "dvd_chapters"
      ? selection.sourceIdentity.chapterEnd
      : observation.chapterEnd,
    chapterCount: observation.chapterCount,
    sourceExtents: observation.sourceExtents,
  };
}

function evidenceIdentity(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface ArchiveReviewDamagePreviewOptions {
  readPlayback(snapshot: ConsistentReadAccess): ArchivePlaybackSnapshot;
  operator: string;
  mainFeatureResolutions: ArchiveDamageReviewScope["mainFeatureResolutions"];
}

export function previewDvdTitleDamageAcceptance(
  access: DataAccess,
  archiveId: OriginalDiscArchiveId,
  input: unknown = {},
  archiveReview?: ArchiveReviewDamagePreviewOptions,
) {
  const parsedInput = parsePreviewInput(input);
  const excludedTitleIdentityIds = parseExcludedTitleIdentityIds(
    parsedInput.excludedTitleIdentityIds,
  );
  const mainFeatureResolutions = parseMainFeatureResolutions(
    parsedInput.mainFeatureResolutions,
  );
  const { preview, decisionInput } = access.readConsistentSnapshot((snapshot) =>
    readDvdTitleDamageAcceptancePreview(snapshot, archiveId, excludedTitleIdentityIds, mainFeatureResolutions, archiveReview));
  if (decisionInput) access.catalog.recordDvdTitleDamageAcceptancePreviewDecision(decisionInput);
  return preview;
}

function readDvdTitleDamageAcceptancePreview(
  snapshot: ConsistentReadAccess,
  archiveId: OriginalDiscArchiveId,
  excludedTitleIdentityIds: readonly DvdTitleIdentityId[],
  mainFeatureResolutions: readonly MainFeatureResolution[],
  archiveReview?: ArchiveReviewDamagePreviewOptions,
) {
  if (!snapshot.catalog.listOriginalDiscArchives({ ids: [archiveId] }).length) {
    throw new RecordNotFoundError("Original Disc Archive", archiveId);
  }
  const playback = archiveReview?.readPlayback(snapshot);
  const workflow = describeCatalogReviewWorkflow(snapshot, archiveId);
  if (workflow === null) {
    return { decisionInput: null, preview: {
      schemaVersion: 1 as const,
      evidenceFormat: null,
      available: false as const,
      previewToken: null,
      action: {
        available: false,
        reasons: [{
          code: "UNSUPPORTED_EVIDENCE_FORMAT",
          message:
            "Title Damage Acceptance preflight requires dvd-recovery-evidence-v1.",
          details: { originalDiscArchiveId: archiveId },
        }],
        expectedInputs: [
          "excludedTitleIdentityIds",
          "mainFeatureResolutions",
        ],
      },
      current: null,
      reviewSetIdentity: null,
      catalogMappingProjectionId: null,
      assessmentIdentity: null,
      reviewedContentIdentity: null,
      allContent: [],
      reviewedContent: [],
      exclusions: [],
      mainFeatureChoices: [],
      unresolvedSelections: [],
      assessmentSnapshot: null,
      acknowledgementRequired: false,
      affectedWork: [],
      damagePreview: {
        required: false,
        available: false,
        reasons: [{
          code: "DAMAGE_PREVIEW_UNAVAILABLE",
          message: "Damage Preview is optional and is not available in this slice.",
        }],
      },
    } };
  }

  const reviewSet = snapshot.catalog.readDvdTitleIdentityReviewSet(archiveId);
  const titleDamage = snapshot.dvdTitleDamageAssessments.inspect(archiveId);
  const selections = snapshot.catalog.listDiscSelections({ originalDiscArchiveId: archiveId, limit: MAX_DVD_TITLES });
  const mediaItems = readMediaItemsWithAncestors(snapshot.catalog, selections.map((selection) => selection.mediaItemId));
  const currentItems = reviewSet === null
    ? []
    : orderedCurrentItems(reviewSet.items);
  const archiveReviewScope = archiveReview && playback && {
    expected: playback.expected,
    bindings: archiveDamageBindings(playback.items),
    mainFeatureResolutions: archiveReview.mainFeatureResolutions,
    priorDecisionId: playback.reviewEvidence.titleDamage?.latestDecisionId ?? null,
  };
  const currentIdentityIds = new Set(currentItems.map((item) =>
    item.titleIdentityId
  ));
  const unknownExclusions = excludedTitleIdentityIds.filter((id) =>
    !currentIdentityIds.has(id)
  );
  if (unknownExclusions.length > 0) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "An excluded Title Identity is not in the current complete review set.",
    );
  }
  const mainFeatureSelections = selections.filter((selection) =>
    selection.sourceIdentity.kind === "main_feature"
  );
  const mainFeatureSelectionIds = new Set(mainFeatureSelections.map((selection) =>
    selection.id
  ));
  const invalidMainFeatureResolutions = mainFeatureResolutions.filter(
    (resolution) =>
      !mainFeatureSelectionIds.has(resolution.discSelectionId) ||
      !currentIdentityIds.has(resolution.titleIdentityId),
  );
  if (invalidMainFeatureResolutions.length > 0) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "A main-feature resolution does not match a current active Disc Selection and Title Identity.",
    );
  }
  const excluded = new Set(excludedTitleIdentityIds);
  const mainFeatureResolutionBySelectionId = new Map(
    mainFeatureResolutions.map((resolution) => [
      resolution.discSelectionId,
      resolution.titleIdentityId,
    ]),
  );
  const selectionById = new Map(selections.map((selection) => [
    selection.id,
    selection,
  ]));
  const mediaItemById = new Map(mediaItems.map((item) => [item.id, item]));
  const currentAssessment = titleDamage.state === "current"
    ? titleDamage.assessment
    : null;
  const assessmentByIdentity = new Map(
    (currentAssessment?.items ?? []).map((item) => [
      item.titleIdentityId,
      item,
    ]),
  );
  const bindings = archiveReviewScope?.bindings;
  if (archiveReviewScope?.mainFeatureResolutions.some(({ bindingId, titleIdentityId }) =>
    excluded.has(titleIdentityId) || !bindings?.some(({ id, mapping, playback }) =>
      id === bindingId && mapping.role === "main_feature" && playback?.titleIdentityId === titleIdentityId))) {
    throw new InvalidDvdTitleDamageAcceptancePreviewInputError(
      "Confirm a main feature using its included proved binding and Title Identity.",
    );
  }
  const archiveReviewMainFeatureChoices = bindings?.flatMap((binding) => {
    const { playback, mapping, id: bindingId } = binding;
    if (mapping.role !== "main_feature" || !playback?.titleIdentityId || playback.chapterStart !== null || excluded.has(playback.titleIdentityId) ||
      !mainFeatureSelections.some(({ mediaItemId, label }) => mediaItemId === mapping.mediaItemId && label === mapping.label)) return [];
    return [{ bindingId, titleIdentityId: playback.titleIdentityId, titleNumber: playback.titleNumber }];
  }) ?? [];
  const mainFeatureReasons: { code: string; message: string }[] = [];
  if (archiveReviewScope) {
    const choicesById = new Map(archiveReviewMainFeatureChoices.map((choice) => [choice.bindingId, choice]));
    const confirmed = new Set(archiveReviewScope.mainFeatureResolutions.map(({ bindingId }) => bindingId));
    for (const selection of mainFeatureSelections) {
      const candidates = archiveReviewScope.bindings.filter(({ id, mapping }) => choicesById.has(id) &&
        mapping.mediaItemId === selection.mediaItemId && mapping.label === selection.label);
      if (candidates.length === 0) continue;
      const matches = candidates.filter(({ id }) => confirmed.has(id));
      if (matches.length === 1) mainFeatureResolutionBySelectionId.set(selection.id, choicesById.get(matches[0]!.id)!.titleIdentityId);
      else if (matches.length === 0) mainFeatureReasons.push({
        code: "MAIN_FEATURE_RESOLUTION_REQUIRED", message: "Confirm one proved title for the matching legacy main-feature selection.",
      });
      else mainFeatureReasons.push({
        code: "MAIN_FEATURE_RESOLUTION_AMBIGUOUS", message: "Choose one proved title for the matching legacy main-feature selection.",
      });
    }
  }
  const allContent = currentItems.map((item) => {
    const assessment = assessmentByIdentity.get(item.titleIdentityId) ?? null;
    const boundMappings = item.discSelectionMappings.map((mapping) => {
      const selection = selectionById.get(mapping.discSelectionId);
      if (selection === undefined) {
        throw new DomainInvariantError(
          "Title Identity mapping references a missing Disc Selection",
        );
      }
      const mediaItem = mediaItemById.get(selection.mediaItemId);
      if (mediaItem === undefined) {
        throw new DomainInvariantError(
          "Title Identity mapping references a missing Media Item",
        );
      }
      return {
        discSelectionId: mapping.discSelectionId,
        discSelectionIdentity: mapping.discSelectionIdentity,
        mappingState: mapping.mappingState,
        sourceIdentity: selection.sourceIdentity,
        resolvedSourceIdentity: resolvedMappingSourceIdentity(item, selection),
        label: selection.label,
        mediaItem: mediaItemView(mediaItem, mediaItemById),
      };
    });
    const boundSelectionIds = new Set(boundMappings.map((mapping) =>
      mapping.discSelectionId
    ));
    const resolvedMainFeatureMappings = mainFeatureSelections.flatMap(
      (selection) => {
        if (
          mainFeatureResolutionBySelectionId.get(selection.id) !==
              item.titleIdentityId || boundSelectionIds.has(selection.id)
        ) return [];
        const mediaItem = mediaItemById.get(selection.mediaItemId);
        if (mediaItem === undefined) {
          throw new DomainInvariantError(
            "Main-feature Disc Selection references a missing Media Item",
          );
        }
        return [{
          discSelectionId: selection.id,
          discSelectionIdentity: evidenceIdentity([
            "resolved-main-feature",
            selection.id,
            selection.mediaItemId,
            item.titleIdentityId,
            item.observation.id,
          ]),
          mappingState: "mapped" as const,
          sourceIdentity: selection.sourceIdentity,
          resolvedSourceIdentity: resolvedMappingSourceIdentity(
            item,
            selection,
          ),
          label: selection.label,
          mediaItem: mediaItemView(mediaItem, mediaItemById),
        }];
      },
    );
    const mappings = [...boundMappings, ...resolvedMainFeatureMappings].filter((mapping) => !bindings || bindings.some((binding) => {
      const { playback, proof } = binding;
      const source = mapping.sourceIdentity;
      return playback !== null && proof?.kind === "title_identity" && proof.id === item.observation.id &&
        playback.titleIdentityId === item.titleIdentityId && playback.titleNumber === item.observation.displayTitleNumber &&
        playback.effectiveAngle === item.observation.angleNumber && mapping.mappingState === "mapped" &&
        playback.chapterStart === (source.kind === "dvd_chapters" ? source.chapterStart : null) &&
        playback.chapterEnd === (source.kind === "dvd_chapters" ? source.chapterEnd : null) &&
        binding.mapping.mediaItemId === mapping.mediaItem.id && binding.mapping.label === mapping.label;
    })).sort(
      (left, right) => left.discSelectionId.localeCompare(right.discSelectionId),
    );
    return {
      titleIdentityId: item.titleIdentityId,
      titleIdentityObservationId: item.observation.id,
      included: !excluded.has(item.titleIdentityId),
      mappingState: item.mappingState,
      preflightMappingState: !bindings && item.mappingState === "needs_mapping_review"
        ? "needs_mapping_review" as const
        : mappings.length > 0
        ? "mapped" as const
        : "unmapped" as const,
      reviewContinuity: item.reviewContinuity,
      sourceIdentity: {
        displayTitleNumber: item.observation.displayTitleNumber,
        navigation: item.observation.navigation,
        selectedPath: item.observation.selectedPath,
        angleNumber: item.observation.angleNumber,
        angleCount: item.observation.angleCount,
        chapterStart: item.observation.chapterStart,
        chapterEnd: item.observation.chapterEnd,
        chapterCount: item.observation.chapterCount,
        sourceExtents: item.observation.sourceExtents,
      },
      catalogMappings: mappings,
      assessmentSnapshot: assessment,
      acknowledgementRequired: assessment === null
        ? false
        : assessmentRequiresAcknowledgement(assessment),
    };
  });
  const reviewedContent = allContent.filter((item) => item.included);
  const exclusions = allContent.filter((item) => !item.included).map((item) => ({
    titleIdentityId: item.titleIdentityId,
    titleIdentityObservationId: item.titleIdentityObservationId,
    displayTitleNumber: item.sourceIdentity.displayTitleNumber,
    angleNumber: item.sourceIdentity.angleNumber,
  }));
  const currentItemById = new Map(currentItems.map((item) => [
    item.titleIdentityId,
    item,
  ]));
  const mainFeatureChoices = mainFeatureSelections.map((selection) => {
    const mediaItem = mediaItemById.get(selection.mediaItemId);
    if (mediaItem === undefined) {
      throw new DomainInvariantError(
        "Main-feature Disc Selection references a missing Media Item",
      );
    }
    const resolvedTitleIdentityId = mainFeatureResolutionBySelectionId.get(
      selection.id,
    ) ?? null;
    const resolvedItem = resolvedTitleIdentityId === null
      ? null
      : currentItemById.get(resolvedTitleIdentityId) ?? null;
    return {
      discSelectionId: selection.id,
      mediaItem: mediaItemView(mediaItem, mediaItemById),
      resolvedTitleIdentityId,
      resolvedSourceIdentity: resolvedItem === null
        ? null
        : resolvedMappingSourceIdentity(resolvedItem, selection),
    };
  });
  const unresolvedMainFeatureSelectionIds = mainFeatureChoices
    .filter((choice) => choice.resolvedTitleIdentityId === null)
    .map((choice) => choice.discSelectionId);
  const concretelyMappedSelectionIds = new Set(allContent.flatMap((item) =>
    item.catalogMappings.map((mapping) => mapping.discSelectionId)
  ));
  const unresolvedSelections = selections.filter((selection) =>
    selection.sourceIdentity.kind !== "main_feature" &&
    !concretelyMappedSelectionIds.has(selection.id)
  ).map((selection) => {
    const mediaItem = mediaItemById.get(selection.mediaItemId);
    if (mediaItem === undefined) {
      throw new DomainInvariantError(
        "Unresolved Disc Selection references a missing Media Item",
      );
    }
    return {
      discSelectionId: selection.id,
      sourceIdentity: selection.sourceIdentity,
      label: selection.label,
      mediaItem: mediaItemView(mediaItem, mediaItemById),
    };
  }).sort((left, right) =>
    left.discSelectionId.localeCompare(right.discSelectionId)
  );
  const baseReasons = archiveDamageWorkflowReasons(workflow);
  const mappingReviewItems = reviewedContent.filter((item) =>
    item.preflightMappingState === "needs_mapping_review"
  );
  const emptyReviewedContent = reviewSet !== null &&
    reviewedContent.length === 0;
  const missingReviewSet = reviewSet === null;
  const reasons = orderedReasons(uniqueReasons([
    ...baseReasons,
    ...(bindings || (mappingReviewItems.length === 0 && unresolvedSelections.length === 0)
      ? []
      : [{
        code: "MAPPING_REVIEW_REQUIRED" as const,
        message:
          "At least one included or retained mapping requires operator review.",
        details: {
          affectedTitleIdentityIds: mappingReviewItems.map((item) =>
            item.titleIdentityId
          ),
          affectedDiscSelectionIds: unresolvedSelections.map((selection) =>
            selection.discSelectionId
          ),
        },
      }]),
    ...(bindings || (unresolvedMainFeatureSelectionIds.length === 0 &&
        unresolvedSelections.length === 0 &&
        !emptyReviewedContent && !missingReviewSet)
      ? []
      : [{
        code: "SELECTION_UNIDENTIFIED" as const,
        message:
          "The exact set must include current content with concrete Disc Selection mappings and assessment evidence.",
        details: {
          emptyReviewedContent,
          missingReviewSet,
          unresolvedMainFeatureSelectionIds,
          unresolvedSelectionIds: unresolvedSelections.map((selection) =>
            selection.discSelectionId
          ),
        },
      }]),
  ]), workflow.current.recovery?.state ?? null);
  const bindingReasons: { code: string; message: string; details?: undefined }[] = [];
  if (archiveReviewScope && playback) {
    const { bindings } = archiveReviewScope;
    const unproved = archiveDamageBindingReasons(playback);
    if (unproved.length) bindingReasons.push(...unproved);
    else if (bindings.every(({ playback }) => excluded.has(playback!.titleIdentityId!))) bindingReasons.push({
      code: "NO_INCLUDED_PLAYBACK_BINDINGS", message: "Include at least one proved playback binding in the decision.",
    });
    else if (bindings.some(({ playback, proof }) => {
      const title = allContent.find(({ titleIdentityId, titleIdentityObservationId }) =>
        titleIdentityId === playback?.titleIdentityId && titleIdentityObservationId === proof?.id);
      const assessment = title?.assessmentSnapshot;
      return !title || (title.included && (!assessment || assessment.selection.angleNumber !== playback?.effectiveAngle ||
        assessment.selection.chapterStart > (playback?.chapterStart ?? 1) ||
        assessment.selection.chapterEnd < (playback?.chapterEnd ?? title.sourceIdentity.chapterCount)));
    })) bindingReasons.push({
      code: "TITLE_DAMAGE_ASSESSMENT_REQUIRED", message: "A current assessment must cover each included title, chapter range and angle.",
    });
    bindingReasons.push(...new Map(mainFeatureReasons.map((reason) => [reason.code, reason])).values());
  }
  const affectedSelectionIds = bindings ? reviewedContent.flatMap(({ catalogMappings }) =>
    catalogMappings.map(({ discSelectionId }) => discSelectionId)) : selections.map(({ id }) => id);
  let jobs: EncodeJob[] = [];
  try {
    jobs = snapshot.encodeJobs.listActiveForDiscSelections({
      discSelectionIds: [...new Set(affectedSelectionIds)], limit: MAX_AFFECTED_ENCODE_JOBS,
    });
  } catch (error) {
    if (!archiveReviewScope || !(error instanceof DomainInvariantError)) throw error;
    bindingReasons.push({ code: "AFFECTED_ENCODE_WORK_LIMIT", message: "The included selections have more Encode Jobs than can be reviewed together." });
  }
  const affectedWork = [...new Map(jobs
    .map((job) => [job.id, affectedWorkView(job)] as const)).values()]
    .sort((left, right) => left.id.localeCompare(right.id));
  const archiveImpactRequiresAcknowledgement = reviewedContent.length > 0 && (
    (currentAssessment?.unknownTitleImpact.unrecoveredSourceSectorCount ??
      0) > 0 ||
    (currentAssessment?.unknownTitleImpact.reasons.length ?? 0) > 0 ||
    (currentAssessment?.unattributedSourceContinuityRisk
      ?.sourceSectorCount ?? 0) > 0
  );
  const acknowledgementRequired = archiveImpactRequiresAcknowledgement ||
    reviewedContent.some((item) => item.acknowledgementRequired);
  const reviewedContentIdentity = reviewSet === null
    ? null
    : evidenceIdentity([
      reviewSet.reviewSetIdentity,
      ...(archiveReviewScope ? [archiveReviewScope] : []),
      allContent.map((item) => [
        item.titleIdentityId,
        item.titleIdentityObservationId,
        item.included,
        item.sourceIdentity,
        item.catalogMappings,
        item.assessmentSnapshot,
      ]),
    ]);
  const expectedPreviewEvidence = evidenceIdentity([
    workflow.current,
    reviewSet?.reviewSetIdentity ?? null,
    workflow.current.catalogMappingProjectionId,
    titleDamage.currentAssessmentIdentity,
    reviewedContentIdentity,
    acknowledgementRequired,
    affectedWork,
  ]);
  const available = reasons.length === 0 && bindingReasons.length === 0 && reviewSet !== null &&
    titleDamage.state === "current";
  const previewToken = available
    ? createDvdTitleDamageAcceptancePreviewToken()
    : null;
  let decisionInput: DvdTitleDamageAcceptancePreviewDecisionInput | null = null;
  if (previewToken !== null) {
    if (
      workflow.current.checkpoint === null ||
      workflow.current.recovery === null ||
      (workflow.current.recovery.state !== "stopped" &&
        workflow.current.recovery.state !== "completed") ||
      reviewSet === null || currentAssessment === null ||
      titleDamage.currentAssessmentIdentity === null ||
      workflow.current.catalogMappingProjectionId === null ||
      reviewedContentIdentity === null
    ) {
      throw new DomainInvariantError(
        "Available Title Damage Acceptance preflight is missing current evidence",
      );
    }
    const decisionReviewedContent = reviewedContent.map((item) => {
      if (
        item.included !== true || item.assessmentSnapshot === null
      ) {
        throw new DomainInvariantError(
          "Available Title Damage Acceptance content is not decision-ready",
        );
      }
      return {
        ...item,
        included: true as const,
        assessmentSnapshot: item.assessmentSnapshot,
      };
    });
    decisionInput = {
      previewToken,
      originalDiscArchiveId: archiveId,
      excludedTitleIdentityIds,
      mainFeatureResolutions,
      expectedPreviewEvidence,
      archiveReviewExpected: archiveReviewScope?.expected,
      archiveReviewMainFeatureResolutions: archiveReviewScope?.mainFeatureResolutions,
      operator: archiveReview?.operator,
      decisionSnapshot: {
        schemaVersion: 1,
        current: {
          catalogRevision: workflow.current.catalogRevision,
          checkpoint: workflow.current.checkpoint,
          recovery: {
            id: workflow.current.recovery.id as ArchiveRecoveryId,
            attemptId: workflow.current.recovery.attemptId as
              ArchiveRecoveryAttemptId,
            state: workflow.current.recovery.state,
          },
        },
        reviewSetIdentity: reviewSet.reviewSetIdentity,
        catalogMappingProjectionId:
          workflow.current.catalogMappingProjectionId,
        assessmentIdentity: titleDamage.currentAssessmentIdentity,
        reviewedContentIdentity,
        excludedTitleIdentityIds,
        mainFeatureResolutions,
        reviewedContent: decisionReviewedContent,
        exclusions,
        assessmentSnapshot: {
          ...currentAssessment,
          createdAt: currentAssessment.createdAt.toISOString(),
        },
        acknowledgementRequired,
        ...(archiveReviewScope ? { archiveReview: archiveReviewScope } : {}),
        affectedWork,
      },
    };
  }

  const preview = {
    schemaVersion: 1 as const,
    evidenceFormat: "dvd-recovery-evidence-v1" as const,
    available,
    previewToken,
    action: {
      available,
      reasons: [...reasons, ...bindingReasons],
      expectedInputs: available
        ? [
          "mutationKey",
          "operator",
          "previewToken",
          "checkpointRevision",
          "checkpointDigest",
          "assessmentIdentity",
          "reviewSetIdentity",
          "catalogMappingProjectionId",
          "reviewedContentIdentity",
          "excludedTitleIdentityIds",
          "mainFeatureResolutions",
          ...(acknowledgementRequired ? ["damageAcknowledgement"] : []),
        ]
        : ["excludedTitleIdentityIds", "mainFeatureResolutions"],
    },
    current: workflow.current,
    reviewSetIdentity: reviewSet?.reviewSetIdentity ?? null,
    catalogMappingProjectionId:
      workflow.current.catalogMappingProjectionId,
    assessmentIdentity: titleDamage.currentAssessmentIdentity,
    reviewedContentIdentity,
    allContent,
    reviewedContent,
    exclusions,
    mainFeatureChoices,
    unresolvedSelections,
    assessmentSnapshot: currentAssessment,
    acknowledgementRequired,
    affectedWork,
    ...(archiveReviewScope ? { archiveReview: archiveReviewScope, archiveReviewMainFeatureChoices } : {}),
    damagePreview: {
      required: false,
      available: false,
      reasons: [{
        code: "DAMAGE_PREVIEW_UNAVAILABLE",
        message: "Damage Preview is optional and is not available in this slice.",
      }],
    },
  };
  return { decisionInput, preview };
}

export type DvdTitleDamageAcceptancePreview = ReturnType<
  typeof previewDvdTitleDamageAcceptance
>;
