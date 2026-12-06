"use client";

import type { ArchiveReview, ArchiveReviewPreview } from "@rip-dvd/application";
import type { ArchiveReviewCompletionRequest, ArchiveReviewReplacementInput } from "@rip-dvd/data-access";
import { useRef, useState } from "react";

import { countLabel, playbackLabel } from "../lib/display-value";
import { createMutationKey } from "../lib/mutation-key";
import { DecisionRejection, postDecision } from "./archive-review-request";
import { words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

type Preview = Extract<ArchiveReviewPreview, { action: ArchiveReviewCompletionRequest["action"] }>;
type Choice = ArchiveReview["legacySourceReview"]["replacementChoices"][number];
type Reviewed = ArchiveReviewCompletionRequest & { previewToken: string; acknowledge: true; mutationKey: string };

function groupChoices(choices: readonly Choice[]) {
  const groups = new Map<string, Choice[]>();
  for (const choice of choices) {
    const group = groups.get(choice.predecessorEncodeJobId);
    if (group) group.push(choice);
    else groups.set(choice.predecessorEncodeJobId, [choice]);
  }
  return [...groups.values()];
}

export function ArchiveReviewCompletion({ api, review, stale, refresh }: {
  api: string; review: ArchiveReview; stale: boolean; refresh: () => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<Preview | null>(null);
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [pending, setPending] = useState(false);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [additional, setAdditional] = useState<{
    expected: ArchiveReview["expected"];
    choices: Choice[];
    profiles: ArchiveReview["legacySourceReview"]["profiles"];
    cursor: string | null;
  } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const action = review.review.outcome === "needs_review" ? "confirm_legacy_review" : "queue_replacements";
  const availability = review.actions.find((item) => item.action === action);
  const { replacementChoices, profiles, selectionLimit, nextCursor } = review.legacySourceReview;
  const pages = additional && JSON.stringify(additional.expected) === JSON.stringify(review.expected) ? additional : null;
  const cursor = pages ? pages.cursor : nextCursor;
  const mergedChoices = new Map([...replacementChoices, ...(pages?.choices ?? [])].map((choice) =>
    [`${choice.predecessorEncodeJobId}:${choice.bindingId}`, choice]));
  const groups = groupChoices([...mergedChoices.values()]);
  const profilesById = new Map([...profiles, ...(pages?.profiles ?? [])].map((profile) => [profile.id, profile]));
  const open = preview?.action ?? action;
  const title = open === "confirm_legacy_review" ? "Confirm legacy source review" : "Queue corrected replacements";

  async function showMore(pageCursor: string) {
    setWorking(true);
    setFeedback("");
    try {
      const response = await fetch(`${api}?${new URLSearchParams({ replacementCursor: pageCursor })}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to read replacement choices.");
      const result: ArchiveReview = await response.json();
      setAdditional({ expected: result.expected, cursor: result.legacySourceReview.nextCursor,
        choices: [...(pages?.choices ?? []), ...result.legacySourceReview.replacementChoices],
        profiles: [...(pages?.profiles ?? []), ...result.legacySourceReview.profiles] });
    } catch {
      setAdditional(null);
      setFeedback("Replacement choices could not refresh. Start again from the first page.");
      refresh();
    } finally {
      setWorking(false);
    }
  }

  async function start(fields: FormData) {
    setWorking(true);
    setFeedback("");
    const replacementEncodes = groups.flatMap(([first]) => {
      const id = first!.predecessorEncodeJobId;
      if (!selected.has(id)) return [];
      const priority = fields.get(`${id}:priority`);
      return [{
        predecessorEncodeJobId: id,
        bindingId: String(fields.get(`${id}:binding`)),
        encodingProfileId: String(fields.get(`${id}:otherProfile`) || fields.get(`${id}:profile`)) as ArchiveReviewReplacementInput["encodingProfileId"],
        outputPath: String(fields.get(`${id}:output`)),
        ...(priority === "" ? {} : { priority: Number(priority) }),
      }];
    });
    const request: ArchiveReviewCompletionRequest = { action, expected: review.expected, replacementEncodes };
    try {
      const result = await postDecision<Preview>(`${api}/preview`, request);
      if (!result.previewToken) {
        setFeedback(result.blockingReasons.map(({ message }) => message).join(" "));
        setAdditional(null);
        refresh();
        return;
      }
      setPreview(result);
      setReviewed({ ...request, expected: result.expected, previewToken: result.previewToken,
        acknowledge: true, mutationKey: createMutationKey() });
      dialog.current?.showModal();
    } catch (error) {
      setFeedback(error instanceof DecisionRejection ? error.message : "The decision preview is unavailable. Try again.");
      setAdditional(null);
      refresh();
    } finally {
      setWorking(false);
    }
  }

  async function commit(input: Reviewed) {
    setPending(true);
    setWorking(true);
    setFeedback("");
    try {
      const receipt = await postDecision<{ replacementEncodeJobs: unknown[] }>(`${api}/decisions`, input);
      const count = receipt.replacementEncodeJobs.length;
      const confirmation = input.action === "confirm_legacy_review" ? "Legacy source review confirmed. " : "";
      setFeedback(`${confirmation}${count === 0 ? "No replacements queued." : `${countLabel(count, "corrected replacement")} queued.`}`);
      setPending(false);
      setSelected(new Set());
      setAdditional(null);
      form.current?.reset();
      dialog.current?.close();
      refresh();
    } catch (error) {
      if (error instanceof DecisionRejection) {
        setPending(false);
        setAdditional(null);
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

  if (review.evidence.format || review.source.rearchiveSourceArchiveId ||
    (review.review.outcome !== "needs_review" && groups.length === 0 && !cursor && !pending && !feedback)) return null;
  const chosenCount = groups.filter(([first]) => selected.has(first!.predecessorEncodeJobId)).length;
  const canSubmit = availability?.available && (action === "confirm_legacy_review" || groups.length > 0);
  const disabled = stale || working || pending;

  return <section className={styles.panel} aria-labelledby="legacy-source-review">
    <h2 id="legacy-source-review" ref={heading} tabIndex={-1}>Legacy source review</h2>
    {!availability?.available && review.review.outcome === "needs_review" &&
      <ul className={styles.evidenceItems}>{availability?.reasons.map(({ code, message }) => <li key={code}>{message}</li>)}</ul>}
    {canSubmit && <form ref={form} onSubmit={(event) => {
      event.preventDefault();
      void start(new FormData(event.currentTarget));
    }}>
      {groups.length > 0 && <fieldset className={styles.damageInputs} disabled={disabled}>
        <legend>Corrected replacement encodes</legend>
        {groups.map((choices) => {
          const first = choices[0]!;
          const id = first.predecessorEncodeJobId;
          const choiceProfiles = [...profilesById.values()].filter((profile) => profile.isActive || profile.id === first.proposedEncodingProfileId);
          const included = selected.has(id);
          return <div key={id} className={styles.attempt}>
            <label><input type="checkbox" checked={included} disabled={!included && chosenCount >= selectionLimit}
              aria-label={`Replace Encode Job ${id}`} onChange={(event) => {
                const next = new Set(selected);
                if (event.target.checked) next.add(id);
                else next.delete(id);
                setSelected(next);
              }} /> Replace Encode Job {id}</label>
            <p>{first.proposedOutputPath} · {words(first.predecessorStatus)}</p>
            <div className={styles.replacementFields} hidden={!included}>
              <label>Playback <select name={`${id}:binding`} defaultValue={choices.length === 1 ? first.bindingId : ""} disabled={!included} required>
                {choices.length > 1 && <option value="">Choose a playback path</option>}
                {choices.map((choice) => <option key={choice.bindingId} value={choice.bindingId}>
                  {choice.mediaTitle} · {playbackLabel(choice.playback)}
                </option>)}
              </select></label>
              <label>Encoding Profile <select name={`${id}:profile`} defaultValue={first.proposedEncodingProfileId} disabled={!included}>
                {!choiceProfiles.some(({ id }) => id === first.proposedEncodingProfileId) && <option value="">Choose a profile</option>}
                {choiceProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.displayName} v{profile.version}</option>)}
              </select></label>
              <details>
                <summary>Use another profile ID</summary>
                <label>Encoding Profile ID <input name={`${id}:otherProfile`} disabled={!included} /></label>
              </details>
              <label>Output path <input name={`${id}:output`} defaultValue={first.proposedOutputPath} disabled={!included} required /></label>
              <label>Priority <input name={`${id}:priority`} type="number" step="1" disabled={!included} placeholder="Prior job priority" /></label>
            </div>
          </div>;
        })}
      </fieldset>}
      <button ref={trigger} type="submit" disabled={disabled || (action === "queue_replacements" && chosenCount === 0)}>
        {action === "confirm_legacy_review" ? "Preview source confirmation" : "Preview corrected replacements"}
      </button>
    </form>}
    {cursor && <button type="button" disabled={disabled} onClick={() => void showMore(cursor)}>More replacement choices</button>}
    {pending && <button ref={retry} type="button" disabled={working} onClick={() => dialog.current?.showModal()}>Resolve pending replacement decision</button>}
    {feedback && !pending && <p role="status">{feedback}</p>}
    <dialog ref={dialog} className={styles.sourceDialog} aria-labelledby="legacy-review-confirm"
      onCancel={(event) => { if (working) event.preventDefault(); }}
      onClose={() => {
        if (!pending) { setPreview(null); setReviewed(null); }
        requestAnimationFrame(() => {
          const target = retry.current ?? trigger.current;
          if (target && !target.disabled) target.focus();
          else heading.current?.focus();
        });
      }}>
      {preview && reviewed && <>
        <h2 id="legacy-review-confirm">{title}</h2>
        <p>Completed Catalog revision <code>{preview.expected.completedRevisionId}</code></p>
        {preview.effects.confirmedBindings.length > 0 && <ul className={styles.evidenceItems} aria-label="Confirmed playback binding paths">
          {preview.effects.confirmedBindings.map((binding) => <li key={binding.bindingId}>
            {binding.mediaTitle} · {playbackLabel(binding.playback)} <code>{binding.bindingId}</code>
          </li>)}
        </ul>}
        {preview.effects.replacementEncodes.length === 0 && <p>No replacements selected.</p>}
        {preview.effects.replacementEncodes.map((job) => <div key={job.predecessorEncodeJobId} className={styles.attempt}>
          <p>Predecessor <code>{job.predecessorEncodeJobId}</code> · {words(job.predecessorStatus)}</p>
          <p>{job.mediaTitle} · {playbackLabel(job.playback)} <code>{job.bindingId}</code></p>
          <p>{job.profile.displayName} v{job.profile.version} · Priority {job.priority}</p>
          <p>{job.reservation === "transfer" ? "Transfer reservation for" : "Reserve"} {job.outputPath}</p>
          {job.replacesExistingOutput && <p>Replaces the prior final when publication succeeds.</p>}
          {job.replacesOutputIfPredecessorPublishes && <p>If the predecessor publishes a final at this destination, this job replaces it after a successful encode.</p>}
          {!job.predecessorReady && <p>Waits for the predecessor to settle.</p>}
        </div>)}
        {preview.effects.failedOutputReservationsToRelease.length > 0 && <>
          <p>Release unused failed-job reservations for</p>
          <ul className={styles.evidenceItems}>{preview.effects.failedOutputReservationsToRelease.map(({ encodeJobId, outputPath }) =>
            <li key={encodeJobId}><code>{encodeJobId}</code> · {outputPath}</li>)}</ul>
        </>}
        {pending && feedback && <p role="status">{feedback}</p>}
        <div className={styles.controls}>
          <button type="button" autoFocus disabled={working} onClick={() => dialog.current?.close()}>{pending ? "Close" : "Cancel"}</button>
          <button type="button" disabled={working || (stale && !pending)} onClick={() => void commit(reviewed)}>
            {pending ? "Retry same decision" : title}
          </button>
        </div>
      </>}
    </dialog>
  </section>;
}
