import type { createApplicationOperations } from "@rip-dvd/application";
import { useEffect, useRef, useState } from "react";

import { createMutationKey } from "./mutation-key";

type Operations = ReturnType<typeof createApplicationOperations>;
export type Verification = NonNullable<Awaited<ReturnType<Operations["inspectDvdDiscVerification"]>>["verification"]>;
export type Confirmation = NonNullable<Awaited<ReturnType<Operations["previewDvdDiscConfirmation"]>>["confirmation"]>;
export type Reconciliation = NonNullable<ReturnType<Operations["inspectDvdRecoveryReconciliation"]>["reconciliation"]>;

type Operation = "verification" | "confirmation" | "reconciliation";
type Receipt = { verification: Verification } | { confirmation: Confirmation } | { reconciliation: Reconciliation };
type Submission = { operation: Operation; body: string };
type Result =
  | { state: "sending" | "uncertain"; submission: Submission }
  | { state: "rejected"; operation: Operation; messages: string[] }
  | { state: "recorded"; receipt: Receipt };

function savedSubmission(storageKey: string): Submission | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (saved !== null && typeof saved.body === "string" &&
      (saved.operation === "verification" || saved.operation === "confirmation" || saved.operation === "reconciliation")) {
      return saved;
    }
  } catch {
    // The mounted page still retains the request when storage is unavailable.
  }
  return null;
}

function rememberSubmission(storageKey: string, submission: Submission) {
  try { sessionStorage.setItem(storageKey, JSON.stringify(submission)); } catch { /* Storage is optional. */ }
}

function forgetSubmission(storageKey: string, submission: Submission) {
  try {
    if (sessionStorage.getItem(storageKey) === JSON.stringify(submission)) sessionStorage.removeItem(storageKey);
  } catch { /* Storage is optional. */ }
}

export function useRecoverySourceSubmission(recoveryId: string, reload: () => void) {
  const storageKey = `rip-dvd:recovery-source-submission:${recoveryId}`;
  const sending = useRef(false);
  const [ready, setReady] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    const submission = savedSubmission(storageKey);
    if (submission) setResult({ state: "uncertain", submission });
    setReady(true);
  }, [storageKey]);

  async function send(submission: Submission) {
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
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        const body = await response.json().catch(() => null);
        const error = body?.error;
        const messages = [...new Set<string>([
          error?.message ?? "The operation was rejected.",
          ...(error?.reasons ?? error?.blockingReasons ?? []).map(({ message }: { message: string }) => message),
        ])];
        forgetSubmission(storageKey, submission);
        setResult({ state: "rejected", operation: submission.operation, messages });
      } else {
        if (!response.ok) throw new Error("Recovery source response unavailable");
        const receipt = await response.json();
        const record = receipt[submission.operation];
        if (typeof record?.id !== "string" || record.archiveRecoveryId !== recoveryId) {
          throw new Error("Recovery source receipt unavailable");
        }
        forgetSubmission(storageKey, submission);
        setResult({ state: "recorded", receipt });
      }
    } catch {
      setResult({ state: "uncertain", submission });
    } finally {
      sending.current = false;
      reload();
    }
  }

  const blocked = !ready || result?.state === "sending" || result?.state === "uncertain";
  return {
    result,
    blocked,
    submit: (operation: Operation, input: object) => {
      if (!blocked) void send({ operation, body: JSON.stringify({ ...input, mutationKey: createMutationKey() }) });
    },
    replay: () => { if (result?.state === "uncertain") void send(result.submission); },
  };
}
