export { SAVED_DVD_RESCUE_INPUT_LIMIT } from "./saved-dvd-rescue-evidence.js";
import { createReleaseOperations } from "./release.js";
export { describeReleaseError, RELEASE_UNAVAILABLE } from "./release.js";
import { commitArchiveReview, listArchiveReviews, previewArchiveReview, readArchiveReview, readArchiveReviewDamage, readArchiveReviewHistory } from "./archive-review.js";
import { applyLegacyCatalogMigration, planLegacyCatalogMigration } from "./legacy-catalog-migration.js";
export { InvalidLegacyCatalogMigrationInputError } from "./legacy-catalog-migration.js";
export { ARCHIVE_REVIEW_UNAVAILABLE, describeArchiveReviewError } from "./archive-review.js";
export type ArchiveReview = ReturnType<typeof readArchiveReview>;
export type ArchiveReviewHistory = Awaited<ReturnType<typeof readArchiveReviewHistory>>;
export type ArchiveReviewDamage = Awaited<ReturnType<typeof readArchiveReviewDamage>>;
export type ArchiveReviewPreview = ReturnType<typeof previewArchiveReview>;
export type { DiscIntakeAction, DiscIntakeMutationAction } from "./disc-intake-actions.js";
export { InvalidArchivingReviewError } from "./archiving-review.js";
import { parseArchiveRequestReview, parseArchiveSourceReview, parseInspectionRetryReview } from "./archiving-review.js";
export {
  readDiscIntakeHistory,
  readDiscIntakeReport,
  type ArchiveAttempt,
  type ArchiveJobReport,
  type ArchiveRequestHistoryPage,
  type RecoveryHistoryPage,
} from "./archive-investigation.js";
export { DiscIntakeEvidenceError } from "./disc-intake-pagination.js";
export { archiveJobFailure, archiveReadFailureEvidence, ARCHIVE_PHASE_LABELS, describeArchiveJobFailure } from "./archive-job-failure.js";
export { formatFailureDetail } from "./failure-detail.js";
export {
  readDiscInspectionHistory,
  readDiscInspectionReport,
  type DiscInspectionHistoryItem,
  type DiscInspectionHistoryPage,
  type DiscInspectionReport,
} from "./disc-inspection-evidence.js";
export { DISC_INSPECTION_FAILURE_PRESENTATIONS, DISC_INSPECTION_PHASE_LABELS } from "./disc-inspection-presentation.js";
export {
  supportsOperationSummary,
  type ArchiveRequestSummary,
  type DiscInspectionSummary,
  type OriginalArchiveSummary,
} from "./operations.js";
export { describeArchiveJobTiming, type ArchiveJobTiming } from "./archive-job-timing.js";
export { PreviousDiscsListChangedError, type DiscIntakeDetailTarget } from "./disc-intake-retained.js";
export type { DiscIntakeDrive, DiscIntakeOverview, PreviousDiscsPage } from "./disc-intake.js";
export type { ArchiveRecoveryControls } from "./archive-recovery-controls.js";
export type { OpticalDriveOrderReview } from "./optical-drive-order.js";
export {
  InvalidDiscIdentificationInputError,
  type DiscIdentificationCandidate, type DiscIdentificationReview,
  type DiscIdentificationSearch, type DiscIdentificationSearchResults, type DiscIdentificationPreview,
} from "./disc-identification.js";
import { readDiscIdentification, readDiscIdentificationArchive, resolveDiscIdentificationPreview, saveDiscIdentification, searchDiscIdentification } from "./disc-identification.js";
import { readArtworkMedia } from "./artwork-previews.js";
import { setArtworkLanguage } from "./artwork-language.js";
export { ARTWORK_LANGUAGES, InvalidArtworkLanguageInputError } from "./artwork-language.js";
import { changeDiscArtwork, readArtworkOptions, resolveDiscArtwork, type ArtworkChangeAction } from "./disc-artwork.js";
export { InvalidArtworkInputError,
  type ArtworkChangeAction, type ArtworkOptions, type ResolvedDiscArtwork } from "./disc-artwork.js";
export {
  DISC_CATALOG_UNAVAILABLE, InvalidSeasonWorkspaceQueryError, StaleSeasonWorkspaceCursorError,
} from "./season-workspace-query.js";
import { parseSeasonWorkspaceQuery } from "./season-workspace-query.js";
import { listDiscCatalogs, readDiscCatalogHistory, reopenDiscCatalog } from "./disc-catalog-operations.js";
import { readSeasonWorkspace } from "./season-workspace.js";
import { saveTvCatalog } from "./tv-catalog-write.js";
import { suggestDiscCatalog } from "./movie-catalog-suggestion.js";
export type { TvCatalogSuggestion } from "./tv-catalog-suggestion.js";
import { saveMovieCatalog } from "./movie-catalog-write.js";
import { previewDiscCatalogCorrection } from "./disc-catalog-preview.js";
import type { TvSeasonProvider } from "./tv-season-provider.js";
import { readDiscIntakeOverview, readPreviousDiscs } from "./disc-intake.js";
import { readOpticalDriveOrder, setOpticalDriveOrder } from "./optical-drive-order.js";
import { inspectDamagePreviewRenditionAvailability, requestDamagePreviewRendition } from "./damage-preview-rendition.js";
import { inspectEncodeOutputRenditionAvailability, requestEncodeOutputRendition, inspectBrowserRendition } from "./encode-output-rendition.js";
import { listEncodingReadinessArchives } from "./encoding-readiness.js";
import { inspectEncodeOutputIntervals } from "./encode-output-correspondence.js";
import { previewEncodeOutputKeep } from "./encode-output-keep-preflight.js";
import { keepFailedEncodeOutput } from "./encode-output-keep.js";
import { requestDamagePreview, inspectDamagePreviewRecreation, recreateDamagePreview, inspectDamagePreview, cancelDamagePreview, waitDamagePreview, exportDamagePreview } from "./damage-preview-operations.js";
import { removeDamagePreviewMedia } from "./damage-preview-media-removal.js";
import { inspectArchiveEvidence } from "./archive-evidence.js";
import { inspectDamagePreviewAvailability } from "./damage-preview.js";
import { inspectArchiveRecoveryRanges } from "./archive-recovery-ranges.js";
import { inspectCatalogTitleDamage } from "./catalog-title-damage.js";
import { previewDvdTitleDamageAcceptance } from
  "./dvd-title-damage-acceptance-preview.js";
import {
  acceptDvdTitleDamage,
  inspectDvdTitleDamageDecision,
} from "./dvd-title-damage-acceptance.js";
import {
  previewDvdTitleDamageAcceptanceWithdrawal,
  withdrawDvdTitleDamageAcceptance,
} from "./dvd-title-damage-acceptance-withdrawal.js";
import { createNotificationOperations } from "./notifications.js";
import { isHandBrakePreset } from "@rip-dvd/config";
import {
  DomainInvariantError,
  DVD_RECOVERY_EVIDENCE_FORMAT,
  encodingProfileQueueBlockingReasons,
  withAuthoritativeDvdArchiveIntegrity,
} from "@rip-dvd/data-access";
import type {
  ConsistentReadAccess,
  DataAccess,
  ArchiveAuditBounds,
  ArchiveRequestId,
  ArchiveRecoveryId,
  ArchiveRecoveryAttemptId,
  DetectedDiscId,
  EncodingProfile,
  EncodingProfileId,
  DiscInspectionId,
  DvdDiscVerificationId,
  FilesystemVerificationTarget,
  EncodeJobId,
  OriginalDiscArchiveId,
  EncodeQueueHistoryGroup,
  DiscSelectionId,
  MediaItemId,
  RearchiveMappingProposalInput,
  RearchiveMappingProposalRevisions,
  RearchiveMappingProposalReview,
} from "@rip-dvd/data-access";

import {
  readCatalogReview,
  serializeRearchiveMappingProposal,
  type CatalogReviewPageCoordinates,
} from "./catalog-review-read.js";
import type { CatalogReviewRearchiveMappingInput } from "./catalog-review-command.js";
import { suggestCatalogReview } from "./catalog-suggestion.js";
import { generateMutationKey, InvalidMutationKeyError, parseMutationKey } from "./mutation-key.js";
import {
  inspectDvdDiscVerification,
  requestDvdDiscVerification,
} from "./dvd-disc-verification.js";
import {
  previewDvdDiscConfirmation,
  recordDvdDiscConfirmation,
} from "./dvd-disc-confirmation.js";
import {
  inspectDvdRecoveryReconciliation,
  requestDvdRecoveryReconciliation,
} from "./dvd-recovery-reconciliation.js";
import { requestDvdRecoveryStop } from "./dvd-recovery-stop.js";
import { requestDvdRecoveryResume } from "./dvd-recovery-resume.js";
import {
  mutateMediaItem,
  previewMediaItemChange,
  searchMediaItems,
  showMediaItem,
  type MediaItemCommand,
} from "./media-item-operations.js";
import type { CatalogMetadataLookup, CatalogMetadataSelection } from "./catalog-automation.js";
import {
  cancelEncodeJob,
  enqueueEncodeJob,
  inspectEncodingReadinessWithBindings,
  previewEncodeRequeue,
  readQueueOptions,
  requeueEncodeJob,
  resolveQueueLogicalJobs,
} from "./encode-jobs.js";
import { describeArchiveRequestWaitingStatus } from "./archive-request-waiting-status.js";
import {
  completeCatalogReview,
  previewCatalogReviewCompletion,
} from "./catalog-review-completion.js";
import { recordCatalogReviewEvidenceChoice } from "./catalog-review-choice.js";
import {
  acceptRearchive,
  previewRearchiveAcceptance,
} from "./rearchive-acceptance.js";
import {
  readFilesystemVerificationInventory,
} from "./filesystem-verification-inventory.js";
import { UnsupportedArchiveEvidenceFormatError } from "./archive-request-input.js";
import {
  exportEncodeOutput,
  acknowledgeEncodeOutputInspection,
  inspectEncodeOutput,
  type EncodeOutputMediaProbe,
} from "./encode-output-inspection.js";
import { describeDvdRecoveryStorage } from "./dvd-recovery-storage.js";
import type { ArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import {
  assertCatalogReviewMappingAvailable,
  rethrowCatalogMappingOperationError,
} from "./catalog-review-workflow.js";

export class InvalidProfileInputError extends Error {
  constructor(message = "Invalid Encoding Profile input.") {
    super(message);
    this.name = "InvalidProfileInputError";
  }
}

export class InvalidArchivingSettingsInputError extends Error {
  constructor() {
    super("automaticallyArchiveInsertedDvds must be a boolean.");
    this.name = "InvalidArchivingSettingsInputError";
  }
}

export interface RearchiveMappingProposalOperationInput
  extends RearchiveMappingProposalRevisions<string> {
  originalDiscArchiveId: string;
  mappings: readonly CatalogReviewRearchiveMappingInput[];
}

function rearchiveMappingProposalInput(
  input: RearchiveMappingProposalOperationInput,
): RearchiveMappingProposalInput {
  const revision = (value: string, name: string) => {
    const parsed = new Date(value);
    if (!Number.isSafeInteger(parsed.getTime()) || parsed.toISOString() !== value) {
      throw new RangeError(`${name} must be an ISO timestamp.`);
    }
    return parsed;
  };
  return {
    originalDiscArchiveId:
      requiredString(input.originalDiscArchiveId, "Original Disc Archive ID") as
        OriginalDiscArchiveId,
    catalogRevision: revision(input.catalogRevision, "Catalog revision"),
    sourceCatalogRevision: revision(
      input.sourceCatalogRevision,
      "Source Catalog revision",
    ),
    mappings: input.mappings.map((mapping) => ({
      sourceDiscSelectionId:
        requiredString(
          mapping.sourceDiscSelectionId,
          "Prior Disc Selection ID",
        ) as DiscSelectionId,
      mediaItemId: requiredString(
        mapping.mediaItemId,
        "Media Item ID",
      ) as MediaItemId,
      sourceIdentity: mapping.sourceIdentity,
      label: mapping.label,
    })),
  };
}

function presentRearchiveMappingProposal(
  access: Pick<ConsistentReadAccess, "catalog">,
  proposal: RearchiveMappingProposalReview,
  providedEvidenceHeaders?: ReturnType<
    ConsistentReadAccess["catalog"]["findDvdArchiveEvidenceHeaders"]
  >,
) {
  const evidenceArchiveIds = [...new Set([
    proposal.sourceArchive.id,
    proposal.targetArchive.id,
  ])];
  const evidenceHeaders = providedEvidenceHeaders ??
    access.catalog.findDvdArchiveEvidenceHeaders(evidenceArchiveIds);
  const authoritativeProposal = {
    ...proposal,
    sourceArchive: withAuthoritativeDvdArchiveIntegrity(
      proposal.sourceArchive,
      evidenceHeaders.get(proposal.sourceArchive.id) ?? null,
    ),
    targetArchive: withAuthoritativeDvdArchiveIntegrity(
      proposal.targetArchive,
      evidenceHeaders.get(proposal.targetArchive.id) ?? null,
    ),
  };
  const discLabels = new Map(
    access.catalog.listDetectedDiscs(undefined, {
      ids: [
        authoritativeProposal.sourceArchive.detectedDiscId,
        authoritativeProposal.targetArchive.detectedDiscId,
      ],
    }).map((disc) => [disc.id, disc.volumeLabel]),
  );
  return serializeRearchiveMappingProposal(authoritativeProposal, {
    source: discLabels.get(
      authoritativeProposal.sourceArchive.detectedDiscId,
    ) ?? null,
    target: discLabels.get(
      authoritativeProposal.targetArchive.detectedDiscId,
    ) ?? null,
  });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidProfileInputError(`${name} is required.`);
  }
  return value.trim();
}

function profileSettings(value: unknown): { preset: string; container: "mkv" } {
  const settings = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
  const preset = typeof settings?.preset === "string" ? settings.preset.trim() : null;
  if (!preset || !isHandBrakePreset(preset) || settings?.container !== "mkv") {
    throw new InvalidProfileInputError("A supported HandBrake preset and MKV container are required.");
  }
  return { preset, container: "mkv" };
}

export function toEncodingProfileDto(profile: EncodingProfile) {
  const preset = typeof profile.settings.preset === "string"
    ? profile.settings.preset : null;
  const container = profile.settings.container === "mkv" ? "mkv" as const : null;
  const blockingReasons = encodingProfileQueueBlockingReasons(profile);
  return {
    id: String(profile.id),
    key: profile.key,
    displayName: profile.displayName,
    mediaDomain: profile.mediaDomain,
    version: profile.version,
    isActive: profile.isActive,
    settings: { preset, container },
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
    eligibility: {
      newEncodeJobs: blockingReasons.length === 0,
      blockingReasons,
      canCreateVersion: true,
      canActivate: !profile.isActive,
      canDeactivate: profile.isActive,
    },
  };
}

export { generateMutationKey, InvalidMutationKeyError, parseMutationKey };
export { InvalidDiscCatalogInputError, StaleDiscCatalogCursorError } from "./disc-catalog-operations.js";
export { InvalidTvCatalogInputError } from "./tv-catalog-write.js";
export {
  describeArchiveRequestWaitingStatus,
  type PresentedArchiveRequestWaitingStatus,
} from "./archive-request-waiting-status.js";
export { applyMappingProposal } from "./mapping-proposal-operations.js";
export type { MappingProposalCommand } from "./mapping-proposal-operations.js";

export {
  createEncodeRequeueAvailabilityReader,
  describeDetectedDiscArchiveAction,
  describeEncodeClaimBlocks,
  encodeRequeueAvailability,
  inspectOperations,
  inspectOperationsWithArtifacts,
  isArchiveRequestRetryable,
  isOperationKind,
  isWaitableKind,
  OPERATION_KINDS,
  readDetectedDiscArchiveRequest,
  validOperationLimit,
  waitForOperation,
} from "./operations.js";
export {
  DvdDiscVerificationUnavailableError,
  inspectDvdDiscVerification,
  type DvdDiscVerificationAvailabilityCode,
} from "./dvd-disc-verification.js";
export {
  previewDvdDiscConfirmation,
} from "./dvd-disc-confirmation.js";
export type {
  OperationInspectionOptions,
  OperationKind,
  WaitableKind,
} from "./operations.js";

function readDeploymentReadiness(access: ConsistentReadAccess) {
  const inspections = access.discInspections
    .list({ currentOnly: true })
    .filter(({ status }) => status === "running")
    .map(({ id, status }) => ({ kind: "disc_inspection", id, status }));
  const archiveRequests = access.archiveRequests
    .list(["pending", "running", "cancellation_requested"])
    .map(({ id, status }) => ({ kind: "archive_request", id, status }));
  const archiveJobs = access.archiveJobs
    .list(["running"])
    .map(({ id, status }) => ({ kind: "archive_job", id, status }));
  const encodeJobs = access.encodeJobs
    .list(["queued", "running", "cancellation_requested"])
    .map(({ id, status }) => ({ kind: "encode_job", id, status }));
  const verificationRuns = access.filesystemVerification.listActive()
    .map(({ id, status }) => ({ kind: "filesystem_verification", id, status }));
  const archiveAudits = access.archiveAudits.listActive()
    .map(({ id, status }) => ({ kind: "archive_audit", id, status }));
  const recoveryReconciliations = access.dvdRecoveryReconciliations
    .listActive()
    .map(({ id, status }) => ({
      kind: "dvd_recovery_reconciliation",
      id,
      status,
    }));
  const opticalDrives = access.catalog.listOpticalDrives().map((drive) => ({
    id: drive.id,
    devicePath: drive.devicePath,
    serialNumber: drive.serialNumber,
    isEnabled: drive.isEnabled,
    isPresent: drive.isPresent,
  }));

  return {
    schemaVersion: 1,
    dvdRecoveryStorage: describeDvdRecoveryStorage(
      access.dvdRecoveryStorage.readCurrent(),
    ),
    activeWork: [
      ...access.browserRenditions.active().map(({ id, status }) => ({ kind: "browser_rendition", id, status })),
      ...access.damagePreviews.list().filter((preview) => ["queued", "waiting_for_checkpoint_or_ownership", "generating"].includes(preview.status)).map(({ id, status }) => ({ kind: "damage_preview", id, status })),
      ...inspections,
      ...archiveRequests,
      ...archiveJobs,
      ...encodeJobs,
      ...archiveAudits,
      ...recoveryReconciliations,
      ...verificationRuns,
    ],
    opticalDrives,
  };
}

export function createApplicationOperations(
  access: DataAccess,
  dependencies: {
    archiveImageOwnership?: ArchiveImageOwnership;
    encodeOutputMediaProbe?: EncodeOutputMediaProbe;
    browserRenditionsEnabled?: boolean;
  } = {},
) {
  return {
    ...createNotificationOperations(access),
    ...createReleaseOperations(access),
    health: () => access.checkHealth(),
    readiness: () => access.readConsistentSnapshot(readDeploymentReadiness),
    readPreviousDiscs: (cursor?: string, signal?: AbortSignal) =>
      readPreviousDiscs(access, cursor, dependencies.archiveImageOwnership, signal),
    readDiscIntakeOverview: (signal?: AbortSignal) => readDiscIntakeOverview(access, dependencies.archiveImageOwnership, signal),
    readDiscIdentification: (id: string | undefined, inspection?: string) =>
      access.readConsistentSnapshot((snapshot) => readDiscIdentification(snapshot, id, inspection)),
    readSeasonWorkspace: (id: string | undefined, parameters: URLSearchParams) => {
      const query = parseSeasonWorkspaceQuery(id, parameters);
      return access.readConsistentSnapshot((snapshot) => readSeasonWorkspace(snapshot, query));
    },
    readDiscCatalogPage: (id: string, workspace: URLSearchParams, history?: URLSearchParams) => {
      const query = parseSeasonWorkspaceQuery(id, workspace);
      return access.readConsistentSnapshot((snapshot) => {
        const catalog = readSeasonWorkspace(snapshot, query);
        const completed = history ? readDiscCatalogHistory(snapshot, id, history) : null;
        const targetIds = history?.has("revisionId") ? [...new Set(completed?.items.flatMap(({ dispositions }) =>
          dispositions.flatMap((value) => value.action === "map" ? [value.mediaItemId] : [])))] : [];
        const targetNames = new Map(targetIds.length ? snapshot.catalog.listMediaItems({ ids: targetIds })
          .map(({ id: itemId, title }) => [itemId, title]) : []);
        const tv = !history && query.collection === "titles" && catalog.identification?.kind === "tv_show" ? {
          roster: readSeasonWorkspace(snapshot, { ...query, collection: "roster", cursor: undefined }),
          archive: readDiscIdentificationArchive(snapshot.discIdentification, catalog.discRecordId),
        } : null;
        return { catalog, history: completed, targetNames, tv };
      });
    },
    listDiscCatalogs: (parameters: URLSearchParams) =>
      access.readConsistentSnapshot((snapshot) => listDiscCatalogs(snapshot, parameters)),
    readDiscCatalogHistory: (id: string | undefined, parameters: URLSearchParams) =>
      access.readConsistentSnapshot((snapshot) => readDiscCatalogHistory(snapshot, id, parameters)),
    reopenDiscCatalog: (id: string | undefined, input: unknown) => reopenDiscCatalog(access, id, input),
    previewDiscCatalogCorrection: (id: string | undefined, input: unknown) => previewDiscCatalogCorrection(access, id, input),
    saveTvCatalog: (id: string | undefined, input: unknown) => saveTvCatalog(access, id, input),
    saveMovieCatalog: (id: string | undefined, input: unknown) => saveMovieCatalog(access, id, input),
    suggestDiscCatalog: (id: string | undefined, parameters: URLSearchParams, getProvider: () => Partial<TvSeasonProvider> | null) =>
      suggestDiscCatalog(access, id, parameters, getProvider),
    searchDiscIdentification: (
      id: string | undefined, input: { query?: string; source?: string },
      getLookup: () => Pick<CatalogMetadataLookup, "search"> | null,
    ) => searchDiscIdentification(access, id, input, getLookup),
    resolveDiscIdentificationPreview: (id: string | undefined, input: { queryId?: string; handle?: string }) =>
      resolveDiscIdentificationPreview(access, id, input),
    readArtworkMedia: (versionId: string) => readArtworkMedia(access.artworkCache, versionId),
    resolveDiscArtwork: (id: string | undefined, input?: { revision?: string; width?: string }) =>
      resolveDiscArtwork(access, id, input),
    readArtworkOptions: (id: string | undefined, input?: { revision?: string; width?: string }) =>
      readArtworkOptions(access, id, input),
    changeDiscArtwork: (id: string | undefined, action: ArtworkChangeAction, input: Record<string, unknown>) =>
      changeDiscArtwork(access, id, action, input),
    readArtworkLanguage: () => access.artworkLanguage.read(),
    setArtworkLanguage: (input: unknown) => setArtworkLanguage(access, input),
    saveDiscIdentification: (id: string | undefined, action: "save" | "mark-unidentified", input: unknown) =>
      saveDiscIdentification(access, id, action, input),
    readOpticalDriveOrder: () => access.readConsistentSnapshot(readOpticalDriveOrder),
    setOpticalDriveOrder: (input: unknown) => setOpticalDriveOrder(access, input),
    readArchivingSettings: () => ({
      schemaVersion: 1,
      ...access.archivingSettings.read(),
    }),
    setArchivingSettings: (input: {
      mutationKey: unknown;
      automaticallyArchiveInsertedDvds: unknown;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      if (typeof input.automaticallyArchiveInsertedDvds !== "boolean") {
        throw new InvalidArchivingSettingsInputError();
      }
      return {
        schemaVersion: 1,
        ...access.archivingSettings.set({
          mutationKey,
          automaticallyArchiveInsertedDvds: input.automaticallyArchiveInsertedDvds,
        }),
      };
    },
    listEncodingProfiles: () => ({
      schemaVersion: 1,
      profiles: access.encodingProfiles.list({ mediaDomain: "dvd_video" }).map(toEncodingProfileDto),
    }),
    previewEncodingProfileState: (input: { id: unknown; isActive: unknown }) => {
      const id = requiredString(input.id, "Encoding Profile ID") as EncodingProfileId;
      if (typeof input.isActive !== "boolean") {
        throw new InvalidProfileInputError("isActive must be a boolean.");
      }
      const preview = access.encodingProfiles.previewStateChange({
        id, mediaDomain: "dvd_video", isActive: input.isActive,
      });
      return {
        schemaVersion: 1,
        profile: toEncodingProfileDto(preview.target),
        currentActive: preview.activeVersion ? toEncodingProfileDto(preview.activeVersion) : null,
        revision: preview.revision,
        requestedActiveState: input.isActive,
        replacesActiveVersion: input.isActive && preview.activeVersion !== null &&
          preview.activeVersion.id !== id,
      };
    },
    createEncodingProfile: (input: {
      mutationKey: unknown; key: unknown; displayName: unknown; settings: unknown;
    }) => ({
      profile: toEncodingProfileDto(access.encodingProfiles.submit({
        operation: "create",
        mutationKey: parseMutationKey(input.mutationKey),
        key: requiredString(input.key, "key"),
        displayName: requiredString(input.displayName, "displayName"),
        mediaDomain: "dvd_video",
        settings: profileSettings(input.settings),
      })),
    }),
    createEncodingProfileVersion: (input: {
      mutationKey: unknown; sourceProfileId: unknown; settings: unknown;
    }) => ({
      profile: toEncodingProfileDto(access.encodingProfiles.submit({
        operation: "createVersion",
        mutationKey: parseMutationKey(input.mutationKey),
        sourceProfileId: requiredString(input.sourceProfileId, "sourceProfileId") as EncodingProfileId,
        mediaDomain: "dvd_video",
        settings: profileSettings(input.settings),
      })),
    }),
    setEncodingProfileActive: (input: {
      mutationKey: unknown; id: unknown; isActive: unknown;
      expectedRevision: unknown; acknowledge: unknown;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const id = requiredString(input.id, "Encoding Profile ID") as EncodingProfileId;
      if (typeof input.isActive !== "boolean") {
        throw new InvalidProfileInputError("isActive must be a boolean.");
      }
      const expectedRevision = requiredString(input.expectedRevision, "expectedRevision");
      if (input.acknowledge !== true) {
        throw new InvalidProfileInputError("Encoding Profile consequences must be acknowledged.");
      }
      return { profile: toEncodingProfileDto(access.encodingProfiles.submit({
        operation: "setActive", mutationKey, id,
        mediaDomain: "dvd_video", isActive: input.isActive, expectedRevision,
      })) };
    },
    inspectEncodingReadiness: (archiveId: string, originalsLibraryPath: string) =>
      inspectEncodingReadinessWithBindings(access, archiveId, originalsLibraryPath, dependencies.archiveImageOwnership),
    listEncodingReadinessArchives: (offset?: number) => listEncodingReadinessArchives(access, offset),
    encodeQueueOptions: (input: {
      mediaLibraryPath: string;
      selectionOffset?: number;
      profileOffset?: number;
      historyGroup?: EncodeQueueHistoryGroup;
      query?: string;
      encodingProfileId?: EncodingProfileId;
      getOriginals?: () => string;
    }) => readQueueOptions(
      access, input.selectionOffset ?? 0, input.profileOffset ?? 0,
      input.mediaLibraryPath, input.historyGroup ?? "not_encoded",
      input.query, input.encodingProfileId, input.getOriginals,
    ),
    resolveEncodeQueue: (input: {
      bindings: Parameters<typeof resolveQueueLogicalJobs>[1];
      encodingProfileId: EncodingProfileId;
      mediaLibraryPath: string;
      originalsLibraryPath?: string;
    }) => resolveQueueLogicalJobs(
      access, input.bindings, input.encodingProfileId,
      input.mediaLibraryPath, input.originalsLibraryPath ?? "", dependencies.archiveImageOwnership,
    ),
    enqueueEncodeJob: (input: Parameters<typeof enqueueEncodeJob>[2] & { mediaLibraryPath: string }) =>
      enqueueEncodeJob(access, input.mediaLibraryPath, input, dependencies.archiveImageOwnership),
    requeueEncodeJob: (input: Parameters<typeof requeueEncodeJob>[2] & { mediaLibraryPath: string }) =>
      requeueEncodeJob(access, input.mediaLibraryPath, input, dependencies.archiveImageOwnership),
    previewEncodeRequeue: (input: Parameters<typeof previewEncodeRequeue>[1]) =>
      previewEncodeRequeue(access, input, dependencies.archiveImageOwnership),
    cancelEncodeJob: (input: Parameters<typeof cancelEncodeJob>[1]) =>
      cancelEncodeJob(access, input),
    listArchiveReviews: (params: URLSearchParams) =>
      access.readConsistentSnapshot((snapshot) => listArchiveReviews(snapshot, params)),
    readArchiveReview: (archiveId: string, params?: URLSearchParams, getOriginals?: () => string) =>
      readArchiveReview(access, archiveId, params, getOriginals),
    planLegacyCatalogMigration: () => planLegacyCatalogMigration(access),
    applyLegacyCatalogMigration: (input: unknown) => applyLegacyCatalogMigration(access, input),
    readArchiveReviewHistory: (archiveId: string, params: URLSearchParams) => readArchiveReviewHistory(access, archiveId, params),
    readArchiveReviewDamage: (archiveId: string, params: URLSearchParams) =>
      readArchiveReviewDamage(access, archiveId, params, dependencies.archiveImageOwnership),
    previewArchiveReview: (archiveId: string, input: unknown, getMediaLibraryPath?: () => string, getOriginals?: () => string) =>
      previewArchiveReview(access, archiveId, input, getMediaLibraryPath, getOriginals),
    commitArchiveReview: (archiveId: string, input: unknown, getMediaLibraryPath?: () => string, getOriginals?: () => string) =>
      commitArchiveReview(access, archiveId, input, dependencies.archiveImageOwnership, getMediaLibraryPath, getOriginals),
    inspectArchiveEvidence: (archiveId: string, options?: { limit?: number; cursor?: string }) =>
      inspectArchiveEvidence(
        access,
        archiveId,
        options,
        dependencies.archiveImageOwnership,
      ),
    inspectArchiveRecoveryRanges: (
      archiveRecoveryId: string,
      options?: { limit?: number; cursor?: string },
    ) => inspectArchiveRecoveryRanges(
      access,
      archiveRecoveryId,
      options,
      dependencies.archiveImageOwnership,
    ),
    inspectCatalogTitleDamage: (
      archiveId: string,
      options?: { limit?: number; cursor?: string },
    ) => inspectCatalogTitleDamage(access, archiveId, options),
    inspectDamagePreviewRecreation: (id: string, selection?: unknown) => inspectDamagePreviewRecreation(access, id, selection, dependencies.archiveImageOwnership),
    recreateDamagePreview: (id: string, input: unknown) => recreateDamagePreview(access, id, input, dependencies.archiveImageOwnership),
    requestDamagePreview: (archiveId: string, input: unknown) => requestDamagePreview(access, archiveId, input, dependencies.archiveImageOwnership),
    inspectDamagePreview: (id: string) => inspectDamagePreview(access, id, dependencies.archiveImageOwnership),
    waitDamagePreview: (id: string, options: { timeoutMs: number; pollMs?: number }) => waitDamagePreview(access, id, options, dependencies.archiveImageOwnership),
    cancelDamagePreview: (id: string, key: unknown) => cancelDamagePreview(access, id, key),
    deleteDamagePreviewMedia: (id: string, input: unknown) => removeDamagePreviewMedia(access, id, input, "explicit_deletion"),
    cleanupDamagePreviewMedia: (id: string, input: unknown) => removeDamagePreviewMedia(access, id, input, "idle_cleanup"),
    exportDamagePreview: (identity: string, destination: string) => exportDamagePreview(access, identity, destination, dependencies.archiveImageOwnership),
    inspectDamagePreviewAvailability: (archiveId: string, input?: unknown) =>
      inspectDamagePreviewAvailability(access, archiveId, input, dependencies.archiveImageOwnership),
    previewDvdTitleDamageAcceptance: (
      archiveId: Parameters<typeof previewDvdTitleDamageAcceptance>[1],
      input?: Parameters<typeof previewDvdTitleDamageAcceptance>[2],
    ) => previewDvdTitleDamageAcceptance(access, archiveId, input),
    acceptDvdTitleDamage: (
      archiveId: Parameters<typeof acceptDvdTitleDamage>[1],
      input: Parameters<typeof acceptDvdTitleDamage>[2],
    ) => acceptDvdTitleDamage(access, archiveId, input),
    inspectDvdTitleDamageDecision: (
      archiveId: Parameters<typeof inspectDvdTitleDamageDecision>[1],
    ) => inspectDvdTitleDamageDecision(access, archiveId),
    previewDvdTitleDamageAcceptanceWithdrawal: (
      archiveId: Parameters<
        typeof previewDvdTitleDamageAcceptanceWithdrawal
      >[1],
      input: Parameters<typeof previewDvdTitleDamageAcceptanceWithdrawal>[2],
    ) => previewDvdTitleDamageAcceptanceWithdrawal(access, archiveId, input),
    withdrawDvdTitleDamageAcceptance: (
      archiveId: Parameters<typeof withdrawDvdTitleDamageAcceptance>[1],
      input: Parameters<typeof withdrawDvdTitleDamageAcceptance>[2],
    ) => withdrawDvdTitleDamageAcceptance(access, archiveId, input),
    inspectDamagePreviewRenditionAvailability: (identity: unknown, selection?: unknown) => inspectDamagePreviewRenditionAvailability(access, identity, dependencies.encodeOutputMediaProbe, dependencies.browserRenditionsEnabled, selection),
    requestDamagePreviewRendition: (identity: unknown, input: unknown) => requestDamagePreviewRendition(access, identity, input, dependencies.encodeOutputMediaProbe, dependencies.browserRenditionsEnabled),
    inspectEncodeOutputRenditionAvailability: (identity: unknown, selection?: unknown) => inspectEncodeOutputRenditionAvailability(access, identity, dependencies.encodeOutputMediaProbe, dependencies.browserRenditionsEnabled, selection),
    requestEncodeOutputRendition: (identity: unknown, input: unknown) => requestEncodeOutputRendition(access, identity, input, dependencies.encodeOutputMediaProbe, dependencies.browserRenditionsEnabled),
    inspectBrowserRendition: (id: unknown) => inspectBrowserRendition(access, id),
    inspectEncodeOutput: (
      artifactIdentity: unknown,
      page?: { receiptLimit?: number; receiptOffset?: number },
    ) =>
      inspectEncodeOutput(
        access,
        artifactIdentity,
        dependencies.encodeOutputMediaProbe,
        page,
      ),
    inspectEncodeOutputIntervals: (artifactIdentity: unknown, input: unknown) =>
      inspectEncodeOutputIntervals(access, artifactIdentity, input, dependencies.encodeOutputMediaProbe, dependencies.browserRenditionsEnabled),
    previewEncodeOutputKeep: (artifactIdentity: unknown, input?: unknown) =>
      previewEncodeOutputKeep(access, artifactIdentity, input, dependencies.encodeOutputMediaProbe),
    keepFailedEncodeOutput: (artifactIdentity: unknown, input: unknown) =>
      keepFailedEncodeOutput(access, artifactIdentity, input, dependencies.encodeOutputMediaProbe),
    acknowledgeEncodeOutputInspection: (artifactIdentity: unknown, input: unknown) =>
      acknowledgeEncodeOutputInspection(access, artifactIdentity, input, dependencies.encodeOutputMediaProbe),
    exportEncodeOutput: (input: {
      artifactIdentity: unknown;
      destination: unknown;
    }) => exportEncodeOutput(access, input),
    submitArchiveRequest: (input: {
      mutationKey: unknown;
      detectedDiscId: string;
      evidenceFormat?: unknown;
      review?: unknown;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const detectedDiscId = input.detectedDiscId.trim();
      if (detectedDiscId === "") {
        throw new Error("Detected Disc ID is required.");
      }
      if (
        input.evidenceFormat !== undefined &&
        input.evidenceFormat !== DVD_RECOVERY_EVIDENCE_FORMAT
      ) {
        throw new UnsupportedArchiveEvidenceFormatError();
      }
      const request = access.archiveRequests.submit({
        mutationKey,
        detectedDiscId: detectedDiscId as DetectedDiscId,
        review: parseArchiveSourceReview(input.review),
        ...(input.evidenceFormat === undefined
          ? {}
          : { evidenceFormat: input.evidenceFormat }),
      });
      return {
        archiveRequest: {
          id: request.id,
          detectedDiscId: request.detectedDiscId,
          status: request.status,
          priority: request.priority,
          createdAt: request.createdAt.toISOString(),
          updatedAt: request.updatedAt.toISOString(),
        },
      };
    },
    submitRearchiveRequest: (input: {
      mutationKey: unknown;
      sourceArchiveId: string;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const sourceArchiveId = input.sourceArchiveId.trim();
      if (sourceArchiveId === "") {
        throw new Error("Original Disc Archive ID is required.");
      }
      const request = access.archiveRequests.submitRearchive({
        mutationKey,
        sourceArchiveId: sourceArchiveId as OriginalDiscArchiveId,
      });
      return {
        archiveRequest: {
          id: request.id,
          detectedDiscId: request.detectedDiscId,
          rearchiveSourceArchiveId: request.rearchiveSourceArchiveId,
          status: request.status,
          priority: request.priority,
          waiting: describeArchiveRequestWaitingStatus(
            access.archiveRequests.waitingStatus(request.id),
          ),
          createdAt: request.createdAt.toISOString(),
          updatedAt: request.updatedAt.toISOString(),
        },
      };
    },
    cancelArchiveRequest: (input: { mutationKey: unknown; archiveRequestId: string; review?: unknown }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const archiveRequest = access.archiveRequests.cancelWithReplay({
        mutationKey, id: input.archiveRequestId as ArchiveRequestId,
        review: parseArchiveRequestReview(input.review, "cancel"),
      });
      return { archiveRequest };
    },
    retryArchiveRequest: (input: { mutationKey: unknown; archiveRequestId: string; review?: unknown }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const archiveRequest = access.archiveRequests.retryWithReplay({
        mutationKey, id: input.archiveRequestId as ArchiveRequestId,
        review: parseArchiveRequestReview(input.review, "retry"),
      });
      return { archiveRequest };
    },
    retryDiscInspection: (input: { mutationKey: unknown; discInspectionId: string; review?: unknown }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const inspection = access.discInspections.requestRetryWithReplay({
        mutationKey, id: input.discInspectionId as DiscInspectionId,
        review: parseInspectionRetryReview(input.review),
      });
      return { inspection };
    },
    inspectDvdDiscVerification: (archiveRecoveryId: string) => {
      const id = requiredString(
        archiveRecoveryId,
        "Archive Recovery ID",
      );
      if (id.length > 256) throw new RangeError("Invalid Archive Recovery ID.");
      return inspectDvdDiscVerification(access, id as ArchiveRecoveryId);
    },
    previewDvdDiscConfirmation: (archiveRecoveryId: string) => {
      const id = requiredString(
        archiveRecoveryId,
        "Archive Recovery ID",
      );
      if (id.length > 256) throw new RangeError("Invalid Archive Recovery ID.");
      return previewDvdDiscConfirmation(
        access,
        id as ArchiveRecoveryId,
        dependencies.archiveImageOwnership,
      );
    },
    inspectDvdRecoveryReconciliation: (archiveRecoveryId: string) => {
      const id = requiredString(
        archiveRecoveryId,
        "Archive Recovery ID",
      );
      if (id.length > 256) throw new RangeError("Invalid Archive Recovery ID.");
      return inspectDvdRecoveryReconciliation(
        access,
        id as ArchiveRecoveryId,
      );
    },
    reconcileDvdRecovery: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
    }) => {
      const archiveRecoveryId = requiredString(
        input.archiveRecoveryId,
        "Archive Recovery ID",
      );
      if (archiveRecoveryId.length > 256) {
        throw new RangeError("Invalid Archive Recovery ID.");
      }
      return requestDvdRecoveryReconciliation(access, {
        mutationKey: parseMutationKey(input.mutationKey),
        archiveRecoveryId: archiveRecoveryId as ArchiveRecoveryId,
      });
    },
    stopDvdRecovery: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
      attemptId: unknown;
    }) => {
      const archiveRecoveryId = requiredString(
        input.archiveRecoveryId,
        "Archive Recovery ID",
      );
      const attemptId = requiredString(
        input.attemptId,
        "Archive Recovery attempt ID",
      );
      if (archiveRecoveryId.length > 256 || attemptId.length > 256) {
        throw new RangeError("Invalid Archive Recovery Stop identity.");
      }
      return requestDvdRecoveryStop(access, {
        mutationKey: parseMutationKey(input.mutationKey),
        archiveRecoveryId: archiveRecoveryId as ArchiveRecoveryId,
        attemptId: attemptId as ArchiveRecoveryAttemptId,
      });
    },
    finishDvdRecovery: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
      attemptId: unknown;
      checkpointDigest: unknown;
    }) => {
      const recoveryId = requiredString(input.archiveRecoveryId, "Archive Recovery ID");
      const attemptId = requiredString(input.attemptId, "Archive Recovery attempt ID");
      const checkpointDigest = requiredString(input.checkpointDigest, "Archive Recovery checkpoint digest");
      if (recoveryId.length > 256 || attemptId.length > 256 || !/^[0-9a-f]{64}$/.test(checkpointDigest)) {
        throw new RangeError("Invalid Archive Recovery Finish identity.");
      }
      const handoff = access.dvdRecoveryHandoffs.requestFinish({
        recoveryId: recoveryId as ArchiveRecoveryId,
        mutationKey: parseMutationKey(input.mutationKey),
        attemptId,
        checkpointDigest,
      });
      return { archiveRecoveryId: recoveryId, originalDiscArchiveId: handoff.originalDiscArchiveId,
        attemptId, checkpointDigest, status: "requested" as const };
    },
    resumeDvdRecovery: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
      attemptId: unknown;
      checkpointRevision: unknown;
      checkpointDigest: unknown;
      speedMode: unknown;
    }) => {
      const archiveRecoveryId = requiredString(
        input.archiveRecoveryId,
        "Archive Recovery ID",
      );
      const attemptId = requiredString(
        input.attemptId,
        "Archive Recovery attempt ID",
      );
      const checkpointDigest = requiredString(
        input.checkpointDigest,
        "Archive Recovery checkpoint digest",
      );
      if (
        archiveRecoveryId.length > 256 || attemptId.length > 256 ||
        !Number.isSafeInteger(input.checkpointRevision) ||
        Number(input.checkpointRevision) <= 0 ||
        !/^[0-9a-f]{64}$/.test(checkpointDigest) ||
        input.speedMode !== "normal" && input.speedMode !== "low"
      ) {
        throw new RangeError("Invalid Archive Recovery Resume input.");
      }
      return requestDvdRecoveryResume(access, {
        mutationKey: parseMutationKey(input.mutationKey),
        archiveRecoveryId: archiveRecoveryId as ArchiveRecoveryId,
        attemptId: attemptId as ArchiveRecoveryAttemptId,
        checkpointRevision: Number(input.checkpointRevision),
        checkpointDigest,
        speedMode: input.speedMode,
      }, dependencies.archiveImageOwnership);
    },
    verifyDisc: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
      discInspectionId: unknown;
      checkpointRevision: unknown;
      checkpointDigest: unknown;
    }) => {
      const archiveRecoveryId = requiredString(
        input.archiveRecoveryId,
        "Archive Recovery ID",
      );
      const discInspectionId = requiredString(
        input.discInspectionId,
        "Disc Inspection ID",
      );
      const checkpointDigest = requiredString(
        input.checkpointDigest,
        "checkpoint digest",
      );
      if (
        archiveRecoveryId.length > 256 ||
        discInspectionId.length > 256 ||
        !Number.isSafeInteger(input.checkpointRevision) ||
        Number(input.checkpointRevision) <= 0 ||
        !/^[0-9a-f]{64}$/.test(checkpointDigest)
      ) throw new RangeError("Invalid DVD Disc Verification input.");
      return requestDvdDiscVerification(access, {
        mutationKey: parseMutationKey(input.mutationKey),
        archiveRecoveryId: archiveRecoveryId as ArchiveRecoveryId,
        discInspectionId: discInspectionId as DiscInspectionId,
        checkpointRevision: Number(input.checkpointRevision),
        checkpointDigest,
      });
    },
    confirmDisc: (input: {
      mutationKey: unknown;
      archiveRecoveryId: unknown;
      originalDiscArchiveId: unknown;
      archiveRecoveryAttemptId: unknown;
      discInspectionId: unknown;
      detectedDiscId: unknown;
      mediaGeneration: unknown;
      verificationId: unknown;
      verificationWorkerExecutionId: unknown;
      verificationOutcome: unknown;
      verificationResultDigest: unknown;
      checkpointRevision: unknown;
      checkpointDigest: unknown;
      acknowledgeMixedSource: unknown;
    }) => {
      const archiveRecoveryId = requiredString(
        input.archiveRecoveryId,
        "Archive Recovery ID",
      );
      const originalDiscArchiveId = requiredString(
        input.originalDiscArchiveId,
        "Original Disc Archive ID",
      );
      const archiveRecoveryAttemptId = requiredString(
        input.archiveRecoveryAttemptId,
        "Archive Recovery attempt ID",
      );
      const discInspectionId = requiredString(
        input.discInspectionId,
        "Disc Inspection ID",
      );
      const detectedDiscId = requiredString(
        input.detectedDiscId,
        "Detected Disc ID",
      );
      const mediaGeneration = requiredString(
        input.mediaGeneration,
        "media generation",
      );
      const verificationId = requiredString(
        input.verificationId,
        "DVD Disc Verification ID",
      );
      const verificationWorkerExecutionId = requiredString(
        input.verificationWorkerExecutionId,
        "verification worker execution ID",
      );
      const verificationResultDigest = requiredString(
        input.verificationResultDigest,
        "verification result digest",
      );
      const checkpointDigest = requiredString(
        input.checkpointDigest,
        "checkpoint digest",
      );
      if (
        [
          archiveRecoveryId,
          originalDiscArchiveId,
          archiveRecoveryAttemptId,
          discInspectionId,
          detectedDiscId,
          mediaGeneration,
          verificationId,
          verificationWorkerExecutionId,
        ].some((value) => value.length > 256) ||
        (input.verificationOutcome !== "mismatch" &&
          input.verificationOutcome !== "inconclusive") ||
        !/^[0-9a-f]{64}$/.test(verificationResultDigest) ||
        !Number.isSafeInteger(input.checkpointRevision) ||
        Number(input.checkpointRevision) <= 0 ||
        !/^[0-9a-f]{64}$/.test(checkpointDigest) ||
        input.acknowledgeMixedSource !== true
      ) throw new RangeError("Invalid DVD Disc Confirmation input.");
      return recordDvdDiscConfirmation(access, {
        mutationKey: parseMutationKey(input.mutationKey),
        archiveRecoveryId: archiveRecoveryId as ArchiveRecoveryId,
        originalDiscArchiveId:
          originalDiscArchiveId as OriginalDiscArchiveId,
        archiveRecoveryAttemptId:
          archiveRecoveryAttemptId as ArchiveRecoveryAttemptId,
        discInspectionId: discInspectionId as DiscInspectionId,
        detectedDiscId: detectedDiscId as DetectedDiscId,
        mediaGeneration,
        verificationId: verificationId as DvdDiscVerificationId,
        verificationWorkerExecutionId,
        verificationOutcome: input.verificationOutcome,
        verificationResultDigest,
        checkpointRevision: Number(input.checkpointRevision),
        checkpointDigest,
        acknowledgeMixedSource: true,
      }, dependencies.archiveImageOwnership);
    },
    submitFilesystemVerification: (input: {
      mutationKey: unknown;
      target: FilesystemVerificationTarget;
      targetId: string;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      if (input.target !== "original_disc_archive" &&
        input.target !== "encode_job_output") {
        throw new RangeError("Unknown verification target.");
      }
      const targetId = input.targetId.trim();
      if (targetId.length === 0 || targetId.length > 256) {
        throw new RangeError("Invalid verification target ID.");
      }
      const targetReference = input.target === "original_disc_archive"
        ? { target: input.target, targetId: targetId as OriginalDiscArchiveId }
        : { target: input.target, targetId: targetId as EncodeJobId };
      const run = access.filesystemVerification.submit({ mutationKey, ...targetReference });
      return { verificationRun: {
        id: run.id,
        target: run.target,
        targetId: run.targetId,
        status: run.status,
        progressPhase: run.progressPhase,
        createdAt: run.createdAt.toISOString(),
        updatedAt: run.updatedAt.toISOString(),
      } };
    },
    filesystemVerificationInventory: (
      input: Parameters<typeof readFilesystemVerificationInventory>[1],
    ) => readFilesystemVerificationInventory(access, input),
    submitArchiveAudit: (input: {
      mutationKey: unknown;
      bounds: ArchiveAuditBounds;
    }) => {
      const mutationKey = parseMutationKey(input.mutationKey);
      const run = access.archiveAudits.submit({ mutationKey, bounds: input.bounds });
      return { archiveAuditRun: {
        id: run.id,
        status: run.status,
        bounds: run.bounds,
        progress: {
          phase: run.progressPhase,
          recordCount: run.recordCount,
          recordsProcessed: run.recordsProcessed,
        },
        createdAt: run.createdAt.toISOString(),
        updatedAt: run.updatedAt.toISOString(),
      } };
    },
    catalogReview: (
      id: OriginalDiscArchiveId,
      coordinates: CatalogReviewPageCoordinates,
      automaticCatalogingConfigured: boolean,
    ) => readCatalogReview(access, id, coordinates, automaticCatalogingConfigured),
    previewRearchiveMappingProposal: (
      input: RearchiveMappingProposalOperationInput,
    ) => {
      const proposalInput = rearchiveMappingProposalInput(input);
      return access.readConsistentSnapshot((snapshot) => {
        const targetArchive = snapshot.catalog.listOriginalDiscArchives({
          ids: [proposalInput.originalDiscArchiveId],
          limit: 1,
        })[0];
        if (targetArchive === undefined) {
          return presentRearchiveMappingProposal(
            snapshot,
            snapshot.catalog.previewRearchiveMappingProposal(proposalInput),
          );
        }
        const evidenceArchiveIds = [...new Set([
          ...(targetArchive.rearchiveSourceArchiveId === null
            ? []
            : [targetArchive.rearchiveSourceArchiveId]),
          targetArchive.id,
        ])];
        const evidenceHeaders = snapshot.catalog.findDvdArchiveEvidenceHeaders(
          evidenceArchiveIds,
        );
        const workflowEvidence = snapshot.catalog
          .readDvdCatalogReviewWorkflowEvidence([{
            originalDiscArchiveId: proposalInput.originalDiscArchiveId,
            evidenceHeader: evidenceHeaders.get(
              proposalInput.originalDiscArchiveId,
            ) ?? null,
          }]).get(proposalInput.originalDiscArchiveId);
        if (workflowEvidence === undefined) {
          throw new DomainInvariantError(
            "Catalog Review workflow evidence is unavailable",
          );
        }
        assertCatalogReviewMappingAvailable(
          snapshot,
          proposalInput.originalDiscArchiveId,
          workflowEvidence,
        );
        const proposal = snapshot.catalog.previewRearchiveMappingProposal(
          proposalInput,
        );
        return presentRearchiveMappingProposal(
          snapshot,
          proposal,
          evidenceHeaders,
        );
      });
    },
    saveRearchiveMappingProposal: (
      input: RearchiveMappingProposalOperationInput & { mutationKey: unknown },
    ) => {
      const proposalInput = rearchiveMappingProposalInput(input);
      let proposal: RearchiveMappingProposalReview;
      try {
        proposal = access.catalog.saveRearchiveMappingProposal({
          ...proposalInput,
          mutationKey: parseMutationKey(input.mutationKey),
        });
      } catch (error) {
        rethrowCatalogMappingOperationError(
          access,
          proposalInput.originalDiscArchiveId,
          proposalInput.catalogRevision,
          error,
        );
      }
      return {
        message: "Re-archive Mapping Proposal saved",
        proposal: presentRearchiveMappingProposal(access, proposal),
      };
    },
    previewRearchiveAcceptance: (
      archiveId: Parameters<typeof previewRearchiveAcceptance>[1],
      command: Parameters<typeof previewRearchiveAcceptance>[2],
      mediaLibraryPath: Parameters<typeof previewRearchiveAcceptance>[3],
    ) => previewRearchiveAcceptance(
      access,
      archiveId,
      command,
      mediaLibraryPath,
    ),
    acceptRearchive: (
      archiveId: Parameters<typeof acceptRearchive>[1],
      command: Parameters<typeof acceptRearchive>[2],
      input: Parameters<typeof acceptRearchive>[3],
    ) => acceptRearchive(access, archiveId, command, input),
    catalogSuggestion: (
      id: OriginalDiscArchiveId,
      lookup: CatalogMetadataLookup | null,
      selection?: CatalogMetadataSelection,
    ) => suggestCatalogReview(access, id, lookup, selection),
    previewCatalogReviewCompletion: (
      archiveId: Parameters<typeof previewCatalogReviewCompletion>[1],
      command: Parameters<typeof previewCatalogReviewCompletion>[2],
      mediaLibraryPath: string,
    ) => previewCatalogReviewCompletion(
      access,
      archiveId,
      command,
      mediaLibraryPath,
    ),
    completeCatalogReview: (
      archiveId: Parameters<typeof completeCatalogReview>[1],
      command: Parameters<typeof completeCatalogReview>[2],
      input: Parameters<typeof completeCatalogReview>[3],
    ) => completeCatalogReview(access, archiveId, command, input),
    recordCatalogReviewEvidenceChoice: (
      archiveId: Parameters<typeof recordCatalogReviewEvidenceChoice>[1],
      command: Parameters<typeof recordCatalogReviewEvidenceChoice>[2],
      mutationKey: Parameters<typeof recordCatalogReviewEvidenceChoice>[3],
    ) => recordCatalogReviewEvidenceChoice(
      access,
      archiveId,
      command,
      mutationKey,
    ),
    searchMediaItems: (input: Parameters<typeof searchMediaItems>[1]) =>
      searchMediaItems(access, input),
    showMediaItem: (id: Parameters<typeof showMediaItem>[1]) => showMediaItem(access, id),
    previewMediaItemChange: (
      id: Parameters<typeof previewMediaItemChange>[1],
      action: "update" | "delete",
      changes?: Parameters<typeof previewMediaItemChange>[3],
    ) => previewMediaItemChange(access, id, action, changes),
    mutateMediaItem: (input: {
      mutationKey: unknown;
      command: MediaItemCommand;
      acknowledgedRevision?: string;
    }) => mutateMediaItem(access, input),
  };
}

export { formatVolumeLabel } from "./catalog-label.js";
export { describeDvdRecoveryStorage } from "./dvd-recovery-storage.js";
export {
  inspectDvdRecoveryReconciliation,
  requestDvdRecoveryReconciliation,
} from "./dvd-recovery-reconciliation.js";
export {
  dvdRecoveryStopAction,
  requestDvdRecoveryStop,
} from "./dvd-recovery-stop.js";
export {
  dvdRecoveryResumeAction,
  DvdRecoveryResumeUnavailableError,
  requestDvdRecoveryResume,
} from "./dvd-recovery-resume.js";
export {
  FILESYSTEM_VERIFICATION_INVENTORY_PAGE_LIMIT,
  readFilesystemVerificationInventory,
} from "./filesystem-verification-inventory.js";
export type {
  FilesystemVerificationInventoryInput,
} from "./filesystem-verification-inventory.js";
export {
  encodeOutputArtifactReferences,
  encodeOutputArtifactIdentity,
  EncodeOutputExportRejectedError,
  acknowledgeEncodeOutputInspection,
  EncodeOutputAcknowledgementRejectedError,
  InvalidEncodeOutputAcknowledgementError,
  InvalidEncodeOutputInspectionInputError,
  exportEncodeOutput,
  inspectEncodeOutput,
  InvalidEncodeOutputArtifactIdentityError,
  InvalidEncodeOutputExportInputError,
  probeEncodeOutputMedia,
  retainedEncodeOutputArtifactIdentity,
  validationFailedEncodeOutputArtifactIdentity,
} from "./encode-output-inspection.js";
export type {
  EncodeOutputArtifactReference,
  EncodeOutputExportReasonCode,
  EncodeOutputInspection,
  EncodeOutputInspectionReceipt,
  EncodeOutputInspectionReasonCode,
  EncodeOutputMediaInspection,
  EncodeOutputMediaProbe,
  EncodeOutputMediaStream,
  EncodeOutputStreamKind,
} from "./encode-output-inspection.js";
export { readMediaItemsWithAncestors } from "./media-item-ancestor-context.js";
export { readCatalogReview, serializeDiscSelection, serializeMediaItem } from "./catalog-review-read.js";
export type { CatalogReviewPageCoordinates } from "./catalog-review-read.js";
export {
  CATALOG_REVIEW_PAGE_LIMIT,
  parseCatalogReviewCursor,
  readCatalogReviewPage,
} from "./catalog-review-page.js";
export {
  assertCatalogReviewMappingAvailable,
  assertLegacyCatalogReviewCompletionAvailable,
  CatalogReviewMappingUnavailableError,
  CatalogReviewCompletionUnavailableError,
  CatalogReviewRevisionStaleError,
  describeCatalogReviewWorkflow,
} from "./catalog-review-workflow.js";
export type {
  CatalogReviewWorkflow,
  CatalogReviewWorkflowAction,
  CatalogReviewWorkflowReason,
  CatalogReviewWorkflowReasonCode,
} from "./catalog-review-workflow.js";
export * from "./catalog-review-types.js";
export * from "./catalog-review-command.js";
export * from "./catalog-review-completion.js";
export * from "./catalog-review-choice.js";
export * from "./catalog-review-completion-preview-token.js";
export * from "./rearchive-acceptance.js";
export * from "./rearchive-acceptance-preview-token.js";
export * from "./dvd-title-damage-acceptance-preview.js";
export * from "./dvd-title-damage-acceptance-preview-token.js";
export * from "./dvd-title-damage-acceptance.js";
export * from "./dvd-title-damage-acceptance-withdrawal.js";
export * from "./dvd-title-damage-acceptance-withdrawal-preview-token.js";
export * from "./archive-request-input.js";
export type { MediaItemCommand } from "./media-item-operations.js";
export * from "./catalog-automation.js";
export {
  configuredTmdbCatalogLookup,
  createTmdbCatalogLookup,
  tmdbCredentialFromEnvironment,
  type DiscIdentificationProvider,
  type TmdbCredential,
} from "./tmdb-catalog-adapter.js";
export { suggestCatalogReview } from "./catalog-suggestion.js";
export { executeDiscSelectionCommand, previewDiscSelection, previewDiscSelectionChange } from "./disc-selection-operations.js";
export { mediaOutputPath, suggestedMediaOutputPath } from "./media-output-path.js";
export {
  cancelEncodeJob,
  enqueueEncodeJob,
  EncodeBindingRejectedError,
  InvalidEncodeJobInputError,
  parseEncodeBindingPairs,
  parseEncodeEnqueueInput,
  type EncodeQueueBindingResolution,
  previewEncodeRequeue,
  readQueueOptions,
  requeueEncodeJob,
  resolveQueueLogicalJobs,
  serializeJob,
} from "./encode-jobs.js";

export * from "./notifications.js";
export * from "./notification-policy.js";
export * from "./notification-validation.js";
export * from "./notification-config.js";
export * from "./notification-dispatch.js";
export * from "./notification-transport.js";

export { inspectArchiveEvidence, InvalidArchiveEvidenceInputError } from "./archive-evidence.js";
export { InvalidDamagePreviewInputError } from "./damage-preview-input.js";
export type { DamagePreviewInput, PlaybackRange } from "./damage-preview-input.js";
export type DamagePreviewAvailability = Awaited<ReturnType<typeof inspectDamagePreviewAvailability>>;
export {
  describeArchiveArtifact,
  enrichArchiveArtifactSourceIdentity,
} from "./archive-artifact.js";
export type {
  ArchiveArtifact,
  ArchiveArtifactAction,
  ArchiveArtifactReason,
  ArchiveArtifactRecoveryState,
} from "./archive-artifact.js";
export {
  inspectArchiveRecoveryRanges,
  InvalidArchiveRecoveryRangesInputError,
  presentArchiveRecoveryRangeEvidence,
} from "./archive-recovery-ranges.js";
export {
  inspectCatalogTitleDamage,
  InvalidCatalogTitleDamageInputError,
  StaleCatalogTitleDamageCursorError,
} from "./catalog-title-damage.js";

export * from "./damage-preview-operations.js";
export { cleanupDamagePreviewMedia } from "./damage-preview-media-removal.js";

export { reviewDamagePreviewEvidence } from "./damage-preview.js";

export type DamagePreviewInspection = Awaited<ReturnType<typeof inspectDamagePreview>>;

export { InvalidEncodingReadinessInputError, type EncodingReadiness } from "./encoding-readiness.js";

export { EncodeSourceDecisionRejectedError, InvalidEncodeSourceDecisionError } from "./encode-source-decision.js";

export { claimNextEncodeJob, assertEncodeClaimSource } from "./encode-claim.js";

export { InvalidEncodeOutputIntervalInputError } from "./encode-output-correspondence.js";
export type { EncodeOutputIntervalInspection } from "./encode-output-correspondence.js";
export { previewEncodeOutputKeep, InvalidEncodeOutputKeepPreflightInputError } from "./encode-output-keep-preflight.js";
export type { EncodeOutputKeepPreflight } from "./encode-output-keep-preflight.js";
export { measureEncodeSourceCell, measureEncodeOutputCell, measureBrowserRenditionTimeline } from "./encode-output-cell-correspondence.js";
export type { EncodeSourceCellMeasurement, CorrespondenceMediaTool } from "./encode-output-cell-correspondence.js";
export { keepFailedEncodeOutput, EncodeOutputKeepRejectedError, InvalidEncodeOutputKeepInputError } from "./encode-output-keep.js";
export type { EncodeOutputKeepResult } from "./encode-output-keep.js";

export * from "./encode-output-rendition.js";
export type DamagePreviewRecreationReview = Awaited<ReturnType<typeof inspectDamagePreviewRecreation>>;

export * from "./damage-preview-rendition.js";

export { runDiscIdentificationLookup } from "./automatic-disc-identification.js";

export { listArchiveReviews };
export { readCatalogingAttention } from "./disc-catalog-operations.js";
