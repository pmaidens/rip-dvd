"use client";

import type { ArchiveAttempt, ArchiveRequestHistoryPage, ArchiveRequestSummary, OriginalArchiveSummary, RecoveryHistoryPage } from "@rip-dvd/application";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

import { archiveIntegrityLabel } from "../lib/archive-integrity";
import { archiveDetailHref, archiveDetailOrigin, candidateHref, inspectionHref, type ArchiveDetailKind } from "../lib/disc-inspection-navigation";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { ArchiveJobTimingDisplay } from "./archive-job-timing";
import { ArchiveSourceEvidence } from "./archive-source-evidence";
import { DetailHistoryPage, DisplayedReport, EvidenceDisclosure, ReadStatus, words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

const actionLabels: Record<string, string> = {
  cancel: "Cancel archive request",
  retry: "Retry archive",
  reconcile: "Reconcile checkpoint",
  stop: "Stop and keep archive",
  resume: "Resume Recovery",
};

function ActionAvailability({ actions }: {
  actions: readonly { name: string; eligible: boolean; reason: string | null }[];
}) {
  return <ul aria-label="Current action availability">
    {actions.map(({ name, eligible, reason }) => <li key={name}>
      {actionLabels[name] ?? words(name)}. {eligible ? "Available" : reason ?? "Unavailable"}
    </li>)}
  </ul>;
}

function AttemptFacts({ attempt }: { attempt: ArchiveAttempt }) {
  return <>
    <p className={styles.outcome}>{words(attempt.outcome)} · {words(attempt.phase)}</p>
    {attempt.startedAt && <time dateTime={attempt.startedAt}>{new Date(attempt.startedAt).toLocaleString()}</time>}
    <ArchiveJobTimingDisplay key={attempt.timing.observedAt} timing={attempt.timing} />
    {attempt.copyExtent
      ? <p>{attempt.copyExtent.processedBytes.toLocaleString()} of {attempt.copyExtent.requestedBytes.toLocaleString()} bytes processed</p>
      : attempt.progressBytes > 0 && <p>{attempt.progressBytes.toLocaleString()} bytes copied</p>}
  </>;
}

function RequestState({ item, archiveHref }: { item: ArchiveRequestSummary; archiveHref: (id: string) => string }) {
  const pending = item.status === "cancellation_requested";
  return <section className={styles.panel} aria-label="Archive Request state">
    <h2>{item.label || "Unlabelled disc"}</h2>
    <p className={styles.outcome} role="status">{pending ? "Cancellation in progress" : words(item.status)}</p>
    {item.waiting && <p>{item.waiting.message}</p>}
    {item.savedArchiveId && <Link href={archiveHref(item.savedArchiveId)}>View Original Disc Archive</Link>}
    <ActionAvailability actions={item.availableActions} />
  </section>;
}

function ArchiveState({ item }: { item: OriginalArchiveSummary }) {
  return <section className={styles.panel} aria-label="Saved archive state">
    <h2>{item.label || "Unlabelled disc"}</h2>
    <dl className={styles.facts}>
      <div><dt>Archive Integrity</dt><dd>{archiveIntegrityLabel(item.integrity)}</dd></div>
      <div><dt>Saved</dt><dd><time dateTime={item.savedAt}>{new Date(item.savedAt).toLocaleString()}</time></dd></div>
    </dl>
  </section>;
}

function RecoveryState({ item }: { item: OriginalArchiveSummary }) {
  const { recovery, checkpoint } = item;
  return <section className={styles.panel} aria-labelledby="archive-recovery-heading">
    <h2 id="archive-recovery-heading">Archive Recovery</h2>
    {!recovery ? <p>No Archive Recovery was recorded.</p> : <>
      <dl className={styles.facts}>
        <div><dt>Current recovery status</dt><dd role="status">{words(recovery.recoveryStatus)}</dd></div>
        <div><dt>Current attempt</dt><dd>{recovery.attemptOrdinal}</dd></div>
        {recovery.sourceContinuityRisk && <div><dt>Source-Continuity Risk</dt><dd>Recorded</dd></div>}
        {recovery.pauseReason && <div><dt>Pause reason</dt><dd>{words(recovery.pauseReason)}</dd></div>}
        {recovery.faultCode && <div><dt>Fault reason</dt><dd>{recovery.faultCode}</dd></div>}
        {recovery.reconciliation && <>
          <div><dt>Checkpoint reconciliation status</dt><dd>{words(recovery.reconciliation.status)}</dd></div>
          {recovery.reconciliation.failureCode && <div><dt>Checkpoint reconciliation fault</dt><dd>{recovery.reconciliation.failureCode}</dd></div>}
        </>}
        {recovery.speedRequestResult && <div><dt>Drive speed request</dt>
          <dd>{words(recovery.speedRequestResult.mode)} · {words(recovery.speedRequestResult.outcome)}</dd>
        </div>}
      </dl>
      <ActionAvailability actions={recovery.availableActions} />
      <EvidenceDisclosure label="Recovery history">
        <DetailHistoryPage<RecoveryHistoryPage>
          url={`/api/disc-intake/history?${new URLSearchParams({ kind: "original-disc-archives", id: item.id })}`}
          label="Recovery passes" refreshable empty="No Recovery passes were recorded.">
          {({ items, retainedHistoryStartsAt }) => <>
            {retainedHistoryStartsAt !== null && retainedHistoryStartsAt > 1 && <p>Earlier passes are outside the retained history.</p>}
            <ol className={styles.items}>
              {items.map((pass) => <li className={styles.attempt} key={pass.passNumber}>
                <strong>Pass {pass.passNumber}</strong>
                <p>{words(pass.outcome)} · {words(pass.direction)}</p>
                <p>{pass.recoveredSectorCount.toLocaleString()} sectors recovered · {pass.remainingSectorCount.toLocaleString()} remaining</p>
              </li>)}
            </ol>
          </>}
        </DetailHistoryPage>
      </EvidenceDisclosure>
    </>}
    <EvidenceDisclosure label="Source and checkpoint evidence">
      {checkpoint && <p>Recorded checkpoint revision {checkpoint.revision}</p>}
      {item.checkpointAvailability === "unavailable" && <p>Recorded checkpoint identity is unavailable.</p>}
      {recovery?.verification && <p>DVD Disc Verification {words(recovery.verification.status)} at revision {recovery.verification.checkpointRevision}
        {recovery.verification.outcome && ` · ${words(recovery.verification.outcome)}`}
        {recovery.verification.current ? " · Current source and checkpoint" : " · Previous evidence"}.{" "}
        <Link href={inspectionHref(recovery.verification.discInspectionId)}>Source Disc Inspection</Link>
      </p>}
      <ArchiveSourceEvidence key={recovery?.id ?? item.id} archiveId={item.id} recoveryId={recovery?.id} summaryRevision={checkpoint?.revision} />
    </EvidenceDisclosure>
  </section>;
}

export function ArchiveRecordDetails({ id, kind }: { id: string; kind: ArchiveDetailKind }) {
  const params = useSearchParams();
  const attemptId = params.get("attempt") || undefined;
  const driveId = params.get("drive") || undefined;
  const origin = archiveDetailOrigin(params.get("from"));
  const focus = params.get("focus") || undefined;
  const routeOptions = { driveId, origin, focus };
  const subject = kind === "archive-requests" ? "Archive Request" : "Original Disc Archive";
  const read = useDiscIntakeRead<{ item: ArchiveRequestSummary | OriginalArchiveSummary }>(
    `/api/operations?${new URLSearchParams({ kind, id, view: "summary" })}`, { intervalMs: 3000 },
  );
  const item = read.value?.item;
  const heading = useRef<HTMLHeadingElement>(null);
  const reportHeading = useRef<HTMLHeadingElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    (attemptId ? reportHeading : heading).current?.focus();
  }, [id, attemptId]);

  const dashboard = origin === "overview" || origin === "discs";
  const returnPath = origin === "overview" ? "/" : "/discs";
  const returnHref = dashboard ? `${returnPath}${focus ? `?${new URLSearchParams({ focus })}` : ""}`
    : candidateHref(driveId, focus ?? `archive:${id}`);
  const returnLabel = origin === "overview" ? "Back to Overview" : "Back to Disc intake";
  return <main className={styles.details}>
    <header className={styles.header}>
      <div>
        <Link href={returnHref}>{returnLabel}</Link>
        {origin === "notifications" && <p><Link href="/settings#notifications">Notification settings</Link></p>}
        <h1 ref={heading} tabIndex={-1}>{subject}</h1>
      </div>
      <button ref={refresh} type="button" onClick={() => read.reload()}>Refresh</button>
    </header>
    <ReadStatus read={read} missing={`This ${subject} is unavailable.`} retry={() => read.reload()}
      focusTarget={refresh} unavailable={item ? "Current state is temporarily unavailable. Showing the last known state." : undefined} />

    {item && ("savedArchiveId" in item
      ? <RequestState item={item} archiveHref={(archiveId) => archiveDetailHref("original-disc-archives", archiveId, routeOptions)} />
      : <ArchiveState item={item} />)}

    {attemptId && <section className={styles.panel} aria-labelledby="archive-report-heading">
      <h2 id="archive-report-heading" ref={reportHeading} tabIndex={-1}>Attempt report</h2>
      <DisplayedReport key={attemptId} kind={kind} id={id} attemptId={attemptId}
        currentAttemptId={item && "currentAttemptId" in item ? item.currentAttemptId : undefined}
        missing={`This attempt is unavailable for the ${subject}.`} closeHref={archiveDetailHref(kind, id, routeOptions)} />
    </section>}

    {kind === "archive-requests" && read.error !== "missing" && <section className={styles.panel} aria-labelledby="archive-history-heading">
      <h2 id="archive-history-heading">Archive Job attempts</h2>
      <DetailHistoryPage<ArchiveRequestHistoryPage>
        url={`/api/disc-intake/history?${new URLSearchParams({ kind, id })}`} label="Archive Job attempts" attempts>
        {({ items, currentAttemptId }) => <ol className={styles.items}>
          {items.map((attempt) => <li className={styles.attempt} key={attempt.id}>
            <div><strong>Attempt {attempt.attemptNumber}</strong>
              {currentAttemptId === attempt.id && <span className={styles.current}>Current attempt</span>}
            </div>
            <AttemptFacts attempt={attempt} />
            {attempt.hasReport && <Link scroll={false} aria-current={attemptId === attempt.id ? "true" : undefined}
              href={archiveDetailHref(kind, id, { ...routeOptions, attemptId: attempt.id })}>View report for attempt {attempt.attemptNumber}</Link>}
          </li>)}
        </ol>}
      </DetailHistoryPage>
    </section>}

    {item && "initialJob" in item && <>
      <section className={styles.panel} aria-label="Initial Archive Job">
        <h2>Initial Archive Job</h2>
        {item.initialJob ? <>
          <p>Attempt {item.initialJob.attemptNumber}</p>
          <AttemptFacts attempt={item.initialJob} />
          <div className={styles.controls}>
            <Link href={archiveDetailHref("archive-requests", item.initialJob.archiveRequestId, routeOptions)}>View Archive Request</Link>
            {item.initialJob.discInspectionId && <Link href={inspectionHref(item.initialJob.discInspectionId, { driveId })}>View Disc Inspection</Link>}
            {item.initialJob.hasReport && <Link scroll={false}
              href={archiveDetailHref(kind, id, { ...routeOptions, attemptId: item.initialJob.id })}>View initial Archive Job report</Link>}
          </div>
        </> : <p>The initial Archive Job is unavailable.</p>}
      </section>
      <RecoveryState item={item} />
    </>}
  </main>;
}
