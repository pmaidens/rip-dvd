"use client";

import type {
  DiscInspectionHistoryItem,
  DiscInspectionHistoryPage,
  DiscInspectionSummary,
} from "@rip-dvd/application";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";

import { candidateHref, inspectionHref, inspectionReturnFocus } from "../lib/disc-inspection-navigation";
import { formatDuration } from "../lib/display-value";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { DiscCatalogLink, IdentifyCatalogDisc } from "./disc-catalog-controls";
import { DetailHistoryPage, DisplayedReport, EvidenceDisclosure, ReadStatus, words } from "./disc-intake-detail-evidence";
import { DiscIntakeActions } from "./disc-intake-actions";
import styles from "./disc-intake-details.module.css";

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

function HistoryPage<C extends HistoryCollection>({ id, collection, title, children }: {
  id: string;
  collection: C;
  title?: number;
  children: (page: DiscInspectionHistoryPage<C>) => ReactNode;
}) {
  return <DetailHistoryPage url={historyUrl(id, collection, title)} label={labels[collection]}
    attempts={collection === "attempts"}>{children}</DetailHistoryPage>;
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
  const read = useDiscIntakeRead<{ item: DiscInspectionSummary }>(`/api/operations?${summaryQuery}`, { intervalMs: 3000 });
  const item = read.value?.item;
  const focus = params.get("focus") ?? undefined;
  const returnFocus = focus ?? inspectionReturnFocus(id, triggeringAttemptId);
  const previousCursor = params.get("previousCursor") ?? undefined;
  const driveId = params.get("drive") || (focus?.startsWith("previous:") ? undefined : item?.opticalDriveId);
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
          <Link href={candidateHref(driveId, returnFocus, previousCursor)}>Back to Disc intake</Link>
          <h1 ref={heading} tabIndex={-1}>Disc Inspection</h1>
        </div>
        <button type="button" ref={refreshButton} onClick={() => read.reload()}>Refresh</button>
      </header>

      <ReadStatus read={read} missing="This Disc Inspection is unavailable." retry={() => read.reload()}
        focusTarget={refreshButton}
        unavailable={item ? "Current state is temporarily unavailable. Showing the last known state." : undefined} />
      {item && <InspectionState item={item} />}
      {item?.identificationAction && <div className={styles.controls}>
        <IdentifyCatalogDisc id={item.identificationAction.discRecordId} label={item.volumeLabel}
          editing={item.identificationAction.action === "edit"} intake={{
            driveId, inspectionId: id, refresh: read.reload,
            driveMessage: item.isCurrent ? "" : "This inspection is from a previous insertion. You can still save on its Disc Record.",
          }} />
        <DiscCatalogLink cataloging={item.cataloging} driveId={driveId} />
      </div>}
      <DiscIntakeActions actions={item?.intakeActions.filter((action) =>
        action.operation !== "investigate_problem" || action.attemptId !== attemptId) ?? []} scope={`inspection:${id}`}
        label={item?.volumeLabel ?? null} driveId={driveId} lastKnown={read.pending || !!read.error}
        reportHref={({ attemptId }) => inspectionHref(id, { driveId, triggeringAttemptId, focus, previousCursor, attemptId })}
        returnOptions={{ focus: returnFocus, previousCursor }}
        refresh={() => read.reload()} focusFallback={() => heading.current} />

      {attemptId && (
        <section className={styles.panel} aria-labelledby="inspection-report-heading">
          <h2 id="inspection-report-heading" ref={reportHeading} tabIndex={-1}>Attempt report</h2>
          <DisplayedReport key={attemptId} kind="disc-inspections" missing="This attempt is unavailable for the Disc Inspection." id={id} attemptId={attemptId}
            currentAttemptId={item?.currentAttemptId} closeHref={inspectionHref(id, { driveId, triggeringAttemptId, focus, previousCursor })} />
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
                          <Link href={inspectionHref(id, {
                            driveId, attemptId: attempt.id, triggeringAttemptId, focus, previousCursor,
                          })} scroll={false}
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
