"use client";

import type {
  DiscInspectionHistoryItem,
  DiscInspectionHistoryPage,
  DiscInspectionReport,
  DiscInspectionSummary,
} from "@rip-dvd/application";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { candidateHref, inspectionHref, inspectionReturnFocus } from "../lib/disc-inspection-navigation";
import { formatDuration } from "../lib/display-value";
import { useDiscInspectionRead, type InspectionRead } from "../lib/use-disc-inspection-read";
import styles from "./disc-inspection-details.module.css";

type HistoryCollection = DiscInspectionHistoryPage["collection"];

const labels = {
  attempts: "Attempt history",
  titles: "Titles",
  chapters: "Chapters",
  audio: "Audio streams",
  subtitles: "Subtitle streams",
};

function historyUrl(id: string, collection: HistoryCollection, title?: number, cursor?: string) {
  const params = new URLSearchParams({ kind: "disc-inspections", id, collection });
  if (title !== undefined) params.set("title", String(title));
  if (cursor !== undefined) params.set("cursor", cursor);
  return `/api/disc-intake/history?${params}`;
}

function pinAttemptPage(url: string, { pageCursor }: DiscInspectionHistoryPage) {
  if (!pageCursor) return url;
  const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  params.set("cursor", pageCursor);
  return `/api/disc-intake/history?${params}`;
}

function words(code: string) {
  return code.replaceAll("_", " ");
}

function RecoveryButton({ target, recover, children }: {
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

function ReadStatus({ read, missing, stale, unavailable, retry, startOver, focusTarget }: {
  read: InspectionRead<unknown>;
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

function HistoryPage<C extends HistoryCollection>({ id, collection, title, children }: {
  id: string;
  collection: C;
  title?: number;
  children: (page: DiscInspectionHistoryPage<C>) => ReactNode;
}) {
  const [cursor, setCursor] = useState<string>();
  const region = useRef<HTMLDivElement>(null);
  const read = useDiscInspectionRead<DiscInspectionHistoryPage<C>>(
    historyUrl(id, collection, title, cursor),
    collection === "attempts" ? { intervalMs: 3000, pinUrl: pinAttemptPage } : undefined,
  );
  const page = read.value;

  function firstPage() {
    if (cursor === undefined) read.reload({ refreshHead: true });
    else setCursor(undefined);
  }

  return (
    <div className={styles.collection} ref={region} role="group" tabIndex={-1} aria-label={labels[collection]}>
      <ReadStatus read={read} missing="The requested record or title is unavailable."
        stale="This page no longer matches the recorded evidence." retry={() => read.reload()}
        startOver={firstPage} focusTarget={region} />
      {collection === "attempts" && (
        <div className={styles.controls}>
          <button type="button" onClick={firstPage}>Refresh history</button>
          {page && page.headAttemptId !== page.currentAttemptId &&
            <p role="status">A newer attempt is available. Refresh history to see it.</p>}
        </div>
      )}
      {page?.reason && (
        <div className={styles.controls}>
          <p role="status">{page.reason}</p>
          <RecoveryButton target={region} recover={() => read.reload()}>Check for evidence</RecoveryButton>
        </div>
      )}
      {page?.availability === "available" && (page.items.length > 0 ? children(page) :
        <p>No {labels[collection].toLowerCase()} recorded.</p>)}
      {(page?.previousCursor || page?.nextCursor || cursor) && (
        <div className={styles.controls} role="group" aria-label={`Page ${labels[collection].toLowerCase()}`}>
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

function EvidenceDisclosure({ label, children }: { label: string; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  return (
    <details className={styles.disclosure} onToggle={(event) => {
      if (event.currentTarget.open) setOpened(true);
    }}>
      <summary>{label}</summary>
      {opened && children}
    </details>
  );
}

function TitleEvidence({ id, title }: { id: string; title: DiscInspectionHistoryItem<"titles"> }) {
  const titleFacts = [
    title.durationSeconds === null ? null : formatDuration(title.durationSeconds),
    title.chapterCount === null ? null : `${title.chapterCount} chapters`,
  ].filter(Boolean);
  return (
    <EvidenceDisclosure label={`Title ${title.number}`}>
      {titleFacts.length > 0 && <p>{titleFacts.join(" · ")}</p>}
      {(["chapters", "audio", "subtitles"] as const).map((collection) => (
        <EvidenceDisclosure key={collection} label={labels[collection]}>
          <HistoryPage id={id} collection={collection} title={title.number}>
            {({ items }) => (
              <ul className={styles.evidenceItems}>
                {items.map((entry) => "number" in entry ? (
                  <li key={entry.number}>Chapter {entry.number}</li>
                ) : (
                  <li key={entry.id}>
                    {[`Stream ${entry.id}`, entry.language ?? entry.languageCode,
                      "format" in entry ? entry.format : null,
                      "channels" in entry ? `${entry.channels} channels` : null,
                      "content" in entry ? entry.content : null,
                    ].filter(Boolean).join(" · ")}
                  </li>
                ))}
              </ul>
            )}
          </HistoryPage>
        </EvidenceDisclosure>
      ))}
    </EvidenceDisclosure>
  );
}

function TechnicalEvidence({ id }: { id: string }) {
  return (
    <EvidenceDisclosure label="Technical evidence">
      <HistoryPage id={id} collection="titles">
        {({ items: titles }) => (
          <ul className={styles.items}>
            {titles.map((title) => (
              <li key={title.number}><TitleEvidence id={id} title={title} /></li>
            ))}
          </ul>
        )}
      </HistoryPage>
    </EvidenceDisclosure>
  );
}

function DisplayedReport({ id, attemptId, currentAttemptId, closeHref }: {
  id: string;
  attemptId: string;
  currentAttemptId?: string;
  closeHref: string;
}) {
  const params = new URLSearchParams({ kind: "disc-inspections", id, attemptId });
  const read = useDiscInspectionRead<DiscInspectionReport>(`/api/disc-intake/report?${params}`);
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
      <ReadStatus read={read} missing="This attempt is unavailable for the Disc Inspection."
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

function InspectionState({ item }: { item: DiscInspectionSummary }) {
  const retryWaiting = item.isCurrent && item.status === "running" && item.phase === "retry_wait";
  const status = item.retryRequested ? "Retry requested" :
    retryWaiting ? "Inspection retry waiting" : words(item.status);
  return (
    <>
      {item.volumeLabel && <p className={styles.discLabel}>{item.volumeLabel}</p>}
      <dl className={styles.facts}>
        <div><dt>Status</dt><dd role="status">{status}</dd></div>
        <div><dt>Phase</dt><dd>{words(item.phase)}</dd></div>
        <div><dt>Optical Drive</dt><dd>{item.driveName ?? "Optical Drive"}</dd></div>
        <div><dt>Drive association</dt><dd>{item.isCurrent ? "Current insertion" : "Previous insertion"}</dd></div>
        {item.bytesHashed !== null && (
          <div><dt>Read</dt><dd>{item.bytesHashed.toLocaleString()} bytes</dd></div>
        )}
      </dl>
    </>
  );
}

export function DiscInspectionDetails({ id }: { id: string }) {
  const params = useSearchParams();
  const attemptId = params.get("attempt");
  const triggeringAttemptId = params.get("fromAttempt") ?? undefined;
  const summaryQuery = new URLSearchParams({ kind: "disc-inspections", id, view: "summary" });
  const read = useDiscInspectionRead<{ item: DiscInspectionSummary }>(`/api/operations?${summaryQuery}`, { intervalMs: 3000 });
  const item = read.value?.item;
  const driveId = params.get("drive") || item?.opticalDriveId;
  const refreshButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reportHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    (attemptId ? reportHeading : heading).current?.focus();
  }, [id, attemptId]);

  return (
    <main className={styles.details}>
      <header className={styles.header}>
        <div>
          <Link href={candidateHref(driveId, inspectionReturnFocus(id, triggeringAttemptId))}>Back to Disc intake</Link>
          <h1 ref={heading} tabIndex={-1}>Disc Inspection</h1>
        </div>
        <button type="button" ref={refreshButton} onClick={() => read.reload()}>Refresh</button>
      </header>

      <ReadStatus read={read} missing="This Disc Inspection is unavailable." retry={() => read.reload()}
        focusTarget={refreshButton}
        unavailable={item ? "Current state is temporarily unavailable. Showing the last known state." : undefined} />
      {item && <InspectionState item={item} />}

      {attemptId && (
        <section className={styles.panel} aria-labelledby="inspection-report-heading">
          <h2 id="inspection-report-heading" ref={reportHeading} tabIndex={-1}>Attempt report</h2>
          <DisplayedReport key={attemptId} id={id} attemptId={attemptId}
            currentAttemptId={item?.currentAttemptId} closeHref={inspectionHref(id, { driveId, triggeringAttemptId })} />
        </section>
      )}

      {read.error !== "missing" && (
        <>
          <section className={styles.panel} aria-labelledby="inspection-history-heading">
            <h2 id="inspection-history-heading">Attempt history</h2>
            <HistoryPage id={id} collection="attempts">
              {({ items: attempts, currentAttemptId }) => (
                <ol className={styles.items}>
                  {attempts.map((attempt) => {
                    const current = attempt.id === currentAttemptId;
                    return (
                      <li className={styles.attempt} key={attempt.id}>
                        <div>
                          <strong>Attempt {attempt.attemptNumber}</strong>
                          {current && <span className={styles.current}>Current attempt</span>}
                        </div>
                        <p className={styles.outcome}>{words(attempt.outcome)}
                          {" · "}{words(attempt.phase)}</p>
                        {attempt.progress && <p>
                          Read {attempt.progress.bytesHashed.toLocaleString()}
                          {attempt.progress.totalBytes !== null && ` of ${attempt.progress.totalBytes.toLocaleString()}`} bytes
                        </p>}
                        <time dateTime={attempt.startedAt}>{new Date(attempt.startedAt).toLocaleString()}</time>
                        {attempt.hasReport ? (
                          <Link href={inspectionHref(id, { driveId, attemptId: attempt.id, triggeringAttemptId })} scroll={false}
                            aria-current={attemptId === attempt.id ? "true" : undefined}>
                            View report for attempt {attempt.attemptNumber}
                          </Link>
                        ) : (attempt.outcome === "failed" || attempt.outcome === "aborted" || attempt.outcome === "interrupted") && (
                          <p>Report unavailable</p>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
            </HistoryPage>
          </section>
          <section className={styles.panel} aria-label="Technical evidence">
            <TechnicalEvidence id={id} />
          </section>
        </>
      )}
    </main>
  );
}
