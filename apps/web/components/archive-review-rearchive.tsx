"use client";

import type { ArchiveReview, ArchiveReviewPreview } from "@rip-dvd/application";
import type { ArchiveReviewRearchiveRequest, RearchiveDecisionRequest } from "@rip-dvd/data-access";
import Link from "next/link";
import { useRef, useState } from "react";

import { playbackLabel } from "../lib/display-value";
import { createMutationKey } from "../lib/mutation-key";
import { DecisionRejection, postDecision } from "./archive-review-request";
import styles from "./disc-intake-details.module.css";

type Preview = Extract<ArchiveReviewPreview, { plan: unknown }>;
type Reviewed = { request: ArchiveReviewRearchiveRequest; result: Preview };
type Replacement = RearchiveDecisionRequest["replacementEncodes"][number];

export function ArchiveReviewRearchive({ api, review, stale, refresh }: {
  api: string; review: ArchiveReview; stale: boolean; refresh: () => void;
}) {
  const rearchive = review.rearchive!;
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Replacement[]>([]);
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const scope = { sourceArchiveId: rearchive.sourceArchiveId, expected: rearchive.expected };
  const bindings = review.binding.items.map((item) => {
    const mappingId = item.mapping.mappingId;
    const candidate = item.candidates.find(({ proof }) => proof.id === choices[mappingId]) ??
      item.candidates.find(({ proof }) => proof.id === (rearchive.planCurrent
        ? rearchive.plan?.bindings.find((binding) => binding.mappingId === mappingId)?.proof.id
        : item.proof?.id));
    return { item, candidate };
  });
  const canSave = bindings.length > 0 && bindings.every(({ candidate }) => candidate);
  const acceptance = reviewed?.request.action === "accept_rearchive" ? reviewed.request : null;
  const work = reviewed?.result.work;
  const selectionReviewed = !acceptance || JSON.stringify(acceptance.replacementEncodes) === JSON.stringify(selected);

  async function preview(request: ArchiveReviewRearchiveRequest) {
    setWorking(true);
    setFeedback("");
    try {
      const result = await postDecision<Preview>(`${api}/preview`, request);
      if (!result.previewToken) {
        setFeedback(result.blockingReasons.map(({ message }) => message).join(" "));
        if (!dialog.current?.open) refresh();
        return;
      }
      setReviewed({ request, result });
      if (!dialog.current?.open) dialog.current?.showModal();
    } catch (error) {
      setFeedback(error instanceof DecisionRejection ? error.message : "The Re-archive preview is unavailable. Try again.");
      if (!dialog.current?.open) refresh();
    } finally {
      setWorking(false);
    }
  }

  async function confirm() {
    if (!reviewed?.result.previewToken) return;
    const mutationKey = pendingKey ?? createMutationKey();
    setPendingKey(mutationKey);
    setWorking(true);
    setFeedback("");
    try {
      await postDecision(`${api}/decisions`, {
        ...reviewed.request, previewToken: reviewed.result.previewToken, mutationKey, acknowledge: true,
      });
      setPendingKey(null);
      setReviewed(null);
      setFeedback(acceptance ? "Re-archive accepted." : "Fresh-source plan saved. Review acceptance when ready.");
      dialog.current?.close();
      refresh();
    } catch (error) {
      if (error instanceof DecisionRejection) {
        setPendingKey(null);
        setReviewed(null);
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

  function updateReplacement(id: Replacement["predecessorEncodeJobId"], replacement: Replacement | null) {
    setSelected((previous) => {
      const others = previous.filter((value) => value.predecessorEncodeJobId !== id);
      return replacement ? [...others, replacement] : others;
    });
  }

  return <section className={styles.panel} aria-labelledby="archive-rearchive">
    <h2 id="archive-rearchive" tabIndex={-1} ref={heading}>Re-archive Acceptance</h2>
    {rearchive.decision ? <>
      <p>Fresh source accepted. New Encoding from the prior archive is blocked.</p>
      <p>Replacement Encode Jobs queued: {rearchive.decision.replacementEncodeJobs.length}</p>
    </> : review.review.outcome === "reviewed_with_selections" ? <p>Fresh source accepted in Catalog Review.</p> : <>
      <p>Review the playback paths for the fresh source, then save the plan. Acceptance separately changes which source can be scheduled.</p>
      <Link href={`/discs/archives/${encodeURIComponent(rearchive.sourceArchiveId)}/review`}>Review the prior source</Link>
      {bindings.length === 0 && <p>Complete Cataloging for both archives before saving a plan.</p>}
      {bindings.length > 0 && <ul className={styles.items}>
        {bindings.map(({ item, candidate }) => {
          const mappingId = item.mapping.mappingId;
          const label = item.mediaTitle ?? item.mapping.label ?? `Inspected title ${item.inspectedTitleNumber ?? "unavailable"}`;
          return <li key={mappingId} className={styles.attempt}>
            {item.candidates.length > 1 ? <label>{label}
              <select disabled={stale || working || pendingKey !== null} value={candidate?.proof.id ?? ""}
                onChange={(event) => setChoices({ ...choices, [mappingId]: event.target.value })}>
                <option value="">Choose a proved path</option>
                {item.candidates.map(({ playback, proof }) => <option key={proof.id} value={proof.id}>{playbackLabel(playback)}</option>)}
              </select>
            </label> : <><strong>{label}</strong><p>{candidate ? playbackLabel(candidate.playback) : "Playback unresolved"}</p></>}
          </li>;
        })}
      </ul>}
      {rearchive.plan && <p>{rearchive.planCurrent ? "Fresh-source plan saved" : "The saved plan needs review against the current evidence."}</p>}
      {rearchive.acceptanceBlockingReasons.map(({ code, message }) => <p key={code}>{message}</p>)}
      <div className={styles.controls}>
        <button type="button" disabled={!canSave || stale || working || pendingKey !== null}
          onClick={(event) => {
            trigger.current = event.currentTarget;
            void preview({ ...scope, action: "save_rearchive_plan", bindings: bindings.flatMap(({ item, candidate }) =>
              candidate ? [{ mappingId: item.mapping.mappingId, playback: candidate.playback }] : []) });
          }}>Preview fresh-source plan</button>
        {rearchive.planCurrent && rearchive.plan && <button type="button"
          disabled={stale || working || pendingKey !== null || rearchive.acceptanceBlockingReasons.length > 0}
          onClick={(event) => {
            trigger.current = event.currentTarget;
            setSelected([]);
            void preview({ ...scope, action: "accept_rearchive", planRevision: rearchive.plan!.revision, replacementEncodes: [] });
          }}>Review acceptance</button>}
        {pendingKey && <button type="button" disabled={working} onClick={() => dialog.current?.showModal()}>Resolve pending Re-archive decision</button>}
      </div>
    </>}
    {feedback && !pendingKey && <p role="status">{feedback}</p>}
    <dialog ref={dialog} className={styles.sourceDialog} aria-labelledby="archive-rearchive-confirm"
      onCancel={(event) => { if (working) event.preventDefault(); }}
      onClose={() => {
        if (!pendingKey) setReviewed(null);
        requestAnimationFrame(() => {
          if (trigger.current?.isConnected && !trigger.current.disabled) trigger.current.focus();
          else heading.current?.focus();
        });
      }}>
      {reviewed?.result.plan && <>
        <h2 id="archive-rearchive-confirm">{acceptance ? "Accept fresh source" : "Save fresh-source plan"}</h2>
        <ul className={styles.items}>{reviewed.result.plan.bindings.map(({ bindingId, mediaTitle, playback }) => <li key={bindingId}>
          {mediaTitle ?? "Catalog mapping"} · {playbackLabel(playback)}
        </li>)}</ul>
        {acceptance && work && <>
          <p>Acceptance blocks new Encoding from the prior archive and preserves its existing jobs and published outputs.</p>
          {work.affectedEncodeJobs.length > 0 && <p>
            Cancellation will be requested for {work.affectedEncodeJobs.length} queued or running Encode Jobs on the prior source.
          </p>}
          {work.failedOutputReservationsToRelease.length > 0 && <p>
            Failed Encode Job reservations to release: {work.failedOutputReservationsToRelease.length}.
          </p>}
          {work.availableReplacements.length > 0 && <fieldset className={styles.rearchiveReplacements} disabled={working || pendingKey !== null}>
            <legend>Optional replacement Encode Jobs</legend>
            {work.availableReplacements.map((job) => {
              const id = job.predecessorEncodeJobId;
              const replacement = selected.find((value) => value.predecessorEncodeJobId === id);
              return <div className={styles.attempt} key={id}>
                <label><input type="checkbox" checked={replacement !== undefined}
                  onChange={(event) => updateReplacement(id, event.target.checked ? {
                    predecessorEncodeJobId: id, bindingId: job.bindingIds[0]!,
                    encodingProfileId: job.encodingProfileId, outputPath: job.outputPath,
                  } : null)} />{job.outputPath} · {job.status}</label>
                {!job.ready && <p>The replacement will wait for the previous Encode Job to settle.</p>}
                {replacement && <>
                  {job.bindingIds.length > 1 && <label>Fresh playback path
                    <select value={replacement.bindingId} onChange={(event) => updateReplacement(id,
                      { ...replacement, bindingId: event.target.value })}>
                      {reviewed.result.plan!.bindings.filter(({ bindingId }) => job.bindingIds.includes(bindingId)).map(({ bindingId, playback }) =>
                        <option value={bindingId} key={bindingId}>{playbackLabel(playback)}</option>)}
                    </select>
                  </label>}
                  <label>Encoding Profile
                    <select value={replacement.encodingProfileId} onChange={(event) => {
                      const profile = work.replacementProfiles.find(({ id }) => id === event.target.value);
                      if (profile) updateReplacement(id, { ...replacement, encodingProfileId: profile.id });
                    }}>
                      {work.replacementProfiles.filter((profile) => profile.active || profile.id === job.encodingProfileId)
                        .map((profile) => <option key={profile.id} value={profile.id}>{profile.displayName}</option>)}
                    </select>
                  </label>
                  <label>Replacement output path
                    <input value={replacement.outputPath} onChange={(event) =>
                      updateReplacement(id, { ...replacement, outputPath: event.target.value })} />
                  </label>
                  <label>Priority
                    <input type="number" step="1" value={replacement.priority ?? ""}
                      onChange={(event) => updateReplacement(id, { ...replacement,
                        priority: event.target.value === "" ? undefined : event.target.valueAsNumber })} />
                  </label>
                </>}
              </div>;
            })}
          </fieldset>}
          {selectionReviewed && <p>{selected.length} replacement Encode Jobs selected.
            {work.replacementEncodes.some(({ replacesExistingOutput }) => replacesExistingOutput) &&
              " The replacement will retain the existing output before publishing to the same path."}</p>}
        </>}
        {feedback && <p role="status">{feedback}</p>}
        <div className={styles.controls}>
          <button type="button" autoFocus disabled={working} onClick={() => dialog.current?.close()}>{pendingKey ? "Close" : "Cancel"}</button>
          {!selectionReviewed && acceptance
            ? <button type="button" disabled={working || stale} onClick={() => void preview({
              ...acceptance, replacementEncodes: selected,
            })}>Preview selected replacements</button>
            : <button type="button" disabled={working || (stale && !pendingKey)} onClick={() => void confirm()}>
              {pendingKey ? "Retry same decision" : acceptance ? "Accept Re-archive" : "Save plan"}
            </button>}
        </div>
      </>}
    </dialog>
  </section>;
}
