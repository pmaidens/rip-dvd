import { archiveRequestIntakeActions, archiveSourceAction, inspectionIntakeActions } from "./disc-intake-actions.js";
import { identificationLookupPresentation, readDiscRecordWorkflows } from "./disc-identification.js";
import {
  DomainInvariantError,
  DVD_RECOVERY_EVIDENCE_ENCODING,
  dvdDiscVerificationCheckpointIsCurrent,
  dvdDiscVerificationInsertionIsCurrent,
  type ArchiveJob,
  type ArchiveRequest,
  type ArchiveRequestWaitingStatus,
  type CatalogReviewOutcome,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscInspection,
  type DvdArchiveEvidenceHeader,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import {
  defaultArchiveImageOwnership, type ArchiveImageOwnership,
} from "@rip-dvd/worker-runtime";

import { describeArchiveRequestWaitingStatus } from "./archive-request-waiting-status.js";
import { archiveJobProgressPhase, describeArchiveJobTiming } from "./archive-job-timing.js";
import {
  observeRecoveryCheckpoint, readArchiveRecoveryControls, verifyRecoveryControlCheckpoint, type RecoveryCheckpointObservation,
} from "./archive-recovery-controls.js";
import { describeCurrentDiscInspectionAttempt } from "./disc-inspection-evidence.js";
import { readCachedDiscOutcomeArtwork } from "./disc-artwork.js";
import { describeInspectionDiscRecord } from "./disc-record.js";
import { describeDvdRecoveryHandoff, dvdRecoveryFinished, DVD_RECOVERY_FINISHED_REASON } from "./dvd-recovery-handoff.js";
import { readOpticalDriveOrder, type OpticalDriveOrderReview } from "./optical-drive-order.js";
import {
  archivingMetric, inspectionCondition, intakeConditions, intakePresentation,
  passAttempted, publicationCondition, recoveredMetric, recoveryConditions, requestConditions, verificationCondition,
} from "./disc-intake-presentation.js";
import {
  orderPreviousDiscs, pagePreviousDiscs, readLastDiscOutcome, retainedWorkIdentity,
  type DiscIntakeDetailTarget, type RetainedWork,
} from "./disc-intake-retained.js";

type Unavailable = "archive_request" | "original_disc_archive" | "archive_recovery" | "checkpoint";
type Condition = ReturnType<typeof intakePresentation>["status"];
type CheckedCheckpoints = ReadonlyMap<OriginalDiscArchiveId, RecoveryCheckpointObservation>;

function readRelated<T>(unavailable: Unavailable[], kind: Unavailable, read: () => T) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof DomainInvariantError)) throw error;
    unavailable.push(kind);
    return null;
  }
}

function describeJob(job: ArchiveJob, observedAt: Date) {
  const metric = job.status === "running" ? archivingMetric(job) : null;
  return {
    id: job.id,
    archiveRequestId: job.archiveRequestId,
    discInspectionId: job.discInspectionId,
    status: job.status,
    phase: archiveJobProgressPhase(job),
    progress: metric?.percent != null ? { percent: metric.percent, etaSeconds: job.progressEtaSeconds } : null,
    timing: describeArchiveJobTiming(job, observedAt),
  };
}

function describeInspection(access: ConsistentReadAccess, inspection: DiscInspection) {
  const hashing = inspection.status === "running" && inspection.phase === "hashing_content";
  return {
    id: inspection.id,
    status: inspection.status,
    phase: inspection.phase,
    retryRequested: inspection.manualRetryRequestedAt !== null,
    reportAttemptId: inspection.status === "failed" ? currentReportId(access, inspection) : null,
    rateBytesPerSecond: hashing ? inspection.bytesPerSecond : null,
    etaSeconds: hashing ? inspection.etaSeconds : null,
  };
}

function currentReportId(access: ConsistentReadAccess, inspection: DiscInspection) {
  const { currentAttemptId, hasCurrentReport } = describeCurrentDiscInspectionAttempt(access, inspection);
  return hasCurrentReport ? currentAttemptId : null;
}

function usableObservedLabel(value: string | null | undefined): string | null {
  const label = value?.trim() ?? "";
  // lsdvd can report "unknown" or leave the title line blank before its title list.
  if (label === "unknown" || /^Title:\s*\d+,\s*Length:/.test(label)) return null;
  const normalized = label.toLowerCase().replace(/[\s_-]+/g, "");
  return /[\p{L}\p{N}]/u.test(label) && !/^(dvd|dvdvideo|videots)$/.test(normalized) ? label : null;
}

function readArchive(
  access: ConsistentReadAccess,
  id: OriginalDiscArchiveId,
  observedAt: Date,
  currentInspections: ReadonlyMap<string, DiscInspection>,
) {
  const unavailable: Unavailable[] = [];
  const archive = access.catalog.listOriginalDiscArchives({ ids: [id] })[0];
  if (!archive) return null;
  const header = readRelated(unavailable, "checkpoint", () => access.catalog.findDvdArchiveEvidenceHeader(id));
  const recovery = readRelated(unavailable, "archive_recovery", () => access.catalog.findArchiveRecovery(id));
  const handoff = access.dvdRecoveryHandoffs?.find(id) ?? null;
  const publication = handoff ? describeDvdRecoveryHandoff(handoff, recovery) : null;
  const publicationStatus = publication && publicationCondition(publication);
  const historicalJobs = !header && !unavailable.includes("checkpoint") ? access.archiveJobs.listForArchive(id) : [];
  const hasRecoveryEvidence = header !== null || recovery !== null || historicalJobs.some(({ evidenceFormat }) => evidenceFormat !== null) ||
    unavailable.includes("checkpoint") || unavailable.includes("archive_recovery");
  const initialJob = header ? access.archiveJobs.find(header.sourceArchiveJobId) :
    hasRecoveryEvidence ? null : historicalJobs.reverse().find(({ status }) => status === "completed") ?? null;
  if (!header && hasRecoveryEvidence && !unavailable.includes("checkpoint")) unavailable.push("checkpoint");
  if (!recovery && hasRecoveryEvidence && !unavailable.includes("archive_recovery")) unavailable.push("archive_recovery");

  const latestVerification = recovery ? access.dvdDiscVerifications.findLatestForRecovery(recovery.id) : null;
  const boundVerification = header && latestVerification &&
      latestVerification.archiveRecoveryAttemptId === recovery?.attemptId &&
      dvdDiscVerificationCheckpointIsCurrent(latestVerification, {
        revision: header.currentManifestRevision, digest: header.currentManifestDigest,
      })
    ? latestVerification : null;
  const verification = boundVerification && dvdDiscVerificationInsertionIsCurrent(
    boundVerification, currentInspections.get(boundVerification.discInspectionId),
  )
    ? boundVerification : null;
  const reconciliation = recovery ? access.dvdRecoveryReconciliations.findLatestForRecovery(recovery.id) : null;
  const sourceContinuityRisk = header && recovery
    ? access.catalog.hasDvdSourceContinuityRisk(recovery, header.currentManifestRevision) : hasRecoveryEvidence ? null : false;
  const checkpointBlocked = reconciliation !== null && reconciliation.status !== "completed";
  const headerToVerify = checkpointBlocked ? null : header;
  const faults: Condition[] = [];
  if (unavailable.includes("checkpoint")) faults.push(intakeConditions.checkpointFault);
  if (unavailable.includes("archive_recovery")) faults.push(intakeConditions.recoveryStateFault);
  if (reconciliation?.status === "failed") faults.push(intakeConditions.reconciliationFault);
  if (recovery?.status === "completed" && header && header.unrecoveredSourceRanges.length > 0) {
    faults.push(intakeConditions.recoveryCheckpointConflict);
  }
  const continuity = sourceContinuityRisk ? [recovery?.status === "completed"
    ? intakeConditions.completedSourceWarning : intakeConditions.sourceWarning] : [];

  const currentWork = recovery && recovery.work?.attemptId === recovery.attemptId ? recovery.work : null;
  const confirmationAccepted = currentWork?.discConfirmationId != null && currentWork.verificationId === verification?.id;
  const verificationExecuting = latestVerification?.status === "running" &&
    latestVerification.archiveRecoveryAttemptId === recovery?.attemptId;
  const verificationTerminal = verification?.status === "completed" || verification?.status === "failed";
  const fencedByStop = recovery?.status === "stopped" && recovery.stopRequestedAt !== null &&
    verificationTerminal && verification.createdAt <= recovery.stopRequestedAt;
  const pendingVerificationStatus = confirmationAccepted || fencedByStop ? null : verificationCondition(verification);
  const originalDiscArchive = {
    id,
    initialJob: initialJob ? describeJob(initialJob, observedAt) : null,
    integrity: archive.integrity,
    ...(publication === null ? {} : { publication }),
    encodingEligibility: encodingEligibility(hasRecoveryEvidence, unavailable, archive.catalogReviewOutcome),
  };
  const archiveRecovery = recovery ? {
    id: recovery.id, attemptId: recovery.attemptId, status: recovery.status,
    pauseReason: recovery.pauseReason, faultCode: recovery.faultCode,
    workStatus: currentWork?.status ?? null,
    passAttempted: passAttempted(recovery),
  } : null;
  function readControls() {
    if (!recovery) return null;
    return readArchiveRecoveryControls(access, recovery, header, reconciliation,
      dvdRecoveryFinished(handoff) ? [DVD_RECOVERY_FINISHED_REASON] : []);
  }

  // A running pass can advance the durable checkpoint without changing lifecycle state.
  const recoveryChangedAt = recovery?.status === "running" && currentWork
    ? currentWork.passStartedAt ?? currentWork.requestedAt ?? currentWork.createdAt
    : recovery?.status === "stopping" ? recovery.stopRequestedAt ?? recovery.updatedAt : recovery?.updatedAt;

  // These observations all use the captured database facts. Filesystem checks
  // happen outside the transaction and can only corroborate that exact header.
  function present(authority: RecoveryCheckpointObservation | undefined) {
    const authoritative = authority === "verified" ? header : null;
    const checkpointFault = authority === "fault";
    const visibleVerification = verificationTerminal && !authoritative ? null : verification;
    const currentVerification = confirmationAccepted || fencedByStop ? null : visibleVerification;
    const recoveryStatus = recovery && (publicationStatus === null || recovery.status === "faulted")
      ? recoveryConditions(recovery, currentVerification, header).map(status => {
        if (publication === null) return status;
        if (status.code === "recovery_stopped") return intakeConditions.recoveryStoppedForFinish;
        return status.code === "recovery_queued" ? { ...status, label: "Archive staged. Recovery queued." } : status;
      })
      : [];
    const conditions = [
      ...checkpointFault ? [intakeConditions.checkpointFault] : [],
      ...faults,
      ...publicationStatus ? [publicationStatus] : [],
      ...recoveryStatus,
      ...continuity,
      publication === null ? intakeConditions.saved : intakeConditions.staged,
    ];
    const verificationStatus = recovery?.status === "stopping"
      ? visibleVerification?.status === "running" ? intakeConditions.recoveryStopping : null
      : verificationCondition(currentVerification);
    const observedVerification = visibleVerification && recovery ? {
      id: visibleVerification.id, status: visibleVerification.status, outcome: visibleVerification.outcome,
      discInspectionId: visibleVerification.discInspectionId, originalDiscArchiveId: id,
      recoveryId: recovery.id, recoveryAttemptId: recovery.attemptId,
    } : null;
    return {
      conditions, observedVerification,
      sourceContinuityRisk: !hasRecoveryEvidence || authoritative || sourceContinuityRisk ? sourceContinuityRisk : null,
      verificationStatus: checkpointFault && pendingVerificationStatus ? intakeConditions.checkpointFault
        : reconciliation?.status === "failed" && pendingVerificationStatus ? intakeConditions.reconciliationFault
        : verificationStatus,
      metric: recoveredMetric(authoritative, hasRecoveryEvidence),
      checkpoint: authoritative ? { id: authoritative.currentManifestId, revision: authoritative.currentManifestRevision } : null,
      unavailable: checkpointFault ? [...unavailable, "checkpoint" as const] : unavailable,
      outstanding: unavailable.length > 0 || checkpointBlocked || verificationExecuting || conditions.some(({ attention }) => attention) ||
        (publication !== null && publication.status !== "published") ||
        (recovery !== null && recovery.status !== "completed" && recovery.status !== "stopped"),
      forInspection(inspectionId: DiscInspection["id"]) {
        const onThisDrive = visibleVerification?.discInspectionId === inspectionId;
        const elsewhere = verificationStatus && !onThisDrive && verificationStatus !== intakeConditions.recoveryStopping;
        return {
          conditions: elsewhere ? conditions.map((entry) => entry.code === verificationStatus.code
            ? { ...entry, label: entry.label + " on another drive" } : entry) : conditions,
          verification: onThisDrive ? observedVerification : null,
        };
      },
    };
  }
  return {
    headerToVerify, verificationExecuting, originalDiscArchive, archiveRecovery, present, readControls,
    detectedDiscId: archive.detectedDiscId,
    changedAt: Math.max(
      archive.archivedAt.getTime(),
      recoveryChangedAt?.getTime() ?? 0,
      lifecycleTime(boundVerification),
      lifecycleTime(reconciliation),
    ),
    reconciliationPending: reconciliation?.status === "queued" || reconciliation?.status === "running",
    verificationInsertionId: pendingVerificationStatus ? verification?.discInspectionId : undefined,
  };
}

function lifecycleTime(work: { completedAt: Date | null; startedAt: Date | null; createdAt: Date } | null) {
  return (work?.completedAt ?? work?.startedAt ?? work?.createdAt)?.getTime() ?? 0;
}

function encodingEligibility(
  hasRecoveryEvidence: boolean,
  unavailable: Unavailable[],
  catalogReviewOutcome: CatalogReviewOutcome,
) {
  if (hasRecoveryEvidence) {
    return unavailable.length > 0
      ? { state: "unavailable", reasons: ["CONSISTENCY_FAULT"] } as const
      : { state: "blocked", reasons: [DVD_RECOVERY_EVIDENCE_ENCODING.code] } as const;
  }
  // Legacy admission checks an individual Disc Selection, including its source and Catalog Review.
  return catalogReviewOutcome === "reviewed_with_selections"
    ? { state: "selection_specific", reasons: [] } as const
    : { state: "blocked", reasons: [catalogReviewOutcome === "archive_only" ? "CATALOG_REVIEW_ARCHIVE_ONLY" : "CATALOG_REVIEW_OPEN"] } as const;
}

function awaitingInsertion(inspection: DiscInspection) {
  return (inspection.phase === "settling" || inspection.phase === "retry_wait") &&
    inspection.mediaCapacityBytes === null && inspection.settlingBaselineCapacityBytes === null;
}

function readDiscIntakeSnapshot(access: ConsistentReadAccess, includeLastOutcomes: boolean) {
  const observedAt = new Date();
  const { drives, revision } = readOpticalDriveOrder(access);
  const inspections = access.discInspections.list({ currentOnly: true });
  const byDrive = new Map(inspections.map((inspection) => [inspection.opticalDriveId, inspection]));
  const availableDrives = new Set(drives.filter((drive) => drive.connection.state === "connected" && drive.configuration.enabled).map(({ id }) => id));
  const byInsertion = new Map(inspections.filter((inspection) => availableDrives.has(inspection.opticalDriveId))
    .map((inspection) => [inspection.id, inspection]));
  const emptyObservations = access.catalog.listOpticalDriveEmptyObservations();
  const savedArchives = new Map<OriginalDiscArchiveId, ReturnType<typeof readArchive>>();
  type SavedArchive = NonNullable<ReturnType<typeof readArchive>>;
  const verificationsByInsertion = new Map<DiscInspection["id"], SavedArchive[]>();
  const associatedArchives = new Set<OriginalDiscArchiveId>();
  const headersToVerify = new Map<OriginalDiscArchiveId, DvdArchiveEvidenceHeader>();
  const requests = new Map<ArchiveRequest["id"], ReturnType<typeof readRequest>>();
  const active = new Set<string>();
  const saved = new Set<string>();
  const needAttention = new Set<string>();
  const retained: RetainedWork[] = [];
  let countsAvailable = true;

  function retain(target: DiscIntakeDetailTarget, conditions: Condition[], changedAt: number, label: string | null) {
    const { status, attention } = intakePresentation(conditions, null);
    retained.push({
      target, changedAt, label: label ?? "Unidentified disc",
      reason: { code: status.code, label: status.label }, attention: attention.length > 0,
    });
  }

  function addMembership(
    target: DiscIntakeDetailTarget | { kind: "drive"; id: string }, conditions: Condition[], alsoExecuting = false,
  ) {
    const identity = retainedWorkIdentity(target);
    if (target.kind === "original-disc-archives") saved.add(identity);
    if (alsoExecuting || conditions.some((status) => status.active)) active.add(identity);
    if (conditions.some((status) => status.attention)) needAttention.add(identity);
  }

  function savedArchive(id: OriginalDiscArchiveId) {
    if (!savedArchives.has(id)) savedArchives.set(id, readArchive(access, id, observedAt, byInsertion));
    return savedArchives.get(id) ?? null;
  }

  function recordCheckpoint(archive: SavedArchive) {
    if (archive.headerToVerify) headersToVerify.set(archive.originalDiscArchive.id, archive.headerToVerify);
  }

  // Resolve verification targets before assigning presentations to drives.
  for (const id of access.catalog.listDiscIntakeRecoveryCandidates()) {
    const archive = savedArchive(id);
    if (archive?.verificationInsertionId) {
      const list = verificationsByInsertion.get(archive.verificationInsertionId) ?? [];
      list.push(archive);
      verificationsByInsertion.set(archive.verificationInsertionId, list);
      recordCheckpoint(archive);
    }
  }

  function requestWaitingStatus(request: ArchiveRequest, represented: boolean): ArchiveRequestWaitingStatus | null {
    if (request.status !== "pending") return null;
    if (represented) return access.archiveRequests.waitingStatus(request.id);
    // A retained request has no drive binding. Check independent blockers against
    // available drives without treating an unaffiliated drive as ready for this work.
    if (request.evidenceFormat !== null || (request.rearchiveSourceArchiveId !== null && availableDrives.size > 0)) {
      const status = access.archiveRequests.waitingStatus(request.id, availableDrives);
      if (status?.code === "dvd_recovery_evidence_admission_closed" || status?.code === "source_continuity_unavailable") {
        return status;
      }
    }
    return { code: "matching_disc_required" };
  }

  function readRequest(request: ArchiveRequest, represented: boolean) {
    const latestJob = represented || request.status === "running"
      ? access.archiveJobs.listLatestForRequests([request.id])[0] ?? null : null;
    const waiting = requestWaitingStatus(request, represented);
    return { latestJob, waiting, conditions: requestConditions(request, latestJob, waiting, observedAt) };
  }

  function readInsertedDisc(inspection: DiscInspection) {
    const disc = inspection.detectedDiscId === null ? undefined :
      access.catalog.listDetectedDiscs(undefined, { ids: [inspection.detectedDiscId] })[0];
    const unavailable: Unavailable[] = [];
    const request = disc === undefined ? null : readRelated(unavailable, "archive_request", () =>
      access.archiveRequests.findRelevantForDetectedDisc(disc.id, { includeArchivedDiscContinuation: true }));
    const observation = request ? requests.get(request.id) ?? readRequest(request, true) : null;
    if (request && observation) {
      requests.set(request.id, observation);
      addMembership({ kind: "archive-requests", id: request.id }, observation.conditions);
    }
    const latestJob = observation?.latestJob;
    const fulfilledArchiveId = request ? readRelated(unavailable, "original_disc_archive", () =>
      access.archiveRequests.findSavedArchiveId(request, latestJob ?? null)) : null;
    const archiveId = fulfilledArchiveId ?? request?.rearchiveSourceArchiveId ?? (disc?.status === "archived"
      ? readRelated(unavailable, "original_disc_archive", () => access.catalog.findOriginalDiscArchiveIdForDetectedDisc(disc.id)) : null);
    const archive = archiveId ? savedArchive(archiveId) : null;
    const otherVerifications = (verificationsByInsertion.get(inspection.id) ?? [])
      .filter((entry) => entry.originalDiscArchive.id !== archiveId);
    if (!archive && (archiveId || disc?.status === "archived") && !unavailable.includes("original_disc_archive")) {
      unavailable.push("original_disc_archive");
    }

    // A request can follow the matching source across drives. A copy measurement belongs to its exact attempt and insertion.
    const currentJob = latestJob?.discInspectionId === inspection.id && request?.status !== "pending" ? latestJob : null;
    const inspectionStatus = inspectionCondition(inspection, true);
    const localRequestConditions = request?.status === "running" && currentJob === null && observation
      ? requestConditions(request, null, observation.waiting, observedAt)
      : observation?.conditions ?? [];
    if (inspectionStatus) addMembership({ kind: "disc-inspections", id: inspection.id }, [inspectionStatus]);
    if (unavailable.length > 0) countsAvailable = false;
    if (archive) {
      associatedArchives.add(archive.originalDiscArchive.id);
      recordCheckpoint(archive);
    }

    const inspectionSummary = describeInspection(access, inspection);
    const actions = inspectionIntakeActions(inspection, inspectionSummary.reportAttemptId);
    if (request) actions.push(...archiveRequestIntakeActions(request, latestJob ?? null));
    if (disc && !request && disc.status !== "archived") {
      actions.push(archiveSourceAction(access, disc.id));
    }

    const { decision: identification, workflows } = readDiscRecordWorkflows(access, inspection.discRecordId);
    const insertion = {
      actions,
      state: "inserted" as const,
      observedAt: inspection.updatedAt.toISOString(),
      label: usableObservedLabel(disc?.volumeLabel) ?? usableObservedLabel(inspection.volumeLabel),
      discRecord: describeInspectionDiscRecord(inspection),
      identification: identification?.identity ?? null,
      ...workflows,
      identificationLookup: identification
        ? identificationLookupPresentation(identification, access.discIdentification.findLookup(identification.discRecordId)) : null,
      subjectRevision: identification?.subjectRevision ?? null,
      inspection: inspectionSummary,
      detectedDisc: disc ? { id: disc.id } : null,
      archiveRequest: request ? {
        id: request.id, status: request.status, rearchiveSourceArchiveId: request.rearchiveSourceArchiveId,
        waiting: describeArchiveRequestWaitingStatus(observation?.waiting ?? null),
      } : null,
      archiveJob: currentJob ? describeJob(currentJob, observedAt) : null,
    };
    const copyMetric = currentJob?.status === "running" ? archivingMetric(currentJob) : null;
    const controls = archive?.readControls();

    return (checked: CheckedCheckpoints) => {
      const authority = archive ? checked.get(archive.originalDiscArchive.id) : undefined;
      const archiveView = archive?.present(authority);
      const archiveOnDrive = archiveView?.forInspection(inspection.id);
      const elsewhere = otherVerifications.map((entry) => entry.present(checked.get(entry.originalDiscArchive.id)));
      const conditions = [
        ...unavailable.length > 0 ? [intakeConditions.associationFault] : [],
        ...inspectionStatus ? [inspectionStatus] : [],
        ...localRequestConditions,
        ...elsewhere.flatMap(({ verificationStatus }) => verificationStatus ? [verificationStatus] : []),
        ...archiveOnDrive?.conditions ?? [],
      ];
      if (conditions.length === 0) conditions.push(intakeConditions.ready);
      return {
        insertion: {
          ...insertion,
          originalDiscArchive: archive && archiveView ? {
            ...archive.originalDiscArchive, sourceContinuityRisk: archiveView.sourceContinuityRisk,
          } : null,
          archiveRecovery: archive?.archiveRecovery ? {
            ...archive.archiveRecovery, verification: archiveOnDrive?.verification ?? null,
            controls: controls ? verifyRecoveryControlCheckpoint(controls, authority) : null,
          } : null,
          recoveryVerifications: elsewhere.flatMap(({ observedVerification }) => observedVerification ? [observedVerification] : []),
          checkpoint: archiveView?.checkpoint ?? null,
          unavailable: [...unavailable, ...archiveView?.unavailable ?? []],
        },
        presentation: intakePresentation(conditions, copyMetric ?? archiveView?.metric ?? null),
      };
    };
  }

  function readDrive(drive: OpticalDriveOrderReview["drives"][number]) {
    const inspection = byDrive.get(drive.id);
    const emptyObservedAt = emptyObservations.get(drive.id);
    if (availableDrives.has(drive.id)) {
      if (inspection && !awaitingInsertion(inspection)) return readInsertedDisc(inspection);
      // A settling capacity probe can coexist with the last confirmed empty observation.
      if (emptyObservedAt && (!inspection || (inspection.phase === "settling" && inspection.status === "running"))) {
        const outcome = includeLastOutcomes ? readLastDiscOutcome(access, drive.id) : null;
        return () => ({
          insertion: { state: "empty" as const, observedAt: emptyObservedAt.toISOString() },
          lastOutcome: outcome ? {
            completedAt: outcome.completedAt, status: outcome.status, target: outcome.target, attemptId: outcome.attemptId,
            discRecordId: outcome.discRecordId,
            label: usableObservedLabel(outcome.volumeLabel) ?? "Unidentified disc",
          } : null,
          presentation: intakePresentation([intakeConditions.empty], null),
        });
      }
    }

    const enabled = drive.configuration.enabled;
    const disconnected = enabled && drive.connection.state === "disconnected";
    const current = inspection ? inspectionCondition(inspection, !awaitingInsertion(inspection)) : null;
    if (current && inspection) {
      const target = { kind: "disc-inspections", id: inspection.id } as const;
      addMembership(target, [current]);
      if ((!enabled || disconnected) && (current.attention || !awaitingInsertion(inspection))) {
        retain(target, [current], (inspection.manualRetryRequestedAt ?? inspection.completedAt ?? inspection.phaseStartedAt).getTime(),
          usableObservedLabel(inspection.volumeLabel));
      }
    }
    if (disconnected) addMembership({ kind: "drive", id: drive.id }, [intakeConditions.disconnected]);
    const override = !enabled ? intakeConditions.disabled : disconnected ? intakeConditions.disconnected : null;
    const observation = !override && inspection ? describeInspection(access, inspection) : null;
    return () => ({
      insertion: {
        state: "unknown" as const, inspection: observation,
        actions: observation && inspection ? inspectionIntakeActions(inspection, observation.reportAttemptId) : [],
      },
      presentation: intakePresentation([current ?? intakeConditions.unknown], null, override),
    });
  }

  const observations = drives.map((drive) => ({ ...drive, present: readDrive(drive) }));

  // Outstanding absent work comes from the same transaction as the drive
  // associations, with no recency window or dependence on a displayed page.
  const absentRequests = access.archiveRequests.list(["pending", "running", "needs_attention", "cancellation_requested"])
    .filter(({ id }) => !requests.has(id));
  const volumeLabels = access.catalog.listDetectedDiscVolumeLabels([
    ...absentRequests.map(({ detectedDiscId }) => detectedDiscId),
    ...[...savedArchives].flatMap(([id, archive]) =>
      archive && !associatedArchives.has(id) ? [archive.detectedDiscId] : []),
  ]);
  for (const request of absentRequests) {
    const target = { kind: "archive-requests", id: request.id } as const;
    const { conditions } = readRequest(request, false);
    addMembership(target, conditions);
    retain(target, conditions, request.updatedAt.getTime(), usableObservedLabel(volumeLabels.get(request.detectedDiscId)));
  }

  return {
    headersToVerify,
    present(checked: CheckedCheckpoints) {
      const drives = observations.map(({ present, ...drive }) => ({ ...drive, ...present(checked) }));
      for (const [id, archive] of savedArchives) {
        if (!archive) continue;
        const observation = archive.present(checked.get(id));
        const represented = associatedArchives.has(id);
        const target = { kind: "original-disc-archives", id } as const;
        if (represented || observation.outstanding) {
          addMembership(target, observation.conditions, archive.verificationExecuting);
        }
        if (!represented && observation.outstanding) {
          const conditions = observation.conditions.filter((condition) => condition !== intakeConditions.saved);
          if (archive.reconciliationPending) conditions.push(intakeConditions.reconciling);
          retain(target, conditions.length ? conditions : [intakeConditions.recoveryUnfinished],
            archive.changedAt, usableObservedLabel(volumeLabels.get(archive.detectedDiscId)));
        }
      }
      const previous = orderPreviousDiscs(retained);
      return {
        overview: {
          schemaVersion: 1 as const,
          observedAt: observedAt.toISOString(),
          driveOrderRevision: revision,
          counts: countsAvailable ? { active: active.size, saved: saved.size, needAttention: needAttention.size } : null,
          drives,
          previousDiscs: { totalCount: previous.totalCount, listRevision: previous.listRevision },
        },
        previous,
      };
    },
  };
}

async function observeDiscIntake(
  access: DataAccess,
  includeLastOutcomes: boolean,
  ownership = defaultArchiveImageOwnership,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const snapshot = access.readConsistentSnapshot((reader) => readDiscIntakeSnapshot(reader, includeLastOutcomes));
  const checked = await Promise.all([...snapshot.headersToVerify].map(async ([id, header]) =>
    [id, await observeRecoveryCheckpoint(access, header, ownership, signal)] as const));
  signal?.throwIfAborted();
  return snapshot.present(new Map(checked));
}

export async function readDiscIntakeOverview(access: DataAccess, ownership?: ArchiveImageOwnership, signal?: AbortSignal) {
  const { overview } = await observeDiscIntake(access, true, ownership, signal);
  const { language, revision: artworkLanguageRevision } = access.artworkLanguage.read();
  const drives = await Promise.all(overview.drives.map(async (drive) => {
    if (!("lastOutcome" in drive)) return drive;
    const { lastOutcome, ...observation } = drive;
    if (!lastOutcome) return { ...observation, lastOutcome: null };
    const { discRecordId, ...outcome } = lastOutcome;
    const artwork = discRecordId ? await readCachedDiscOutcomeArtwork(access, discRecordId, language) : null;
    return { ...observation, lastOutcome: { ...outcome, artwork } };
  }));
  signal?.throwIfAborted();
  return { ...overview, artworkLanguageRevision, drives };
}

export async function readPreviousDiscs(access: DataAccess, cursor?: string, ownership?: ArchiveImageOwnership, signal?: AbortSignal) {
  return pagePreviousDiscs((await observeDiscIntake(access, false, ownership, signal)).previous, cursor);
}

export type PreviousDiscsPage = Awaited<ReturnType<typeof readPreviousDiscs>>;
export type DiscIntakeOverview = Awaited<ReturnType<typeof readDiscIntakeOverview>>;
export type DiscIntakeDrive = DiscIntakeOverview["drives"][number];
