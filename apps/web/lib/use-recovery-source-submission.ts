import type { createApplicationOperations } from "@rip-dvd/application";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { createMutationKey } from "./mutation-key";

type Operations = ReturnType<typeof createApplicationOperations>;
export type Verification = NonNullable<Awaited<ReturnType<Operations["inspectDvdDiscVerification"]>>["verification"]>;
export type Reconciliation = NonNullable<ReturnType<Operations["inspectDvdRecoveryReconciliation"]>["reconciliation"]>;

type Operation = "verification" | "confirmation" | "reconciliation" | "finish";
type Receipt = Awaited<ReturnType<Operations["verifyDisc"] | Operations["confirmDisc"] | Operations["reconcileDvdRecovery"] | Operations["finishDvdRecovery"]>>;
type Submission = { operation: Operation; body: string };
type Result =
  | { state: "sending" | "uncertain"; submission: Submission }
  | { state: "rejected"; operation: Operation; messages: string[] }
  | { state: "recorded"; operation: Operation; receipt: Receipt };

const pendingSourceEvent = "rip-dvd:recovery-source-pending";

function submissionStorageKey(recoveryId: string) {
  return `rip-dvd:recovery-source-submission:${recoveryId}`;
}

function savedSubmission(storageKey: string): Submission | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (saved !== null && typeof saved.body === "string" &&
      (saved.operation === "verification" || saved.operation === "confirmation" || saved.operation === "reconciliation" || saved.operation === "finish")) {
      return saved;
    }
  } catch {
    // The mounted page still retains the request when storage is unavailable.
  }
  return null;
}

function rememberSubmission(storageKey: string, submission: Submission) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(submission));
    window.dispatchEvent(new Event(pendingSourceEvent));
  } catch { /* Storage is optional. */ }
}

function forgetSubmission(storageKey: string, submission: Submission) {
  try {
    if (sessionStorage.getItem(storageKey) !== JSON.stringify(submission)) return;
    sessionStorage.removeItem(storageKey);
    window.dispatchEvent(new Event(pendingSourceEvent));
  } catch { /* Storage is optional. */ }
}

function watchPendingSourceRequests(listener: () => void) {
  window.addEventListener(pendingSourceEvent, listener);
  return () => window.removeEventListener(pendingSourceEvent, listener);
}

export function usePendingRecoverySourceRequest(recoveryId: string | undefined) {
  return useSyncExternalStore(watchPendingSourceRequests,
    () => recoveryId !== undefined && savedSubmission(submissionStorageKey(recoveryId)) !== null,
    () => false);
}

export function useRecoverySourceSubmission(recoveryId: string, reload: () => void) {
  const storageKey = submissionStorageKey(recoveryId);
  const sending = useRef(false);
  const mounted = useRef(false);
  const [ready, setReady] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const submission = savedSubmission(storageKey);
    if (submission) setResult({ state: "uncertain", submission });
    setReady(true);
  }, [storageKey]);

  async function send(submission: Submission, replaying = false) {
    if (sending.current) return;
    sending.current = true;
    rememberSubmission(storageKey, submission);
    setResult({ state: "sending", submission });
    try {
      const response = await fetch(`/api/archive-recoveries/${encodeURIComponent(recoveryId)}/${submission.operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: submission.body,
        signal: AbortSignal.timeout(12_000),
      });
      const body = await response.json().catch(() => null);
      // Keep the original request available on return when this view never showed the outcome.
      if (!mounted.current) return;
      if (!response.ok) {
        const error = body?.error;
        const rejected = response.status === 409 ||
          (!replaying && [400, 403, 404, 415].includes(response.status));
        if (!rejected || typeof error?.code !== "string" || typeof error.message !== "string") {
          throw new Error("Recovery source response unavailable");
        }
        const messages = [...new Set<string>([
          error.message,
          ...(error.reasons ?? error.blockingReasons ?? []).map(({ message }: { message: string }) => message),
        ])];
        forgetSubmission(storageKey, submission);
        setResult({ state: "rejected", operation: submission.operation, messages });
      } else {
        if (submission.operation === "finish") {
          const expected = JSON.parse(submission.body);
          if (body?.status !== "requested" || body.archiveRecoveryId !== recoveryId ||
              body.attemptId !== expected.attemptId || body.checkpointDigest !== expected.checkpointDigest) {
            throw new Error("Archive Recovery Finish receipt unavailable");
          }
        } else {
          const record = body?.[submission.operation];
          if (typeof record?.id !== "string" || record.archiveRecoveryId !== recoveryId) {
            throw new Error("Recovery source receipt unavailable");
          }
        }
        forgetSubmission(storageKey, submission);
        setResult({ state: "recorded", operation: submission.operation, receipt: body });
      }
    } catch {
      if (mounted.current) setResult({ state: "uncertain", submission });
    } finally {
      sending.current = false;
      if (mounted.current) reload();
    }
  }

  const blocked = !ready || result?.state === "sending" || result?.state === "uncertain";
  return {
    result,
    blocked,
    submit: (operation: Operation, input: object) => {
      if (!blocked) void send({ operation, body: JSON.stringify({ ...input, mutationKey: createMutationKey() }) });
    },
    replay: () => { if (result?.state === "uncertain") void send(result.submission, true); },
  };
}
