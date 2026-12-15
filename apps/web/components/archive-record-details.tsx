"use client";

import type { ArchiveAttempt, ArchiveRequestHistoryPage, ArchiveRequestSummary, OriginalArchiveSummary, RecoveryHistoryPage } from "@rip-dvd/application";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { archiveIntegrityLabel } from "../lib/archive-integrity";
import { archiveDetailHref, archiveDetailOptions, archiveReviewHref, intakeHref, inspectionHref, type ArchiveDetailKind } from "../lib/disc-inspection-navigation";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { ArchiveJobTimingDisplay } from "./archive-job-timing";
import { ArchiveRecoveryControls } from "./archive-recovery-controls";
import { ArchiveSourceEvidence } from "./archive-source-evidence";
import { DiscCatalogLink, IdentifyCatalogDisc } from "./disc-catalog-controls";
import { DetailHistoryPage, DisplayedReport, EvidenceDisclosure, ReadStatus, words } from "./disc-intake-detail-evidence";
import { DiscIntakeActions } from "./disc-intake-actions";
import { RecoverySourceActions } from "./recovery-source-actions";
import styles from "./disc-intake-details.module.css";

const actionLabels: Record<string, string> = {
  cancel: "Cancel archive request",
  retry: "Retry archive",
  stop: "Stop and keep archive",
  resume: "Resume Recovery",
};

function ActionAvailability({ actions, lastKnown }: {
  actions: readonly { name: string; eligible: boolean; reason: string | null }[];
  lastKnown: boolean;
}) {
  const label = lastKnown ? "Last known action availability" : "Current action availability";
  return <>
    {lastKnown && <p>{label}</p>}
    <ul aria-label={label}>
      {actions.map(({ name, eligible, reason }) => <li key={name}>
        {actionLabels[name] ?? words(name)}. {eligible ? "Available" : reason ?? "Unavailable"}
      </li>)}
    </ul>
  </>;
}

function AttemptFacts({ attempt, lastKnown }: { attempt: ArchiveAttempt; lastKnown: boolean }) {
  return <>
    <p className={styles.outcome}>{words(attempt.outcome)} · {words(attempt.phase)}</p>
    {attempt.startedAt && <time dateTime={attempt.startedAt}>{new Date(attempt.startedAt).toLocaleString()}</time>}
    <ArchiveJobTimingDisplay key={attempt.timing.observedAt} timing={attempt.timing} provisional={lastKnown} />
    {attempt.copyExtent
      ? <p>{attempt.copyExtent.processedBytes.toLocaleString()} of {attempt.copyExtent.requestedBytes.toLocaleString()} bytes processed</p>
      : attempt.progressBytes > 0 && <p>{attempt.progressBytes.toLocaleString()} bytes copied</p>}
  </>;
}

function RequestState({ item, archiveHref, lastKnown }: {
  item: ArchiveRequestSummary;
  archiveHref: (id: string) => string;
  lastKnown: boolean;
}) {
  const pending = item.status === "cancellation_requested";
  return <section className={styles.panel} aria-label="Archive Request state">
    <h2>{item.label || "Unlabelled disc"}</h2>
    <p className={styles.outcome} role="status">{pending ? "Cancellation in progress" : words(item.status)}</p>
    {item.waiting && <p>{item.waiting.message}</p>}
    {item.savedArchiveId && <Link href={archiveHref(item.savedArchiveId)}>View Original Disc Archive</Link>}
    <ActionAvailability actions={item.availableActions} lastKnown={lastKnown} />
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

function RecoveryState({ item, lastKnown, refreshRevision, onSettled, refresh, href, inspectionDetails }: {
  item: OriginalArchiveSummary;
  lastKnown: boolean;
  refreshRevision: number;
  onSettled(): void;
  refresh(): void;
  href: string;
  inspectionDetails(id: string): string;
}) {
  const { recovery, checkpoint } = item;
  const heading = useRef<HTMLHeadingElement>(null);
  const [specialistPending, setSpecialistPending] = useState(false);
  const [recoveryPending, setRecoveryPending] = useState(false);
  return <section className={styles.panel} aria-labelledby="archive-recovery-heading">
    <h2 id="archive-recovery-heading" ref={heading} tabIndex={-1}>Archive Recovery</h2>
    {!recovery ? <p>No Archive Recovery was recorded.</p> : <>
      <dl className={styles.facts}>
        <div><dt>Current recovery status</dt><dd role="status">{words(recovery.recoveryStatus)}</dd></div>
        <div><dt>Current attempt</dt><dd>{recovery.attemptOrdinal}</dd></div>
        {checkpoint && <>
          <div><dt>Recorded checkpoint revision</dt><dd>{checkpoint.revision}</dd></div>
          <div><dt>Recorded Unrecovered Source</dt><dd>{checkpoint.unresolvedSectorCount.toLocaleString()} {checkpoint.unresolvedSectorCount === 1 ? "sector" : "sectors"}</dd></div>
        </>}
        {recovery.sourceContinuityRisk && <div><dt>Source-Continuity Risk</dt><dd>Recorded</dd></div>}
        {recovery.pauseReason && <div><dt>Pause reason</dt><dd>{words(recovery.pauseReason)}</dd></div>}
        {recovery.faultCode && <div><dt>Fault reason</dt><dd>{recovery.faultCode}</dd></div>}
      </dl>
      <ArchiveRecoveryControls target={{ controls: recovery.controls, label: item.label || "Unlabelled disc", href }}
        lastKnown={lastKnown} focusFallback={heading} refresh={refresh}
        competingRequestPending={specialistPending} onPendingChange={setRecoveryPending} />
      <ActionAvailability actions={recovery.availableActions.filter(({ name }) =>
        name !== "finish" && name !== "reconcile" && !recovery.controls[name].applicable)} lastKnown={lastKnown} />
      <RecoverySourceActions key={recovery.id} archiveId={item.id} recoveryId={recovery.id}
        label={item.label || "Unlabelled disc"} refreshRevision={refreshRevision} onSettled={onSettled}
        inspectionDetails={inspectionDetails} competingRequestPending={recoveryPending} onPendingChange={setSpecialistPending}
        publication={recovery.publication} finishAction={recovery.availableActions.find(action => action.name === "finish")}
        lastKnown={lastKnown} />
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
      {!recovery && checkpoint && <p>Recorded checkpoint revision {checkpoint.revision}</p>}
      {item.checkpointAvailability === "unavailable" && <p>Recorded checkpoint identity is unavailable.</p>}
      <ArchiveSourceEvidence key={recovery?.id ?? item.id} archiveId={item.id} recoveryId={recovery?.id} summaryRevision={checkpoint?.revision} />
    </EvidenceDisclosure>
  </section>;
}

export function ArchiveRecordDetails({ id, kind }: { id: string; kind: ArchiveDetailKind }) {
  const params = useSearchParams();
  const { attemptId, ...routeOptions } = archiveDetailOptions(params);
  const { driveId, origin, focus, previousCursor } = routeOptions;
  const inspectionDetails = (inspectionId: string) => inspectionHref(inspectionId, routeOptions);
  const subject = kind === "archive-requests" ? "Archive Request" : "Original Disc Archive";
  const read = useDiscIntakeRead<{ item: ArchiveRequestSummary | OriginalArchiveSummary }>(
    `/api/operations?${new URLSearchParams({ kind, id, view: "summary" })}`, { intervalMs: 3000 },
  );
  const item = read.value?.item;
  const lastKnown = !!item && (read.pending || read.error === "temporary");
  const currentRequest = item && "currentAttemptId" in item && !lastKnown ? item : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const reportHeading = useRef<HTMLHeadingElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  function refreshRecovery() {
    read.reload();
    setRefreshRevision((revision) => revision + 1);
  }

  useEffect(() => {
    (attemptId ? reportHeading : heading).current?.focus();
  }, [id, attemptId]);
  const hasArchiveDetails = item !== undefined && "initialJob" in item;
  useEffect(() => {
    if (hasArchiveDetails && window.location.hash === "#archive-recovery-heading") {
      document.getElementById("archive-recovery-heading")?.focus();
    }
  }, [hasArchiveDetails]);

  const dashboard = origin === "overview" || origin === "discs";
  const returnPath = origin === "overview" ? "/" : "/discs/activity";
  const intakeFocus = focus ?? `archive:${id}`;
  const archiveId = item && ("savedArchiveId" in item ? item.savedArchiveId : item.id);
  const returnHref = dashboard ? `${returnPath}${focus ? `?${new URLSearchParams({ focus })}` : ""}`
    : intakeHref(driveId, intakeFocus, previousCursor);
  const returnLabel = origin === "overview" ? "Back to Overview"
    : origin === "discs" ? "Back to Archive activity" : "Back to Disc intake";
  return <main className={styles.details}>
    <header className={styles.header}>
      <div>
        <Link href={returnHref}>{returnLabel}</Link>
        {origin === "notifications" && <p><Link href="/settings#notifications">Notification settings</Link></p>}
        <h1 ref={heading} tabIndex={-1}>{subject}</h1>
      </div>
      <button ref={refresh} type="button" onClick={refreshRecovery}>Refresh</button>
    </header>
    <ReadStatus read={read} missing={`This ${subject} is unavailable.`} retry={() => read.reload()}
      focusTarget={refresh} unavailable={item ? "Current state is temporarily unavailable. Showing the last known state." : undefined} />

    {item && ("savedArchiveId" in item
      ? <RequestState item={item} lastKnown={lastKnown} archiveHref={(archiveId) => archiveDetailHref("original-disc-archives", archiveId, routeOptions)} />
      : <ArchiveState item={item} />)}

    {item && (item.identificationAction || archiveId) && <div className={styles.controls}>
      {item.identificationAction && <IdentifyCatalogDisc id={item.identificationAction.discRecordId} label={item.label}
        editing={item.identificationAction.action === "edit"} intake={{ driveId, refresh: read.reload }} />}
      <DiscCatalogLink cataloging={item.cataloging} driveId={driveId} />
      {archiveId && <Link href={archiveReviewHref(archiveId, {
        ...routeOptions, attemptId: kind === "original-disc-archives" ? attemptId : undefined,
      })}>Open Archive Review</Link>}
    </div>}

    {kind === "archive-requests" && <DiscIntakeActions
      actions={item && "savedArchiveId" in item ? item.intakeActions.filter((action) =>
        action.operation !== "investigate_problem" || action.attemptId !== attemptId) : []}
      scope={`request:${id}`} label={item?.label ?? null} driveId={driveId} lastKnown={lastKnown}
      reportHref={({ attemptId }) => archiveDetailHref(kind, id, { ...routeOptions, attemptId })}
      returnOptions={{ origin, focus: dashboard ? focus : intakeFocus, previousCursor }}
      refresh={() => read.reload()} focusFallback={() => heading.current} />}

    {attemptId && <section className={styles.panel} aria-labelledby="archive-report-heading">
      <h2 id="archive-report-heading" ref={reportHeading} tabIndex={-1}>Attempt report</h2>
      <DisplayedReport key={attemptId} kind={kind} id={id} attemptId={attemptId}
        currentAttemptId={currentRequest?.currentAttemptId}
        missing={`This attempt is unavailable for the ${subject}.`} closeHref={archiveDetailHref(kind, id, routeOptions)} />
    </section>}

    {kind === "archive-requests" && read.error !== "missing" && <section className={styles.panel} aria-labelledby="archive-history-heading">
      <h2 id="archive-history-heading">Archive Job attempts</h2>
      <DetailHistoryPage<ArchiveRequestHistoryPage>
        url={`/api/disc-intake/history?${new URLSearchParams({ kind, id })}`} label="Archive Job attempts" attempts>
        {({ items, currentAttemptId, observedAt }, historyLastKnown) => {
          const latestId = currentRequest && currentRequest.observedAt >= observedAt
            ? currentRequest.currentAttemptId : currentAttemptId;
          return <ol className={styles.items}>
            {items.map((attempt) => <li className={styles.attempt} key={attempt.id}>
              <div><strong>Attempt {attempt.attemptNumber}</strong>
                {latestId === attempt.id && <span className={styles.current}>
                  {historyLastKnown && !currentRequest ? "Last known current attempt" : "Current attempt"}
                </span>}
              </div>
              <AttemptFacts attempt={attempt} lastKnown={historyLastKnown} />
              {attempt.hasReport && <Link scroll={false} aria-current={attemptId === attempt.id ? "true" : undefined}
                href={archiveDetailHref(kind, id, { ...routeOptions, attemptId: attempt.id })}>View report for attempt {attempt.attemptNumber}</Link>}
            </li>)}
          </ol>;
        }}
      </DetailHistoryPage>
    </section>}

    {item && "initialJob" in item && <>
      <section className={styles.panel} aria-label="Initial Archive Job">
        <h2>Initial Archive Job</h2>
        {item.initialJob ? <>
          <p>Attempt {item.initialJob.attemptNumber}</p>
          <AttemptFacts attempt={item.initialJob} lastKnown={lastKnown} />
          <div className={styles.controls}>
            <Link href={archiveDetailHref("archive-requests", item.initialJob.archiveRequestId, routeOptions)}>View Archive Request</Link>
            {item.initialJob.discInspectionId && <Link href={inspectionDetails(item.initialJob.discInspectionId)}>View Disc Inspection</Link>}
            {item.initialJob.hasReport && <Link scroll={false}
              href={archiveDetailHref(kind, id, { ...routeOptions, attemptId: item.initialJob.id })}>View initial Archive Job report</Link>}
          </div>
        </> : <p>The initial Archive Job is unavailable.</p>}
      </section>
      <RecoveryState key={item.id} item={item} lastKnown={lastKnown} refreshRevision={refreshRevision} onSettled={read.reload}
        refresh={refreshRecovery} href={archiveDetailHref(kind, id, routeOptions)} inspectionDetails={inspectionDetails} />
    </>}
  </main>;
}
