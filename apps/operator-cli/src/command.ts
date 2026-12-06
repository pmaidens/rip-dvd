import { describeReleaseError, RELEASE_UNAVAILABLE } from "@rip-dvd/application";
import { ARCHIVE_REVIEW_UNAVAILABLE, describeArchiveReviewError } from "@rip-dvd/application";
import { InvalidArchivingReviewError } from "@rip-dvd/application";
import { StaleArchivingReviewError } from "@rip-dvd/data-access";
import { runBrowserRendition } from "./encode-output-rendition.js";
import { runNotifications } from "./notifications.js";
import { runDamagePreview } from "./damage-preview.js";
import { readStructuredObject, StructuredInputError } from "./structured-input.js";
import {
  CATALOG_REVIEW_PAGE_LIMIT,
  createApplicationOperations,
  configuredTmdbCatalogLookup,
  InvalidArtworkInputError,
  InvalidArtworkLanguageInputError,
  DiscIntakeEvidenceError,
  DISC_CATALOG_UNAVAILABLE,
  InvalidDiscCatalogInputError,
  InvalidSeasonWorkspaceQueryError,
  InvalidTvCatalogInputError,
  StaleDiscCatalogCursorError,
  StaleSeasonWorkspaceCursorError,
  PreviousDiscsListChangedError,
  InvalidDiscIdentificationInputError,
  readDiscIntakeHistory,
  supportsOperationSummary,
  readDiscIntakeReport,
  DvdDiscVerificationUnavailableError,
  DvdRecoveryResumeUnavailableError,
  InvalidCatalogTitleDamageInputError,
  InvalidArchiveEvidenceInputError,
  InvalidArchiveRecoveryRangesInputError,
  InvalidNotificationInputError,
  NotificationsUnavailableError,
  createTmdbCatalogLookup,
  EncodeOutputExportRejectedError,
  EncodeOutputAcknowledgementRejectedError,
  InvalidEncodeOutputAcknowledgementError,
  InvalidEncodeOutputInspectionInputError,
  InvalidEncodeOutputIntervalInputError,
  InvalidEncodeOutputKeepPreflightInputError,
  InvalidEncodeOutputKeepInputError,
  EncodeOutputKeepRejectedError,
  InvalidEncodeOutputArtifactIdentityError,
  InvalidEncodeOutputExportInputError,
  generateMutationKey,
  InvalidArchivingSettingsInputError,
  InvalidMutationKeyError,
  InvalidProfileInputError,
  parseMutationKey,
  parseCatalogReviewCursor,
  readCatalogReviewPage,
  inspectOperationsWithArtifacts,
  isOperationKind,
  isWaitableKind,
  OPERATION_KINDS,
  validOperationLimit,
  waitForOperation,
  tmdbCredentialFromEnvironment,
  type CatalogMetadataLookup,
  type CatalogMetadataSelection,
  type CatalogReviewPageCoordinates,
  type EncodeOutputMediaProbe,
  InvalidEncodeJobInputError,
  InvalidLegacyCatalogMigrationInputError,
  EncodeBindingRejectedError,
  parseEncodeBindingPairs,
  InvalidEncodeSourceDecisionError,
  serializeJob,
  StaleCatalogTitleDamageCursorError,
  UnsupportedArchiveEvidenceFormatError,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import {
  DiscCatalogError,
  DiscIdentificationRevisionChangedError,
  InvalidDiscIdentificationCandidateError,
  DomainInvariantError,
  EncodeWorkConflictError,
  DvdRecoveryStorageUnavailableError,
  DvdRecoveryEvidenceAdmissionClosedError,
  DvdRecoveryEvidenceEncodingUnavailableError,
  InvalidStatusTransitionError,
  MutationKeyConflictError,
  DiscArtworkConflictError,
  ArtworkLanguageRevisionChangedError,
  OpticalDriveOrderSaveError,
  RecordNotFoundError,
  StaleEncodeRequeuePreviewError,
  StaleDvdDiscVerificationError,
  StaleDvdDiscConfirmationError,
  StaleArchiveRecoveryAttemptError,
  StaleArchiveRecoveryCheckpointError,
  validateEncodeQueueSearchQuery,
  type CatalogReviewArchiveListCursor,
  type OriginalDiscArchiveId,
  type FilesystemVerificationTarget,
  type DataAccess,
  type EncodingProfileId,
} from "@rip-dvd/data-access";
import { runDiscSelection } from "./disc-selection.js";
import { runMediaItem } from "./media-item.js";
import { runMappingProposal } from "./mapping-proposal.js";
import { runCatalogReviewCompletion } from "./catalog-review-completion.js";
import { runCatalogReviewChoice } from "./catalog-review-choice.js";
import { runDvdTitleDamageAcceptancePreview } from
  "./dvd-title-damage-acceptance-preview.js";
import { runDvdTitleDamageAcceptance } from
  "./dvd-title-damage-acceptance.js";
import { runDvdTitleDamageAcceptanceWithdrawal } from
  "./dvd-title-damage-acceptance-withdrawal.js";
import { runRearchiveMappingProposal } from "./rearchive-mapping-proposal.js";
import { runRearchiveAcceptance } from "./rearchive-acceptance.js";

export type CommandExitCode = 0 | 1 | 2 | 3;

interface CommandIO {
  openAccess(catalogMigration?: "plan" | "apply"): DataAccess;
  encodeOutputMediaProbe?: EncodeOutputMediaProbe;
  browserRenditionsEnabled?: boolean;
  mediaLibraryPath?(): string;
  originalsLibraryPath?(): string;
  getLookup?(): CatalogMetadataLookup | null;
  readStdin?(): string;
  readFile?(path: string): string;
  stdout(text: string): void;
  stderr(text: string): void;
}

type RecoveryOperations = ReturnType<typeof createApplicationOperations>;
type RecoveryCommandSpec = {
  description: string;
  targetFlag: "--archive-request-id" | "--disc-inspection-id";
  reviewSchema: Record<string, string>;
  exampleReview: Record<string, string | null>;
  run(operations: RecoveryOperations, mutationKey: string, id: string, review: unknown): unknown;
};

const recoveryCommands = {
  "cancel-archive-request": {
    description: "Cancel an Archive Request.",
    targetFlag: "--archive-request-id",
    reviewSchema: {
      status: "pending | running | needs_attention",
      attemptId: "Current Archive Job ID, or null when no job exists. Required for running cancellation.",
    },
    exampleReview: { status: "pending", attemptId: null },
    run: (operations, mutationKey, id, review) =>
      operations.cancelArchiveRequest({ mutationKey, archiveRequestId: id, review }),
  },
  "retry-archive-request": {
    description: "Retry an Archive Request needing attention.",
    targetFlag: "--archive-request-id",
    reviewSchema: { status: "needs_attention", attemptId: "Current Archive Job ID, or null when no job exists." },
    exampleReview: { status: "needs_attention", attemptId: "<archive-job-id>" },
    run: (operations, mutationKey, id, review) =>
      operations.retryArchiveRequest({ mutationKey, archiveRequestId: id, review }),
  },
  "retry-disc-inspection": {
    description: "Request a Disc Inspection retry.",
    targetFlag: "--disc-inspection-id",
    reviewSchema: { attemptId: "Current failed Disc Inspection attempt ID." },
    exampleReview: { attemptId: "<inspection-attempt-id>" },
    run: (operations, mutationKey, id, review) =>
      operations.retryDiscInspection({ mutationKey, discInspectionId: id, review }),
  },
} satisfies Record<string, RecoveryCommandSpec>;

type RecoveryCommand = keyof typeof recoveryCommands;

function isRecoveryCommand(name: string): name is RecoveryCommand {
  return Object.hasOwn(recoveryCommands, name);
}

const retiredCommandGuidance = {
  interactive:
    "Bare 'rip-dvd' now shows JSON help. Inspect Detected Discs, then use submit-archive-request.",
  rip: "Use submit-archive-request for a Detected Disc, then inspect or wait for the Archive Request.",
  scan: "Disc Inspection runs in the Archive Worker. Use inspect optical-drives, detected-discs, or disc-inspections.",
  title: "Use Catalog Review and Disc Selection commands after preservation.",
  extras: "Use Catalog Review and Disc Selection commands after preservation.",
  queue: "Use inspect for Archive Requests and jobs, or encode-queue for encoding work.",
  encode: "Use encode-queue, encode-enqueue, encode-requeue, and encode-cancel. The Encode Worker executes queued work.",
  join: "This media-file utility has no JSON CLI replacement and is outside the supported operator workflows.",
} as const;

function isRetiredCommand(name: string): name is keyof typeof retiredCommandGuidance {
  return Object.hasOwn(retiredCommandGuidance, name);
}

const encodeBindingOptions = ["--binding-id", "--completed-revision-id"];

const commandDefinitions = [
  {
    name: "encode-readiness",
    description: "Inspect current source readiness without authorizing an Encode Job. Omit the archive ID to list archives.",
    usage: "rip-dvd encode-readiness [<archive-id>] [--offset <n>]",
    inputs: { arguments: ["archive-id"], options: ["--offset"] },
    example: "rip-dvd encode-readiness <archive-id>",
  },
  {
    name: "damage-preview",
    description: "Review and request checkpoint-bound Damage Previews; inspect, wait, cancel, export, or request worker-owned media deletion and idle cleanup while preserving history. Inspect the request to observe pending, completed or failed removal. Active Recovery requests wait durably for a planned checkpoint pause. Recreate without --key reviews retained evidence, optionally with {selection}; with --key submit {mode: exact|current_revision, recreationToken, preflightToken, selection?} as a new linked request.",
    usage: "rip-dvd damage-preview availability|request|inspect|wait|cancel|export|delete|cleanup|recreate|rendition-availability|request-rendition|inspect-rendition <identity> [--key <key>] [--json <input>|--stdin|--file <path>] [--timeout-ms <ms>] [--poll-ms <ms>] [--destination <path>]",
    inputs: { arguments: ["availability|request|inspect|wait|cancel|export|delete|cleanup|recreate|rendition-availability|request-rendition|inspect-rendition", "identity"], options: ["--json", "--stdin", "--file", "--key", "--timeout-ms", "--poll-ms", "--destination"] },
    example: "rip-dvd damage-preview availability <archive-id>",
    rendition: { identity: "damage-preview-v1.<request-id>.<clip-index>; inspect-rendition takes the rendition request ID", request: "--key <key> --json {reviewToken, burnSubtitleIndex?}; review with rendition-availability using the same subtitle selection" },
    recreation: {
      review: "rip-dvd damage-preview recreate <request-id> [--json '{\"selection\":{...}}']",
      request: "rip-dvd damage-preview recreate <request-id> --key <key> --file <reviewed-request.json>",
      input: { mode: ["exact", "current_revision"], recreationToken: "required", preflightToken: "required", selection: "required for current_revision; omitted for exact" },
      result: "A new linked request; admission is not generation completion. Exact inputs do not promise byte-identical output or watchability.",
    },
  },
  {
    name: "disc-intake",
    description: "Observe all registered Optical Drives, page Previous discs, or read durable history and attempt reports.",
    usage: "rip-dvd disc-intake overview | previous [--cursor <cursor>] | history <disc-inspections|archive-requests|original-disc-archives> <id> [--collection <name>] [--title <number>] [--limit 1..100] [--cursor <cursor>] | report <disc-inspections|archive-requests|original-disc-archives> <id> <attempt-id>",
    inputs: {
      arguments: ["overview|previous|history|report", "parent kind and ID for history and report", "attempt ID for report"],
      options: ["--collection", "--title (required for chapters, audio and subtitles)", "--limit (default 20)", "--cursor"],
    },
    example: "rip-dvd disc-intake overview",
  },
  {
    name: "archive-review",
    description: "Inspect a saved archive and its evidence, review playback bindings, or record source decisions.",
    usage: "rip-dvd archive-review list [--view <needs_review|reviewed>] [--query <text>] [--outcome <outcome>] [--limit <n>] [--cursor <cursor>] | show <archive-id> [--limit <n>] [--replacement-cursor <cursor>] | history|damage <archive-id> [--collection <name>] [--history-id <id>] [--limit <n>] [--cursor <cursor>] | preview|commit <archive-id> (--json <input>|--stdin|--file <path>) [--key <key>]",
    inputs: {
      arguments: ["list|show|history|damage|preview|commit", "archive-id (except list)"],
      options: ["--view", "--query", "--outcome", "--collection", "--revision (history)", "--history-id", "--disc-selection-id (decision history)", "--limit", "--cursor", "--replacement-cursor (show)", "--key (commit)", "--json", "--stdin", "--file"],
      history: ["checkpoints", "structural-assessments", "title-damage-assessments", "damage-previews", "decisions", "bindings", "recovery-passes",
        "legacy-selections", "encode-jobs", "committed-outcomes"],
      damage: ["title-assessments", "source-ranges"],
      preview: ["action (examples: archive_only, reopen, bind_playback, accept_title_damage, withdraw_title_damage, confirm_legacy_review, queue_replacements)", "expected (from show)",
        "operator (damage decisions)", "excludedTitleIdentityIds and mainFeatureResolutions (optional acceptance inputs)", "acceptedDecisionId (withdrawal)"],
      completion: {
        action: ["confirm_legacy_review", "queue_replacements"],
        expected: "Copy expected from show.",
        replacementEncodes: {
          required: true,
          emptyAllowedFor: "confirm_legacy_review",
          requiredPerJob: ["predecessorEncodeJobId", "bindingId", "encodingProfileId", "outputPath"],
          optionalPerJob: ["priority"],
        },
        nextPage: "Pass legacySourceReview.nextCursor to show --replacement-cursor.",
      },
      commit: ["reviewed preview inputs", "previewToken", "acknowledge: true", "evidence and damageAcknowledgement (acceptance)", "--key"],
    },
    example: "rip-dvd archive-review show synthetic-archive",
  },
  {
    name: "legacy-catalog-migration",
    description: "Plan and stage Legacy Disc Selection migration during offline maintenance.",
    usage: "rip-dvd legacy-catalog-migration plan | apply (--json <unit>|--stdin|--file <path>)",
    inputs: { arguments: ["plan|apply"], options: ["--json", "--stdin", "--file"] },
    example: "rip-dvd legacy-catalog-migration plan",
  },
  {
    name: "disc-catalog",
    description: "Find Disc Catalogs, suggest and save Movie or TV mappings, and review completed revisions and corrections.",
    usage: "rip-dvd disc-catalog list [--state <draft|completed|needs_mapping_review>] [--query <query>] [--limit <1-100>] [--cursor <cursor>] | history <disc-record-id> [--revision-id <id>] [--legacy-selection-id <id>] [--limit <1-100>] [--cursor <cursor>] | reopen <disc-record-id> --key <key> (--json <input>|--stdin|--file <path>) | show <disc-record-id> [--season-id <id>|--season-number <number>] [--collection <roster|titles|dispositions>] [--limit <1-100>] [--cursor <cursor>] | suggest <disc-record-id> [--season-id <id>|--season-number <number>] | preview <disc-record-id> (--json <input>|--stdin|--file <path>) | save-movie <disc-record-id> --key <key> (--json <input>|--stdin|--file <path>) | save-tv <disc-record-id> --key <key> (--json <input>|--stdin|--file <path>)",
    inputs: {
      arguments: ["list|show|history|reopen|suggest|preview|save-movie|save-tv", "disc-record-id (except list)"],
      options: ["--state", "--query", "--revision-id", "--legacy-selection-id", "--season-id", "--season-number", "--collection (defaults to roster)", "--limit (defaults to 20)", "--cursor", "--key", "--json", "--stdin", "--file"],
    },
    example: "rip-dvd disc-catalog show synthetic-record --season-number 2",
  },
  {
    name: "disc-identification",
    description: "Read or save Disc Identification, search for candidates, and resolve permitted poster previews.",
    usage: "rip-dvd disc-identification show <disc-record-id> [--inspection <disc-inspection-id>] | search <disc-record-id> --query <title> [--source <local|provider|both>] | preview <disc-record-id> --query-id <query-id> --handle <preview-handle> | save|mark-unidentified <disc-record-id> --key <key> (--json <object>|--stdin|--file <path>)",
    inputs: {
      arguments: ["show|search|preview|save|mark-unidentified", "disc-record-id"],
      options: ["--inspection (show)", "--query (search)", "--source (search, defaults to both)",
        "--query-id (from search)", "--handle (the result row's previewHandle)", "--key", "--json", "--stdin", "--file"],
      saveBody: { expectedDecisionRevision: "non-negative integer", kind: "movie|tv_show", title: "required", seasonNumber: "optional non-negative integer for TV",
        releaseId: "optional linked Release ID; null clears the selection" },
      candidateSaveBody: { expectedDecisionRevision: "non-negative integer", candidate: "selection object from a search result",
        seasonNumber: "optional non-negative integer for TV", releaseId: "optional linked Release ID; null clears the selection" },
      releaseContextSaveBody: { expectedDecisionRevision: "non-negative integer", releaseId: "linked Release ID or null" },
      markUnidentifiedBody: ["expectedDecisionRevision"],
    },
    example: `rip-dvd disc-identification save synthetic-record --key synthetic-decision --json '{"expectedDecisionRevision":0,"kind":"movie","title":"The Tern Signal"}'`,
  },
  {
    name: "release",
    description: "Find and inspect Releases, create with a first member, and add, edit or remove a Disc Record's membership.",
    usage: "rip-dvd release search [--query <label>] [--exact true] [--disc-record-id <id>] [--limit <1-100>] [--cursor <cursor>] | show <release-id> [--disc-record-id <id>] [--limit <1-100>] [--cursor <cursor>] | create <disc-record-id> --key <key> (--json <input>|--stdin|--file <path>) | put-membership|remove-membership <release-id> --key <key> (--json <input>|--stdin|--file <path>)",
    inputs: {
      arguments: ["search|show|create|put-membership|remove-membership", "release-id (show and membership writes)", "disc-record-id (create)"],
      options: ["--query", "--exact", "--disc-record-id", "--limit", "--cursor", "--key", "--json", "--stdin", "--file"],
      createBody: { label: "package label", details: "optional distinguishing packaging details", expectedDuplicateToken: "duplicateReview from an exact search for the label",
        discNumber: "optional printed text", role: "optional text" },
      membershipBody: { discRecordId: "Disc Record ID", expectedMembershipRevision: "reviewed membership revision or null for a new membership",
        discNumber: "optional printed text", role: "optional text" },
      removeMembershipBody: { discRecordId: "Disc Record ID", expectedMembershipRevision: "reviewed membership revision",
        expectedLastMember: "boolean from the reviewed member count", emptyRelease: "keep or delete when last, otherwise omit" },
    },
    example: "rip-dvd release search --query 'Lantern Harbour' --exact true",
  },
  {
    name: "artwork",
    description: "View, pin or reset permitted artwork for a Disc Record.",
    usage: "rip-dvd artwork <show|options> <disc-record-id> [--subject-revision <revision>] [--width <device-pixels>] | rip-dvd artwork <select|use-generic|reset> <disc-record-id> --key <key> (--json <object>|--stdin|--file <path>)",
    inputs: {
      arguments: ["show|options|select|use-generic|reset", "disc-record-id"],
      options: ["--subject-revision", "--width", "--key", "--json", "--stdin", "--file"],
      mutationBody: { expectedSubjectRevision: "non-negative integer", expectedArtworkRevision: "non-negative integer",
        versionId: "required for select only; exact version ID from options" },
    },
    example: "rip-dvd artwork options synthetic-record --subject-revision 1",
  },
  {
    name: "artwork-language",
    description: "Read or save the shared Artwork language.",
    usage: "rip-dvd artwork-language get | rip-dvd artwork-language set --key <key> (--json <object>|--stdin|--file <path>)",
    inputs: { arguments: ["get|set"], options: ["--key", "--json", "--stdin", "--file"],
      setBody: { expectedRevision: "non-negative integer", language: "ISO 639-1 code" } },
    example: `rip-dvd artwork-language set --key synthetic-artwork-language --json '{"expectedRevision":0,"language":"fr"}'`,
  },
  {
    name: "optical-drive-order",
    description: "Read or save the shared order of all registered Optical Drives.",
    usage: "rip-dvd optical-drive-order get | rip-dvd optical-drive-order set --key <key> (--json <object>|--stdin|--file <path>)",
    inputs: { arguments: ["get|set"], options: ["--key", "--json", "--stdin", "--file"],
      setBody: ["expectedRevision", "membershipToken", "driveIds"] },
    example: "rip-dvd optical-drive-order set --key synthetic-order-change --file reviewed-order.json",
  },
  {
    name: "archiving-settings",
    description: "Read or explicitly set whether the Archive Worker automatically requests inserted DVDs.",
    usage: "rip-dvd archiving-settings get | rip-dvd archiving-settings set --key <key> --enabled <true|false>",
    inputs: { arguments: ["get|set"], options: ["--key", "--enabled"] },
    example: "rip-dvd archiving-settings set --key synthetic-archiving-on --enabled true",
  },
  {
    name: "notifications",
    description: "Inspect push readiness, administer subscriptions, submit a test, and inspect queued, retrying, provider-accepted, expired or failed deliveries with redacted reasons, attempt counts, retry times and expiry. Archive Job outcomes, later Recovery completion and committed Recovery faults use this shared queue. Browser worker updates preserve subscriptions; no re-registration is needed.",
    usage: "rip-dvd notifications status|subscriptions|deliveries|register|remove|test [--key <key>] [--json <object>|--stdin|--file <path>] [--id <id>] [--event-id <id>] [--limit <1..100>]",
    inputs: { arguments: ["action"], options: ["--key", "--json", "--stdin", "--file", "--id", "--event-id", "--limit"] },
    example: "rip-dvd notifications status",
  },
  {
    name: "generate-key",
    description: "Generate a mutation key without submitting work.",
    usage: "rip-dvd generate-key",
    inputs: { arguments: [], options: [] },
    example: "rip-dvd generate-key",
  },
  {
    name: "submit-archive-request",
    description: "Submit an Archive Request for a Detected Disc.",
    usage: "rip-dvd submit-archive-request --key <key> --detected-disc-id <id> [--evidence-format dvd-recovery-evidence-v1] [--json <review>]",
    inputs: {
      arguments: [], options: ["--key", "--detected-disc-id", "--evidence-format", "--json"],
      reviewSchema: {
        inspectionId: "Current completed Disc Inspection ID for the Detected Disc.",
        previousRequestId: "Null for a first request, or the cancelled Archive Request ID for Request archive again.",
      },
    },
    example: `rip-dvd submit-archive-request --key 00000000-0000-4000-8000-000000000001 --detected-disc-id <id> --json '{"inspectionId":"<inspection-id>","previousRequestId":null}'`,
  },
  {
    name: "request-rearchive",
    description: "Request a fresh archive while retaining a prior Original Disc Archive.",
    usage: "rip-dvd request-rearchive --key <key> --source-archive-id <id>",
    inputs: { arguments: [], options: ["--key", "--source-archive-id"] },
    example: "rip-dvd request-rearchive --key 00000000-0000-4000-8000-000000000001 --source-archive-id <id>",
  },
  ...Object.entries(recoveryCommands)
    .map(([name, command]) => ({
      name,
      description: command.description,
      usage: `rip-dvd ${name} --key <key> ${command.targetFlag} <id> [--json <review>]`,
      inputs: { arguments: [], options: ["--key", command.targetFlag, "--json"], reviewSchema: command.reviewSchema },
      example: `rip-dvd ${name} --key 00000000-0000-4000-8000-000000000001 ${command.targetFlag} <id> --json '${JSON.stringify(command.exampleReview)}'`,
    })),
  {
    name: "filesystem-verification-inventory",
    description: "List paged archive or Encode Job output verification targets.",
    usage: "rip-dvd filesystem-verification-inventory --target <original_disc_archive|encode_job_output> [--offset <nonnegative integer>]",
    inputs: { arguments: [], options: ["--target", "--offset"] },
    example: "rip-dvd filesystem-verification-inventory --target original_disc_archive --offset 0",
  },
  {
    name: "submit-filesystem-verification",
    description: "Queue accessibility verification for an archive or Encode Job output.",
    usage: "rip-dvd submit-filesystem-verification --key <key> --target <original_disc_archive|encode_job_output> --id <id>",
    inputs: { arguments: [], options: ["--key", "--target", "--id"] },
    example: "rip-dvd submit-filesystem-verification --key 00000000-0000-4000-8000-000000000001 --target original_disc_archive --id <id>",
  },
  {
    name: "submit-archive-audit",
    description: "Queue a bounded, read-only Original Disc Archive audit.",
    usage: "rip-dvd submit-archive-audit --key <key> [--limit 1..1000] [--concurrency 1..8] [--file-timeout-ms 1..30000] [--runtime-timeout-ms 1..600000]",
    inputs: {
      arguments: [],
      options: ["--key", "--limit", "--concurrency", "--file-timeout-ms", "--runtime-timeout-ms"],
    },
    example: "rip-dvd submit-archive-audit --key 00000000-0000-4000-8000-000000000001 --limit 100",
  },
  {
    name: "archive-evidence",
    description: "Read committed DVD evidence and complete revision-bound source ranges.",
    usage: "rip-dvd archive-evidence <archive-id> [--limit 1..100] [--cursor <cursor>]",
    inputs: { arguments: ["archive-id"], options: ["--limit", "--cursor"] },
    example: "rip-dvd archive-evidence <archive-id> --limit 20",
  },
  {
    name: "archive-recovery",
    description: "Inspect complete source ranges or request DVD Disc Verification, Operator Disc Confirmation, checkpoint reconciliation, safe Stop, and explicit Resume for an Archive Recovery. Safe Stop queues browser notifications only after reads, writer, and checkpoint settle, with remaining source reported. Low speed is a firmware request whose accepted, rejected, or ignored result is reported on the recovery.",
    usage: "rip-dvd archive-recovery <ranges|inspect-verification|verify-disc|preview-disc-confirmation|confirm-disc|inspect-reconciliation|reconcile|stop|resume> <archive-recovery-id> [options]",
    inputs: {
      arguments: ["action: ranges|inspect-verification|verify-disc|preview-disc-confirmation|confirm-disc|inspect-reconciliation|reconcile|stop|resume", "archive-recovery-id"],
      options: ["--limit", "--cursor", "--key", "--archive-id", "--attempt-id", "--disc-inspection-id", "--detected-disc-id", "--media-generation", "--verification-id", "--verification-execution-id", "--verification-outcome", "--verification-result-digest", "--checkpoint-revision", "--checkpoint-digest", "--speed-mode", "--acknowledge-mixed-source"],
    },
    example: "rip-dvd archive-recovery ranges <archive-recovery-id> --limit 20",
  },
  {
    name: "encode-output",
    description: "Inspect, query source interval correspondence, export, preview or record Keep, or explicitly acknowledge inspection of a canonical Encode Output. Keep preflight is read-only and names the evidence and acknowledgement a later Keep decision requires.",
    usage: "rip-dvd encode-output <inspect|intervals|export|keep-preflight|keep|acknowledge-inspection|rendition-availability|request-rendition|inspect-rendition> <artifact-identity> [options]",
    inputs: {
      arguments: ["action: inspect|intervals|export|keep-preflight|keep|acknowledge-inspection|rendition-availability|request-rendition|inspect-rendition", "artifact-identity"],
      options: ["--destination <path> (export only)", "--receipt-limit <1..100> (inspect)", "--receipt-offset <n> (inspect)", "--key <key> (keep, acknowledge-inspection or request-rendition)", "--json <object> | --file <path> | --stdin (intervals, keep-preflight, keep, acknowledge-inspection, rendition-availability or request-rendition)"],
      keepSchema: { validationIdentity: "exact failed validation identity", previewToken: "exact Keep preflight token", acknowledged: true },
      keepPreflightSchema: { previewToken: "optional exact token from an earlier Keep preflight to compare with current evidence" },
      intervalQuerySchema: { assessmentIdentity: "exact recorded assessment identity", titleIdentityObservationId: "recorded title observation identity", intervalIndexes: "1..100 distinct indexes in recorded estimatedAffectedPlayback.intervals" },
      artifactIdentityKinds: ["encode-output-v1.published.<encode-job-id>", "encode-output-v1.retained.<retained-output-id>", "encode-output-v1.failed.<failed-output-id>"],
      renditionRequestSchema: { reviewToken: "exact token from rendition-availability; inspect-rendition takes a request ID", burnSubtitleIndex: "optional actual canonical subtitle stream index; use the same selection in rendition-availability and request-rendition" },
      acknowledgementSchema: { acknowledged: "true", reviewToken: "exact operatorInspection.reviewToken from inspect" },
    },
    example:
      "rip-dvd encode-output inspect encode-output-v1.published.<encode-job-id>",
  },
  {
    name: "encode-queue",
    description: "Read Encode Job options and paged history.",
    usage: "rip-dvd encode-queue [--history-group not_encoded|re_encode] [--query <text>] [--encoding-profile-id <id>] [--selection-offset <n>] [--profile-offset <n>]",
    inputs: { arguments: [], options: ["--history-group", "--query", "--encoding-profile-id", "--selection-offset", "--profile-offset"] },
    example: "rip-dvd encode-queue --history-group re_encode",
  },
  {
    name: "encode-resolve",
    description: "Resolve playback binding and completed revision pairs against one Encoding Profile.",
    usage: "rip-dvd encode-resolve --encoding-profile-id <id> --binding-id <id> --completed-revision-id <id> [--binding-id <id> --completed-revision-id <id> ...]",
    inputs: { arguments: [], options: ["--encoding-profile-id", ...encodeBindingOptions] },
    example: "rip-dvd encode-resolve --encoding-profile-id <id> --binding-id <id> --completed-revision-id <id>",
  },
  {
    name: "encode-enqueue",
    description: "Enqueue an Encode Job, deduplicating the initial logical job.",
    usage: "rip-dvd encode-enqueue --key <key> --binding-id <id> --completed-revision-id <id> --encoding-profile-id <id> --output-path <absolute .mkv path> [--priority <integer>] [--source-decision <readiness JSON>]",
    inputs: { arguments: [], options: ["--key", ...encodeBindingOptions, "--encoding-profile-id", "--output-path", "--priority", "--source-decision"] },
    example: "rip-dvd encode-enqueue --key 00000000-0000-4000-8000-000000000001 --binding-id <id> --completed-revision-id <id> --encoding-profile-id <id> --output-path /media/movies/example.mkv",
  },
  {
    name: "encode-requeue-preview",
    description: "Preview the current consequences of requeueing an Encode Job.",
    usage: "rip-dvd encode-requeue-preview --encode-job-id <id> [--binding-id <id> --completed-revision-id <id>]",
    inputs: { arguments: [], options: ["--encode-job-id", ...encodeBindingOptions] },
    example: "rip-dvd encode-requeue-preview --encode-job-id <id>",
  },
  {
    name: "encode-requeue",
    description: "Explicitly requeue a terminal Encode Job, optionally resolving a failed output conflict.",
    usage: "rip-dvd encode-requeue --key <key> --encode-job-id <id> --binding-id <id> --completed-revision-id <id> [--output-path <absolute .mkv path>] [--priority <integer>] [--revision <preview-revision> --acknowledge] [--source-decision <readiness JSON>]",
    inputs: { arguments: [], options: ["--key", "--encode-job-id", ...encodeBindingOptions, "--output-path", "--priority", "--revision", "--acknowledge", "--source-decision"] },
    example: "rip-dvd encode-requeue --key 00000000-0000-4000-8000-000000000001 --encode-job-id <id> --binding-id <id> --completed-revision-id <id>",
  },
  {
    name: "encode-cancel",
    description: "Cancel queued work or request cooperative cancellation of running work.",
    usage: "rip-dvd encode-cancel --key <key> --encode-job-id <id>",
    inputs: { arguments: [], options: ["--key", "--encode-job-id"] },
    example: "rip-dvd encode-cancel --key 00000000-0000-4000-8000-000000000001 --encode-job-id <id>",
  },
  {
    name: "catalog-review",
    description: "List pending Catalog Reviews, inspect or change a Catalog Review, and review Mapping Proposals or Title Damage evidence.",
    usage: "rip-dvd catalog-review list [--cursor <cursor>] | rip-dvd catalog-review <show|damage|preview-damage-acceptance|accept-damage|preview-withdrawal|withdraw-damage|suggest|archive-only|reopen|apply-proposal|preview-completion|complete|preview-rearchive-proposal|save-rearchive-proposal|preview-rearchive-acceptance|accept-rearchive> <archive-id> [options]",
    inputs: {
      arguments: ["list|show|damage|preview-damage-acceptance|accept-damage|preview-withdrawal|withdraw-damage|suggest|archive-only|reopen|apply-proposal|preview-completion|complete|preview-rearchive-proposal|save-rearchive-proposal|preview-rearchive-acceptance|accept-rearchive", "archive-id (except list)"],
      options: [
        "list: --cursor <cursor>",
        "show: --selection-offset, --correction-offset, --correction-job-offset, --correction-output-offset, --replacement-offset, --replacement-profile-offset",
        "damage: --limit <1..100> --cursor <cursor>",
        "preview-damage-acceptance: flags or exactly one of --json <object>, --stdin, --file <path>; flags are --exclude-title-identity <id> and --resolve-main-feature <disc-selection-id> <title-identity-id> (repeatable)",
        "accept-damage: --key <key> and exactly one of --json <object>, --stdin, --file <path>",
        "preview-withdrawal: --accepted-decision-id <id>",
        "withdraw-damage: --key <key> and exactly one of --json <object>, --stdin, --file <path>",
        "suggest: --tmdb-id <positive integer> --media-type <movie|tv_show> (together, optional)",
        "apply-proposal: --key <key> and exactly one of --json <object>, --stdin, --file <path>",
        "preview-completion: exactly one of --json <object>, --stdin, --file <path>",
        "complete: --key <key> --revision <revision> --preview-token <token> --acknowledge and structured input",
        "archive-only/reopen: --key <key> --revision <revision> --checkpoint-revision <n> --checkpoint-digest <digest>",
        "preview-rearchive-proposal: exactly one of --json <object>, --stdin, --file <path>",
        "save-rearchive-proposal: --key <key> and exactly one of --json <object>, --stdin, --file <path>",
        "preview-rearchive-acceptance: exactly one of --json <object>, --stdin, --file <path>",
        "accept-rearchive: --key <key> --revision <revision> --source-revision <revision> --preview-token <token> --acknowledge and structured input",
      ],
    },
    example: "rip-dvd catalog-review show <archive-id>",
  },
  {
    name: "disc-selection",
    description: "Inspect and change an eligible Disc Selection.",
    usage: "rip-dvd disc-selection <show|preview|create|update|repair|correct|delete> [action] <archive-id> [selection-id] [options]",
    inputs: {
      arguments: ["action (required after preview)", "archive-id", "selection-id (except create)"],
      options: ["mutations: --key <key>", "dvd-recovery-evidence-v1 create and update/repair/correction previews: --revision <catalog-revision>", "mapping updates, repair, correct, delete: --revision <catalog-revision> --preview-token <token> --acknowledge",
        "selection input: flags or --json <object> or --stdin or --file <path>"],
    },
    example: "rip-dvd disc-selection create <archive-id> --key <key> --revision <catalog-revision> --media-item-id <id> --source-kind dvd_title --title-number 1",
  },
  {
    name: "list-encoding-profiles",
    category: "encoding_profile",
    description: "List DVD video Encoding Profile versions and eligibility.",
    usage: "rip-dvd list-encoding-profiles",
    inputs: { arguments: [], options: [] },
    example: "rip-dvd list-encoding-profiles",
  },
  {
    name: "create-encoding-profile",
    category: "encoding_profile",
    description: "Create an active DVD video Encoding Profile.",
    usage: "rip-dvd create-encoding-profile --key <key> --profile-key <name> --display-name <name> --preset <HandBrake preset>",
    inputs: { arguments: [], options: ["--key", "--profile-key", "--display-name", "--preset"] },
    example: "rip-dvd create-encoding-profile --key 00000000-0000-4000-8000-000000000001 --profile-key dvd-example --display-name 'DVD example' --preset 'Fast 480p30'",
  },
  {
    name: "version-encoding-profile",
    category: "encoding_profile",
    description: "Create an inactive version of an Encoding Profile.",
    usage: "rip-dvd version-encoding-profile --key <key> --source-profile-id <id> --preset <HandBrake preset>",
    inputs: { arguments: [], options: ["--key", "--source-profile-id", "--preset"] },
    example: "rip-dvd version-encoding-profile --key 00000000-0000-4000-8000-000000000002 --source-profile-id <id> --preset 'HQ 480p30 Surround'",
  },
  {
    name: "preview-encoding-profile-state",
    category: "encoding_profile",
    description: "Preview activation or deactivation and obtain its revision.",
    usage: "rip-dvd preview-encoding-profile-state --id <id> --active <true|false>",
    inputs: { arguments: [], options: ["--id", "--active"] },
    example: "rip-dvd preview-encoding-profile-state --id <id> --active true",
  },
  {
    name: "activate-encoding-profile",
    category: "encoding_profile",
    description: "Activate a version using an acknowledged preview revision.",
    usage: "rip-dvd activate-encoding-profile --key <key> --id <id> --revision <revision> --acknowledge",
    inputs: { arguments: [], options: ["--key", "--id", "--revision", "--acknowledge"] },
    example: "rip-dvd activate-encoding-profile --key 00000000-0000-4000-8000-000000000003 --id <id> --revision <revision> --acknowledge",
  },
  {
    name: "deactivate-encoding-profile",
    category: "encoding_profile",
    description: "Deactivate a version using an acknowledged preview revision.",
    usage: "rip-dvd deactivate-encoding-profile --key <key> --id <id> --revision <revision> --acknowledge",
    inputs: { arguments: [], options: ["--key", "--id", "--revision", "--acknowledge"] },
    example: "rip-dvd deactivate-encoding-profile --key 00000000-0000-4000-8000-000000000004 --id <id> --revision <revision> --acknowledge",
  },
  {
    name: "media-item",
    description: "Search and maintain Media Items with keyed changes.",
    usage: "rip-dvd media-item <search|show|preview|create|update|delete> [options]",
    inputs: {
      arguments: ["action", "media-item-id for show, preview, update, and delete"],
      options: [
        "search: --query <text> [--offset <number>] [--archive-id <id>]",
        "preview: <update|delete> <media-item-id>; update also requires change flags or structured input",
        "create: --key <key> --kind <kind> --title <title> [--parent-id, --year, --season-number, --episode-number, --tmdb-id, --tmdb-type]",
        "create/update: --json <object or -> or --file <path> for structured input",
        "update: <id> --key <key> plus change flags or structured input; use --acknowledge for affected changes",
        "delete: <id> --key <key> --acknowledge <preview revision>",
      ],
    },
    example: "rip-dvd media-item create --key 00000000-0000-4000-8000-000000000001 --kind movie --title 'Example Film'",
  },
  {
    name: "health",
    description: "Check application database health.",
    usage: "rip-dvd health",
    inputs: { arguments: [], options: [] },
    example: "rip-dvd health",
  },
  {
    name: "readiness",
    description: "Inspect active work and Optical Drives for deployment readiness.",
    usage: "rip-dvd readiness",
    inputs: { arguments: [], options: [] },
    example: "rip-dvd readiness",
  },
  {
    name: "inspect",
    description: "List operational records or inspect one record and its evidence.",
    usage: "rip-dvd inspect <kind> [id] [--limit 1..100] [--offset 0..] [--view summary]",
    inputs: {
      arguments: [`kind: ${OPERATION_KINDS.join(", ")}`, "id (optional)"],
      options: [
        "--limit 1..100 (lists and Encode Job output history; default 50)",
        "--offset 0.. (Encode Job output history only)",
        "--view summary (one Disc Inspection, Archive Request, Archive Job, or Original Disc Archive)",
      ],
    },
    example: "rip-dvd inspect disc-inspections synthetic-id",
  },
  {
    name: "wait",
    description: "Wait for existing background work without changing it.",
    usage: "rip-dvd wait <kind> <id> --timeout-ms <0..3600000> [--poll-ms 100..5000]",
    inputs: {
      arguments: ["kind", "id"],
      options: ["--timeout-ms 0..3600000 (required)", "--poll-ms 100..5000 (default 500)"],
    },
    example: "rip-dvd wait archive-requests synthetic-id --timeout-ms 30000",
  },
  {
    name: "commands",
    description: "List supported command names.",
    usage: "rip-dvd commands",
    inputs: { arguments: [], options: [] },
    example: "rip-dvd commands",
  },
  {
    name: "help",
    description: "Show command usage and examples.",
    usage: "rip-dvd help [command]",
    inputs: { arguments: ["command (optional)"], options: [] },
    example: "rip-dvd help health",
  },
] as const;

export class CommandFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: CommandExitCode,
    readonly blockingReasons?: readonly { code: string; message: string }[],
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

function archivingReviewJson(json: string | undefined): unknown {
  if (json === undefined) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    throw new InvalidArchivingReviewError();
  }
}

function recoveryInputs(name: RecoveryCommand, args: readonly string[]) {
  const idFlag = recoveryCommands[name].targetFlag;
  const { options, mutationKey } = mutationOptions(
    args, ["--key", idFlag, "--json"], "Invalid recovery action options.",
  );
  const id = options.get(idFlag)?.trim();
  if (!id || id.length > 256) {
    throw new CommandFailure("INVALID_ARGUMENTS", `${idFlag} is required.`, 2);
  }
  return { mutationKey, id, review: archivingReviewJson(options.get("--json")) };
}

function runRecoveryCommand(name: RecoveryCommand, input: ReturnType<typeof recoveryInputs>, io: CommandIO) {
  try {
    return withAccess(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      return recoveryCommands[name].run(operations, input.mutationKey, input.id, input.review);
    });
  } catch (error) {
    if (error instanceof StaleArchivingReviewError || error instanceof InvalidArchivingReviewError) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("NOT_FOUND", "Recovery target was not found.", 2);
    }
    if (error instanceof DvdRecoveryEvidenceAdmissionClosedError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (error instanceof InvalidStatusTransitionError || error instanceof DomainInvariantError) {
      throw new CommandFailure("ACTION_BLOCKED", error.message, 2,
        [{ code: "INVALID_TRANSITION", message: error.message }]);
    }
    throw new CommandFailure("RECOVERY_UNAVAILABLE", "Recovery action is unavailable.", 1);
  }
}

function verificationInspectionInputs(args: readonly string[]) {
  if (args.length !== 1) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Archive Recovery ID is required.",
      2,
    );
  }
  const archiveRecoveryId = args[0]?.trim();
  if (!archiveRecoveryId || archiveRecoveryId.length > 256) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Archive Recovery ID is required.",
      2,
    );
  }
  return { archiveRecoveryId };
}

async function runDvdRecoveryRangesCommand(
  args: readonly string[],
  io: CommandIO,
) {
  const [archiveRecoveryId, ...optionArgs] = args;
  const options = parseNamedOptions(
    optionArgs,
    ["--limit", "--cursor"],
    "Invalid Archive Recovery range options.",
  );
  if (!archiveRecoveryId || archiveRecoveryId.length > 256) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Archive Recovery ID is required.",
      2,
    );
  }
  try {
    return await withAccessAsync<unknown>(io.openAccess, (access) =>
      createApplicationOperations(access).inspectArchiveRecoveryRanges(
        archiveRecoveryId,
        {
          ...(options.has("--limit")
            ? { limit: Number(options.get("--limit")) }
            : {}),
          ...(options.has("--cursor")
            ? { cursor: options.get("--cursor")! }
            : {}),
        },
      ));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidArchiveRecoveryRangesInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "NOT_FOUND",
        "Archive Recovery was not found.",
        2,
      );
    }
    throw new CommandFailure(
      "RECOVERY_RANGE_INSPECTION_UNAVAILABLE",
      "Archive Recovery ranges are unavailable.",
      1,
    );
  }
}

function discVerificationInputs(args: readonly string[]) {
  const archiveRecoveryId = args[0]?.trim();
  const { options, mutationKey } = mutationOptions(
    args.slice(1),
    [
      "--key",
      "--disc-inspection-id",
      "--checkpoint-revision",
      "--checkpoint-digest",
    ],
    "Invalid DVD Disc Verification options.",
  );
  const discInspectionId = options.get("--disc-inspection-id")?.trim();
  const revision = options.get("--checkpoint-revision");
  const checkpointDigest = options.get("--checkpoint-digest")?.trim();
  if (
    options.size !== 4 ||
    !archiveRecoveryId || archiveRecoveryId.length > 256 ||
    !discInspectionId || discInspectionId.length > 256 ||
    revision === undefined || !/^[1-9]\d*$/.test(revision) ||
    !Number.isSafeInteger(Number(revision)) ||
    checkpointDigest === undefined || !/^[0-9a-f]{64}$/.test(checkpointDigest)
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "DVD Disc Verification requires the current insertion and checkpoint binding.",
      2,
    );
  }
  return {
    mutationKey,
    archiveRecoveryId,
    discInspectionId,
    checkpointRevision: Number(revision),
    checkpointDigest,
  };
}

async function runDvdDiscVerificationCommand(
  name: "inspect-verification" | "verify-disc",
  args: readonly string[],
  io: CommandIO,
) {
  try {
    return await withAccessAsync<unknown>(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      return name === "inspect-verification"
        ? operations.inspectDvdDiscVerification(
            verificationInspectionInputs(args).archiveRecoveryId,
          )
        : operations.verifyDisc(discVerificationInputs(args));
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("NOT_FOUND", "DVD Disc Verification target was not found.", 2);
    }
    if (error instanceof DvdDiscVerificationUnavailableError) {
      throw new CommandFailure(error.code, error.message, 2, [{
        code: error.code,
        message: error.message,
      }]);
    }
    if (error instanceof DvdRecoveryStorageUnavailableError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (error instanceof EncodeWorkConflictError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
        { current: error.current },
      );
    }
    if (error instanceof StaleDvdDiscVerificationError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        undefined,
        {
          reasons: error.reasons,
          currentIdentities: error.currentIdentities,
        },
      );
    }
    if (error instanceof DomainInvariantError || error instanceof InvalidStatusTransitionError) {
      throw new CommandFailure("DISC_VERIFICATION_REJECTED", error.message, 2);
    }
    throw new CommandFailure(
      "DISC_VERIFICATION_UNAVAILABLE",
      "DVD Disc Verification is unavailable.",
      1,
    );
  }
}

function discConfirmationInputs(args: readonly string[]) {
  const archiveRecoveryId = args[0]?.trim();
  const allowed = new Set([
    "--key",
    "--archive-id",
    "--attempt-id",
    "--disc-inspection-id",
    "--detected-disc-id",
    "--media-generation",
    "--verification-id",
    "--verification-execution-id",
    "--verification-outcome",
    "--verification-result-digest",
    "--checkpoint-revision",
    "--checkpoint-digest",
    "--acknowledge-mixed-source",
  ]);
  const options = new Map<string, string>();
  for (let index = 1; index < args.length;) {
    const name = args[index]!;
    if (!allowed.has(name) || options.has(name)) {
      throw new CommandFailure(
        "INVALID_ARGUMENTS",
        "Invalid DVD Disc Confirmation options.",
        2,
      );
    }
    if (name === "--acknowledge-mixed-source") {
      options.set(name, "true");
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CommandFailure(
        "INVALID_ARGUMENTS",
        "Invalid DVD Disc Confirmation options.",
        2,
      );
    }
    options.set(name, value);
    index += 2;
  }
  const required = (name: string) => options.get(name)?.trim() ?? "";
  const checkpointRevision = required("--checkpoint-revision");
  const verificationOutcome = required("--verification-outcome");
  const verificationResultDigest = required("--verification-result-digest");
  const checkpointDigest = required("--checkpoint-digest");
  const boundedIdentities = [
    archiveRecoveryId ?? "",
    required("--archive-id"),
    required("--attempt-id"),
    required("--disc-inspection-id"),
    required("--detected-disc-id"),
    required("--media-generation"),
    required("--verification-id"),
    required("--verification-execution-id"),
  ];
  if (
    options.size !== allowed.size ||
    boundedIdentities.some((value) => value.length === 0 || value.length > 256) ||
    (verificationOutcome !== "mismatch" &&
      verificationOutcome !== "inconclusive") ||
    !/^[0-9a-f]{64}$/.test(verificationResultDigest) ||
    !/^[1-9]\d*$/.test(checkpointRevision) ||
    !Number.isSafeInteger(Number(checkpointRevision)) ||
    !/^[0-9a-f]{64}$/.test(checkpointDigest) ||
    options.get("--acknowledge-mixed-source") !== "true"
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "DVD Disc Confirmation requires the current preview identities and explicit mixed-source acknowledgement.",
      2,
    );
  }
  return {
    mutationKey: mutationKeyFromOptions(options),
    archiveRecoveryId: archiveRecoveryId!,
    originalDiscArchiveId: required("--archive-id"),
    archiveRecoveryAttemptId: required("--attempt-id"),
    discInspectionId: required("--disc-inspection-id"),
    detectedDiscId: required("--detected-disc-id"),
    mediaGeneration: required("--media-generation"),
    verificationId: required("--verification-id"),
    verificationWorkerExecutionId: required("--verification-execution-id"),
    verificationOutcome,
    verificationResultDigest,
    checkpointRevision: Number(checkpointRevision),
    checkpointDigest,
    acknowledgeMixedSource: true,
  };
}

async function runDvdDiscConfirmationCommand(
  name: "preview-disc-confirmation" | "confirm-disc",
  args: readonly string[],
  io: CommandIO,
) {
  try {
    return await withAccessAsync<unknown>(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      return name === "preview-disc-confirmation"
        ? operations.previewDvdDiscConfirmation(
            verificationInspectionInputs(args).archiveRecoveryId,
          )
        : operations.confirmDisc(discConfirmationInputs(args));
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "NOT_FOUND",
        "DVD Disc Confirmation target was not found.",
        2,
      );
    }
    if (error instanceof StaleDvdDiscConfirmationError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        undefined,
        {
          reasons: error.reasons,
          currentIdentities: error.currentIdentities,
        },
      );
    }
    if (error instanceof DvdDiscVerificationUnavailableError) {
      throw new CommandFailure(error.code, error.message, 2, [{
        code: error.code,
        message: error.message,
      }]);
    }
    if (error instanceof DvdRecoveryStorageUnavailableError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (error instanceof EncodeWorkConflictError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
        { current: error.current },
      );
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError ||
      error instanceof RangeError
    ) {
      throw new CommandFailure(
        "DISC_CONFIRMATION_REJECTED",
        error.message,
        2,
      );
    }
    throw new CommandFailure(
      "DISC_CONFIRMATION_UNAVAILABLE",
      "DVD Disc Confirmation is unavailable.",
      1,
    );
  }
}

function dvdRecoveryReconciliationInputs(args: readonly string[]) {
  const archiveRecoveryId = args[0]?.trim();
  const { options, mutationKey } = mutationOptions(
    args.slice(1),
    ["--key"],
    "Invalid DVD recovery reconciliation options.",
  );
  if (
    options.size !== 1 || !archiveRecoveryId ||
    archiveRecoveryId.length > 256
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "DVD recovery reconciliation requires an Archive Recovery ID and mutation key.",
      2,
    );
  }
  return { mutationKey, archiveRecoveryId };
}

async function runDvdRecoveryReconciliationCommand(
  name: "inspect-reconciliation" | "reconcile",
  args: readonly string[],
  io: CommandIO,
) {
  try {
    return withAccess(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      return name === "inspect-reconciliation"
        ? operations.inspectDvdRecoveryReconciliation(
            verificationInspectionInputs(args).archiveRecoveryId,
          )
        : operations.reconcileDvdRecovery(
            dvdRecoveryReconciliationInputs(args),
          );
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "NOT_FOUND",
        "DVD recovery reconciliation target was not found.",
        2,
      );
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      throw new CommandFailure(
        "RECONCILIATION_REJECTED",
        error.message,
        2,
      );
    }
    throw new CommandFailure(
      "RECONCILIATION_UNAVAILABLE",
      "DVD recovery reconciliation is unavailable.",
      1,
    );
  }
}

function dvdRecoveryStopInputs(args: readonly string[]) {
  const archiveRecoveryId = args[0]?.trim();
  const { options, mutationKey } = mutationOptions(
    args.slice(1),
    ["--key", "--attempt-id"],
    "Invalid Archive Recovery Stop options.",
  );
  const attemptId = options.get("--attempt-id")?.trim();
  if (
    options.size !== 2 || !archiveRecoveryId || !attemptId ||
    archiveRecoveryId.length > 256 || attemptId.length > 256
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Archive Recovery Stop requires the current attempt identity.",
      2,
    );
  }
  return { mutationKey, archiveRecoveryId, attemptId };
}

function runDvdRecoveryStopCommand(args: readonly string[], io: CommandIO) {
  try {
    return withAccess(io.openAccess, (access) =>
      createApplicationOperations(access).stopDvdRecovery(
        dvdRecoveryStopInputs(args),
      ));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "NOT_FOUND",
        "Archive Recovery Stop target was not found.",
        2,
      );
    }
    if (error instanceof StaleArchiveRecoveryAttemptError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        undefined,
        { currentIdentities: error.currentIdentities },
      );
    }
    if (error instanceof EncodeWorkConflictError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
        { current: error.current },
      );
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      throw new CommandFailure("RECOVERY_STOP_REJECTED", error.message, 2);
    }
    throw new CommandFailure(
      "RECOVERY_STOP_UNAVAILABLE",
      "Archive Recovery Stop is unavailable.",
      1,
    );
  }
}

function dvdRecoveryResumeInputs(args: readonly string[]) {
  const archiveRecoveryId = args[0]?.trim();
  const { options, mutationKey } = mutationOptions(
    args.slice(1),
    [
      "--key",
      "--attempt-id",
      "--checkpoint-revision",
      "--checkpoint-digest",
      "--speed-mode",
    ],
    "Invalid Archive Recovery Resume options.",
  );
  const attemptId = options.get("--attempt-id")?.trim();
  const checkpointRevision = Number(options.get("--checkpoint-revision"));
  const checkpointDigest = options.get("--checkpoint-digest")?.trim();
  const speedMode = options.get("--speed-mode")?.trim();
  if (
    options.size !== 5 || !archiveRecoveryId || !attemptId ||
    archiveRecoveryId.length > 256 || attemptId.length > 256 ||
    !Number.isSafeInteger(checkpointRevision) || checkpointRevision <= 0 ||
    !checkpointDigest || !/^[0-9a-f]{64}$/.test(checkpointDigest) ||
    speedMode !== "normal" && speedMode !== "low"
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Archive Recovery Resume requires current attempt and checkpoint identities plus --speed-mode normal|low.",
      2,
    );
  }
  return {
    mutationKey,
    archiveRecoveryId,
    attemptId,
    checkpointRevision,
    checkpointDigest,
    speedMode,
  };
}

async function runDvdRecoveryResumeCommand(
  args: readonly string[],
  io: CommandIO,
) {
  try {
    return await withAccessAsync(io.openAccess, (access) =>
      createApplicationOperations(access).resumeDvdRecovery(
        dvdRecoveryResumeInputs(args),
      ));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "NOT_FOUND",
        "Archive Recovery Resume target was not found.",
        2,
      );
    }
    if (
      error instanceof StaleArchiveRecoveryAttemptError ||
      error instanceof StaleArchiveRecoveryCheckpointError
    ) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        undefined,
        { currentIdentities: error.currentIdentities },
      );
    }
    if (error instanceof EncodeWorkConflictError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
        { current: error.current },
      );
    }
    if (
      error instanceof DvdRecoveryStorageUnavailableError ||
      error instanceof DvdRecoveryResumeUnavailableError
    ) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      throw new CommandFailure("RECOVERY_RESUME_REJECTED", error.message, 2);
    }
    throw new CommandFailure(
      "RECOVERY_RESUME_UNAVAILABLE",
      "Archive Recovery Resume is unavailable.",
      1,
    );
  }
}

function emit(stdout: CommandIO["stdout"], value: unknown): void {
  stdout(`${JSON.stringify(value)}\n`);
}

function help(command?: string) {
  if (command === undefined) {
    return {
      schemaVersion: 1,
      usage: "rip-dvd <command>",
      commands: commandDefinitions,
      help: "rip-dvd help <command>",
    };
  }
  const definition = commandDefinitions.find((item) => item.name === command);
  if (!definition) {
    throw new CommandFailure("UNKNOWN_COMMAND", "Unknown command.", 2);
  }
  return { schemaVersion: 1, command: definition };
}

function runOperation(
  name: "health" | "readiness",
  openAccess: CommandIO["openAccess"],
) {
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    const operations = createApplicationOperations(access);
    return operations[name]();
  } catch (error) {
    if (error instanceof CommandFailure) {
      throw error;
    }
    throw new CommandFailure(
      name === "health" ? "HEALTH_UNAVAILABLE" : "READINESS_UNAVAILABLE",
      name === "health"
        ? "Application health is unavailable."
        : "Application readiness is unavailable.",
      1,
    );
  } finally {
    access?.close();
  }
}

function mutationOptions(
  args: readonly string[],
  allowed: readonly string[],
  invalidOptionsMessage: string,
): { options: Map<string, string>; mutationKey: string } {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (
      !allowed.includes(name) ||
      value === undefined ||
      value.startsWith("--") ||
      options.has(name)
    ) {
      throw new CommandFailure("INVALID_ARGUMENTS", invalidOptionsMessage, 2);
    }
    options.set(name, value);
  }
  let mutationKey: string;
  try {
    mutationKey = parseMutationKey(options.get("--key"));
  } catch (error) {
    if (error instanceof InvalidMutationKeyError) {
      throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    }
    throw error;
  }
  return { options, mutationKey };
}

function submissionInputs(args: readonly string[]): {
  mutationKey: string;
  detectedDiscId: string;
  evidenceFormat?: string;
  review?: unknown;
} {
  const { options, mutationKey } = mutationOptions(
    args, ["--key", "--detected-disc-id", "--evidence-format", "--json"], "Invalid Archive Request options.",
  );
  const detectedDiscId = options.get("--detected-disc-id")?.trim();
  if (!detectedDiscId) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Detected Disc ID is required.", 2);
  }
  const evidenceFormat = options.get("--evidence-format")?.trim();
  return {
    mutationKey,
    detectedDiscId,
    review: archivingReviewJson(options.get("--json")),
    ...(evidenceFormat === undefined ? {} : { evidenceFormat }),
  };
}

function submitArchiveRequest(
  input: ReturnType<typeof submissionInputs>,
  openAccess: CommandIO["openAccess"],
) {
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    return createApplicationOperations(access).submitArchiveRequest(input);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof StaleArchivingReviewError || error instanceof InvalidArchivingReviewError) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("DETECTED_DISC_NOT_FOUND", "Detected Disc not found.", 2);
    }
    if (error instanceof DvdRecoveryEvidenceAdmissionClosedError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (error instanceof UnsupportedArchiveEvidenceFormatError) {
      throw new CommandFailure(error.code, error.message, 2);
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      throw new CommandFailure(
        "ARCHIVE_REQUEST_REJECTED",
        "Archive Request is not eligible.",
        2,
      );
    }
    throw new CommandFailure(
      "ARCHIVE_REQUEST_UNAVAILABLE",
      "Archive Request submission is unavailable.",
      1,
    );
  } finally {
    access?.close();
  }
}

function verificationInputs(args: readonly string[]) {
  const { options, mutationKey } = mutationOptions(
    args, ["--key", "--target", "--id"], "Invalid verification options.",
  );
  const target = options.get("--target");
  const targetId = options.get("--id")?.trim();
  if ((target !== "original_disc_archive" && target !== "encode_job_output") ||
    !targetId || targetId.length > 256) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid verification target.", 2);
  }
  return { mutationKey, target: target as FilesystemVerificationTarget, targetId };
}

function verificationInventoryInputs(args: readonly string[]) {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (
      (name !== "--target" && name !== "--offset") ||
      value === undefined ||
      value.startsWith("--") ||
      options.has(name)
    ) {
      throw new CommandFailure(
        "INVALID_ARGUMENTS",
        "Invalid filesystem verification inventory options.",
        2,
      );
    }
    options.set(name, value);
  }
  const target = options.get("--target");
  const offsetText = options.get("--offset");
  const offset = offsetText === undefined ? 0 : nonnegativeInteger(offsetText);
  if (
    (target !== "original_disc_archive" && target !== "encode_job_output") ||
    offset === null
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "A verification target and nonnegative offset are required.",
      2,
    );
  }
  return { target: target as FilesystemVerificationTarget, offset };
}

function filesystemVerificationInventory(
  input: ReturnType<typeof verificationInventoryInputs>,
  openAccess: CommandIO["openAccess"],
) {
  try {
    return withAccess(openAccess, (access) =>
      createApplicationOperations(access)
        .filesystemVerificationInventory(input)
    );
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      "VERIFICATION_INVENTORY_UNAVAILABLE",
      "Filesystem verification inventory is unavailable.",
      1,
    );
  }
}

function submitFilesystemVerification(
  input: ReturnType<typeof verificationInputs>,
  openAccess: CommandIO["openAccess"],
) {
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    return createApplicationOperations(access).submitFilesystemVerification(input);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("VERIFICATION_TARGET_NOT_FOUND", "Verification target not found.", 2);
    }
    throw new CommandFailure("VERIFICATION_UNAVAILABLE", "Verification submission is unavailable.", 1);
  } finally {
    access?.close();
  }
}

function archiveAuditInputs(args: readonly string[]) {
  const { options, mutationKey } = mutationOptions(
    args,
    ["--key", "--limit", "--concurrency", "--file-timeout-ms", "--runtime-timeout-ms"],
    "Invalid archive audit options.",
  );
  const bounded = (name: string, fallback: number, maximum: number) => {
    const raw = options.get(name);
    if (raw === undefined) return fallback;
    const value = positiveInteger(raw);
    if (value === null || value > maximum) {
      throw new CommandFailure("INVALID_ARGUMENTS", `Invalid ${name} value.`, 2);
    }
    return value;
  };
  return {
    mutationKey,
    bounds: {
      recordLimit: bounded("--limit", 100, 1_000),
      concurrency: bounded("--concurrency", 2, 8),
      fileTimeoutMs: bounded("--file-timeout-ms", 5_000, 30_000),
      runtimeTimeoutMs: bounded("--runtime-timeout-ms", 120_000, 600_000),
    },
  };
}

function submitArchiveAudit(
  input: ReturnType<typeof archiveAuditInputs>,
  openAccess: CommandIO["openAccess"],
) {
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    return createApplicationOperations(access).submitArchiveAudit(input);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    throw new CommandFailure(
      "ARCHIVE_AUDIT_UNAVAILABLE",
      "Archive audit submission is unavailable.",
      1,
    );
  } finally {
    access?.close();
  }
}

function rearchiveInputs(args: readonly string[]): {
  mutationKey: string;
  sourceArchiveId: string;
} {
  const { options, mutationKey } = mutationOptions(
    args,
    ["--key", "--source-archive-id"],
    "Invalid Re-archive Request options.",
  );
  const sourceArchiveId = options.get("--source-archive-id")?.trim();
  if (!sourceArchiveId) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Original Disc Archive ID is required.",
      2,
    );
  }
  return { mutationKey, sourceArchiveId };
}

function requestRearchive(
  input: ReturnType<typeof rearchiveInputs>,
  openAccess: CommandIO["openAccess"],
) {
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    return createApplicationOperations(access).submitRearchiveRequest(input);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "ORIGINAL_DISC_ARCHIVE_NOT_FOUND",
        "Original Disc Archive not found.",
        2,
      );
    }
    if (error instanceof DvdRecoveryEvidenceAdmissionClosedError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (
      error instanceof DomainInvariantError ||
      error instanceof InvalidStatusTransitionError
    ) {
      throw new CommandFailure(
        "REARCHIVE_REQUEST_REJECTED",
        "Re-archive Request is not eligible.",
        2,
      );
    }
    throw new CommandFailure(
      "REARCHIVE_REQUEST_UNAVAILABLE",
      "Re-archive Request submission is unavailable.",
      1,
    );
  } finally {
    access?.close();
  }
}

const reviewOffsets = {
  "--selection-offset": "discSelectionOffset",
  "--correction-offset": "correctionHistoryOffset",
  "--correction-job-offset": "correctionEncodeHistoryOffset",
  "--correction-output-offset": "correctionRetainedOutputHistoryOffset",
  "--replacement-offset": "replacementOffset",
  "--replacement-profile-offset": "replacementProfileOffset",
} as const;

function positiveInteger(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function nonnegativeInteger(value: string | undefined): number | null {
  if (value === undefined || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function reviewArguments(rest: readonly string[]):
  | { action: "list"; cursor?: CatalogReviewArchiveListCursor }
  | { action: "show"; id: OriginalDiscArchiveId; coordinates: CatalogReviewPageCoordinates }
  | { action: "damage"; id: OriginalDiscArchiveId; options: { limit?: number; cursor?: string } }
  | { action: "suggest"; id: OriginalDiscArchiveId; selection?: CatalogMetadataSelection } {
  const [action, id, ...options] = rest;
  if (action === "list") {
    const parsed = parseNamedOptions(rest.slice(1), ["--cursor"], "Invalid Catalog Review list options.");
    const cursor = parseCatalogReviewCursor(parsed.get("--cursor") ?? null);
    if (cursor === null) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Catalog Review cursor.", 2);
    }
    return { action, cursor };
  }
  if (action !== "show" && action !== "damage" && action !== "suggest") {
    throw new CommandFailure("INVALID_ARGUMENTS", "Unknown Catalog Review action.", 2);
  }
  if (!id || id.trim().length === 0 || id.length > 256) {
    throw new CommandFailure("INVALID_ARGUMENTS", "A valid archive ID is required.", 2);
  }
  if (options.length % 2 !== 0) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Catalog Review options require values.", 2);
  }
  const parsed = new Map<string, string>();
  for (let index = 0; index < options.length; index += 2) {
    const key = options[index]!;
    if (parsed.has(key)) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Catalog Review options must be unique.", 2);
    }
    parsed.set(key, options[index + 1]!);
  }
  if (action === "show") {
    const coordinates: CatalogReviewPageCoordinates = {
      discSelectionOffset: 0,
      correctionHistoryOffset: 0,
      correctionEncodeHistoryOffset: 0,
      correctionRetainedOutputHistoryOffset: 0,
      replacementOffset: 0,
      replacementProfileOffset: 0,
    };
    for (const [key, value] of parsed) {
      const field = reviewOffsets[key as keyof typeof reviewOffsets];
      const offset = nonnegativeInteger(value);
      if (field === undefined || offset === null) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Catalog Review offset.", 2);
      }
      coordinates[field] = offset;
    }
    return { action, id: id as OriginalDiscArchiveId, coordinates };
  }
  if (action === "damage") {
    if (
      [...parsed.keys()].some((key) =>
        key !== "--limit" && key !== "--cursor"
      )
    ) {
      throw new CommandFailure(
        "INVALID_ARGUMENTS",
        "Invalid Title Damage Assessment option.",
        2,
      );
    }
    const limitValue = parsed.get("--limit");
    const limit = limitValue === undefined ? undefined : positiveInteger(limitValue);
    const cursor = parsed.get("--cursor");
    if (
      (limitValue !== undefined &&
        (limit === null || limit === undefined || limit > 100)) ||
      (cursor !== undefined && cursor.length === 0)
    ) {
      throw new CommandFailure(
        "INVALID_ARGUMENTS",
        "Invalid Title Damage Assessment paging input.",
        2,
      );
    }
    return {
      action,
      id: id as OriginalDiscArchiveId,
      options: {
        ...(limit === undefined || limit === null ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      },
    };
  }
  if ([...parsed.keys()].some((key) => key !== "--tmdb-id" && key !== "--media-type")) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Catalog suggestion option.", 2);
  }
  const tmdbId = parsed.get("--tmdb-id");
  const mediaType = parsed.get("--media-type");
  if ((tmdbId === undefined) !== (mediaType === undefined)) {
    throw new CommandFailure("INVALID_ARGUMENTS", "TMDB ID and media type must be supplied together.", 2);
  }
  let selection: CatalogMetadataSelection | undefined;
  if (tmdbId !== undefined) {
    const number = positiveInteger(tmdbId);
    if (number === null || (mediaType !== "movie" && mediaType !== "tv_show")) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Invalid TMDB selection.", 2);
    }
    selection = { id: number, kind: mediaType };
  }
  return { action, id: id as OriginalDiscArchiveId, selection };
}

async function runCatalogReview(rest: readonly string[], io: CommandIO) {
  const input = reviewArguments(rest);
  let access: DataAccess | undefined;
  try {
    access = io.openAccess();
    if (input.action === "list") {
      return access.readConsistentSnapshot((snapshot) => {
        const { items, page } = readCatalogReviewPage(snapshot, {
          view: "needs_review",
          limit: CATALOG_REVIEW_PAGE_LIMIT,
          cursor: input.cursor,
        });
        return {
          schemaVersion: 1,
          items: items.map((archive) => ({
            id: archive.id,
            discLabel: archive.discLabel,
            discKind: archive.discKind,
            archiveFormat: archive.archiveFormat,
            archivedAt: archive.archivedAt.toISOString(),
            catalogReviewOutcome: archive.catalogReviewOutcome,
          })),
          ...(page === undefined ? {} : { page }),
        };
      });
    }
    const operations = createApplicationOperations(access);
    if (input.action === "damage") {
      return operations.inspectCatalogTitleDamage(input.id, input.options);
    }
    const credential = tmdbCredentialFromEnvironment();
    const lookup = io.getLookup
      ? io.getLookup()
      : credential === null ? null : createTmdbCatalogLookup(credential);
    const result = input.action === "show"
      ? operations.catalogReview(
        input.id,
        input.coordinates,
        lookup !== null,
      )
      : await operations.catalogSuggestion(
        input.id,
        lookup,
        input.selection,
      );
    if (result === null) {
      throw new CommandFailure("REVIEW_NOT_FOUND", "Original Disc Archive not found.", 2);
    }
    return result;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidCatalogTitleDamageInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof StaleCatalogTitleDamageCursorError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        undefined,
        { current: error.current },
      );
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure(
        "REVIEW_NOT_FOUND",
        "Original Disc Archive not found.",
        2,
      );
    }
    throw new CommandFailure("CATALOG_REVIEW_UNAVAILABLE", "Catalog Review is unavailable.", 1);
  } finally {
    access?.close();
  }
}

function withAccess<T>(openAccess: CommandIO["openAccess"], read: (access: DataAccess) => T): T {
  const access = openAccess();
  try {
    return read(access);
  } finally {
    access.close();
  }
}

async function runDiscIntake(args: readonly string[], io: CommandIO) {
  const [action, kind, id, ...tail] = args;
  try {
    if (action === "overview" && args.length === 1) {
      return await withAccessAsync(io.openAccess, (access) =>
        createApplicationOperations(access).readDiscIntakeOverview());
    }
    if (action === "previous") {
      const options = parseNamedOptions(args.slice(1), ["--cursor"], "Invalid Previous discs options.");
      return await withAccessAsync(io.openAccess, (access) =>
        createApplicationOperations(access).readPreviousDiscs(options.get("--cursor")));
    }
    if (action === "history") {
      const options = parseNamedOptions(
        tail, ["--collection", "--title", "--limit", "--cursor"], "Invalid Disc intake history options.",
      );
      return withAccess(io.openAccess, (access) => readDiscIntakeHistory(access, {
        kind, id, collection: options.get("--collection"), title: options.get("--title"),
        limit: options.get("--limit"), cursor: options.get("--cursor"),
      }));
    }
    if (action === "report" && tail.length === 1) {
      return withAccess(io.openAccess, (access) => readDiscIntakeReport(access, { kind, id, attemptId: tail[0] }));
    }
    throw new CommandFailure("INVALID_ARGUMENTS", "Expected disc-intake overview, previous, history or report.", 2);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof DiscIntakeEvidenceError) throw new CommandFailure(error.code, error.message, 2);
    if (error instanceof PreviousDiscsListChangedError) {
      throw new CommandFailure(error.code, error.message, 2, undefined, { listRevision: error.listRevision });
    }
    throw new CommandFailure("DISC_INTAKE_UNAVAILABLE", "Disc intake read is temporarily unavailable.", 1);
  }
}

function runArchivingSettings(args: readonly string[], io: CommandIO) {
  const [action, ...flags] = args;
  try {
    if (action === "get" && flags.length === 0) {
      return withAccess(io.openAccess, (access) =>
        createApplicationOperations(access).readArchivingSettings());
    }
    if (action !== "set") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected archiving-settings get or set.", 2);
    }
    const { options, mutationKey } = mutationOptions(
      flags, ["--key", "--enabled"], "Invalid Archiving settings options.",
    );
    const enabled = options.get("--enabled");
    const automaticallyArchiveInsertedDvds =
      enabled === "true" ? true : enabled === "false" ? false : undefined;
    return withAccess(io.openAccess, (access) =>
      createApplicationOperations(access).setArchivingSettings({
        mutationKey, automaticallyArchiveInsertedDvds,
      }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidArchivingSettingsInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    throw new CommandFailure("ARCHIVING_SETTINGS_UNAVAILABLE", "Archiving settings are unavailable.", 1);
  }
}

async function runArtwork(args: readonly string[], io: CommandIO) {
  const [action, id, ...flags] = args;
  const invalidOptions = "Invalid artwork options.";
  try {
    if (action === "show" || action === "options") {
      const options = parseNamedOptions(flags, ["--subject-revision", "--width"], invalidOptions);
      const input = { revision: options.get("--subject-revision"), width: options.get("--width") };
      return await withAccessAsync(io.openAccess, (access) => {
        const operations = createApplicationOperations(access);
        return action === "show" ? operations.resolveDiscArtwork(id, input) : operations.readArtworkOptions(id, input);
      });
    }
    if (action !== "select" && action !== "use-generic" && action !== "reset") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected artwork show, options, select, use-generic or reset.", 2);
    }
    const options = parseNamedOptions(flags, ["--key", "--json", "--stdin", "--file"], invalidOptions);
    const mutationKey = mutationKeyFromOptions(options);
    const input = readStructuredObject(options, io) as Record<string, unknown> | undefined;
    if (!input || "mutationKey" in input) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Provide the artwork choice as JSON and supply the mutation key through --key.", 2);
    }
    return withAccess(io.openAccess, (access) =>
      createApplicationOperations(access).changeDiscArtwork(id, action, { ...input, mutationKey }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidArtworkInputError || error instanceof StructuredInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof InvalidMutationKeyError) throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    if (error instanceof RecordNotFoundError) throw new CommandFailure("NOT_FOUND", error.message, 2);
    if (error instanceof DiscArtworkConflictError) throw new CommandFailure(error.code, error.message, 2);
    if (error instanceof MutationKeyConflictError) throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    throw new CommandFailure("ARTWORK_UNAVAILABLE", "Artwork is unavailable.", 1);
  }
}

async function runArchiveReview(args: readonly string[], io: CommandIO) {
  const [verb, id, ...flags] = args;
  try {
    if (verb === "preview" || verb === "commit") {
      const allowed = ["--json", "--stdin", "--file", ...(verb === "commit" ? ["--key"] : [])];
      const options = parseNamedOptions(flags, allowed, "Invalid Archive Review decision options.");
      const payload = readStructuredObject(options, io) as Record<string, unknown> | undefined;
      if (!payload || Object.hasOwn(payload, "mutationKey")) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Pass one decision object and supply the mutation key as --key on commit.", 2);
      }
      return await withAccessAsync(io.openAccess, async (access) => {
        const operations = createApplicationOperations(access);
        return verb === "preview"
          ? operations.previewArchiveReview(id, payload, () => encodeMediaLibraryPath(io))
          : operations.commitArchiveReview(id, { ...payload, mutationKey: mutationKeyFromOptions(options) }, () => encodeMediaLibraryPath(io));
      });
    }

    const page = { "--limit": "limit", "--cursor": "cursor" };
    const evidence = { ...page, "--collection": "collection", "--history-id": "historyId" };
    const names = {
      list: { ...page, "--view": "view", "--query": "query", "--outcome": "outcome" },
      show: { "--limit": "limit", "--replacement-cursor": "replacementCursor" },
      history: { ...evidence, "--revision": "revision", "--disc-selection-id": "discSelectionId" },
      damage: evidence,
    };
    if (verb !== "show" && verb !== "list" && verb !== "history" && verb !== "damage") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected archive-review list, show, history, damage, preview or commit.", 2);
    }
    const fields = names[verb];
    const options = parseNamedOptions(verb === "list" ? args.slice(1) : flags, Object.keys(fields), "Invalid Archive Review read options.");
    const params = new URLSearchParams();
    for (const [flag, name] of Object.entries(fields)) {
      const value = options.get(flag);
      if (value !== undefined) params.set(name, value);
    }
    return await withAccessAsync(io.openAccess, async (access) => {
      const operations = createApplicationOperations(access);
      switch (verb) {
        case "list": return operations.listArchiveReviews(params);
        case "show": return operations.readArchiveReview(id, params);
        case "history": return operations.readArchiveReviewHistory(id, params);
        case "damage": return operations.readArchiveReviewDamage(id, params);
      }
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof StructuredInputError) throw new CommandFailure(error.code, error.message, 2);
    const reviewed = describeArchiveReviewError(error);
    if (reviewed) {
      const { code, message, ...details } = reviewed;
      throw new CommandFailure(code, message, 2, undefined, details);
    }
    throw new CommandFailure("ARCHIVE_REVIEW_UNAVAILABLE", ARCHIVE_REVIEW_UNAVAILABLE, 1);
  }
}

function runLegacyCatalogMigration(args: readonly string[], io: CommandIO) {
  const [verb, ...flags] = args;
  try {
    if (verb === "plan" && flags.length === 0) {
      return withAccess(() => io.openAccess("plan"), (access) => createApplicationOperations(access).planLegacyCatalogMigration());
    }
    if (verb === "apply") {
      const options = parseNamedOptions(flags, ["--json", "--stdin", "--file"], "Invalid migration apply options.");
      const input = readStructuredObject(options, io);
      return withAccess(() => io.openAccess("apply"), (access) => createApplicationOperations(access).applyLegacyCatalogMigration(input));
    }
    throw new CommandFailure("INVALID_ARGUMENTS", "Expected migration plan or apply.", 2);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof StructuredInputError || error instanceof InvalidLegacyCatalogMigrationInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof DiscCatalogError) throw new CommandFailure(error.code, error.message, 2, undefined, error.details);
    throw new CommandFailure("LEGACY_CATALOG_MIGRATION_UNAVAILABLE", "The migration database could not be read or staged.", 1);
  }
}

async function runDiscCatalog(args: readonly string[], io: CommandIO) {
  const [action, ...rest] = args;
  const [id, ...targetFlags] = rest;
  const invalidOptions = "Invalid Disc Catalog options.";
  try {
    if (action === "save-tv" || action === "save-movie" || action === "reopen" || action === "preview") {
      const structuredFlags = ["--json", "--stdin", "--file"];
      const options = parseNamedOptions(targetFlags, action === "preview" ? structuredFlags : ["--key", ...structuredFlags], invalidOptions);
      const mutationKey = action === "preview" ? undefined : mutationKeyFromOptions(options);
      const input = readStructuredObject(options, io);
      if (!input || typeof input !== "object" || "mutationKey" in input) {
        throw new InvalidDiscCatalogInputError(action === "preview" ? "Provide one Disc Catalog correction as structured input."
          : "Provide Disc Catalog input as JSON and supply the mutation key through --key.");
      }
      return withAccess(io.openAccess, (access) => {
        const operations = createApplicationOperations(access);
        if (action === "preview") return operations.previewDiscCatalogCorrection(id, input);
        const write = { ...input, mutationKey };
        if (action === "reopen") return operations.reopenDiscCatalog(id, write);
        return action === "save-movie" ? operations.saveMovieCatalog(id, write) : operations.saveTvCatalog(id, write);
      });
    }
    const season = { "--season-id": "seasonId", "--season-number": "seasonNumber" };
    const page = { "--limit": "limit", "--cursor": "cursor" };
    const readOptions = {
      list: { ...page, "--state": "state", "--query": "query" },
      history: { ...page, "--revision-id": "revisionId", "--legacy-selection-id": "legacySelectionId" },
      show: { ...season, ...page, "--collection": "collection" },
      suggest: season,
    };
    if (action !== "list" && action !== "history" && action !== "show" && action !== "suggest") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected disc-catalog list, show, history, reopen, suggest, preview, save-movie or save-tv.", 2);
    }
    const names = readOptions[action];
    const options = parseNamedOptions(action === "list" ? rest : targetFlags, Object.keys(names), invalidOptions);
    const parameters = new URLSearchParams();
    for (const [flag, name] of Object.entries(names)) {
      const value = options.get(flag);
      if (value !== undefined) parameters.set(name, value);
    }
    if (action === "suggest") {
      const { getLookup = configuredTmdbCatalogLookup } = io;
      return await withAccessAsync(io.openAccess, (access) =>
        createApplicationOperations(access).suggestDiscCatalog(id, parameters, getLookup));
    }
    return withAccess(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      if (action === "list") return operations.listDiscCatalogs(parameters);
      if (action === "history") return operations.readDiscCatalogHistory(id, parameters);
      return operations.readSeasonWorkspace(id, parameters);
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidDiscCatalogInputError || error instanceof InvalidSeasonWorkspaceQueryError ||
      error instanceof InvalidTvCatalogInputError || error instanceof StructuredInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof InvalidMutationKeyError) throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    if (error instanceof RecordNotFoundError) throw new CommandFailure("NOT_FOUND", error.message, 2);
    if (error instanceof MutationKeyConflictError) throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    if (error instanceof DiscCatalogError) throw new CommandFailure(error.code, error.message, 2, undefined, error.details);
    if (error instanceof StaleSeasonWorkspaceCursorError || error instanceof StaleDiscCatalogCursorError) {
      throw new CommandFailure("STALE_CURSOR", error.message, 2, undefined, { current: error.current });
    }
    throw new CommandFailure("DISC_CATALOG_UNAVAILABLE", DISC_CATALOG_UNAVAILABLE, 1);
  }
}

async function runDiscIdentification(args: readonly string[], io: CommandIO) {
  const [action, id, ...flags] = args;
  const invalidOptions = "Invalid Disc Identification options.";
  try {
    if (action === "show") {
      const options = parseNamedOptions(flags, ["--inspection"], invalidOptions);
      return withAccess(io.openAccess, (access) =>
        createApplicationOperations(access).readDiscIdentification(id, options.get("--inspection")));
    }
    if (action === "search") {
      const options = parseNamedOptions(flags, ["--query", "--source"], invalidOptions);
      const { getLookup = configuredTmdbCatalogLookup } = io;
      return await withAccessAsync(io.openAccess, (access) =>
        createApplicationOperations(access).searchDiscIdentification(
          id, { query: options.get("--query"), source: options.get("--source") }, getLookup,
        ));
    }
    if (action === "preview") {
      const options = parseNamedOptions(flags, ["--query-id", "--handle"], invalidOptions);
      return await withAccessAsync(io.openAccess, (access) =>
        createApplicationOperations(access).resolveDiscIdentificationPreview(id, {
          queryId: options.get("--query-id"), handle: options.get("--handle"),
        }));
    }
    if (action !== "save" && action !== "mark-unidentified") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected disc-identification show, search, preview, save or mark-unidentified.", 2);
    }
    const options = parseNamedOptions(flags, ["--key", "--json", "--stdin", "--file"], invalidOptions);
    const mutationKey = mutationKeyFromOptions(options);
    const decision = readStructuredObject(options, io) as Record<string, unknown> | undefined;
    if (!decision || "mutationKey" in decision) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Provide the decision as JSON and supply the mutation key through --key.", 2);
    }
    return withAccess(io.openAccess, (access) =>
      createApplicationOperations(access).saveDiscIdentification(id, action, { ...decision, mutationKey }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidDiscIdentificationInputError || error instanceof InvalidDiscIdentificationCandidateError ||
        error instanceof StructuredInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof InvalidMutationKeyError) throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    if (error instanceof RecordNotFoundError) throw new CommandFailure("NOT_FOUND", error.message, 2);
    if (error instanceof DiscIdentificationRevisionChangedError) {
      throw new CommandFailure("DISC_IDENTIFICATION_REVISION_CHANGED", error.message, 2);
    }
    if (error instanceof MutationKeyConflictError) throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    const releaseFailure = describeReleaseError(error);
    if (releaseFailure?.code === "RELEASE_MEMBERSHIP_CHANGED") {
      const { code, message, ...details } = releaseFailure;
      throw new CommandFailure(code, message, 2, undefined, details);
    }
    throw new CommandFailure("DISC_IDENTIFICATION_UNAVAILABLE", "Disc Identification is unavailable.", 1);
  }
}

function runRelease(args: readonly string[], io: CommandIO) {
  const [action, ...rest] = args;
  const [id, ...targetFlags] = rest;
  const invalidOptions = "Invalid Release options.";
  try {
    if (action === "search" || action === "show") {
      const fields = { "--limit": "limit", "--cursor": "cursor", "--disc-record-id": "discRecordId",
        ...(action === "search" ? { "--query": "query", "--exact": "exact" } : {}) };
      const options = parseNamedOptions(action === "search" ? rest : targetFlags, Object.keys(fields), invalidOptions);
      const parameters = new URLSearchParams();
      for (const [flag, name] of Object.entries(fields)) {
        const value = options.get(flag);
        if (value !== undefined) parameters.set(name, value);
      }
      return withAccess(io.openAccess, (access) => {
        const operations = createApplicationOperations(access);
        return action === "search" ? operations.searchReleases(parameters) : operations.showRelease(id, parameters);
      });
    }
    if (action !== "create" && action !== "put-membership" && action !== "remove-membership") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected release search, show, create, put-membership or remove-membership.", 2);
    }
    const options = parseNamedOptions(targetFlags, ["--key", "--json", "--stdin", "--file"], invalidOptions);
    const mutationKey = mutationKeyFromOptions(options);
    const input = readStructuredObject(options, io);
    if (!input || typeof input !== "object" || "mutationKey" in input || (action === "create" && "discRecordId" in input)) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Provide the Release write as structured input, with the key and positional target supplied separately.", 2);
    }
    return withAccess(io.openAccess, (access) => {
      const operations = createApplicationOperations(access);
      const write = { ...input, mutationKey };
      if (action === "create") return operations.createRelease({ ...write, discRecordId: id });
      return action === "put-membership" ? operations.putReleaseMembership(id, write) : operations.removeReleaseMembership(id, write);
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof StructuredInputError) throw new CommandFailure(error.code, error.message, 2);
    const failure = describeReleaseError(error);
    if (failure) {
      const { code, message, ...details } = failure;
      throw new CommandFailure(code, message, 2, undefined, details);
    }
    throw new CommandFailure("RELEASE_UNAVAILABLE", RELEASE_UNAVAILABLE, 1);
  }
}

function runArtworkLanguage(args: readonly string[], io: CommandIO) {
  const [action, ...flags] = args;
  try {
    if (action === "get" && flags.length === 0) {
      return withAccess(io.openAccess, (access) => createApplicationOperations(access).readArtworkLanguage());
    }
    if (action !== "set") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected artwork-language get or set.", 2);
    }
    const options = parseNamedOptions(flags, ["--key", "--json", "--stdin", "--file"], "Invalid Artwork language options.");
    const mutationKey = mutationKeyFromOptions(options);
    const review = readStructuredObject(options, io) as Record<string, unknown> | undefined;
    if (!review || "mutationKey" in review) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Provide the reviewed Artwork language as JSON and the mutation key through --key.", 2);
    }
    return withAccess(io.openAccess, (access) => createApplicationOperations(access).setArtworkLanguage({ ...review, mutationKey }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidArtworkLanguageInputError) throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    if (error instanceof InvalidMutationKeyError) throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    if (error instanceof StructuredInputError) throw new CommandFailure(error.code, error.message, 2);
    if (error instanceof ArtworkLanguageRevisionChangedError) {
      throw new CommandFailure(error.code, error.message, 2, undefined, { current: error.current });
    }
    if (error instanceof MutationKeyConflictError) throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    throw new CommandFailure("ARTWORK_LANGUAGE_UNAVAILABLE", "Artwork language is unavailable.", 1);
  }
}

function runOpticalDriveOrder(args: readonly string[], io: CommandIO) {
  const [action, ...flags] = args;
  try {
    if (action === "get" && flags.length === 0) {
      return withAccess(io.openAccess, (access) => createApplicationOperations(access).readOpticalDriveOrder());
    }
    if (action !== "set") {
      throw new CommandFailure("INVALID_ARGUMENTS", "Expected optical-drive-order get or set.", 2);
    }
    const options = parseNamedOptions(flags, ["--key", "--json", "--stdin", "--file"], "Invalid Optical Drive order options.");
    const mutationKey = mutationKeyFromOptions(options);
    const review = readStructuredObject(options, io) as Record<string, unknown> | undefined;
    if (!review || "mutationKey" in review) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Provide the reviewed order as JSON and supply the mutation key through --key.", 2);
    }
    return withAccess(io.openAccess, (access) => createApplicationOperations(access).setOpticalDriveOrder({ ...review, mutationKey }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof OpticalDriveOrderSaveError) {
      throw new CommandFailure(error.code, error.message, 2, undefined, { current: error.current });
    }
    if (error instanceof StructuredInputError) {
      throw new CommandFailure(error.code, error.message, 2);
    }
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    throw new CommandFailure("DRIVE_ORDER_UNAVAILABLE", "The Optical Drive order is unavailable.", 1);
  }
}

async function withAccessAsync<T>(
  openAccess: CommandIO["openAccess"],
  read: (access: DataAccess) => Promise<T>,
): Promise<T> {
  const access = openAccess();
  try {
    return await read(access);
  } finally {
    access.close();
  }
}

function numericOption(rest: readonly string[], flag: string): number | undefined {
  const index = rest.indexOf(flag);
  if (index === -1) return undefined;
  if (index !== rest.lastIndexOf(flag) || index === rest.length - 1 ||
    !/^\d+$/.test(rest[index + 1]!)) {
    throw new CommandFailure("INVALID_ARGUMENTS", `Invalid ${flag} option.`, 2);
  }
  return Number(rest[index + 1]);
}

async function inspectCommand(rest: readonly string[], io: CommandIO) {
  const optionIndexes = new Set<number>();
  for (const flag of ["--limit", "--offset", "--view"] as const) {
    const index = rest.indexOf(flag);
    if (index !== -1) {
      optionIndexes.add(index);
      optionIndexes.add(index + 1);
    }
  }
  const positional = rest.filter((_, index) => !optionIndexes.has(index));
  const [kind, id] = positional;
  if (kind === undefined || !isOperationKind(kind)) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Unknown operation kind.", 2);
  }
  const limit = numericOption(rest, "--limit");
  const offset = numericOption(rest, "--offset");
  const viewIndex = rest.indexOf("--view");
  const view = viewIndex === -1 ? undefined : rest[viewIndex + 1];
  if (positional.length > 2 ||
    positional.some((argument) => argument.startsWith("--")) ||
    optionIndexes.size !== rest.length - positional.length ||
    (limit !== undefined && !validOperationLimit(limit)) ||
    ((limit !== undefined || offset !== undefined) && positional.length === 2 &&
      kind !== "encode-jobs") ||
    (offset !== undefined && (kind !== "encode-jobs" ||
      positional.length !== 2 || !Number.isSafeInteger(offset))) ||
    (kind === "activity" && positional.length === 2) ||
    (viewIndex !== -1 && (view !== "summary" || !supportsOperationSummary(kind) || id === undefined)) ||
    (positional.length === 2 && (id === undefined || id.length === 0 ||
      id.length > 256 || id.startsWith("--")))) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid inspect arguments.", 2);
  }
  try {
    const result = await withAccessAsync(io.openAccess, (access) =>
      inspectOperationsWithArtifacts(access, kind, {
        ...(positional.length === 2 ? { id } : {}),
        limit,
        offset,
        view: view === "summary" ? view : undefined,
        originalsLibraryPath:
          io.originalsLibraryPath?.() ?? loadConfig().originalsLibraryPath,
        mediaLibraryPath: kind === "encode-jobs" ? encodeMediaLibraryPath(io) : undefined,
      }));
    if ("item" in result && result.item === null) {
      throw new CommandFailure("NOT_FOUND", "Operational record was not found.", 2);
    }
    return result;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure("INSPECTION_UNAVAILABLE", "Operational inspection is unavailable.", 1);
  }
}

async function encodeOutputCommand(
  rest: readonly string[],
  io: CommandIO,
) {
  const [action, artifactIdentity] = rest;
  if (["rendition-availability", "request-rendition", "inspect-rendition"].includes(action ?? "")) return runBrowserRendition(rest, io);
  if (
    (action !== "inspect" && action !== "export" && action !== "acknowledge-inspection" && action !== "intervals" && action !== "keep-preflight" && action !== "keep") ||
    artifactIdentity === undefined ||
    artifactIdentity.length > 256 ||
    (action === "export" &&
      (rest.length !== 4 || rest[2] !== "--destination" || !rest[3]))
  ) {
    throw new CommandFailure(
      "INVALID_ARGUMENTS",
      "Expected encode-output inspect, intervals, export, keep-preflight, keep, or acknowledge-inspection with an artifact identity and the action's required options.",
      2,
    );
  }
  const page: { receiptLimit?: number; receiptOffset?: number } = {};
  if (action === "inspect") {
    for (let index = 2; index < rest.length; index += 2) {
      const name = rest[index];
      const field = name === "--receipt-limit" ? "receiptLimit" : name === "--receipt-offset" ? "receiptOffset" : null;
      if (field === null || page[field] !== undefined || !/^\d+$/.test(rest[index + 1] ?? "")) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Invalid receipt history options.", 2);
      }
      page[field] = Number(rest[index + 1]);
    }
  }
  let acknowledgement: Record<string, unknown> | undefined;
  let intervalQuery: unknown;
  let keepPreflight: unknown;
  if (action === "acknowledge-inspection" || action === "intervals" || action === "keep-preflight" || action === "keep") {
    const options = new Map<string, string>();
    for (let index = 2; index < rest.length;) {
      const name = rest[index]!;
      if (!((action === "acknowledge-inspection" || action === "keep") ? ["--key", "--json", "--file", "--stdin"] : ["--json", "--file", "--stdin"]).includes(name) || options.has(name)) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Encode Output structured input options.", 2);
      }
      if (name === "--stdin") {
        options.set(name, "true");
        index += 1;
      } else {
        if (!rest[index + 1]) throw new CommandFailure("INVALID_ARGUMENTS", "Missing Encode Output option value.", 2);
        options.set(name, rest[index + 1]!);
        index += 2;
      }
    }
    let structured: unknown;
    try { structured = readStructuredObject(options, io); }
    catch (error) {
      if (error instanceof StructuredInputError) throw new CommandFailure(error.code, error.message, 2);
      throw error;
    }
    if (action === "intervals") {
      intervalQuery = structured;
    } else if (action === "keep-preflight") {
      keepPreflight = structured;
    } else {
      if (structured === undefined || !options.has("--key") || "mutationKey" in (structured as Record<string, unknown>)) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Keep or acknowledgement requires --key and reviewed JSON input.", 2);
      }
      acknowledgement = { ...(structured as Record<string, unknown>), mutationKey: options.get("--key") };
    }
  }
  let access: DataAccess | undefined;
  try {
    access = io.openAccess();
    const operations = createApplicationOperations(access, {
      browserRenditionsEnabled: io.browserRenditionsEnabled,
      ...(io.encodeOutputMediaProbe === undefined
        ? {}
        : { encodeOutputMediaProbe: io.encodeOutputMediaProbe }),
    });
    if (action === "intervals") return await operations.inspectEncodeOutputIntervals(artifactIdentity, intervalQuery);
    if (action === "keep-preflight") return await operations.previewEncodeOutputKeep(artifactIdentity, keepPreflight);
    if (action === "keep") return await operations.keepFailedEncodeOutput(artifactIdentity, acknowledgement);
    if (action === "acknowledge-inspection") {
      return await operations.acknowledgeEncodeOutputInspection(artifactIdentity, acknowledgement);
    }
    if (action === "inspect") return await operations.inspectEncodeOutput(artifactIdentity, page);
    const exported = await operations.exportEncodeOutput({ artifactIdentity, destination: rest[3] });
    return { ...exported, destination: process.env.RIP_DVD_EXPORT_CALLER_PATH ?? exported.destination };
  } catch (error) {
    if (
      error instanceof InvalidEncodeOutputArtifactIdentityError ||
      error instanceof InvalidEncodeOutputAcknowledgementError ||
      error instanceof InvalidEncodeOutputInspectionInputError ||
      error instanceof InvalidEncodeOutputIntervalInputError ||
      error instanceof InvalidEncodeOutputKeepPreflightInputError ||
      error instanceof InvalidEncodeOutputKeepInputError ||
      error instanceof InvalidMutationKeyError ||
      error instanceof InvalidEncodeOutputExportInputError
    ) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof EncodeOutputKeepRejectedError) {
      throw new CommandFailure(error.reasonCode, error.message, 2, undefined, { current: error.current });
    }
    if (error instanceof EncodeOutputAcknowledgementRejectedError) {
      throw new CommandFailure(error.reasonCode, error.message, 2, undefined, { current: error.current, currentIdentity: error.currentIdentity });
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("ENCODE_OUTPUT_NOT_FOUND", "Encode Output not found.", 2);
    }
    if (error instanceof EncodeOutputExportRejectedError) {
      throw new CommandFailure(
        error.reasonCode,
        error.message,
        2,
        undefined,
        {
          artifactIdentity: error.artifactIdentity,
          currentIdentity: error.currentIdentity,
        },
      );
    }
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      action === "export"
        ? "ENCODE_OUTPUT_EXPORT_UNAVAILABLE"
        : action === "keep"
          ? "ENCODE_OUTPUT_KEEP_UNAVAILABLE"
        : action === "keep-preflight"
          ? "ENCODE_OUTPUT_KEEP_PREFLIGHT_UNAVAILABLE"
        : "ENCODE_OUTPUT_INSPECTION_UNAVAILABLE",
      action === "export"
        ? "Encode Output export is unavailable."
        : action === "keep"
          ? "Encode Output Keep is unavailable."
        : action === "keep-preflight"
          ? "Encode Output Keep preflight is unavailable."
        : "Encode Output inspection is unavailable.",
      1,
    );
  } finally {
    access?.close();
  }
}

function waitArguments(rest: readonly string[]) {
  const [kind, id] = rest;
  const timeoutMs = numericOption(rest, "--timeout-ms");
  const pollMs = numericOption(rest, "--poll-ms") ?? 500;
  const flags = rest.slice(2);
  const expectedCount = 2 + (flags.includes("--poll-ms") ? 2 : 0);
  if (kind === undefined || !isWaitableKind(kind) || !id || id.length > 256 ||
    timeoutMs === undefined || !Number.isSafeInteger(timeoutMs) || timeoutMs > 3_600_000 ||
    !Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 5_000 ||
    flags.length !== expectedCount ||
    !flags.includes("--timeout-ms") ||
    (flags.some((flag, index) => index % 2 === 0 &&
      flag !== "--timeout-ms" && flag !== "--poll-ms"))) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid wait arguments.", 2);
  }
  return { kind, id, timeoutMs, pollMs };
}



const profileCommands = commandDefinitions.filter(
  (definition) => "category" in definition && definition.category === "encoding_profile",
);

function parseNamedOptions(args: readonly string[], allowed: readonly string[], invalidMessage: string): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length;) {
    const name = args[index]!;
    if (!allowed.includes(name) || options.has(name)) {
      throw new CommandFailure("INVALID_ARGUMENTS", invalidMessage, 2);
    }
    if (name === "--acknowledge" || name === "--stdin") {
      options.set(name, "true");
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CommandFailure("INVALID_ARGUMENTS", invalidMessage, 2);
    }
    options.set(name, value);
    index += 2;
  }
  return options;
}

function mutationKeyFromOptions(options: Map<string, string>): string {
  try {
    return parseMutationKey(options.get("--key"));
  } catch (error) {
    if (error instanceof InvalidMutationKeyError) {
      throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    }
    throw error;
  }
}

function runProfileCommand(name: string, args: readonly string[], openAccess: CommandIO["openAccess"]) {
  const definition = profileCommands.find((item) => item.name === name);
  if (!definition) {
    throw new CommandFailure("UNKNOWN_COMMAND", "Unknown command.", 2);
  }
  const allowedOptions: readonly string[] = definition.inputs.options;
  const options = parseNamedOptions(args, allowedOptions, "Invalid Encoding Profile options.");
  const mutationKey = allowedOptions.includes("--key")
    ? mutationKeyFromOptions(options) : undefined;
  let access: DataAccess | undefined;
  try {
    access = openAccess();
    const operations = createApplicationOperations(access);
    switch (name) {
      case "list-encoding-profiles":
        return operations.listEncodingProfiles();
      case "create-encoding-profile":
        return operations.createEncodingProfile({
          mutationKey, key: options.get("--profile-key"),
          displayName: options.get("--display-name"),
          settings: { preset: options.get("--preset"), container: "mkv" },
        });
      case "version-encoding-profile":
        return operations.createEncodingProfileVersion({
          mutationKey, sourceProfileId: options.get("--source-profile-id"),
          settings: { preset: options.get("--preset"), container: "mkv" },
        });
      case "preview-encoding-profile-state":
        return operations.previewEncodingProfileState({
          id: options.get("--id"),
          isActive: options.get("--active") === "true" ? true :
            options.get("--active") === "false" ? false : undefined,
        });
      case "activate-encoding-profile":
      case "deactivate-encoding-profile":
        return operations.setEncodingProfileActive({
          mutationKey, id: options.get("--id"),
          isActive: name === "activate-encoding-profile",
          expectedRevision: options.get("--revision"),
          acknowledge: options.has("--acknowledge"),
        });
      default:
        throw new CommandFailure("UNKNOWN_COMMAND", "Unknown command.", 2);
    }
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("ENCODING_PROFILE_NOT_FOUND", "Encoding Profile not found.", 2);
    }
    if (error instanceof InvalidProfileInputError || error instanceof InvalidMutationKeyError) {
      throw new CommandFailure("INVALID_ENCODING_PROFILE", error.message, 2);
    }
    if (error instanceof DomainInvariantError) {
      throw new CommandFailure(
        error.message.includes("stale") ? "STALE_PROFILE_PREVIEW" : "ENCODING_PROFILE_REJECTED",
        error.message, 2,
      );
    }
    throw new CommandFailure("ENCODING_PROFILE_UNAVAILABLE", "Encoding Profiles are unavailable.", 1);
  } finally {
    access?.close();
  }
}

function encodeOptions(
  rest: readonly string[],
  repeatable: readonly string[] = [],
  booleanOptions: readonly string[] = [],
): Map<string, string[]> {
  const options = new Map<string, string[]>();
  for (let index = 0; index < rest.length;) {
    const name = rest[index]!;
    if (!name.startsWith("--") || (options.has(name) && !repeatable.includes(name))) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Encode options.", 2);
    }
    if (booleanOptions.includes(name)) {
      options.set(name, ["true"]);
      index += 1;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new CommandFailure("INVALID_ARGUMENTS", "Encode options require values.", 2);
    }
    options.set(name, [...(options.get(name) ?? []), value]);
    index += 2;
  }
  return options;
}

function onlyEncodeOptions(options: Map<string, string[]>, allowed: readonly string[]): void {
  if ([...options.keys()].some((name) => !allowed.includes(name))) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Unknown Encode option.", 2);
  }
}

function encodeId(options: Map<string, string[]>, name: string): string {
  const value = options.get(name)?.[0]?.trim();
  if (!value || value.length > 256) {
    throw new CommandFailure("INVALID_ARGUMENTS", `${name} requires an ID.`, 2);
  }
  return value;
}

function encodeKey(options: Map<string, string[]>): string {
  try {
    return parseMutationKey(options.get("--key")?.[0]);
  } catch (error) {
    if (error instanceof InvalidMutationKeyError) {
      throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
    }
    throw error;
  }
}

function encodeOffset(options: Map<string, string[]>, name: string): number {
  const value = options.get(name)?.[0];
  const parsed = value === undefined ? 0 : nonnegativeInteger(value);
  if (parsed === null) {
    throw new CommandFailure("INVALID_ARGUMENTS", `${name} requires a nonnegative integer.`, 2);
  }
  return parsed;
}

function encodePriority(options: Map<string, string[]>): number | undefined {
  const value = options.get("--priority")?.[0];
  if (value === undefined) return undefined;
  if (!/^-?(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Encode priority.", 2);
  }
  return Number(value);
}

function encodeMediaLibraryPath(io: CommandIO): string {
  try {
    return io.mediaLibraryPath?.() ?? loadConfig().mediaLibraryPath;
  } catch {
    throw new CommandFailure("CONFIGURATION_ERROR", "Media library configuration is unavailable.", 1);
  }
}

async function runEncodeCommand(name: string, rest: readonly string[], io: CommandIO) {
  const options = encodeOptions(
    rest,
    name === "encode-resolve" ? encodeBindingOptions : [],
    name === "encode-requeue" ? ["--acknowledge"] : [],
  );
  const permitted: Record<string, string[]> = {
    "encode-queue": ["--history-group", "--query", "--encoding-profile-id", "--selection-offset", "--profile-offset"],
    "encode-resolve": ["--encoding-profile-id", ...encodeBindingOptions],
    "encode-enqueue": ["--key", ...encodeBindingOptions, "--encoding-profile-id", "--output-path", "--priority", "--source-decision"],
    "encode-requeue-preview": ["--encode-job-id", ...encodeBindingOptions],
    "encode-requeue": ["--key", "--encode-job-id", ...encodeBindingOptions, "--output-path", "--priority", "--revision", "--acknowledge", "--source-decision"],
    "encode-cancel": ["--key", "--encode-job-id"],
  };
  onlyEncodeOptions(options, permitted[name]!);
  let mutationKey: string | undefined;
  if (["encode-enqueue", "encode-requeue", "encode-cancel"].includes(name)) {
    mutationKey = encodeKey(options);
  }
  const mediaLibraryPath = name === "encode-cancel"
    ? undefined : encodeMediaLibraryPath(io);
  const priority = encodePriority(options);
  const rawQuery = options.get("--query")?.[0];
  const queryValidation = rawQuery === undefined ? undefined : validateEncodeQueueSearchQuery(rawQuery);
  if (queryValidation !== undefined && !queryValidation.valid) {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Disc Selection search query.", 2);
  }
  const query = queryValidation?.valid ? queryValidation.query : undefined;
  const historyGroup = options.get("--history-group")?.[0] ?? "not_encoded";
  if (historyGroup !== "not_encoded" && historyGroup !== "re_encode") {
    throw new CommandFailure("INVALID_ARGUMENTS", "Invalid Encode Job history group.", 2);
  }
  try {
    return await withAccessAsync(io.openAccess, async (access) => {
      const operations = createApplicationOperations(access);
      if (name === "encode-queue") {
        return operations.encodeQueueOptions({
          mediaLibraryPath: mediaLibraryPath!,
          selectionOffset: encodeOffset(options, "--selection-offset"),
          profileOffset: encodeOffset(options, "--profile-offset"),
          historyGroup, query,
          encodingProfileId: options.has("--encoding-profile-id")
            ? encodeId(options, "--encoding-profile-id") as EncodingProfileId
            : undefined,
        });
      }
      if (name === "encode-resolve") {
        return {
          schemaVersion: 1,
          resolvedBindings: await operations.resolveEncodeQueue({
            encodingProfileId: encodeId(options, "--encoding-profile-id") as EncodingProfileId,
            bindings: parseEncodeBindingPairs(options.get("--binding-id") ?? [], options.get("--completed-revision-id") ?? []),
            mediaLibraryPath: mediaLibraryPath!,
            originalsLibraryPath: io.originalsLibraryPath?.(),
          }),
        };
      }
      if (name === "encode-requeue-preview") {
        return await operations.previewEncodeRequeue({
          encodeJobId: encodeId(options, "--encode-job-id"),
          bindingId: options.get("--binding-id")?.[0],
          completedRevisionId: options.get("--completed-revision-id")?.[0],
          mediaLibraryPath: mediaLibraryPath!,
          originalsLibraryPath: io.originalsLibraryPath?.() ?? "",
        });
      }
      let expectedSourceDecision: unknown;
      if (options.has("--source-decision")) {
        try { expectedSourceDecision = JSON.parse(options.get("--source-decision")![0]!); }
        catch { throw new CommandFailure("INVALID_ARGUMENTS", "Invalid source decision JSON.", 2); }
      }
      const source = { expectedSourceDecision,
        originalsLibraryPath: io.originalsLibraryPath?.() ?? "" };
      const job = name === "encode-enqueue"
        ? await operations.enqueueEncodeJob({
          ...source,
          mutationKey,
          bindingId: encodeId(options, "--binding-id"),
          completedRevisionId: encodeId(options, "--completed-revision-id"),
          encodingProfileId: encodeId(options, "--encoding-profile-id"),
          outputPath: options.get("--output-path")?.[0], priority,
          mediaLibraryPath: mediaLibraryPath!,
        })
        : name === "encode-requeue"
          ? await operations.requeueEncodeJob({
            ...source,
            mutationKey, encodeJobId: encodeId(options, "--encode-job-id"),
            bindingId: encodeId(options, "--binding-id"),
            completedRevisionId: encodeId(options, "--completed-revision-id"),
            outputPath: options.get("--output-path")?.[0], priority,
            expectedRevision: options.get("--revision")?.[0],
            acknowledgeReplacement: options.has("--acknowledge"),
            mediaLibraryPath: mediaLibraryPath!,
          })
          : operations.cancelEncodeJob({
            mutationKey, encodeJobId: encodeId(options, "--encode-job-id"),
          });
      return { job: serializeJob(job), work: { kind: "encode-jobs", id: job.id } };
    });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof EncodeBindingRejectedError) {
      throw new CommandFailure(error.code, error.message, 2, error.blockingReasons, {
        current: error.current, affectedIds: error.affectedIds,
      });
    }
    if (error instanceof InvalidEncodeSourceDecisionError) throw new CommandFailure("INVALID_ARGUMENTS", "Invalid expected source decision.", 2);
    if (error instanceof EncodeWorkConflictError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
        { current: error.current },
      );
    }
    if (error instanceof DvdRecoveryEvidenceEncodingUnavailableError) {
      throw new CommandFailure(
        error.code,
        error.message,
        2,
        error.blockingReasons,
      );
    }
    if (error instanceof MutationKeyConflictError) {
      throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
    }
    if (error instanceof InvalidEncodeJobInputError) {
      throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
    }
    if (error instanceof RecordNotFoundError) {
      throw new CommandFailure("NOT_FOUND", error.message, 2);
    }
    if (error instanceof StaleEncodeRequeuePreviewError) {
      throw new CommandFailure(error.code, error.message, 2, undefined, {
        current: error.current, affectedIds: error.affectedIds,
      });
    }
    if (error instanceof DomainInvariantError || error instanceof InvalidStatusTransitionError) {
      throw new CommandFailure("ENCODE_JOB_REJECTED", error.message, 2);
    }
    throw new CommandFailure("ENCODE_JOB_UNAVAILABLE", "Encode Job operation is unavailable.", 1);
  }
}

export async function runCommand(args: readonly string[], io: CommandIO): Promise<CommandExitCode> {
  try {
    const [name, ...rest] = args;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") {
      if (rest.length > 1 || ((name === "--help" || name === "-h") && rest.length > 0)) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Too many arguments.", 2);
      }
      emit(io.stdout, help(rest[0]));
      return 0;
    }
    if (isRetiredCommand(name)) {
      throw new CommandFailure(
        "LEGACY_COMMAND_RETIRED",
        `Legacy command '${name}' is retired. ${retiredCommandGuidance[name]}`,
        2,
      );
    }
    if (name === "commands") {
      if (rest.length > 0) {
        throw new CommandFailure("INVALID_ARGUMENTS", "The commands command takes no arguments.", 2);
      }
      emit(io.stdout, {
        schemaVersion: 1,
        commands: commandDefinitions.map(({ name }) => name),
      });
      return 0;
    }
    if (name === "generate-key") {
      if (rest.length > 0) {
        throw new CommandFailure("INVALID_ARGUMENTS", "generate-key takes no arguments.", 2);
      }
      emit(io.stdout, { mutationKey: generateMutationKey() });
      return 0;
    }
    if (name === "disc-intake") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, await runDiscIntake(rest, io));
      return 0;
    }
    if (name === "archiving-settings") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : runArchivingSettings(rest, io));
      return 0;
    }
    if (name === "archive-review") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : await runArchiveReview(rest, io));
      return 0;
    }
    if (name === "disc-catalog") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : await runDiscCatalog(rest, io));
      return 0;
    }
    if (name === "legacy-catalog-migration") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : runLegacyCatalogMigration(rest, io));
      return 0;
    }
    if (name === "disc-identification") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : await runDiscIdentification(rest, io));
      return 0;
    }
    if (name === "release") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : runRelease(rest, io));
      return 0;
    }
    if (name === "artwork") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : await runArtwork(rest, io));
      return 0;
    }
    if (name === "artwork-language") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : runArtworkLanguage(rest, io));
      return 0;
    }
    if (name === "optical-drive-order") {
      emit(io.stdout, rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")
        ? help(name) : runOpticalDriveOrder(rest, io));
      return 0;
    }
    if (name === "notifications") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        try { emit(io.stdout, runNotifications(rest, io)); }
        catch (error) {
          if (error instanceof InvalidNotificationInputError || error instanceof StructuredInputError) throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
          if (error instanceof InvalidMutationKeyError) throw new CommandFailure("INVALID_MUTATION_KEY", error.message, 2);
          if (error instanceof MutationKeyConflictError) throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
          if (error instanceof RecordNotFoundError) throw new CommandFailure("NOT_FOUND", "Notification subscription not found.", 2);
          if (error instanceof NotificationsUnavailableError) throw new CommandFailure("NOTIFICATIONS_UNAVAILABLE", error.message, 1);
          throw error;
        }
      }
      return 0;
    }
    if (name === "submit-archive-request") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, submitArchiveRequest(submissionInputs(rest), io.openAccess));
      return 0;
    }
    if (name === "request-rearchive") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, requestRearchive(rearchiveInputs(rest), io.openAccess));
      return 0;
    }
    if (isRecoveryCommand(name)) {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, runRecoveryCommand(name, recoveryInputs(name, rest), io));
      return 0;
    }
    if (name === "archive-recovery") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        const [action, ...actionArgs] = rest;
        if (
          action !== "ranges" &&
          action !== "inspect-verification" && action !== "verify-disc" &&
          action !== "preview-disc-confirmation" &&
          action !== "confirm-disc" &&
          action !== "inspect-reconciliation" && action !== "reconcile" &&
          action !== "stop" && action !== "resume"
        ) {
          throw new CommandFailure(
            "INVALID_ARGUMENTS",
            "Archive Recovery action must be ranges, inspect-verification, verify-disc, preview-disc-confirmation, confirm-disc, inspect-reconciliation, reconcile, stop, or resume.",
            2,
          );
        }
        emit(
          io.stdout,
          action === "ranges"
            ? await runDvdRecoveryRangesCommand(actionArgs, io)
            : action === "stop"
            ? runDvdRecoveryStopCommand(actionArgs, io)
            : action === "resume"
            ? await runDvdRecoveryResumeCommand(actionArgs, io)
            : action === "preview-disc-confirmation" ||
                action === "confirm-disc"
            ? await runDvdDiscConfirmationCommand(action, actionArgs, io)
            : action === "inspect-verification" || action === "verify-disc"
            ? await runDvdDiscVerificationCommand(action, actionArgs, io)
            : await runDvdRecoveryReconciliationCommand(
                action,
                actionArgs,
                io,
              ),
        );
      }
      return 0;
    }
    if (name === "submit-filesystem-verification") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, submitFilesystemVerification(verificationInputs(rest), io.openAccess));
      return 0;
    }
    if (name === "filesystem-verification-inventory") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(
        io.stdout,
        filesystemVerificationInventory(
          verificationInventoryInputs(rest),
          io.openAccess,
        ),
      );
      return 0;
    }
    if (name === "submit-archive-audit") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, submitArchiveAudit(archiveAuditInputs(rest), io.openAccess));
      return 0;
    }
    if (name === "damage-preview") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) emit(io.stdout, help(name));
      else emit(io.stdout, await runDamagePreview(rest, io));
      return 0;
    }
    if (name === "catalog-review") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout,
        rest[0] === "apply-proposal"
          ? runMappingProposal(rest.slice(1), io)
          : rest[0] === "preview-damage-acceptance" ||
              rest[0] === "preview-title-damage-acceptance"
            ? runDvdTitleDamageAcceptancePreview(rest, io)
          : rest[0] === "accept-damage"
            ? runDvdTitleDamageAcceptance(rest, io)
          : rest[0] === "preview-withdrawal" ||
              rest[0] === "withdraw-damage"
            ? runDvdTitleDamageAcceptanceWithdrawal(rest, io)
          : rest[0] === "archive-only" || rest[0] === "reopen"
            ? runCatalogReviewChoice(rest, io)
          : rest[0] === "preview-completion" || rest[0] === "complete"
            ? runCatalogReviewCompletion(rest, io)
          : rest[0] === "preview-rearchive-proposal"
              ? runRearchiveMappingProposal("preview", rest.slice(1), io)
              : rest[0] === "save-rearchive-proposal"
                ? runRearchiveMappingProposal("save", rest.slice(1), io)
              : rest[0] === "preview-rearchive-acceptance" ||
                  rest[0] === "accept-rearchive"
                ? runRearchiveAcceptance(rest, io)
            : await runCatalogReview(rest, io));
      return 0;
    }
    if (name === "encode-readiness") {
      if (rest.length === 1 && ["--help", "-h"].includes(rest[0]!)) {
        emit(io.stdout, help(name));
        return 0;
      }
      const id = rest[0]?.startsWith("--") ? undefined : rest[0];
      const options = parseNamedOptions(id === undefined ? rest : rest.slice(1), ["--offset"], "Invalid readiness options.");
      if ((id !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) || options.size > 0)) ||
          (options.has("--offset") && !/^(0|[1-9][0-9]{0,14})$/.test(options.get("--offset")!))) {
        throw new CommandFailure("INVALID_ARGUMENTS", "Invalid readiness arguments.", 2);
      }
      const access = io.openAccess();
      try {
        const operations = createApplicationOperations(access);
        emit(io.stdout, id === undefined
          ? operations.listEncodingReadinessArchives(Number(options.get("--offset") ?? 0))
          : await operations.inspectEncodingReadiness(id, io.originalsLibraryPath?.() ?? loadConfig().originalsLibraryPath));
      } catch (error) {
        if (error instanceof RecordNotFoundError) throw new CommandFailure("NOT_FOUND", "Original Disc Archive not found.", 2);
        throw error;
      } finally { access.close(); }
      return 0;
    }
    if (["encode-queue", "encode-resolve", "encode-enqueue", "encode-requeue-preview", "encode-requeue", "encode-cancel"].includes(name)) {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        emit(io.stdout, await runEncodeCommand(name, rest, io));
      }
      return 0;
    }
    if (name === "archive-evidence") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        const [id, ...args] = rest;
        const options = parseNamedOptions(args, ["--limit", "--cursor"], "Invalid archive evidence options.");
        if (!id) throw new CommandFailure("INVALID_ARGUMENTS", "Archive ID is required.", 2);
        const access = io.openAccess();
        try {
          emit(io.stdout, await createApplicationOperations(access).inspectArchiveEvidence(id, {
            ...(options.has("--limit") ? { limit: Number(options.get("--limit")) } : {}),
            ...(options.has("--cursor") ? { cursor: options.get("--cursor")! } : {}),
          }));
        } catch (error) {
          if (error instanceof InvalidArchiveEvidenceInputError)
            throw new CommandFailure("INVALID_ARGUMENTS", error.message, 2);
          if (error instanceof RecordNotFoundError)
            throw new CommandFailure("NOT_FOUND", "Original Disc Archive was not found.", 2);
          throw new CommandFailure("INSPECTION_UNAVAILABLE", "Archive evidence is unavailable.", 1);
        } finally { access.close(); }
      }
      return 0;
    }
    if (name === "encode-output") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        emit(io.stdout, await encodeOutputCommand(rest, io));
      }
      return 0;
    }
    if (name === "inspect") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
      } else {
        emit(io.stdout, await inspectCommand(rest, io));
      }
      return 0;
    }
    if (name === "wait") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      const { kind, id, timeoutMs, pollMs } = waitArguments(rest);
      let access: DataAccess | undefined;
      try {
        access = io.openAccess();
        const result = await waitForOperation(access, kind, id, timeoutMs, pollMs,
          kind === "encode-jobs" ? encodeMediaLibraryPath(io) : undefined);
        if (result.outcome === "not_found") {
          throw new CommandFailure("NOT_FOUND", "Operational record was not found.", 2);
        }
        emit(io.stdout, result);
        return result.outcome === "timeout" ? 3 : 0;
      } catch (error) {
        if (error instanceof CommandFailure) throw error;
        throw new CommandFailure("WAIT_UNAVAILABLE", "Operational wait is unavailable.", 1);
      } finally {
        access?.close();
      }
    }
    if (name === "disc-selection") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, runDiscSelection(rest, io));
      return 0;
    }
    if (name === "media-item") {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      try {
        emit(io.stdout, await runMediaItem(rest, io));
      } catch (error) {
        if (error instanceof CommandFailure) throw error;
        if (error instanceof MutationKeyConflictError) {
          throw new CommandFailure("MUTATION_KEY_CONFLICT", error.message, 2);
        }
        if (error instanceof RecordNotFoundError) {
          throw new CommandFailure("MEDIA_ITEM_NOT_FOUND", "Media Item not found.", 2);
        }
        if (error instanceof DiscCatalogError) {
          throw new CommandFailure(error.code, error.message, 2, undefined, error.details);
        }
        if (error instanceof DomainInvariantError) {
          throw new CommandFailure(
            error.message.includes("changed; preview") ? "STALE_MEDIA_ITEM_REVISION" : "MEDIA_ITEM_ACTION_REJECTED",
            error.message,
            2,
          );
        }
        throw new CommandFailure("MEDIA_ITEM_UNAVAILABLE", "Media Item operation is unavailable.", 1);
      }
      return 0;
    }
    if (profileCommands.some((command) => command.name === name)) {
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        emit(io.stdout, help(name));
        return 0;
      }
      emit(io.stdout, runProfileCommand(name, rest, io.openAccess));
      return 0;
    }
    if (name !== "health" && name !== "readiness") {
      throw new CommandFailure("UNKNOWN_COMMAND", "Unknown command.", 2);
    }
    if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
      emit(io.stdout, help(name));
      return 0;
    }
    if (rest.length > 0) {
      throw new CommandFailure("INVALID_ARGUMENTS", `${name} takes no arguments.`, 2);
    }
    emit(io.stdout, runOperation(name, io.openAccess));
    return 0;
  } catch (error) {
    if (error instanceof StaleArchivingReviewError || error instanceof InvalidArchivingReviewError) {
      emit(io.stdout, { error: { code: error.code, message: error.message,
        ...(error instanceof StaleArchivingReviewError ? { current: error.current } : {}),
      } });
      io.stderr(`${error.message}\n`);
      return 2;
    }
    if (error instanceof CommandFailure) {
      emit(io.stdout, { error: { code: error.code, message: error.message,
        ...(error.details ?? {}),
        ...(error.blockingReasons ? { blockingReasons: error.blockingReasons } : {}) } });
      io.stderr(`${error.message}\n`);
      return error.exitCode;
    }
    emit(io.stdout, {
      error: { code: "INTERNAL_ERROR", message: "The command could not complete." },
    });
    io.stderr("The command could not complete.\n");
    return 1;
  }
}
