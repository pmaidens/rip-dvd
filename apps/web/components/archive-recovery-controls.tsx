"use client";

import type { ArchiveRecoveryControls as Controls, OriginalArchiveSummary } from "@rip-dvd/application";
import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { usePendingRecoverySourceRequest } from "../lib/use-recovery-source-submission";
import styles from "./archive-recovery-controls.module.css";

type ActionName = "stop" | "resume";
type Speed = NonNullable<Controls["speedMode"]>;
const labels = { stop: "Stop and keep archive", resume: "Resume Recovery" };
const speedLabels = { normal: "Normal speed", low: "Low speed" };
const pendingStorageKey = "rip-dvd.archive-recovery.pending";

type Target = { controls: Controls; label: string; href: string };
type Review = Target & { action: ActionName };
type Submission = {
  review: Review;
  body: string;
  state:
    | { kind: "sending" | "unconfirmed" }
    | { kind: "rejected"; message: string }
    | { kind: "accepted"; operationId: string; attemptId: string; attemptOrdinal: number; status: Controls["status"] };
};

type PendingRequest = Pick<Submission, "review" | "body">;

function pendingRequests(): Map<string, PendingRequest> {
  try { return new Map(JSON.parse(sessionStorage.getItem(pendingStorageKey) ?? "[]")); }
  catch { return new Map(); }
}

function rememberPending(archiveId: string, request: PendingRequest, resolved = false) {
  const requests = pendingRequests();
  if (resolved) {
    if (requests.get(archiveId)?.body !== request.body) return;
    requests.delete(archiveId);
  } else {
    if (requests.has(archiveId) && requests.get(archiveId)?.body !== request.body) return;
    requests.set(archiveId, request);
  }
  try {
    if (requests.size > 0) sessionStorage.setItem(pendingStorageKey, JSON.stringify([...requests]));
    else sessionStorage.removeItem(pendingStorageKey);
  } catch { /* The current view can still replay from memory. */ }
}

function ReviewDialog({ review, stale, changed, detached, onClose, onSubmit }: {
  review: Review;
  stale: boolean;
  changed: boolean;
  detached: boolean;
  onClose(): void;
  onSubmit(speed: Speed | null): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [speed, setSpeed] = useState<Speed | null>(null);
  const stop = review.action === "stop";
  const { controls } = review;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    cancel.current?.focus();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={id} onCancel={(event) => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={id}>{labels[review.action]}</h2>
    <p>{review.label} · Recovery attempt {controls.attemptOrdinal}</p>
    {stop ? <p>The saved Original Disc Archive will be kept with its unresolved source.
      Recovery may take time to stop while admitted work settles.</p> : <fieldset>
      <legend>Request a drive speed</legend>
      <p>Resume uses checkpoint revision {controls.resume.expectedInputs?.checkpointRevision}.
        Recovery can wait for the matching disc. The drive may decline the speed request.</p>
      {controls.resume.expectedInputs?.speedModes.map((mode) => <label key={mode}>
        <input type="radio" name="recovery-speed" checked={speed === mode} onChange={() => setSpeed(mode)} />
        {speedLabels[mode]}
      </label>)}
    </fieldset>}
    {changed && <p role="status">Recovery changed. Close this dialog and review the current action.</p>}
    {stale && !changed && <p role="status">Waiting for a fresh Recovery observation.</p>}
    {detached && <p>The selected drive changed. This request applies to the reviewed archive.</p>}
    <div className={styles.buttons}>
      <button ref={cancel} type="button" onClick={onClose}>{stop ? "Keep Recovery as is" : "Cancel"}</button>
      <button type="button" className={!stop ? styles.primary : undefined}
        disabled={changed || stale || (!stop && speed === null)}
        onClick={() => onSubmit(speed)}>{stop ? "Confirm Stop" : "Resume Recovery"}</button>
    </div>
  </dialog>;
}

function RecoveryStatus({ controls, lastKnown = false }: { controls: Controls; lastKnown?: boolean }) {
  const { status, stopOperationId, speedMode, speedRequestResult } = controls;
  const stopping = status === "stopping";
  const stopped = status === "stopped";
  const failedStop = status === "faulted" && stopOperationId !== null;
  const waiting = status === "waiting_for_disc";
  if (!stopping && !stopped && !failedStop && !waiting && !speedMode) return null;
  return <div className={styles.status} role="status">
    {lastKnown && <p>Last known Recovery state</p>}
    {stopping && <p>Recovery stopping… Waiting for admitted work to settle.</p>}
    {stopped && <p>Recovery stopped. The saved archive was kept.</p>}
    {failedStop && <p>Recovery Stop could not settle. {controls.faultCode}</p>}
    {waiting && <p>Recovery is waiting for the matching disc. Reinsert it to continue.</p>}
    {speedMode && <p>
      {speedLabels[speedMode]} requested.
      {speedRequestResult
        ? ` Drive response: ${speedRequestResult.outcome}${speedRequestResult.observedSpeed === null ? "" : ` (${speedRequestResult.observedSpeed}× observed)`}.`
        : " No drive response recorded."}
    </p>}
  </div>;
}

function SubmissionStatus({ submission, current, onReplay, onDismiss }: {
  submission: Submission;
  current: Target | null;
  onReplay(): void;
  onDismiss(): void;
}) {
  const { review, state } = submission;
  const [settledObservation, setSettledObservation] = useState<Controls | null>(null);
  const archiveId = review.controls.target.originalDiscArchiveId;
  const sameArchive = current?.controls.target.originalDiscArchiveId === archiveId;
  const needsOriginal = !sameArchive && !settledObservation && state.kind !== "sending" && state.kind !== "rejected";
  const read = useDiscIntakeRead<{ item: OriginalArchiveSummary }>(
    `/api/operations?${new URLSearchParams({ kind: "original-disc-archives", id: archiveId, view: "summary" })}`,
    { intervalMs: 3000, enabled: needsOriginal },
  );
  const observation = settledObservation ?? (sameArchive ? current?.controls : read.value?.item.recovery?.controls);
  const operationId = review.action === "stop" ? observation?.stopOperationId : observation?.resumeOperationId;
  const matches = state.kind === "accepted" && operationId === state.operationId && observation?.attemptId === state.attemptId;
  const newer = state.kind === "accepted" && observation && observation.attemptOrdinal > state.attemptOrdinal;
  const settled = matches && (review.action === "stop"
    ? observation.status === "stopped" || observation.status === "faulted"
    : observation.speedRequestResult !== null || ["paused", "stopping", "stopped", "faulted", "completed"].includes(observation.status));

  useEffect(() => {
    if (!observation || settledObservation || !(settled || newer) || (!sameArchive && (read.pending || read.error))) return;
    if (sameArchive && matches) onDismiss();
    else setSettledObservation(observation);
  }, [matches, newer, observation, onDismiss, read.error, read.pending, sameArchive, settled, settledObservation]);

  if (sameArchive && matches) return null;

  return <div className={styles.submission}>
    <div role="status">
      <p>{review.label} · Recovery attempt {state.kind === "accepted" ? state.attemptOrdinal : review.controls.attemptOrdinal}</p>
      {state.kind === "sending" && <p>Submitting {labels[review.action]}…</p>}
      {state.kind === "unconfirmed" && <p>Outcome not yet confirmed. Check the original archive or retry the original request.</p>}
      {state.kind === "rejected" && <p>{state.message}</p>}
      {state.kind === "accepted" && <>
        {newer ? <p>{labels[review.action]} was accepted. A newer Recovery attempt is current.</p>
          : !matches && <p>{review.action === "stop" ? "Recovery stopping…" : state.status === "waiting_for_disc"
            ? "Resume accepted. Recovery is waiting for the matching disc." : "Resume accepted. Checking current Recovery status…"}</p>}
      </>}
    </div>
    {!sameArchive && matches && <RecoveryStatus controls={observation} lastKnown={read.pending || read.error !== undefined} />}
    {state.kind === "unconfirmed" && !sameArchive && observation && <div>
      <p>Current Recovery attempt {observation.attemptOrdinal}</p>
      <RecoveryStatus controls={observation} lastKnown={read.pending || read.error !== undefined} />
    </div>}
    <div className={styles.buttons}>
      {!sameArchive && <Link href={review.href}>View original archive</Link>}
      {state.kind === "unconfirmed" && <button type="button" onClick={onReplay}>Retry original request</button>}
      {(state.kind === "rejected" || newer || settled) &&
        <button type="button" onClick={onDismiss}>Dismiss outcome</button>}
    </div>
  </div>;
}

export function ArchiveRecoveryControls({ target, lastKnown, focusFallback, refresh, competingRequestPending = false, onPendingChange }: {
  target: Target | null;
  lastKnown: boolean;
  focusFallback: RefObject<HTMLElement | null>;
  refresh(): void;
  competingRequestPending?: boolean;
  onPendingChange?(pending: boolean): void;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [submissions, setSubmissions] = useState<ReadonlyMap<string, Submission>>(new Map());
  const mounted = useRef(false);
  const inFlight = useRef(new Set<string>());
  const returnTo = useRef<{ trigger: HTMLButtonElement; archiveId: string } | null>(null);
  const restoreFocus = useRef(false);
  const status = useRef<HTMLDivElement>(null);
  const id = useId();
  const controls = target?.controls;
  const pendingSourceRequest = usePendingRecoverySourceRequest(controls?.target.id);
  const sourceRequestPending = competingRequestPending || pendingSourceRequest;
  const reviewedRecoveryId = review?.controls.target.id;
  const reviewedSourceRequestPending = usePendingRecoverySourceRequest(reviewedRecoveryId);
  const reviewBlockedBySource = reviewedSourceRequestPending ||
    (reviewedRecoveryId !== undefined && reviewedRecoveryId === controls?.target.id && competingRequestPending);
  const archiveId = controls?.target.originalDiscArchiveId;
  const submission = archiveId ? submissions.get(archiveId) : undefined;
  const current = lastKnown ? null : target;
  const busy = submission?.state.kind === "sending" || submission?.state.kind === "unconfirmed" ||
    submission?.state.kind === "accepted" && controls?.attemptId === submission.review.controls.attemptId &&
      (submission.review.action === "stop" ? controls?.stopOperationId : controls?.resumeOperationId) !== submission.state.operationId;
  const reviewedAction = review?.controls[review.action];
  const latestAction = review && archiveId === review.controls.target.originalDiscArchiveId ? controls?.[review.action] : undefined;
  const changed = !!latestAction && (!latestAction.eligible ||
    JSON.stringify(latestAction.expectedInputs) !== JSON.stringify(reviewedAction?.expectedInputs));

  useLayoutEffect(() => {
    onPendingChange?.(!!busy);
  }, [busy, onPendingChange]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const pending = pendingRequests();
    if (pending.size === 0) return;
    setSubmissions((previous) => new Map([
      ...Array.from(pending, ([id, request]) => [id, { ...request, state: { kind: "unconfirmed" } }] as const),
      ...previous,
    ]));
  }, []);

  useLayoutEffect(() => {
    if (review || !restoreFocus.current) return;
    restoreFocus.current = false;
    const origin = returnTo.current;
    if (origin?.archiveId !== archiveId) focusFallback.current?.focus();
    else if (origin?.trigger.isConnected && !origin.trigger.disabled) origin.trigger.focus();
    else (status.current ?? focusFallback.current)?.focus();
  }, [review, archiveId, focusFallback]);

  function closeReview() {
    restoreFocus.current = true;
    setReview(null);
  }

  function setSubmission(id: string, next: Submission | null) {
    setSubmissions((previous) => {
      const updated = new Map(previous);
      if (next) updated.set(id, next);
      else updated.delete(id);
      return updated;
    });
  }

  async function send(original: Submission) {
    const { review, body } = original;
    const target = review.controls.target;
    const archiveId = target.originalDiscArchiveId;
    if (inFlight.current.has(archiveId)) return;
    inFlight.current.add(archiveId);
    rememberPending(archiveId, original);
    setSubmission(archiveId, { ...original, state: { kind: "sending" } });
    try {
      const response = await fetch(`/api/archive-recoveries/${encodeURIComponent(target.id)}/${review.action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(8000),
      });
      const receipt = await response.json();
      // A remounted view can replay this request if the response arrived after navigation.
      if (!mounted.current) return;
      if (response.ok && receipt.operation?.id === target.id &&
          typeof receipt.operation.operationId === "string" &&
          receipt.archiveRecovery?.originalDiscArchiveId === archiveId &&
          typeof receipt.archiveRecovery.attemptId === "string" &&
          Number.isSafeInteger(receipt.archiveRecovery.attemptOrdinal)) {
        rememberPending(archiveId, original, true);
        setSubmission(archiveId, { ...original, state: {
          kind: "accepted",
          operationId: receipt.operation.operationId,
          attemptId: receipt.archiveRecovery.attemptId,
          attemptOrdinal: receipt.archiveRecovery.attemptOrdinal,
          status: receipt.operation.status,
        } });
      } else if (response.status >= 400 && response.status < 500 && typeof receipt.error?.message === "string") {
        rememberPending(archiveId, original, true);
        setSubmission(archiveId, { ...original, state: { kind: "rejected", message: receipt.error.message } });
      } else {
        setSubmission(archiveId, { ...original, state: { kind: "unconfirmed" } });
      }
    } catch {
      if (mounted.current) setSubmission(archiveId, { ...original, state: { kind: "unconfirmed" } });
    } finally {
      inFlight.current.delete(archiveId);
      if (mounted.current) refresh();
    }
  }

  function confirm(speed: Speed | null) {
    if (!review || changed || lastKnown || reviewBlockedBySource) return;
    const { action, controls } = review;
    const expected = controls[action].expectedInputs;
    if (expected === null || action === "resume" && speed === null) return;
    const body = action === "stop"
      ? { mutationKey: createMutationKey(), attemptId: expected.attemptId }
      : {
          mutationKey: createMutationKey(),
          attemptId: expected.attemptId,
          checkpointRevision: controls.resume.expectedInputs?.checkpointRevision,
          checkpointDigest: controls.resume.expectedInputs?.checkpointDigest,
          speedMode: speed,
        };
    closeReview();
    void send({ review, body: JSON.stringify(body), state: { kind: "sending" } });
  }

  if (!target && !review && submissions.size === 0) return null;
  return <div className={styles.controls} ref={status} tabIndex={-1} aria-label="Recovery controls">
    {controls && <RecoveryStatus controls={controls} lastKnown={lastKnown} />}
    {target && controls && <div className={styles.buttons}>
      {(["stop", "resume"] as const).filter((name) => controls[name].applicable).map((name) => {
        const action = controls[name];
        const disabled = lastKnown || busy || sourceRequestPending || !action.eligible;
        const reason = lastKnown ? "Wait for a fresh Recovery observation." : sourceRequestPending
          ? "A source request is awaiting confirmation." : busy ? "A Recovery request is awaiting confirmation." : action.reason;
        return <div key={name}>
          <button key={controls.target.id} type="button" disabled={disabled} aria-describedby={disabled && reason ? `${id}-${name}` : undefined}
            className={name === "resume" ? styles.primary : undefined} onClick={(event) => {
              returnTo.current = { trigger: event.currentTarget, archiveId: controls.target.originalDiscArchiveId };
              setReview({ ...target, action: name });
            }}>{labels[name]}</button>
          {disabled && reason && <p id={`${id}-${name}`}>{reason}</p>}
        </div>;
      })}
    </div>}
    {pendingSourceRequest && !competingRequestPending && target &&
      <Link href={target.href}>Open archive to recover source request</Link>}
    {[...submissions].map(([archiveId, item]) => <SubmissionStatus key={item.body} submission={item} current={current}
      onReplay={() => void send(item)} onDismiss={() => setSubmission(archiveId, null)} />)}
    {review && <ReviewDialog review={review} stale={lastKnown} changed={changed || reviewBlockedBySource}
      detached={archiveId !== review.controls.target.originalDiscArchiveId} onClose={closeReview} onSubmit={confirm} />}
  </div>;
}
