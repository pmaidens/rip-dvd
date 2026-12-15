"use client";

import type { ArchiveReview, ArchiveReviewDamage, ArchiveReviewHistory, ArchiveReviewPreview, RecoveryHistoryPage } from "@rip-dvd/application";
import type { ArchivePlaybackPath, ArchivePlaybackRequest } from "@rip-dvd/data-access";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { archiveIntegrityLabel } from "../lib/archive-integrity";
import { archiveDetailHref, archiveDetailOptions, archiveReviewHref, archiveReviewReturnFocus, intakeHref } from "../lib/disc-inspection-navigation";
import { playbackLabel } from "../lib/display-value";
import { createMutationKey } from "../lib/mutation-key";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { ArchiveReviewSavedRescue } from "./archive-review-saved-rescue";
import { ArchiveReviewCompletion } from "./archive-review-completion";
import { ArchiveReviewDamageDecision, DamageDecisionPaths } from "./archive-review-damage-decision";
import { submitRearchiveRequest } from "../lib/rearchive-request";
import { ArchiveBoundaryDescription } from "./archive-boundary-description";
import { ArchiveIntegrityDescription } from "./archive-integrity-description";
import { ArchiveReviewRearchive } from "./archive-review-rearchive";
import { DecisionRejection, postDecision } from "./archive-review-request";
import { TitleDamageAssessmentEvidence } from "./title-damage-assessment-evidence";
import { DamagePreviewReview } from "./damage-preview-review";
import { DetailHistoryPage, EvidenceDisclosure, ReadStatus, words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

const actionLabels = { archive_only: "Keep archive only", reopen: "Reopen Archive Review" };
const outcomeLabels = { needs_review: "Open", archive_only: "Archive only", reviewed_with_selections: "Reviewed with selections" };

function Reasons({ reasons }: { reasons: readonly { code: string; message: string }[] }) {
  return reasons.length > 0 && <ul className={styles.evidenceItems}>
    {reasons.map(({ code, message }) => <li key={`${code}:${message}`}>{message}</li>)}
  </ul>;
}

type ChoicePreview = Extract<ArchiveReviewPreview, { action: "archive_only" | "reopen" }>;
type Decision = Pick<ChoicePreview, "action" | "expected" | "previewToken">;
type PendingDecision = Decision & { mutationKey: string };

function ReviewDecision({ api, review, refresh, stale }: {
  api: string; review: ArchiveReview; refresh: () => void; stale: boolean;
}) {
  const [preview, setPreview] = useState<Decision | null>(null);
  const [pending, setPending] = useState<PendingDecision | null>(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const decisionButton = useRef<HTMLButtonElement>(null);
  const pendingButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const action = review.review.outcome === "archive_only" ? "reopen" : "archive_only";
  const available = review.actions.find((item) => item.action === action);
  const shownAction = pending?.action ?? preview?.action;

  async function start() {
    setWorking(true);
    setFeedback("");
    try {
      const result = await postDecision<ChoicePreview>(`${api}/preview`, { action, expected: review.expected });
      if (!result.previewToken) {
        setFeedback(result.blockingReasons.map(({ message }) => message).join(" "));
        refresh();
        return;
      }
      setPreview({ action, expected: result.expected, previewToken: result.previewToken });
      dialog.current?.showModal();
    } catch (error) {
      setFeedback(error instanceof DecisionRejection ? error.message : "The decision preview is unavailable. Try again.");
      refresh();
    } finally {
      setWorking(false);
    }
  }

  async function commit(input: PendingDecision) {
    setPending(input);
    setWorking(true);
    setFeedback("");
    try {
      await postDecision(`${api}/decisions`, { ...input, acknowledge: true });
      setPending(null);
      setPreview(null);
      setFeedback(input.action === "archive_only" ? "Archive-only decision recorded." : "Archive Review reopened.");
      dialog.current?.close();
      refresh();
    } catch (error) {
      if (error instanceof DecisionRejection) {
        setPending(null);
        setPreview(null);
        setFeedback(error.message);
        dialog.current?.close();
        refresh();
      } else {
        setFeedback("The outcome is unconfirmed. Retry the same decision to check whether it was saved.");
      }
    } finally {
      setWorking(false);
    }
  }

  return <section className={styles.panel} aria-labelledby="archive-review-decision">
    <h2 id="archive-review-decision" ref={heading} tabIndex={-1}>Review decision</h2>
    <p>{outcomeLabels[review.review.outcome]}</p>
    {available?.available
      ? <button type="button" ref={decisionButton} disabled={stale || working || pending !== null} onClick={() => void start()}>{actionLabels[action]}</button>
      : <Reasons reasons={available?.reasons ?? []} />}
    {pending && <button type="button" ref={pendingButton} disabled={working} onClick={() => dialog.current?.showModal()}>Resolve pending decision</button>}
    {feedback && !pending && <p role="status">{feedback}</p>}
    <dialog ref={dialog} className={styles.sourceDialog} aria-labelledby="archive-review-confirm"
      onCancel={(event) => { if (working) event.preventDefault(); }}
      onClose={() => {
        setPreview(null);
        requestAnimationFrame(() => {
          const target = pendingButton.current ?? decisionButton.current;
          if (target && !target.disabled) target.focus();
          else heading.current?.focus();
        });
      }}>
      {shownAction && <>
        <h2 id="archive-review-confirm">{actionLabels[shownAction]}</h2>
        <p>{shownAction === "archive_only"
          ? "Keep the saved archive and block fresh Encoding from this source. Damage acceptance requires its own review."
          : "Open this saved source for review again. Cataloging stays as it is."}</p>
        {feedback && pending && <p role="status">{feedback}</p>}
        <div className={styles.controls}>
          {pending
            ? <>
              <button type="button" disabled={working} onClick={() => dialog.current?.close()}>Close</button>
              <button type="button" disabled={working} onClick={() => void commit(pending)}>Retry same decision</button>
            </>
            : <>
              <button type="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
              <button type="button" disabled={working || !preview} onClick={() => {
                if (preview) void commit({ ...preview, mutationKey: createMutationKey() });
              }}>Confirm decision</button>
            </>}
        </div>
      </>}
    </dialog>
  </section>;
}

function inspectedSelection(item: ArchiveReview["binding"]["items"][number]) {
  if (item.inspectedTitleNumber === null) return "Inspected title unavailable";
  const source = item.mapping.source;
  const chapters = source.kind === "chapter_range" ? `, chapters ${source.chapterStart} to ${source.chapterEnd}` : "";
  return `Inspected title ${item.inspectedTitleNumber}${chapters}`;
}

function PlaybackBindings({ api, review, stale, refresh }: {
  api: string; review: ArchiveReview; stale: boolean; refresh: () => void;
}) {
  type Preview = { request: ArchivePlaybackRequest & { previewToken: string }; media: string; inspected: string };
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  async function start(item: ArchiveReview["binding"]["items"][number], playback: ArchivePlaybackPath, button: HTMLButtonElement) {
    trigger.current = button;
    setWorking(true);
    setFeedback("");
    const request = { action: "bind_playback" as const, expected: review.expected, mappingId: item.mapping.mappingId, playback };
    try {
      const result = await postDecision<Extract<ArchiveReviewPreview, { action: "bind_playback" }>>(`${api}/preview`, request);
      if (!result.previewToken) {
        setFeedback(result.blockingReasons.map(({ message }) => message).join(" "));
        refresh();
        return;
      }
      setPreview({ request: { ...request, previewToken: result.previewToken },
        media: item.mediaTitle ?? item.mapping.label ?? words(item.mapping.role), inspected: inspectedSelection(item) });
      dialog.current?.showModal();
    } catch (error) {
      setFeedback(error instanceof DecisionRejection ? error.message : "The playback preview is unavailable. Try again.");
      refresh();
    } finally {
      setWorking(false);
    }
  }

  async function confirm(plan: Preview) {
    const mutationKey = pendingKey ?? createMutationKey();
    setPendingKey(mutationKey);
    setWorking(true);
    setFeedback("");
    try {
      await postDecision(`${api}/decisions`, { ...plan.request, mutationKey, acknowledge: true });
      setPendingKey(null);
      setPreview(null);
      setFeedback("Playback binding recorded.");
      dialog.current?.close();
      refresh();
    } catch (error) {
      if (error instanceof DecisionRejection) {
        setPendingKey(null);
        setPreview(null);
        setFeedback(error.message);
        dialog.current?.close();
        refresh();
      } else {
        setFeedback("The outcome is unconfirmed. Retry the same binding to check whether it was saved.");
      }
    } finally {
      setWorking(false);
    }
  }

  return <>
    <h3 ref={heading} tabIndex={-1}>Playback selections</h3>
    <ol className={styles.items}>
      {review.binding.items.map((item) => <li key={item.mapping.mappingId} className={styles.attempt}>
        <strong>{item.mediaTitle ?? item.mapping.label ?? words(item.mapping.role)}</strong>
        <p>{inspectedSelection(item)}</p>
        <p>{item.playback ? playbackLabel(item.playback) : "Playback unresolved"}</p>
        {item.reviewed && <p className={styles.current}>Binding reviewed</p>}
        <Reasons reasons={item.readinessReasons} />
        {item.candidates.map(({ playback, proof }) => <button key={JSON.stringify([proof, playback])} type="button"
          disabled={stale || working || pendingKey !== null}
          onClick={(event) => void start(item, playback, event.currentTarget)}>
          Review binding for {playbackLabel(playback)}
        </button>)}
      </li>)}
    </ol>
    {feedback && !pendingKey && <p role="status">{feedback}</p>}
    {pendingKey && <button type="button" disabled={working} onClick={() => dialog.current?.showModal()}>Resolve pending binding</button>}
    <dialog aria-labelledby="archive-playback-confirm" ref={dialog} className={styles.sourceDialog}
      onCancel={(event) => { if (working) event.preventDefault(); }}
      onClose={() => {
        if (!pendingKey) setPreview(null);
        requestAnimationFrame(() => {
          if (trigger.current?.isConnected && !trigger.current.disabled) trigger.current.focus();
          else heading.current?.focus();
        });
      }}>
      {preview && <>
        <h2 id="archive-playback-confirm">Confirm playback binding</h2>
        <p>{preview.media} · {preview.inspected}</p>
        <p>{playbackLabel(preview.request.playback)}</p>
        {preview.request.expected.checkpoint && <p>Checkpoint {preview.request.expected.checkpoint.revision}</p>}
        {feedback && pendingKey && <p role="status">{feedback}</p>}
        <div className={styles.controls}>
          <button type="button" autoFocus disabled={working} onClick={() => dialog.current?.close()}>{pendingKey ? "Close" : "Cancel"}</button>
          <button type="button" disabled={working} onClick={() => void confirm(preview)}>{pendingKey ? "Retry same binding" : "Confirm binding"}</button>
        </div>
      </>}
    </dialog>
  </>;
}

type LegacyHistoryPage = Extract<ArchiveReviewHistory, { collection: "legacy-selections" | "encode-jobs" | "committed-outcomes" }>;
type PreviewHistoryPage = Extract<ArchiveReviewHistory, { collection: "damage-previews" }>;
type RecordedHistoryPage = Exclude<ArchiveReviewHistory, RecoveryHistoryPage | LegacyHistoryPage | PreviewHistoryPage>;
type RangePage = Extract<ArchiveReviewDamage, { collection: "source-ranges" }>;
type TitleEvidencePage = Extract<ArchiveReviewDamage, { collection: "title-assessments"; scope: "recorded" }>;

type ReviewHref = (query?: Record<string, string>) => string;

function encodeJobHistoryHref(href: ReviewHref, id: string) {
  return `${href({ legacyHistory: "encode-jobs", historyId: id })}#archive-review-history`;
}

function ReviewHistory({ api, href, hasRecovery, reviewRevision, playbackRevision }: {
  api: string; href: ReviewHref; hasRecovery: boolean; reviewRevision: string; playbackRevision: string;
}) {
  const collections = [
    { value: "checkpoints", label: "Checkpoint history", evidence: "source-ranges" },
    { value: "structural-assessments", label: "Structural Assessment history", evidence: "structure" },
    { value: "title-damage-assessments", label: "Title Damage Assessment history", evidence: "title-assessments" },
    { value: "decisions", label: "Decision history", evidence: null },
    { value: "bindings", label: "Playback binding history", evidence: null },
  ];
  return <section className={styles.panel} aria-labelledby="archive-review-history">
    <h2 id="archive-review-history">History</h2>
    {hasRecovery && <EvidenceDisclosure label="Archive Recovery passes">
      <DetailHistoryPage<RecoveryHistoryPage> url={`${api}/history?collection=recovery-passes`} label="Recovery passes">
        {({ items }) => <ol className={styles.items}>
          {items.map((item) => <li className={styles.attempt} key={item.passNumber}>
            <strong>Pass {item.passNumber}</strong>
            <p><time dateTime={new Date(item.completedAtMs).toISOString()}>{new Date(item.completedAtMs).toLocaleString()}</time></p>
            <p>{item.recoveredSectorCount.toLocaleString()} sectors recovered</p>
          </li>)}
        </ol>}
      </DetailHistoryPage>
    </EvidenceDisclosure>}
    <EvidenceDisclosure label="Damage Preview history">
      <DetailHistoryPage<PreviewHistoryPage> url={`${api}/history?collection=damage-previews`} label="Damage Preview history" refreshable>
        {({ items }) => <ol className={styles.items}>
          {items.map((item) => <li key={item.id} className={styles.attempt}>
            <strong>{item.titleNumber ? `Title ${item.titleNumber}` : "Damage Preview"} · {words(item.status)}</strong>
            <p>{item.current ? "Current checkpoint" : "Historical checkpoint"}{item.revision && ` · Revision ${item.revision}`}</p>
            <Link href={`${href({ previewId: item.id })}#archive-damage-preview`}>Open Damage Preview request</Link>
          </li>)}
        </ol>}
      </DetailHistoryPage>
    </EvidenceDisclosure>
    {collections.map(({ value, label, evidence }) => <EvidenceDisclosure key={value} label={label}>
      <DetailHistoryPage<RecordedHistoryPage> url={`${api}/history?collection=${value}`} label={label} refreshable
        binding={value === "bindings" ? playbackRevision : value === "decisions" ? reviewRevision : undefined}>
        {({ items }) => <ol className={styles.items}>
          {items.map((item) => <li className={styles.attempt} key={item.id}>
            <strong>{"binding" in item ? item.binding.playback ? playbackLabel(item.binding.playback) : "Playback unresolved"
              : item.decision ? "choice" in item.decision ? actionLabels[item.decision.choice]
                : { accepted: "Title Damage accepted", withdrawn: "Damage acceptance withdrawn", not_required: "Damage acceptance not required" }[item.decision.decision]
                : `Checkpoint ${item.revision}`}</strong>
            {"binding" in item && <p>{item.binding.reviewed ? "Reviewed binding" : "Playback evidence"}
              {item.revision !== null && ` · Checkpoint ${item.revision}`}</p>}
            {item.current && <p className={styles.current}>Current</p>}
            {item.decision && <p>Checkpoint {item.revision}</p>}
            {item.decision && "snapshot" in item.decision && <details>
              <summary>Recorded decision evidence</summary>
              <p>Operator · {item.decision.operator}</p>
              {item.decision.acceptedDecisionId && <p>Original accepted decision · {item.decision.acceptedDecisionId}</p>}
              <Link href={`${href({ evidence: "title-assessments", historyId: item.decision.assessmentIdentity })}#review-evidence`}>Open recorded Title Damage Assessment</Link>
              <DamageDecisionPaths snapshot={item.decision.snapshot} />
              {item.decision.snapshot.exclusions.map((excluded) => <p key={excluded.titleIdentityId}>
                Excluded Title {excluded.displayTitleNumber}, angle {excluded.angleNumber}
              </p>)}
              {item.decision.snapshot.affectedWork.map(({ id, status }) => <Link key={id}
                href={`/api/operations?${new URLSearchParams({ kind: "encode-jobs", id })}`}>Encode Job {id} · {words(status)}</Link>)}
            </details>}
            <p><time dateTime={item.recordedAt}>{new Date(item.recordedAt).toLocaleString()}</time></p>
            {evidence && <Link href={`${href({ evidence, historyId: item.id })}#review-evidence`}>View recorded evidence</Link>}
          </li>)}
        </ol>}
      </DetailHistoryPage>
    </EvidenceDisclosure>)}
    <LegacyHistory api={api} href={href} reviewRevision={reviewRevision} />
  </section>;
}

function LegacyHistory({ api, href, reviewRevision }: { api: string; href: ReviewHref; reviewRevision: string }) {
  const params = useSearchParams();
  const selected = params.get("legacyHistory");
  const historyId = params.get("historyId");
  const collections = [
    { value: "legacy-selections", label: "Legacy Disc Selections" },
    { value: "encode-jobs", label: "Encode Job history" },
    { value: "committed-outcomes", label: "Committed outcomes" },
  ];
  return collections.map(({ value, label }) => {
    const filtered = selected === value && historyId;
    const query = new URLSearchParams({ collection: value });
    if (filtered) query.set("historyId", historyId);
    return <EvidenceDisclosure key={query.toString()} label={label} initiallyOpen={Boolean(filtered)}>
      {filtered && <Link href={`${href()}#archive-review-history`}>Show all {label.toLowerCase()}</Link>}
      <DetailHistoryPage<LegacyHistoryPage> url={`${api}/history?${query}`} label={label} refreshable binding={reviewRevision}>
        {({ items }) => <ol className={styles.items}>
          {items.map((item) => <li className={styles.attempt} key={item.id}>
            {"selection" in item ? <>
              <strong>{item.selection?.label ?? item.id}</strong>
              {item.selection?.label && <p>{item.id}</p>}
              {item.migration && <p>{words(item.migration.status)}
                {"reason" in item.migration && ` · ${words(item.migration.reason)}`}</p>}
              {item.encodeJobIds.map((jobId) => <p key={jobId}>
                <Link href={encodeJobHistoryHref(href, jobId)}>
                  View Encode Job {jobId}
                </Link>
              </p>)}
            </> : "job" in item ? <>
              <strong>{item.id}</strong>
              <p>{words(item.job.status)}</p>
              <p>{item.job.outputPath}</p>
            </> : <>
              <strong>{words(item.operation.replace(".", " "))}</strong>
              <p>{item.id}</p>
              <pre>{JSON.stringify(item.outcome, null, 2)}</pre>
            </>}
          </li>)}
        </ol>}
      </DetailHistoryPage>
    </EvidenceDisclosure>;
  });
}

function StructuralFindings({ assessment }: {
  assessment: NonNullable<ArchiveReview["evidence"]["structuralAssessment"]["assessment"]>;
}) {
  return <>
    <p>{words(assessment.validity)} at checkpoint {assessment.checkpoint.manifestRevision}</p>
    <ul className={styles.evidenceItems}>{assessment.findings.map((finding) => <li key={finding.checkKind}>
      {words(finding.checkKind)} · {words(finding.outcome)}{finding.reason && ` · ${finding.reason.message}`}
    </li>)}</ul>
  </>;
}

function EvidenceDetail({ api, href, collection, historyId }: {
  api: string; href: string; collection: string; historyId?: string;
}) {
  const params = new URLSearchParams({ collection: collection === "structure" ? "structural-assessments" : collection });
  if (historyId) params.set("historyId", historyId);
  const title = collection === "structure" ? "Recorded Structural Assessment"
    : collection === "source-ranges" ? "Source ranges" : "Title Damage Assessment";
  const url = `${api}/${collection === "structure" ? "history" : "damage"}?${params}`;
  return <section id="review-evidence" className={styles.panel} aria-labelledby="review-evidence-heading">
    <h2 id="review-evidence-heading">{title}</h2>
    {collection === "structure" ? <DetailHistoryPage<RecordedHistoryPage> url={url} label={title}>
      {({ assessment, items }) => assessment && <>
        <p>{items[0]?.current ? "Current evidence" : "Historical evidence"}</p>
        <StructuralFindings assessment={assessment} />
      </>}
    </DetailHistoryPage> : collection === "source-ranges" ? <DetailHistoryPage<RangePage> url={url} label={title} renderEmpty>
      {({ items, ...page }) => <>
        <p>{page.scope === "recorded" ? (page.current ? "Recorded current checkpoint" : "Historical checkpoint") : "Current checkpoint"}</p>
        {items.length === 0 ? <p>No unrecovered source ranges recorded.</p> :
          <ul className={styles.evidenceItems}>{items.map((range) => <li key={range.startLba}>
            Sector {range.startLba.toLocaleString()} · {range.sectorCount.toLocaleString()} sectors · {words(range.classification)}
          </li>)}</ul>}

      </>}
    </DetailHistoryPage> : <DetailHistoryPage<TitleEvidencePage> url={url} label={title} renderEmpty>
      {({ current, assessment, items }) => <>
        <p>{current === null ? "Recorded evidence · current assessment unavailable" : current ? "Current evidence" : "Historical evidence"} · checkpoint {assessment.checkpoint.manifestRevision}</p>
        {assessment.unknownTitleImpact.unrecoveredSourceSectorCount > 0 && <p>
          Unknown title impact · {assessment.unknownTitleImpact.unrecoveredSourceSectorCount.toLocaleString()} unrecovered sectors outside known title paths.
        </p>}
        <Reasons reasons={assessment.unknownTitleImpact.reasons} />
        {items.length === 0 && <p>No titles were mapped in this assessment.</p>}
        <ol className={styles.items}>{items.map((item) => <li className={styles.attempt} key={item.titleIdentityId}>
          <strong>Title {item.displayTitleNumber}</strong>
          <div className={styles.controls}>
            <TitleDamageAssessmentEvidence assessment={item} />
          </div>
        </li>)}</ol>
      </>}
    </DetailHistoryPage>}
    <Link href={href}>Close evidence</Link>
  </section>;
}

function FreshArchiveRequest({ id, activeRequestId, disabled, refresh }: {
  id: string;
  activeRequestId: string | null;
  disabled: boolean;
  refresh(): void;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const requestId = activeRequestId ?? submittedId;

  async function submit() {
    if (pending || disabled) return;
    setPending(true);
    setFailed(false);
    try {
      setSubmittedId(await submitRearchiveRequest(id));
      refresh();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return <>
    {requestId && <Link href={`/discs/requests/${encodeURIComponent(requestId)}`}>View Re-archive Request</Link>}
    {!activeRequestId && <button type="button" disabled={disabled || pending} onClick={submit}>
      {pending ? "Requesting fresh archive…" : "Request fresh archive"}
    </button>}
    {failed && <p role="status">Re-archive Request creation failed. Try again.</p>}
  </>;
}

export function ArchiveReviewDetails({ id }: { id: string }) {
  const encodedId = encodeURIComponent(id);
  const api = `/api/archive-reviews/${encodedId}`;
  const heading = useRef<HTMLHeadingElement>(null);
  const params = useSearchParams();
  const options = archiveDetailOptions(params);
  const fromIntake = params.get("from") === "intake";
  const archiveHref = archiveDetailHref("original-disc-archives", id, options);
  const href: ReviewHref = (query) => archiveReviewHref(id, { ...options, fromIntake }, query);
  const collection = params.get("evidence");
  const historyId = params.get("historyId") ?? undefined;
  const previewId = params.get("previewId") ?? undefined;
  const read = useDiscIntakeRead<ArchiveReview>(api);
  const review = read.value;
  const stale = read.pending || read.error !== undefined;
  useEffect(() => { heading.current?.focus(); }, []);

  return <main className={styles.details}>
    <header className={styles.header}>
      <h1 ref={heading} tabIndex={-1}>Archive Review</h1>
      <div className={styles.controls}>
        {fromIntake && <Link href={intakeHref(options.driveId, archiveReviewReturnFocus(id))}>Back to Disc intake</Link>}
        <Link href={archiveHref}>Back to Original Disc Archive</Link>
      </div>
    </header>
    <ReadStatus read={read} missing="This Original Disc Archive is unavailable."
      unavailable={review ? "Archive Review could not refresh. Showing the last recorded state." : undefined}
      retry={() => read.reload()} focusTarget={heading} />
    {review && <>
      <section className={styles.panel} aria-labelledby="archive-review-source">
        <h2 id="archive-review-source">{review.archive.label || "Unlabelled disc"}</h2>
        <dl className={styles.facts}>
          <div><dt>Archive Integrity</dt><dd>{archiveIntegrityLabel(review.archive.integrity)}</dd></div>
          <div><dt>Saved source</dt><dd>{review.archive.discKind.toUpperCase()} · {review.archive.format.toUpperCase()}</dd></div>
          <div><dt>Saved</dt><dd><time dateTime={review.archive.savedAt}>{new Date(review.archive.savedAt).toLocaleString()}</time></dd></div>
          <div><dt>Archive Recovery</dt><dd>{review.recovery ? words(review.recovery.status) : "Unrecorded"}</dd></div>
          {review.archive.publication && <div><dt>Originals Library publication</dt>
            <dd>{words(review.archive.publication.status)}{review.archive.publication.failureCode && ` · ${review.archive.publication.failureCode}`}</dd>
          </div>}
          {review.source.continuityRisk && <div><dt>Source-Continuity Risk</dt><dd>Recorded</dd></div>}
        </dl>
        <ArchiveIntegrityDescription {...review.archive} />
        <ArchiveBoundaryDescription boundaryEvidence={review.archive.boundaryEvidence} />
        {review.archive.boundaryEvidenceUnavailable && <p>Recorded archive boundary evidence is unavailable.</p>}
        <div className={styles.controls}>
          {review.archive.publication && <Link href={`${archiveHref}#archive-recovery-heading`}>Manage Archive Recovery</Link>}
          {review.source.archiveRequestId && <Link href={`/discs/requests/${encodeURIComponent(review.source.archiveRequestId)}`}>Archive Request</Link>}
          {review.source.discInspectionId && <Link href={`/discs/inspections/${encodeURIComponent(review.source.discInspectionId)}`}>Disc Inspection</Link>}
          {review.archive.discKind === "dvd" && <FreshArchiveRequest id={id} activeRequestId={review.source.activeRearchiveRequestId}
            disabled={stale} refresh={read.reload} />}
          {review.source.rearchiveSourceArchiveId && <Link href={`/discs/archives/${encodeURIComponent(review.source.rearchiveSourceArchiveId)}/review`}>Previous archive</Link>}
        </div>
      </section>

      {review.rescue && <ArchiveReviewSavedRescue api={api} rescue={review.rescue} stale={stale} refresh={read.reload}
        jobHistoryHref={(jobId) => encodeJobHistoryHref(href, jobId)} />}
      {review.rearchive && <ArchiveReviewRearchive api={api} review={review} refresh={read.reload} stale={stale} />}
      <ReviewDecision api={api} review={review} refresh={read.reload} stale={stale} />

      <section className={styles.panel} aria-labelledby="archive-review-checkpoint">
        <h2 id="archive-review-checkpoint">Saved evidence</h2>
        <dl className={styles.facts}>
          <div><dt>Checkpoint</dt><dd>{review.evidence.checkpoint ? `Revision ${review.evidence.checkpoint.revision}` : words(review.evidence.checkpointAvailability)}</dd></div>
          <div><dt>Structural Assessment</dt><dd>{words(review.evidence.structuralAssessment.state)}</dd></div>
          <div><dt>Title Damage Assessment</dt><dd>{words(review.evidence.titleDamage.state)}</dd></div>
        </dl>
        <Reasons reasons={review.evidence.structuralAssessment.unavailableReasons} />
        <Reasons reasons={review.evidence.titleDamage.unavailableReasons} />
        {review.evidence.structuralAssessment.assessment && <StructuralFindings assessment={review.evidence.structuralAssessment.assessment} />}
        <div className={styles.controls}>
          {review.evidence.checkpoint && <Link href={`${href({ evidence: "source-ranges" })}#review-evidence`}>View current source ranges</Link>}
          {review.evidence.titleDamage.assessmentId && <Link href={`${href({
            evidence: "title-assessments", historyId: review.evidence.titleDamage.assessmentId,
          })}#review-evidence`}>View Title Damage Assessment</Link>}
        </div>
      </section>

      {(collection === "source-ranges" || (historyId && (collection === "structure" || collection === "title-assessments"))) &&
        <EvidenceDetail key={`${collection}:${historyId}`} api={api} href={href()} historyId={historyId} collection={collection} />}

      <section className={styles.panel} aria-labelledby="archive-review-cataloging">
        <h2 id="archive-review-cataloging">Cataloging and playback</h2>
        <dl className={styles.facts}>
          <div><dt>Disc Record association</dt><dd>{review.association.state}</dd></div>
          <div><dt>Cataloging</dt><dd>{words(review.cataloging.state)}</dd></div>
          <div><dt>Playback binding</dt><dd>{review.binding.state}</dd></div>
        </dl>
        <Reasons reasons={[...review.association.reasons, ...review.cataloging.reasons, ...review.binding.reasons]} />
        <Reasons reasons={review.encodingReadiness.admissionReasons} />
        {review.association.catalogHref && <Link href={review.association.catalogHref}>Open Disc Catalog</Link>}
        {review.binding.items.length > 0 && <PlaybackBindings api={api} review={review} refresh={read.reload} stale={stale} />}
      </section>
      <ArchiveReviewCompletion api={api} review={review} refresh={read.reload} stale={stale} />
      {review.evidence.format && <>
        <ArchiveReviewDamageDecision api={api} review={review} refresh={read.reload} stale={stale} />
        <div className={`${styles.panel} ${styles.damagePreview}`} id="archive-damage-preview">
          <DamagePreviewReview key={`${id}:${previewId ?? ""}`} archiveId={id} initialRequestId={previewId} restrictToArchive />
        </div>
      </>}
      <ReviewHistory api={api} href={href} hasRecovery={review.recovery !== null}
        reviewRevision={JSON.stringify([review.expected, review.binding.reviewEvidence.titleDamage,
          review.legacySourceReview.replacementChoices, review.rescue && "id" in review.rescue ? review.rescue.id : null,
          review.rescue?.state === "verified" ? review.rescue.currentAcceptances.map(({ id }) => id) : null])}
        playbackRevision={JSON.stringify([review.expected, review.binding.items])} />
    </>}
  </main>;
}
