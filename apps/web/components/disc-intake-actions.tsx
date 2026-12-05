"use client";

import type { DiscIntakeAction, DiscIntakeMutationAction } from "@rip-dvd/application";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { archiveDetailHref, inspectionHref, inspectionReturnFocus } from "../lib/disc-inspection-navigation";
import {
  dismissArchivingSubmission, hasOutstandingArchivingSubmission, sameArchivingTarget,
  submitArchivingAction, useDiscIntakeSubmissions, type IntakeSubmission,
} from "../lib/disc-intake-submissions";
import { createMutationKey } from "../lib/mutation-key";
import styles from "./disc-intake-actions.module.css";

function actionLabel(action: DiscIntakeMutationAction) {
  switch (action.operation) {
    case "request_archive": return "Request archive";
    case "request_archive_again": return "Request archive again";
    case "retry_inspection": return "Retry inspection";
    case "retry_archive": return "Retry archive";
    case "cancel_archive": return action.confirmation === "running" ? "Cancel archive" : "Cancel request";
  }
}

type DetailTarget = { kind: "disc-inspections" | "archive-requests" | "original-disc-archives"; id: string };

function originalTarget(action: DiscIntakeMutationAction): DetailTarget | null {
  const { target, review } = action;
  if (target.kind !== "detected-discs") return target;
  return review && "inspectionId" in review ? { kind: "disc-inspections", id: review.inspectionId } : null;
}

function SubmissionLink({ entry, target, label, purpose, rememberFocus }: {
  entry: IntakeSubmission;
  target: DetailTarget;
  label: string;
  purpose: "result" | "original";
  rememberFocus?: (key: string) => void;
}) {
  const focus = rememberFocus
    ? `${target.kind === "disc-inspections" ? "inspection" : "archive"}:${target.id}:submission:${purpose}`
    : undefined;
  const options = { ...entry.returnOptions, driveId: entry.driveId, focus: focus ?? entry.returnOptions?.focus };
  const href = target.kind === "disc-inspections"
    ? inspectionHref(target.id, options)
    : archiveDetailHref(target.kind, target.id, options);
  return <Link href={href} data-intake-focus={focus} onNavigate={() => {
    if (focus) rememberFocus?.(focus);
  }}>{label}</Link>;
}

type Investigation = Extract<DiscIntakeAction, { operation: "investigate_problem" }>;

function InvestigationLink({ action, driveId, rememberFocus, reportHref }: {
  action: Investigation;
  driveId?: string;
  rememberFocus?: (key: string) => void;
  reportHref?: (action: Investigation) => string;
}) {
  const { target, attemptId } = action;
  const focus = target.kind === "disc-inspections" ? inspectionReturnFocus(target.id, attemptId)
    : `archive:${target.id}:report:${attemptId}`;
  const href = reportHref?.(action) ?? (target.kind === "disc-inspections"
    ? inspectionHref(target.id, { driveId, attemptId, triggeringAttemptId: attemptId })
    : archiveDetailHref(target.kind, target.id, { driveId, attemptId, focus }));
  return <Link className={styles.investigate} href={href} data-intake-focus={focus}
    onNavigate={() => rememberFocus?.(focus)}>Investigate problem</Link>;
}

function showSubmission(entry: IntakeSubmission, scope: string) {
  if (entry.scope === scope) return true;
  if (scope === "carousel") return entry.phase !== "resolved";
  const target = originalTarget(entry.action);
  if (!target) return false;
  return scope === `${target.kind === "archive-requests" ? "request" : "inspection"}:${target.id}`;
}

export function DiscIntakeActions({ actions, scope, label, driveId, lastKnown, refresh, rememberFocus, reportHref, returnOptions, focusFallback }: {
  actions: readonly DiscIntakeAction[];
  scope: string;
  label: string | null;
  driveId?: string;
  lastKnown: boolean;
  refresh: () => void;
  rememberFocus?: (key: string) => void;
  reportHref?: (action: Investigation) => string;
  returnOptions?: IntakeSubmission["returnOptions"];
  focusFallback: () => HTMLElement | null;
}) {
  const entries = useDiscIntakeSubmissions();
  const [confirmation, setConfirmation] = useState<IntakeSubmission | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const trigger = useRef<{ control: HTMLElement; feedbackId?: string } | null>(null);

  useLayoutEffect(() => {
    const focused = trigger.current;
    if (focused && !focused.control.isConnected && !confirmation) {
      if (document.activeElement === document.body) {
        const feedback = focused.feedbackId ? document.getElementById(focused.feedbackId) : null;
        (feedback ?? focusFallback())?.focus();
      }
      trigger.current = null;
    }
  }, [actions, confirmation, entries, focusFallback]);

  useEffect(() => {
    if (!confirmation) return;
    dialog.current?.showModal();
    keep.current?.focus();
  }, [confirmation]);

  function dismissConfirmation() {
    dialog.current?.close();
    setConfirmation(null);
    const control = trigger.current?.control;
    (control?.isConnected ? control : focusFallback())?.focus();
  }

  const shown = entries.filter((entry) => showSubmission(entry, scope));
  const confirmationTitle = confirmation ? actionLabel(confirmation.action) : "";
  return <>
    {actions.length > 0 && <div className={styles.actions} role="group" aria-label="Disc intake actions"
      onFocus={(event) => {
        if (event.target instanceof HTMLElement) trigger.current = { control: event.target };
      }}>
      {actions.map((action) => {
        const id = `${action.operation}:${action.target.id}`;
        if (action.operation === "investigate_problem") {
          return <InvestigationLink key={id} action={action} driveId={driveId} rememberFocus={rememberFocus} reportHref={reportHref} />;
        }
        const existing = entries.find(({ action: original }) => sameArchivingTarget(original, action));
        const reason = lastKnown ? "Refresh to confirm current action availability." : action.blockingReason?.message;
        const busy = existing?.phase === "sending" || existing?.phase === "unconfirmed";
        return <div className={styles.control} key={id}>
          <button type="button" className={action.operation === "request_archive" ? styles.primary : undefined}
            aria-disabled={!!reason || !!busy || !action.review}
            onClick={(event) => {
              if (reason || busy || !action.review || hasOutstandingArchivingSubmission(action)) return;
              const entry: IntakeSubmission = {
                scope, action, driveId, returnOptions, label: label || "Unlabelled disc", key: createMutationKey(), phase: "sending", message: "",
              };
              trigger.current = { control: event.currentTarget };
              if (action.confirmation) {
                setConfirmation(entry);
              } else {
                void submitArchivingAction(entry, refresh);
              }
            }}>{actionLabel(action)}</button>
          {reason && <p>{reason}</p>}
        </div>;
      })}
    </div>}
    {shown.map((entry) => {
      const target = originalTarget(entry.action);
      const feedbackId = `archiving-feedback-${entry.key}`;
      return <div className={styles.feedback} key={entry.key}>
        <p id={feedbackId} role="status" tabIndex={-1}>{entry.label}. {entry.phase !== "resolved" && `${actionLabel(entry.action)}. `}{entry.message} {entry.observedStatus}</p>
        {entry.archiveId && <SubmissionLink entry={entry} target={{ kind: "original-disc-archives", id: entry.archiveId }}
          label="View saved archive" purpose="result" rememberFocus={rememberFocus} />}
        {entry.requestId && <SubmissionLink entry={entry} target={{ kind: "archive-requests", id: entry.requestId }}
          label="Open Archive Request" purpose="result" rememberFocus={rememberFocus} />}
        {target && (entry.phase === "unconfirmed" || entry.reviewChanged) &&
          <SubmissionLink entry={entry} target={target} label="View original target" purpose="original" rememberFocus={rememberFocus} />}
        {entry.phase === "unconfirmed" && <button type="button" onClick={(event) => {
          trigger.current = { control: event.currentTarget, feedbackId };
          void submitArchivingAction(entry, refresh);
        }}>Check outcome with the same submission</button>}
        {entry.phase === "resolved" && <button type="button" onClick={(event) => {
          trigger.current = { control: event.currentTarget };
          dismissArchivingSubmission(entry);
        }}>Dismiss</button>}
      </div>;
    })}
    {confirmation && <dialog className={styles.dialog} ref={dialog} aria-label={confirmationTitle}
      onCancel={(event) => { event.preventDefault(); dismissConfirmation(); }}>
      <h2>{confirmationTitle}</h2>
      <p>{confirmation.label}</p>
      <p>{confirmation.action.confirmation === "running"
        ? "Interrupt the running Archive Job. Cancellation stays pending until the worker closes its source and releases ownership."
        : confirmation.action.confirmation === "waiting"
          ? "Cancel this Archive Request before another copy attempt can start."
          : "Create a new Archive Request for this inserted DVD. The previous request and its attempt history stay available."}</p>
      <div className={styles.actions}>
        <button type="button" ref={keep} onClick={dismissConfirmation}>Keep current state</button>
        <button type="button" onClick={() => {
          dismissConfirmation();
          void submitArchivingAction(confirmation, refresh);
        }}>{confirmationTitle}</button>
      </div>
    </dialog>}
  </>;
}
