"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { useDiscIntakeRead, type IntakeRead } from "../lib/use-disc-intake-read";
import styles from "./disc-intake-details.module.css";

function pinAttemptPage(url: string, { pageCursor }: HistoryResult) {
  if (!pageCursor) return url;
  const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  params.set("cursor", pageCursor);
  return `${url.slice(0, url.indexOf("?"))}?${params}`;
}

export function words(code: string) {
  return code.replaceAll("_", " ");
}

export function RecoveryButton({ target, recover, children }: {
  target: RefObject<HTMLElement | null>;
  recover: () => void;
  children: ReactNode;
}) {
  const action = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const button = action.current;
    return () => {
      // A polling response can clear a focused recovery action as well.
      if (document.activeElement === button) target.current?.focus({ preventScroll: true });
    };
  }, [target]);

  return <button type="button" ref={action} onClick={() => {
    target.current?.focus({ preventScroll: true });
    recover();
  }}>{children}</button>;
}

export function ReadStatus({ read, missing, stale, unavailable, retry, startOver, focusTarget }: {
  read: IntakeRead<unknown>;
  missing: string;
  stale?: string;
  unavailable?: string;
  retry: () => void;
  startOver?: () => void;
  focusTarget: RefObject<HTMLElement | null>;
}) {
  if (read.error === "missing") return <p role="status">{missing}</p>;
  if (read.error === "stale") return <p role="status">
    {stale ?? "The evidence changed."}{" "}
    <RecoveryButton target={focusTarget} recover={startOver ?? retry}>First page</RecoveryButton>
  </p>;
  if (read.error === "temporary") return <p role="status">
    {unavailable ?? "This section is temporarily unavailable."}{" "}
    <RecoveryButton target={focusTarget} recover={retry}>Try again</RecoveryButton>
  </p>;
  return read.pending && !read.value ? <p role="status">Loading…</p> : null;
}

interface HistoryResult {
  items: readonly unknown[];
  availability: "available" | "unavailable";
  reason: string | null;
  pageCursor?: string;
  currentAttemptId?: string | null;
  headAttemptId?: string | null;
  checkpointRevision?: number | null;
  checkpointAvailability?: "available" | "not_recorded" | "unavailable";
  previousCursor: string | null;
  nextCursor: string | null;
}

export function DetailHistoryPage<T extends HistoryResult>({ url, label, attempts = false, refreshable = false, empty, renderEmpty = false, binding, children }: {
  url: string;
  label: string;
  attempts?: boolean;
  refreshable?: boolean;
  empty?: string;
  renderEmpty?: boolean;
  binding?: string;
  children: (page: T, lastKnown: boolean) => ReactNode;
}) {
  const [cursor, setCursor] = useState<string>();
  const region = useRef<HTMLDivElement>(null);
  const pageUrl = cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url;
  const read = useDiscIntakeRead<T>(pageUrl, {
    binding, ...(attempts ? { intervalMs: 3000, pinUrl: pinAttemptPage } : {}),
  });
  const page = read.value;
  const lastKnown = page !== undefined && (read.pending || read.error === "temporary");

  function firstPage() {
    if (cursor === undefined) read.reload({ refreshHead: true });
    else setCursor(undefined);
  }

  return (
    <div className={styles.collection} ref={region} role="group" tabIndex={-1} aria-label={label}>
      <ReadStatus read={read} missing="The requested record or title is unavailable."
        stale="This page no longer matches the recorded evidence." retry={() => read.reload()}
        unavailable={lastKnown ? "This section is temporarily unavailable. Showing the last known page." : undefined}
        startOver={firstPage} focusTarget={region} />
      {(attempts || refreshable) && (
        <div className={styles.controls}>
          <button type="button" onClick={firstPage}>Refresh history</button>
          {page && page.headAttemptId !== page.currentAttemptId &&
            <p role="status">A newer attempt is available. Refresh history to see it.</p>}
        </div>
      )}
      {page?.checkpointRevision != null && <p>History from checkpoint revision {page.checkpointRevision}</p>}
      {page?.checkpointAvailability === "unavailable" && <p>Checkpoint identity is unavailable.</p>}
      {page?.reason && (
        <div className={styles.controls}>
          <p role="status">{page.reason}</p>
          <RecoveryButton target={region} recover={() => read.reload()}>Check for evidence</RecoveryButton>
        </div>
      )}
      {page?.availability === "available" && (page.items.length > 0 || renderEmpty ? children(page, lastKnown) :
        <p>{empty ?? `No ${label.toLowerCase()} recorded.`}</p>)}
      {(page?.previousCursor || page?.nextCursor || cursor) && (
        <div className={styles.controls} role="group" aria-label={`Page ${label.toLowerCase()}`}>
          <button type="button" aria-disabled={!page?.previousCursor} onClick={() => {
            if (page?.previousCursor) setCursor(page.previousCursor);
          }}>Previous page</button>
          <button type="button" aria-disabled={!page?.nextCursor} onClick={() => {
            if (page?.nextCursor) setCursor(page.nextCursor);
          }}>Next page</button>
        </div>
      )}
    </div>
  );
}

export function EvidenceDisclosure({ label, children, initiallyOpen = false }: {
  label: string; children: ReactNode; initiallyOpen?: boolean;
}) {
  const [opened, setOpened] = useState(initiallyOpen);
  return (
    <details open={initiallyOpen} className={styles.disclosure} onToggle={(event) => {
      if (event.currentTarget.open) setOpened(true);
    }}>
      <summary>{label}</summary>
      {opened && children}
    </details>
  );
}

interface ReportResult {
  attempt: { attemptNumber: number; id: string };
  reason: string | null;
  text: string | null;
}

export function DisplayedReport({ kind, id, attemptId, currentAttemptId, closeHref, missing }: {
  kind: "disc-inspections" | "archive-requests" | "original-disc-archives";
  id: string;
  attemptId: string;
  currentAttemptId?: string | null;
  closeHref: string;
  missing: string;
}) {
  const params = new URLSearchParams({ kind, id, attemptId });
  const read = useDiscIntakeRead<ReportResult>(`/api/disc-intake/report?${params}`);
  const [copyStatus, setCopyStatus] = useState("");
  const reportText = useRef<HTMLPreElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const report = read.value;
  const text = report?.text;

  async function copyReport() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("Report copied.");
    } catch {
      const element = reportText.current;
      if (!element) return;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
      setCopyStatus("Clipboard access is unavailable. Select and copy the report text.");
    }
  }

  return (
    <div className={styles.collection} ref={region} role="group" tabIndex={-1} aria-label="Attempt report evidence">
      <Link href={closeHref} scroll={false}>Close report</Link>
      <ReadStatus read={read} missing={missing}
        retry={() => read.reload()} focusTarget={region} />
      {report && (
        <>
          <p>
            Attempt {report.attempt.attemptNumber}
            {currentAttemptId ? currentAttemptId === report.attempt.id ? " · Current attempt" : " · Previous attempt" : ""}
          </p>
          {report.reason && (
            <div className={styles.controls}>
              <p role="status">{report.reason}</p>
              <RecoveryButton target={region} recover={() => read.reload()}>Check for report</RecoveryButton>
            </div>
          )}
          {text && (
            <>
              <div className={styles.controls}>
                <button type="button" onClick={() => void copyReport()}>Copy report</button>
                <span role="status">{copyStatus}</span>
              </div>
              <pre ref={reportText} tabIndex={0} aria-label="Selectable report text">{text}</pre>
            </>
          )}
        </>
      )}
    </div>
  );
}
