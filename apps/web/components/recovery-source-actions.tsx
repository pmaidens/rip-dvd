"use client";

import type { createApplicationOperations, OriginalArchiveSummary } from "@rip-dvd/application";
import Link from "next/link";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { FINISH_RECOVERY_PROMPT } from "../lib/archive-artifact-client";
import { useDiscIntakeRead, type IntakeRead } from "../lib/use-disc-intake-read";
import { useRecoverySourceSubmission, type Reconciliation, type Verification } from "../lib/use-recovery-source-submission";
import { ReadStatus, words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

type Operations = ReturnType<typeof createApplicationOperations>;
type VerificationRead = Awaited<ReturnType<Operations["inspectDvdDiscVerification"]>>;
type ConfirmationRead = Awaited<ReturnType<Operations["previewDvdDiscConfirmation"]>>;
type ReconciliationRead = ReturnType<Operations["inspectDvdRecoveryReconciliation"]>;
type ConfirmationInputs = NonNullable<ConfirmationRead["action"]["expectedInputs"]>;
type Mutation = ReturnType<typeof useRecoverySourceSubmission>;
type Operation = Parameters<Mutation["submit"]>[0];
type ArchiveRecoverySummary = NonNullable<OriginalArchiveSummary["recovery"]>;
type FinishAction = Extract<ArchiveRecoverySummary["availableActions"][number], { name: "finish" }>;

function Reasons({ reasons }: { reasons: readonly { code: string; message: string }[] }) {
  if (reasons.length === 0) return null;
  const messages = new Map(reasons.map(({ code, message }) => [code, message]));
  return <ul>{Array.from(messages, ([code, message]) => <li key={code}>{message}</li>)}</ul>;
}

function current<T>(read: IntakeRead<T>) {
  return read.pending || read.error ? undefined : read.value;
}

function SpecialistReadStatus({ read, label, heading }: {
  read: IntakeRead<unknown> & { reload(): void };
  label: string;
  heading: RefObject<HTMLElement | null>;
}) {
  return <ReadStatus read={read} missing={`${label} is unavailable for this archive.`}
    unavailable={`${label} is temporarily unavailable.${read.value ? " Showing the last known state." : ""}`}
    retry={read.reload} focusTarget={heading} />;
}

function VerificationResult({ verification, lastKnown, inspectionDetails }: {
  verification: Verification;
  lastKnown: boolean;
  inspectionDetails(id: string): string;
}) {
  return <>
    <p className={styles.outcome} role="status">
      {lastKnown && "Last known · "}{words(verification.status)}{verification.outcome && ` · ${verification.outcome}`}
      {!lastKnown && ` · ${verificationCurrentness[verification.currentness]}`}
    </p>
    <p>Checkpoint revision {verification.checkpointRevision} · <Link href={inspectionDetails(verification.discInspectionId)}>Verified Disc Inspection</Link></p>
    <details className={styles.disclosure}>
      <summary>Verification evidence</summary>
      <dl className={`${styles.facts} ${styles.sourceFacts}`}>
        <div><dt>Verification ID</dt><dd>{verification.id}</dd></div>
        <div><dt>Recorded checkpoint digest</dt><dd>{verification.checkpointDigest}</dd></div>
      </dl>
      {verification.failureCode && <p>Fault {verification.failureCode}</p>}
      {verification.reasons.length > 0 && <ul>{verification.reasons.map((reason) =>
        <li key={reason}>{words(reason.toLowerCase())}</li>)}</ul>}
      {verification.findings.length > 0 && <ul>{verification.findings.map((finding) =>
        <li key={finding.bandIndex}>LBA {finding.startLba} · {finding.sectorCount} sectors · {finding.outcome}</li>)}</ul>}
    </details>
  </>;
}

const verificationCurrentness = {
  current: "Current insertion and checkpoint",
  stale: "Stale verification",
  unavailable: "Could not validate the current checkpoint",
};

function changedConfirmationEvidence(reviewed: ConfirmationInputs, preview: ConfirmationRead) {
  const { insertionCandidates, checkpoint, verification, action } = preview;
  if (preview.archiveRecovery.attemptId !== reviewed.archiveRecoveryAttemptId) return "The Recovery attempt changed.";
  if (!insertionCandidates.some((insertion) => insertion.discInspectionId === reviewed.discInspectionId &&
      insertion.detectedDiscId === reviewed.detectedDiscId && insertion.mediaGeneration === reviewed.mediaGeneration)) {
    return "The reviewed DVD insertion is no longer current.";
  }
  if (checkpoint && (checkpoint.revision !== reviewed.checkpointRevision || checkpoint.digest !== reviewed.checkpointDigest)) {
    return "The archive checkpoint changed.";
  }
  if (verification?.id !== reviewed.verificationId || verification.workerExecutionId !== reviewed.verificationWorkerExecutionId ||
    verification.outcome !== reviewed.verificationOutcome ||
    (action.expectedInputs && action.expectedInputs.verificationResultDigest !== reviewed.verificationResultDigest)) {
    return "The DVD Disc Verification result changed.";
  }
  return action.available ? null : action.blockingReasons[0]?.message ?? "The reviewed evidence is no longer available.";
}

function ConfirmationDialog({ inputs, attemptOrdinal, label, evidenceChange, checking, onClose, onConfirm }: {
  inputs: ConfirmationInputs;
  attemptOrdinal: number;
  label: string;
  evidenceChange: string | null;
  checking: boolean;
  onClose(): void;
  onConfirm(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const evidenceChanged = evidenceChange !== null;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    cancel.current?.focus();
    return () => element.close();
  }, []);

  return <dialog className={styles.sourceDialog} ref={dialog} aria-labelledby="confirm-source-title"
    aria-describedby="confirm-source-warning" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <h2 id="confirm-source-title">Record Operator Disc Confirmation</h2>
    <p><strong>{label}</strong> · Recovery attempt {attemptOrdinal} · Checkpoint revision {inputs.checkpointRevision}</p>
    <p>{inputs.verificationOutcome === "mismatch" ? "DVD Disc Verification recorded a mismatch." : "DVD Disc Verification was inconclusive."}</p>
    <p id="confirm-source-warning">Continuing Recovery with this insertion could mix bytes from different discs in the saved archive. The automatic verification result will remain in the evidence.</p>
    <details className={styles.disclosure}>
      <summary>Reviewed identities</summary>
      <dl className={`${styles.facts} ${styles.sourceFacts}`}>
        <div><dt>Original Disc Archive</dt><dd>{inputs.originalDiscArchiveId}</dd></div>
        <div><dt>Archive Recovery attempt</dt><dd>{inputs.archiveRecoveryAttemptId}</dd></div>
        <div><dt>Disc Inspection</dt><dd>{inputs.discInspectionId}</dd></div>
        <div><dt>Detected disc</dt><dd>{inputs.detectedDiscId}</dd></div>
        <div><dt>Insertion generation</dt><dd>{inputs.mediaGeneration}</dd></div>
        <div><dt>Verification ID</dt><dd>{inputs.verificationId}</dd></div>
        <div><dt>Verification execution</dt><dd>{inputs.verificationWorkerExecutionId}</dd></div>
        <div><dt>Verification result digest</dt><dd>{inputs.verificationResultDigest}</dd></div>
        <div><dt>Checkpoint digest</dt><dd>{inputs.checkpointDigest}</dd></div>
      </dl>
    </details>
    <label className={styles.acknowledgement}>
      <input type="checkbox" checked={acknowledged && !evidenceChanged} disabled={evidenceChanged}
        onChange={(event) => setAcknowledged(event.target.checked)} />
      I acknowledge the risk of mixing source bytes from different discs.
    </label>
    <p role="status">{evidenceChanged ? `${evidenceChange} Close this dialog and review the current evidence.` :
      checking ? "Checking whether the reviewed evidence is current." : ""}</p>
    <div className={styles.controls}>
      <button ref={cancel} type="button" onClick={onClose}>Cancel</button>
      <button type="button" disabled={!acknowledged || evidenceChanged || checking} onClick={onConfirm}>Record confirmation</button>
    </div>
  </dialog>;
}

const reconciliationPhase = {
  queued: "Queued",
  examining: "Examining checkpoint",
  rolling_back: "Rolling back the interrupted update",
  projecting: "Updating the recorded checkpoint",
  cleaning_up: "Cleaning up checkpoint evidence",
  completed: "Finalizing reconciliation",
};

const reconciliationOutcome = {
  already_consistent: "Checkpoint already consistent",
  rolled_back: "Checkpoint rolled back",
  rolled_forward: "Checkpoint rolled forward",
  cleaned_up: "Checkpoint evidence cleaned up",
};

function ReconciliationResult({ record }: { record: Reconciliation }) {
  const evidence = record.evidence;
  return <>
    <p className={styles.outcome} role="status">
      {record.status === "failed" ? "Checkpoint fault remains" : record.outcome ? reconciliationOutcome[record.outcome] :
        record.status === "running" ? `Running · ${reconciliationPhase[record.phase]}` : reconciliationPhase[record.phase]}
      {record.failureCode && ` · ${record.failureCode}`}
    </p>
    <details className={styles.disclosure}>
      <summary>Reconciliation evidence</summary>
      <dl className={`${styles.facts} ${styles.sourceFacts}`}>
        <div><dt>Reconciliation ID</dt><dd>{record.id}</dd></div>
        {evidence && <>
          <div><dt>Authoritative checkpoint revision</dt><dd>{evidence.authoritativeCheckpoint.revision}</dd></div>
          <div><dt>Authoritative checkpoint digest</dt><dd>{evidence.authoritativeCheckpoint.manifestDigest}</dd></div>
          <div><dt>Recorded revision before reconciliation</dt><dd>{evidence.databaseProjectionBefore.revision}</dd></div>
          <div><dt>Recorded revision after reconciliation</dt><dd>{evidence.databaseProjectionAfter.revision}</dd></div>
          <div><dt>Recovery journal</dt><dd>{evidence.journal}</dd></div>
          <div><dt>Uncommitted manifest</dt><dd>{evidence.uncommittedManifest}</dd></div>
        </>}
      </dl>
    </details>
  </>;
}

function reconciliationIsPending(record: Reconciliation | null | undefined) {
  return record?.status === "queued" || record?.status === "running";
}

function latestReconciliation(observed: Reconciliation | null | undefined, receipt: Reconciliation | null) {
  if (!observed || !receipt) return observed ?? receipt;
  if (observed.attemptOrdinal !== receipt.attemptOrdinal) {
    return observed.attemptOrdinal > receipt.attemptOrdinal ? observed : receipt;
  }
  // A terminal result cannot become pending again, even when timestamps tie.
  if (!reconciliationIsPending(observed)) return observed;
  if (!reconciliationIsPending(receipt)) return receipt;
  return receipt.updatedAt > observed.updatedAt ? receipt : observed;
}

const operationLabel = {
  verification: "DVD Disc Verification",
  confirmation: "Operator Disc Confirmation",
  reconciliation: "checkpoint reconciliation",
  finish: "Finish",
};

function OperationFeedback({ operation, mutation }: { operation: Operation; mutation: Mutation }) {
  const feedback = useRef<HTMLDivElement>(null);
  const result = mutation.result;
  const pending = (result?.state === "sending" || result?.state === "uncertain") && result.submission.operation === operation;
  const rejected = result?.state === "rejected" && result.operation === operation;
  const receipt = result?.state === "recorded" && result.operation === operation ? result.receipt : null;
  if (!pending && !rejected && !receipt) return null;

  return <>
    <div role="status" tabIndex={-1} ref={feedback}>
      {pending && (result.state === "sending" ? <p>Submitting {operationLabel[operation]}…</p> :
        <p>Outcome not yet confirmed for {operationLabel[operation]}. Replay the original request to recover its result.</p>)}
      {rejected && <>
        <p>{operationLabel[operation]} was not accepted. {operation === "confirmation" && "Review the current evidence before confirming again."}</p>
        <ul>{result.messages.map((message) => <li key={message}>{message}</li>)}</ul>
      </>}
      {receipt && operation === "finish" && <p>Finish accepted.</p>}
      {receipt && "verification" in receipt && <p>DVD Disc Verification accepted. Verification ID {receipt.verification.id}.</p>}
      {receipt && "confirmation" in receipt && <p>Operator Disc Confirmation recorded. Confirmation ID {receipt.confirmation.id}.</p>}
      {receipt && "reconciliation" in receipt && <p>Checkpoint reconciliation accepted. Reconciliation ID {receipt.reconciliation.id}.</p>}
    </div>
    {pending && <button type="button" aria-disabled={result.state === "sending"} onClick={() => {
      if (result.state !== "uncertain") return;
      feedback.current?.focus({ preventScroll: true });
      mutation.replay();
    }}>Replay original request</button>}
  </>;
}

export function RecoverySourceActions({ archiveId, recoveryId, label, refreshRevision, onSettled, inspectionDetails,
  competingRequestPending, onPendingChange, publication, finishAction, lastKnown }: {
  archiveId: string;
  recoveryId: string;
  label: string;
  refreshRevision: number;
  onSettled(): void;
  inspectionDetails(id: string): string;
  competingRequestPending: boolean;
  onPendingChange(pending: boolean): void;
  publication: ArchiveRecoverySummary["publication"];
  finishAction: FinishAction | undefined;
  lastKnown: boolean;
}) {
  const url = `/api/archive-recoveries/${encodeURIComponent(recoveryId)}`;
  const polling = { intervalMs: 3000, binding: String(refreshRevision) };
  const verification = useDiscIntakeRead<VerificationRead>(`${url}/verification`, polling);
  const confirmation = useDiscIntakeRead<ConfirmationRead>(`${url}/confirmation`, polling);
  const reconciliation = useDiscIntakeRead<ReconciliationRead>(`${url}/reconciliation`, polling);
  const verificationHeading = useRef<HTMLHeadingElement>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const reconciliationHeading = useRef<HTMLHeadingElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<{ inputs: ConfirmationInputs; attemptOrdinal: number } | null>(null);
  const [reviewChanged, setReviewChanged] = useState<string | null>(null);
  const mutation = useRecoverySourceSubmission(recoveryId, () => {
    verification.reload();
    confirmation.reload();
    reconciliation.reload();
    onSettled();
  });
  const blocked = mutation.blocked || competingRequestPending;
  useLayoutEffect(() => {
    onPendingChange(mutation.blocked);
  }, [mutation.blocked, onPendingChange]);
  const verifyAction = current(verification)?.action;
  const confirmationPreview = current(confirmation);
  const confirmAction = confirmationPreview?.action;
  const reconcileAction = current(reconciliation)?.action;
  const confirmInputs = confirmAction?.available && confirmAction.expectedInputs?.originalDiscArchiveId === archiveId
    ? confirmAction.expectedInputs : null;
  const evidenceChange = review && confirmationPreview ? changedConfirmationEvidence(review.inputs, confirmationPreview) : null;
  const reviewChange = reviewChanged ?? evidenceChange;
  const result = mutation.result;
  const receipt = result?.state === "recorded" ? result.receipt : null;
  const finishRecorded = result?.state === "recorded" && result.operation === "finish";
  const finishInputs = !lastKnown && !finishRecorded && finishAction?.available && finishAction.expectedInputs;
  const publicationStatus = finishRecorded && publication?.status === "recovering" ? "pending" : publication?.status;
  const observedVerification = verification.value?.verification;
  const verificationReceipt = receipt && "verification" in receipt ? receipt.verification : null;
  const newVerification = verificationReceipt && (!observedVerification ||
    verificationReceipt.attemptOrdinal > observedVerification.attemptOrdinal)
    ? { ...verificationReceipt, currentness: "unavailable" as const } : null;
  const lastVerification = newVerification ?? observedVerification;
  const verifyInputs = !newVerification && verifyAction?.available && verifyAction.expectedInputs;
  const lastConfirmation = confirmation.value?.confirmation;
  const confirmedVerification = confirmation.value?.verification;
  const confirmationUnchecked = lastConfirmation?.expiredAt === null && confirmedVerification?.id === lastConfirmation.verificationId
    ? confirmedVerification.currentness === "unavailable" : false;
  const observedReconciliation = reconciliation.value?.reconciliation;
  const reconciliationReceipt = receipt && "reconciliation" in receipt ? receipt.reconciliation : null;
  const replayedReconciliation = observedReconciliation && reconciliationReceipt &&
    observedReconciliation.attemptOrdinal > reconciliationReceipt.attemptOrdinal ? reconciliationReceipt : null;
  const lastReconciliation = latestReconciliation(observedReconciliation, reconciliationReceipt);
  const reconcileInputs = !reconciliationIsPending(lastReconciliation) && reconcileAction?.available && reconcileAction.expectedInputs;

  useLayoutEffect(() => {
    if (evidenceChange) setReviewChanged((recorded) => recorded ?? evidenceChange);
  }, [evidenceChange]);

  return <>
    {competingRequestPending && <p role="status">Another Recovery request is awaiting confirmation.</p>}
    {publication && publicationStatus && <section className={styles.sourceSection} aria-labelledby="archive-publication-heading">
      <h3 id="archive-publication-heading">Originals Library publication</h3>
      <p className={styles.outcome} role="status">{lastKnown && !finishRecorded && "Last known · "}{words(publicationStatus)}</p>
      {publication.failureCode && <p>{publication.failureCode}</p>}
      {finishAction && <button type="button" aria-disabled={!finishInputs || blocked} onClick={() => {
        if (finishInputs && !blocked && window.confirm(FINISH_RECOVERY_PROMPT)) mutation.submit("finish", finishInputs);
      }}>Finish and publish with remaining gaps</button>}
      <OperationFeedback operation="finish" mutation={mutation} />
      {!finishRecorded && <Reasons reasons={finishAction?.blockingReasons ?? []} />}
    </section>}

    <section className={styles.sourceSection} aria-labelledby="disc-verification-heading">
      <h3 id="disc-verification-heading" ref={verificationHeading} tabIndex={-1}>DVD Disc Verification</h3>
      <SpecialistReadStatus read={verification} heading={verificationHeading} label="DVD Disc Verification" />
      {lastVerification ? <VerificationResult verification={lastVerification} lastKnown={!!newVerification || !current(verification)}
        inspectionDetails={inspectionDetails} /> : verification.value && <p>No DVD Disc Verification recorded.</p>}
      {verifyAction?.expectedInputs && <p>Verification target for checkpoint revision {verifyAction.expectedInputs.checkpointRevision}.{" "}
        <Link href={inspectionDetails(verifyAction.expectedInputs.discInspectionId)}>Intended Disc Inspection {verifyAction.expectedInputs.discInspectionId}</Link>
      </p>}
      <button type="button" aria-disabled={!verifyInputs || blocked} onClick={() => {
        if (verifyInputs && !blocked) mutation.submit("verification", verifyInputs);
      }}>Run DVD Disc Verification</button>
      <OperationFeedback operation="verification" mutation={mutation} />
      <Reasons reasons={verifyAction?.blockingReasons ?? []} />
    </section>

    <section className={styles.sourceSection} aria-labelledby="disc-confirmation-heading">
      <h3 id="disc-confirmation-heading" ref={confirmationHeading} tabIndex={-1}>Operator Disc Confirmation</h3>
      <SpecialistReadStatus read={confirmation} heading={confirmationHeading} label="Operator Disc Confirmation" />
      {lastConfirmation && <p role="status">
        {!current(confirmation) ? "Last known Operator Disc Confirmation" : lastConfirmation.current ? "Current Operator Disc Confirmation" :
          confirmationUnchecked ? "Recorded Operator Disc Confirmation" : "Previous Operator Disc Confirmation"}
        {` · ${lastConfirmation.verificationOutcome} · Checkpoint revision ${lastConfirmation.checkpointRevision}. `}
        <Link href={inspectionDetails(lastConfirmation.discInspectionId)}>Confirmed Disc Inspection</Link>
      </p>}
      {confirmation.value?.provenance.imageUsesConfirmedSource &&
        <p>Source-Continuity Risk. Recovered sectors include bytes from a disc admitted by Operator Disc Confirmation.</p>}
      {!!confirmation.value?.provenance.confirmations.length && <details className={styles.disclosure}>
        <summary>Recorded confirmation evidence</summary>
        <ul>{confirmation.value.provenance.confirmations.map(({ confirmation: entry, recoveredSectorCount }) =>
          <li key={entry.id}>{entry.id} · {entry.verificationOutcome} · Checkpoint revision {entry.checkpointRevision} · {recoveredSectorCount.toLocaleString()} sectors recovered
            {entry.expiryReason && ` · ${words(entry.expiryReason.toLowerCase())}`}</li>)}</ul>
        {confirmation.value.provenance.truncated && <p>Earlier confirmation evidence is outside this list.</p>}
      </details>}
      <button ref={confirmButton} type="button" aria-disabled={!confirmInputs || blocked} onClick={() => {
        if (confirmInputs && confirmationPreview && !blocked) {
          confirmButton.current?.focus();
          setReviewChanged(null);
          setReview({ inputs: confirmInputs, attemptOrdinal: confirmationPreview.archiveRecovery.attemptOrdinal });
        }
      }}>Record Operator Disc Confirmation</button>
      <OperationFeedback operation="confirmation" mutation={mutation} />
      <Reasons reasons={confirmAction?.blockingReasons ?? []} />
      {review && <ConfirmationDialog inputs={review.inputs} attemptOrdinal={review.attemptOrdinal} label={label}
        evidenceChange={reviewChange} checking={!confirmationPreview || blocked}
        onClose={() => setReview(null)} onConfirm={() => {
          if (!confirmInputs || reviewChange || blocked) return;
          mutation.submit("confirmation", review.inputs);
          setReview(null);
        }} />}
    </section>

    <section className={styles.sourceSection} aria-labelledby="checkpoint-reconciliation-heading">
      <h3 id="checkpoint-reconciliation-heading" ref={reconciliationHeading} tabIndex={-1}>Checkpoint reconciliation</h3>
      <SpecialistReadStatus read={reconciliation} heading={reconciliationHeading} label="Checkpoint reconciliation" />
      <p>Reconcile after an interrupted checkpoint update to bring the saved archive and its recorded evidence back into agreement.</p>
      {reconciliation.value?.requirement && <p>{reconciliation.value.requirement.message}</p>}
      {lastReconciliation && <ReconciliationResult record={lastReconciliation} />}
      {replayedReconciliation && <div>
        <p>Result of the original request</p>
        <ReconciliationResult record={replayedReconciliation} />
      </div>}
      <button type="button" aria-disabled={!reconcileInputs || blocked} onClick={() => {
        if (reconcileInputs && !blocked) mutation.submit("reconciliation", reconcileInputs);
      }}>Reconcile checkpoint</button>
      <OperationFeedback operation="reconciliation" mutation={mutation} />
      <Reasons reasons={reconcileAction?.blockingReasons ?? []} />
    </section>
  </>;
}
