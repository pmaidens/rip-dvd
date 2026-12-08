"use client";

import type { ArchiveReview, ArchiveReviewPreview } from "@rip-dvd/application";
import type { SavedDvdRescueDamage } from "@rip-dvd/data-access";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { DecisionRejection, postDecision } from "./archive-review-request";
import styles from "./disc-intake-details.module.css";

type Rescue = NonNullable<ArchiveReview["rescue"]>;
type Preview = Extract<ArchiveReviewPreview, { action: "record_saved_rescue" }>;
type AcceptancePreview = Extract<ArchiveReviewPreview, { action: "accept_saved_rescue_title_damage" }>;
type WithdrawalPreview = Extract<ArchiveReviewPreview, { action: "withdraw_saved_rescue_title_damage" }>;
type CurrentAcceptances = Extract<Rescue, { state: "verified" }>["currentAcceptances"];

function savedRescueSelectionLabel({ titleNumber, effectiveAngle, chapterStart, chapterEnd }: CurrentAcceptances[number]["selection"]) {
  return `Title ${titleNumber}, angle ${effectiveAngle}, chapters ${chapterStart}–${chapterEnd}`;
}

function SavedRescueTitleWithdrawal({ api, acceptances, disabled, refresh, jobHistoryHref }: {
  api: string;
  acceptances: CurrentAcceptances;
  disabled: boolean;
  refresh: () => void;
  jobHistoryHref: (id: string) => string;
}) {
  const [acceptedDecisionId, setAcceptedDecisionId] = useState("");
  const [operator, setOperator] = useState("");
  const [review, setReview] = useState<{ preview: WithdrawalPreview; mutationKey: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const outcome = useRef<HTMLParagraphElement>(null);
  const selection = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (review) confirmationHeading.current?.focus();
    else if (feedback) outcome.current?.focus();
  }, [review, feedback]);

  async function preview() {
    setPending(true);
    setError(null);
    setFeedback(null);
    try {
      const result = await postDecision<WithdrawalPreview>(`${api}/preview`, {
        action: "withdraw_saved_rescue_title_damage", acceptedDecisionId, operator,
      });
      if (result.previewToken === null) {
        setError(result.blockingReasons.map(({ message }) => message).join(" "));
      } else {
        setReview({ preview: result, mutationKey: createMutationKey() });
      }
    } catch (cause) {
      setError(cause instanceof DecisionRejection ? cause.message : "Withdrawal could not be previewed.");
    } finally {
      setPending(false);
    }
  }

  async function withdraw() {
    if (!review) return;
    const { action, acceptedDecisionId, operator, previewToken } = review.preview;
    setPending(true);
    setError(null);
    try {
      await postDecision(`${api}/decisions`, {
        action, acceptedDecisionId, operator, previewToken, acknowledge: true, mutationKey: review.mutationKey,
      });
      setReview(null);
      setAcceptedDecisionId("");
      setFeedback("Title Damage Acceptance withdrawn.");
      refresh();
    } catch (cause) {
      if (cause instanceof DecisionRejection) {
        setReview(null);
        setError(cause.message);
        refresh();
      } else {
        setError("The withdrawal result is unavailable. Retry the same withdrawal to recover it.");
      }
    } finally {
      setPending(false);
    }
  }

  return <>
    {(acceptances.length > 0 || review) && <form className={styles.rescueAcceptance}
      onSubmit={(event) => { event.preventDefault(); void preview(); }}>
      <fieldset disabled={disabled || pending || review !== null}>
        <legend>Withdraw Title Damage Acceptance</legend>
        <label>Accepted selection
          <select ref={selection} value={acceptedDecisionId} required onChange={(event) => setAcceptedDecisionId(event.target.value)}>
            <option value="">Choose a decision</option>
            {acceptances.map(({ id, selection }) => <option key={id} value={id}>{savedRescueSelectionLabel(selection)}</option>)}
          </select>
        </label>
        <label>Withdrawing operator
          <input value={operator} required maxLength={256} onChange={(event) => setOperator(event.target.value)} />
        </label>
        <button type="submit" disabled={!acceptances.some(({ id }) => id === acceptedDecisionId) || !operator.trim()}>
          Preview withdrawal
        </button>
      </fieldset>
      {review?.preview.acceptedDecision && <>
        <h3 ref={confirmationHeading} tabIndex={-1}>Reviewed withdrawal</h3>
        <p>{savedRescueSelectionLabel(review.preview.acceptedDecision.selection)}.
          {" "}Accepted by {review.preview.acceptedDecision.operator}.</p>
        {review.preview.affectedWork.length === 0 ? <p>No queued or active Encode Jobs use this decision.</p> : <>
          <p>Queued jobs using this decision will stay blocked. Claimed jobs can finish while the saved source still verifies.</p>
          <ul aria-label="Affected Encode Jobs">
            {review.preview.affectedWork.map(({ id, status }) => <li key={id}>
              <Link href={jobHistoryHref(id)}>Encode Job {id}</Link>
              {" · "}{status.replaceAll("_", " ")}
            </li>)}
          </ul>
        </>}
        <div className={styles.controls}>
          <button type="button" disabled={disabled || pending} onClick={() => void withdraw()}>Withdraw damage acceptance</button>
          <button type="button" disabled={pending} onClick={() => {
            setReview(null);
            requestAnimationFrame(() => selection.current?.focus());
          }}>Cancel withdrawal</button>
        </div>
      </>}
    </form>}
    {feedback && <p ref={outcome} tabIndex={-1} role="status">{feedback}</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function RescueDamage({ damage }: { damage: SavedDvdRescueDamage }) {
  const { knownUnrecoveredSourceSectorCount: missing, uniqueSourceSectorCount, mappingComplete } = damage;
  return <>
    {missing > 0
      ? <> · {missing.toLocaleString()} known unrecovered {missing === 1 ? "sector" : "sectors"}</>
      : mappingComplete && <> · No overlap with Unrecovered Source</>}
    {mappingComplete
      ? <> · {uniqueSourceSectorCount?.toLocaleString()} mapped source sectors</>
      : <> · Source mapping incomplete, damage impact unknown</>}
  </>;
}

function RescueIntersections({ damage }: { damage: SavedDvdRescueDamage }) {
  if (damage.knownUnrecoveredSourceRanges.length === 0) return null;
  return <details>
    <summary>Known unrecovered ranges</summary>
    <ul>{damage.knownUnrecoveredSourceRanges.map(({ startLba, sectorCount }) => <li key={startLba}>
      {sectorCount === 1 ? `Sector ${startLba.toLocaleString()}`
        : `Sectors ${startLba.toLocaleString()}–${(startLba + sectorCount - 1).toLocaleString()}`}
    </li>)}</ul>
    {damage.knownUnrecoveredSourceRangesTruncated && <p>Showing the first {damage.knownUnrecoveredSourceRanges.length} ranges.</p>}
  </details>;
}

function SavedRescueTitleAcceptance({ api, mappings, disabled, refresh }: {
  api: string;
  mappings: Extract<Rescue, { state: "verified" }>["mappings"];
  disabled: boolean;
  refresh: () => void;
}) {
  const [mappingId, setMappingId] = useState("");
  const [operator, setOperator] = useState("");
  const [observedPlaybackDamage, setObservedPlaybackDamage] = useState(false);
  const [review, setReview] = useState<{ preview: AcceptancePreview; key: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = mappings.filter((mapping) => mapping.state === "compatible" && mapping.bindingId !== null &&
    mapping.damageImpact !== "unaffected" &&
    mapping.blockingReasons.every(({ code }) => code === "TITLE_DAMAGE_REVIEW_REQUIRED"));
  if (choices.length === 0) return null;

  async function preview() {
    setPending(true);
    setReview(null);
    setError(null);
    try {
      const result = await postDecision<AcceptancePreview>(`${api}/preview`, {
        action: "accept_saved_rescue_title_damage", mappingId, operator, observedPlaybackDamage,
      });
      if (result.previewToken === null) {
        setError(result.blockingReasons.map(({ message }) => message).join(" "));
      } else {
        setReview({ preview: result, key: createMutationKey() });
      }
    } catch (cause) {
      setError(cause instanceof DecisionRejection ? cause.message : "Title Damage Acceptance could not be previewed.");
    } finally {
      setPending(false);
    }
  }

  async function accept() {
    if (!review) return;
    const { action, mappingId, operator, observedPlaybackDamage, previewToken } = review.preview;
    setPending(true);
    setError(null);
    try {
      await postDecision(`${api}/decisions`, {
        action, mappingId, operator, observedPlaybackDamage, previewToken, acknowledge: true, mutationKey: review.key,
      });
      setReview(null);
      refresh();
    } catch (cause) {
      setError(cause instanceof DecisionRejection ? cause.message : "Title Damage Acceptance could not be recorded.");
    } finally {
      setPending(false);
    }
  }

  return <form className={styles.rescueAcceptance} onSubmit={(event) => { event.preventDefault(); void preview(); }}>
    <fieldset disabled={disabled || pending || review !== null}>
      <legend>Title Damage Acceptance</legend>
      <label>Catalog selection
        <select value={mappingId} required onChange={(event) => setMappingId(event.target.value)}>
          <option value="">Choose a selection</option>
          {choices.map((mapping) => <option key={mapping.mappingId} value={mapping.mappingId}>{mapping.label}</option>)}
        </select>
      </label>
      <label>Operator name
        <input value={operator} required maxLength={256} onChange={(event) => setOperator(event.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={observedPlaybackDamage} onChange={(event) => setObservedPlaybackDamage(event.target.checked)} />
        I observed damage during playback
      </label>
      <button type="submit" disabled={!choices.some((choice) => choice.mappingId === mappingId) || !operator.trim()}>Preview acceptance</button>
    </fieldset>
    {review?.preview.selection && <>
      <p>Title {review.preview.selection.titleNumber}, angle {review.preview.selection.effectiveAngle},
        chapters {review.preview.selection.chapterStart}–{review.preview.selection.chapterEnd}
        {review.preview.damage && <RescueDamage damage={review.preview.damage} />}</p>
      {review.preview.damage && <RescueIntersections damage={review.preview.damage} />}
      <p>Reviewed ISO SHA-256 <code style={{ overflowWrap: "anywhere" }}>{review.preview.evidence?.source.sha256}</code></p>
      <div className={styles.controls}>
        <button type="button" disabled={disabled || pending} onClick={() => void accept()}>Accept damage for this selection</button>
        <button type="button" disabled={pending} onClick={() => setReview(null)}>Cancel acceptance</button>
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </form>;
}

export function ArchiveReviewSavedRescue({
  api, rescue, stale, refresh, jobHistoryHref,
}: { api: string; rescue: Rescue; stale: boolean; refresh: () => void; jobHistoryHref: (id: string) => string }) {
  const [review, setReview] = useState<{ preview: Preview; evidence: unknown; mutationKey: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function preview(file: File) {
    setPending(true);
    setError(null);
    setReview(null);
    try {
      if (file.size > 2_400_000) {
        setError("Choose a rescue evidence JSON file under 2.4 MB.");
        return;
      }
      const evidence: unknown = JSON.parse(await file.text());
      const preview = await postDecision<Preview>(`${api}/preview`, { action: "record_saved_rescue", evidence });
      setReview({ preview, evidence, mutationKey: createMutationKey() });
    } catch (cause) {
      setError(cause instanceof DecisionRejection ? cause.message : "The rescue evidence JSON could not be previewed.");
    } finally {
      setPending(false);
    }
  }

  async function commit() {
    if (!review) return;
    setPending(true);
    setError(null);
    try {
      await postDecision(`${api}/decisions`, {
        action: review.preview.action, evidence: review.evidence, previewToken: review.preview.previewToken,
        acknowledge: true, mutationKey: review.mutationKey,
      });
      setReview(null);
      refresh();
    } catch (cause) {
      setError(cause instanceof DecisionRejection ? cause.message : "Archive Review could not record the rescue evidence.");
    } finally {
      setPending(false);
    }
  }

  return <section className={styles.panel} aria-labelledby="saved-rescue-heading">
    <h2 id="saved-rescue-heading">Saved DVD rescue</h2>
    {rescue.state !== "not_recorded" && <>
      {rescue.state === "stale" && <p role="status">{rescue.reason.message}</p>}
      <dl className={styles.facts}>
        <div><dt>ISO SHA-256</dt><dd style={{ overflowWrap: "anywhere" }}><code>{rescue.source.sha256}</code></dd></div>
        <div><dt>ISO extent</dt><dd>{rescue.source.sizeBytes.toLocaleString()} bytes</dd></div>
        <div><dt>Unrecovered Source</dt><dd>{rescue.unrecoveredSource.badSectorCount.toLocaleString()} sectors
          in {rescue.unrecoveredSource.badAreaCount.toLocaleString()} areas</dd></div>
      </dl>
      {rescue.inspection.reason && <p>{rescue.inspection.reason.message}</p>}
      {rescue.inspection.paths.length > 0 && <ul aria-label="Saved playback paths">
        {rescue.inspection.paths.map((path) => <li key={path.titleNumber}>
          Title {path.titleNumber} · {path.state === "proved"
            ? <>Angle {path.effectiveAngle} · Chapters {path.chapterStart}–{path.chapterEnd}<RescueDamage damage={path.damage} />
              <RescueIntersections damage={path.damage} /></>
            : path.reason.message}
        </li>)}
      </ul>}
      {rescue.playbackObservation && <details>
        <summary>Reported Playback Observation · Sample {rescue.playbackObservation.sampleDecode}</summary>
        <p>Title {rescue.playbackObservation.titleNumber} · Angle {rescue.playbackObservation.effectiveAngle}
          {" · "}Chapters {rescue.playbackObservation.chapterStart}–{rescue.playbackObservation.chapterEnd}</p>
        <p>{rescue.playbackObservation.decoder.name} {rescue.playbackObservation.decoder.version}</p>
        {rescue.playbackObservation.decoder.settings.length > 0 &&
          <p><code style={{ overflowWrap: "anywhere" }}>{rescue.playbackObservation.decoder.settings.join(" ")}</code></p>}
      </details>}
      {rescue.mappings.length > 0 && <>
        <h3>Completed Catalog mappings</h3>
        <ul>{rescue.mappings.map((mapping) => <li key={mapping.mappingId}>
          {mapping.label} · {mapping.state === "compatible"
            ? <>{`Compatible with title ${mapping.titleNumber}, angle ${mapping.effectiveAngle}, chapters ${mapping.chapterStart}–${mapping.chapterEnd}`}
              <RescueDamage damage={mapping.damage} />
              {mapping.damageImpact === "unaffected" && mapping.blockingReasons.length === 0 && <> · Eligible for Encoding</>}
              {mapping.acceptance && <> · Title Damage Acceptance recorded by {mapping.acceptance.operator}
                {" · "}Reviewed chapters {mapping.acceptance.selection.chapterStart}–{mapping.acceptance.selection.chapterEnd}</>}
              <RescueIntersections damage={mapping.damage} />
              {mapping.blockingReasons.map(({ code, message }) => <p key={code}>{message}</p>)}</>
            : mapping.reason.message}
        </li>)}</ul>
      </>}
    </>}
    {rescue.state === "verified" && <>
      <SavedRescueTitleAcceptance api={api} mappings={rescue.mappings} disabled={stale || pending} refresh={refresh} />
      <SavedRescueTitleWithdrawal api={api} acceptances={rescue.currentAcceptances} disabled={stale || pending} refresh={refresh}
        jobHistoryHref={jobHistoryHref} />
    </>}
    <label>
      Rescue evidence JSON
      <input type="file" accept=".json,application/json" disabled={stale || pending} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void preview(file);
      }} />
    </label>
    {review && <>
      <p>Expected ISO SHA-256 <code style={{ overflowWrap: "anywhere" }}>{review.preview.source.sha256}</code></p>
      <p>Verify and record {review.preview.badSectorCount.toLocaleString()} unrecovered sectors in{" "}
        {review.preview.badAreaCount.toLocaleString()} areas for the {review.preview.source.sizeBytes.toLocaleString()} byte ISO.</p>
      <div className={styles.controls}>
        <button type="button" disabled={stale || pending} onClick={() => void commit()}>Verify and record rescue</button>
        <button type="button" disabled={pending} onClick={() => setReview(null)}>Cancel</button>
      </div>
    </>}
    {pending && <p role="status">{review ? "Verifying saved ISO…" : "Reading rescue evidence…"}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
