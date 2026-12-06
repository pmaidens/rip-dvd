import type { DvdRecoveryStorageReasonCode } from "./dvd-recovery-storage-preflight.js";
import type { EncodeCatalogBinding } from "./archive-playback.js";
import type { ArtworkLanguageSetting, EncodeJobId, EncodeJobStatus, OpticalDriveOrder } from "./types.js";

export class RecordNotFoundError extends Error {
  constructor(recordType: string, id: string) {
    super(`${recordType} not found: ${id}`);
    this.name = "RecordNotFoundError";
  }
}

export class InvalidStatusTransitionError extends Error {
  constructor(recordType: string, from: string, to: string) {
    super(`Invalid ${recordType} status transition: ${from} -> ${to}`);
    this.name = "InvalidStatusTransitionError";
  }
}

export class DomainInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainInvariantError";
  }
}

export class StaleArchivingReviewError extends DomainInvariantError {
  readonly code = "STALE_ARCHIVING_REVIEW";

  constructor(message: string, readonly current: Record<string, unknown>) {
    super(message);
  }
}

export class StaleEncodeRequeuePreviewError extends DomainInvariantError {
  readonly code = "STALE_ENCODE_PREVIEW";

  constructor(
    readonly affectedIds: { encodeJobId: EncodeJobId } & Partial<EncodeCatalogBinding>,
    readonly current: { revision: string; status: EncodeJobStatus },
  ) {
    super("Encode Job replacement preview is stale");
  }
}

export class MutationKeyConflictError extends DomainInvariantError {
  constructor() {
    super("Mutation key has already been used for different operation or inputs");
    this.name = "MutationKeyConflictError";
  }
}

export class ArtworkLanguageRevisionChangedError extends DomainInvariantError {
  readonly code = "ARTWORK_LANGUAGE_REVISION_CHANGED";

  constructor(readonly current: ArtworkLanguageSetting) {
    super("The saved Artwork language changed. Review the current language before saving again.");
    this.name = "ArtworkLanguageRevisionChangedError";
  }
}

export class DiscIdentificationRevisionChangedError extends DomainInvariantError {
  constructor() {
    super("A newer identification decision was saved. Close and reopen Disc Identification to review it.");
    this.name = "DiscIdentificationRevisionChangedError";
  }
}

const artworkConflictMessages = {
  ARTWORK_SUBJECT_CHANGED: "Disc Identification changed. Read artwork for the current subject revision.",
  ARTWORK_REVISION_CHANGED: "The artwork choice changed. Reload it before saving.",
  ARTWORK_OPTION_UNAVAILABLE: "The selected poster is unavailable for this Disc Record. Reload the artwork options.",
};

export class DiscArtworkConflictError extends DomainInvariantError {
  constructor(readonly code: keyof typeof artworkConflictMessages) {
    super(artworkConflictMessages[code]);
  }
}

export class InvalidDiscIdentificationCandidateError extends DomainInvariantError {
  constructor() {
    super("The selected candidate is no longer valid for this decision. Search and select it again.");
    this.name = "InvalidDiscIdentificationCandidateError";
  }
}

export class OpticalDriveOrderSaveError extends DomainInvariantError {
  constructor(
    readonly code: "INVALID_ARGUMENTS" | "DRIVE_ORDER_REVISION_CHANGED" | "DRIVE_ORDER_MEMBERSHIP_CHANGED",
    message: string,
    readonly current?: OpticalDriveOrder,
  ) {
    super(message);
    this.name = "OpticalDriveOrderSaveError";
  }
}

export class DvdRecoveryStorageUnavailableError
  extends DomainInvariantError {
  readonly blockingReasons: readonly { code: DvdRecoveryStorageReasonCode; message: string }[];

  constructor(
    readonly code: DvdRecoveryStorageReasonCode,
    message: string,
  ) {
    super(message);
    this.name = "DvdRecoveryStorageUnavailableError";
    this.blockingReasons = [{ code, message }];
  }
}

export class StaleCatalogRevisionError extends DomainInvariantError {
  constructor(message: string) {
    super(message);
    this.name = "StaleCatalogRevisionError";
  }
}

export class StaleDvdTitleDamageDecisionError extends DomainInvariantError {
  readonly code = "STALE_TITLE_DAMAGE_DECISION" as const;

  constructor(readonly currentIdentities: {
    catalogRevision: string | null;
    checkpoint: { revision: number; digest: string } | null;
    recovery: {
      id: import("./types.js").ArchiveRecoveryId;
      attemptId: import("./types.js").ArchiveRecoveryAttemptId;
      state: import("./types.js").ArchiveRecoveryStatus;
    } | null;
    assessmentIdentity: string | null;
    reviewSetIdentity: string | null;
    catalogMappingProjectionId: string | null;
  }) {
    super("Title Damage Acceptance preview is stale.");
    this.name = "StaleDvdTitleDamageDecisionError";
  }
}

export class StaleDvdTitleDamageAcceptanceWithdrawalError
  extends DomainInvariantError {
  readonly code = "STALE_TITLE_DAMAGE_ACCEPTANCE_WITHDRAWAL" as const;

  constructor(readonly current: {
    state: import("./types.js").DvdTitleDamageDecisionInspection["state"];
    decisionId: import("./types.js").DvdTitleDamageDecisionId | null;
  }) {
    super("Title Damage Acceptance withdrawal preview is stale.");
    this.name = "StaleDvdTitleDamageAcceptanceWithdrawalError";
  }
}

export class CatalogMappingEvidenceUnavailableError
  extends DomainInvariantError {
  constructor() {
    super(
      "Catalog mapping requires current Title Identity evidence and a consistent workflow",
    );
    this.name = "CatalogMappingEvidenceUnavailableError";
  }
}

export class UnsupportedCatalogMappingSourceError
  extends DomainInvariantError {
  readonly code = "CATALOG_MAPPING_SOURCE_UNSUPPORTED" as const;

  constructor() {
    super(
      "Current-evidence mapping requires an exact DVD title or chapter range",
    );
    this.name = "UnsupportedCatalogMappingSourceError";
  }
}

export class CurrentCatalogMappingSourceError extends DomainInvariantError {
  readonly code = "CATALOG_MAPPING_SOURCE_NOT_CURRENT" as const;

  constructor() {
    super(
      "Catalog mapping source is not present in current Title Identity evidence",
    );
    this.name = "CurrentCatalogMappingSourceError";
  }
}

export class CatalogMappingRevisionRequiredError
  extends DomainInvariantError {
  readonly code = "CATALOG_MAPPING_REVISION_REQUIRED" as const;

  constructor() {
    super("Catalog mapping requires the reviewed Catalog Review revision");
    this.name = "CatalogMappingRevisionRequiredError";
  }
}

export class CatalogMappingCapacityExceededError
  extends DomainInvariantError {
  readonly code = "CATALOG_MAPPING_CAPACITY_EXCEEDED" as const;

  constructor(readonly maximumActiveSelections: number) {
    super(
      `New-format DVD archives are limited to ${maximumActiveSelections} active Disc Selections`,
    );
    this.name = "CatalogMappingCapacityExceededError";
  }
}

export class StaleJobAttemptError extends Error {
  constructor(recordType: string, id: string) {
    super(`Stale ${recordType} attempt: ${id}`);
    this.name = "StaleJobAttemptError";
  }
}

export class StaleArchiveRecoveryAttemptError extends DomainInvariantError {
  readonly code = "STALE_RECOVERY_ATTEMPT" as const;

  constructor(
    readonly currentIdentities: {
      archiveRecoveryId: string;
      attemptId: string;
    },
  ) {
    super("Archive Recovery attempt is stale.");
    this.name = "StaleArchiveRecoveryAttemptError";
  }
}

export class StaleArchiveRecoveryCheckpointError
  extends DomainInvariantError {
  readonly code = "STALE_RECOVERY_CHECKPOINT" as const;

  constructor(
    readonly currentIdentities: {
      archiveRecoveryId: string;
      checkpoint: { revision: number; digest: string } | null;
    },
  ) {
    super("Archive Recovery checkpoint is stale.");
    this.name = "StaleArchiveRecoveryCheckpointError";
  }
}

export class StaleDvdStructuralCheckpointError extends DomainInvariantError {
  constructor() {
    super("DVD structural check checkpoint is no longer current");
    this.name = "StaleDvdStructuralCheckpointError";
  }
}

export class StaleDvdDiscVerificationError extends DomainInvariantError {
  constructor(
    readonly code:
      | "DISC_INSERTION_CHANGED"
      | "DISC_CHECKPOINT_CHANGED",
    readonly currentIdentities: {
      checkpoint: { revision: number; digest: string } | null;
      insertion: {
        discInspectionId: string;
        detectedDiscId: string;
        mediaGeneration: string;
      } | null;
      insertionCandidates: readonly {
        discInspectionId: string;
        detectedDiscId: string;
        mediaGeneration: string;
      }[];
    } | null = null,
  ) {
    super(code);
    this.name = "StaleDvdDiscVerificationError";
  }

  get reasons(): readonly {
    code: "DISC_INSERTION_CHANGED" | "DISC_CHECKPOINT_CHANGED";
    message: string;
  }[] {
    return [{ code: this.code, message: this.message }];
  }
}

export class StaleDvdDiscConfirmationError extends DomainInvariantError {
  readonly code = "DISC_CONFIRMATION_EXPIRED" as const;

  constructor(
    readonly reasons: readonly {
      code:
        | "RECOVERY_ATTEMPT_CHANGED"
        | "DISC_INSERTION_CHANGED"
        | "WORKER_EXECUTION_CHANGED"
        | "DISC_CHECKPOINT_CHANGED"
        | "DISC_VERIFICATION_CHANGED"
        | "DISC_VERIFICATION_RESULT_CHANGED"
        | "DISC_SOURCE_CHANGED";
      message: string;
    }[],
    readonly currentIdentities: {
      archiveRecoveryId: string;
      originalDiscArchiveId: string;
      archiveRecoveryAttemptId: string;
      checkpoint: { revision: number; digest: string } | null;
      insertion: {
        discInspectionId: string;
        detectedDiscId: string;
        mediaGeneration: string;
      } | null;
      verificationId: string | null;
      verificationWorkerExecutionId: string | null;
      verificationResultDigest: string | null;
    } | null = null,
  ) {
    super("DVD Disc Confirmation preview is no longer current.");
    this.name = "StaleDvdDiscConfirmationError";
  }
}

/** A marked initial save cannot be reconciled with its durable lifecycle. */
export class DvdInitialSaveFault extends DomainInvariantError {
  constructor(
    readonly code: "DVD_INITIAL_SAVE_CONSISTENCY_FAULT" | "DVD_INITIAL_SAVE_OWNERSHIP_LOST",
    options?: ErrorOptions,
  ) {
    super(code);
    this.name = "DvdInitialSaveFault";
    this.cause = options?.cause;
  }
}


export class DiscCatalogError extends DomainInvariantError {
  constructor(
    readonly code:
      | "STALE_CATALOG_REVISION" | "CATALOGING_INCOMPLETE"
      | "CATALOG_SOURCE_INVALID" | "CATALOG_SOURCE_OVERLAP"
      | "CATALOG_IDENTITY_CONFLICT" | "TV_HIERARCHY_INVALID" | "TV_NUMBER_CONFLICT",
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "DiscCatalogError";
  }
}
