"use client";

import type { DiscIdentificationCandidate, DiscIdentificationReview } from "@rip-dvd/application";
import type { DiscIdentificationDecision } from "@rip-dvd/data-access";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { DiscIdentificationSearchFields } from "./disc-identification-search";
import { TmdbCredits } from "./tmdb-credits";
import styles from "./disc-identification-dialog.module.css";

export const discIdentificationHistoryKey = "discIdentificationRecord";

export type DiscIdentificationTarget = {
  discRecordId: string;
  inspectionId: string;
  driveId: string;
  historyId: string;
  label: string | null;
};

type Draft = { kind: "movie" | "tv_show"; title: string; season: string };
type Archive = DiscIdentificationReview["archive"];
export type DiscIdentificationSaved = {
  decision: DiscIdentificationDecision;
  openCataloging: boolean;
  kind: "identification" | "release-context";
};

function draftFor(identity: DiscIdentificationReview["identity"]): Draft {
  return { kind: identity?.kind ?? "movie", title: identity?.title ?? "", season: String(identity?.seasonNumber ?? "") };
}

function ArchiveStatus({ archive, lastKnown }: { archive: Archive; lastKnown: boolean }) {
  const label = archive?.state === "saved" ? "Archive saved" : archive?.state === "failed" ? "Archive failed" :
    archive?.state === "cancelled" ? "Archiving cancelled" : archive?.state === "archiving" ?
      archive.percent === null ? "Archiving · progress unavailable" : `Archiving · ${archive.percent}%` : "";
  return <>
    <p className={styles.archiveStatus} role="status">{label && (lastKnown ? "Last known. " + label : label)}</p>
    {archive?.state === "archiving" &&
      <progress className={styles.progress} aria-label={lastKnown ? "Last known Archiving progress" : "Archiving progress"}
        max={100} value={archive.percent ?? undefined} />}
  </>;
}

export function DiscIdentificationDialog({ target, driveMessage, offerCataloging = false, onDismiss }: {
  target: Pick<DiscIdentificationTarget, "discRecordId" | "historyId" | "label"> & { inspectionId?: string };
  driveMessage: string;
  offerCataloging?: boolean;
  onDismiss(saved: DiscIdentificationSaved | null): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const saveAndOpenButton = useRef<HTMLButtonElement>(null);
  const unidentifiedButton = useRef<HTMLButtonElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const finishing = useRef(false);
  const receipt = useRef<DiscIdentificationSaved | null>(null);
  const pending = useRef<{ input: string; key: string } | null>(null);
  const inFlight = useRef(false);
  const [review, setReview] = useState<DiscIdentificationReview | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [queryDraft, setQueryDraft] = useState<string | null>(null);
  const [candidate, setCandidate] = useState<DiscIdentificationCandidate | null>(null);
  const [candidateSeason, setCandidateSeason] = useState("");
  const [releaseDraft, setReleaseDraft] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [observation, setObservation] = useState<DiscIdentificationReview | null>(null);
  const [lastKnown, setLastKnown] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saveState, setSaveState] = useState<"ready" | "saving" | "retry" | "conflict">("ready");
  const [saveError, setSaveError] = useState("");
  const url = `/api/disc-identification/${encodeURIComponent(target.discRecordId)}`;
  const initial = draftFor(review?.identity ?? null);
  const fields = draft ?? initial;
  const suggestedQuery = review?.suggestedQuery ?? "";
  const query = queryDraft ?? suggestedQuery;
  const releaseMemberships = observation?.releaseMemberships ?? [];
  const selectedReleaseId = releaseDraft ?? observation?.releaseId ?? "";
  const selectedMembership = releaseMemberships.find((membership) => membership.releaseId === selectedReleaseId);
  const unavailableSelection = Boolean(selectedReleaseId && !selectedMembership);
  const dirty = candidate !== null || query !== suggestedQuery || releaseDraft !== null ||
    fields.kind !== initial.kind || fields.title !== initial.title || fields.season !== initial.season;
  const saving = saveState === "saving";
  const canSave = review !== null && !saving && saveState !== "conflict";
  const hasIdentityDraft = manual ? Boolean(fields.title.trim() && (draft || releaseDraft === null)) : candidate !== null;
  const canSaveDecision = canSave && (hasIdentityDraft || releaseDraft !== null) &&
    (!unavailableSelection || saveState === "retry");
  const cataloging = observation?.cataloging;
  const showSaveAndOpen = offerCataloging && Boolean(cataloging?.layoutRevision);
  const savedIdentity = observation?.identity;
  const canSaveAndOpen = canSaveDecision && Boolean(hasIdentityDraft || savedIdentity);
  const editedKind = manual ? fields.kind : candidate?.subject.kind;
  const editedTitle = manual ? fields.title.trim() : candidate?.title;
  const editedSeason = editedKind === "tv_show" ? (manual ? fields.season : candidateSeason) : "";
  const editedSubject = manual ? undefined : candidate?.subject;
  const changesMappingContext = Boolean(hasIdentityDraft && (cataloging?.draftRevision || cataloging?.completedRevisionId) && editedTitle &&
    (editedKind !== savedIdentity?.kind || editedTitle !== savedIdentity?.title ||
      (editedSeason === "" ? null : Number(editedSeason)) !== (savedIdentity?.seasonNumber ?? null) ||
      editedSubject?.source !== savedIdentity?.subject?.source || editedSubject?.id !== savedIdentity?.subject?.id));

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus();
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    if (confirming) keepEditing.current?.focus();
  }, [confirming]);

  useEffect(() => {
    const controller = new AbortController();
    let nextRead: ReturnType<typeof setTimeout>;
    const readUrl = target.inspectionId ? `${url}?inspection=${encodeURIComponent(target.inspectionId)}` : url;
    async function read() {
      try {
        const response = await fetch(readUrl, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) });
        if (!response.ok) throw new Error("Disc Identification unavailable");
        const current: DiscIdentificationReview = await response.json();
        if (current.discRecordId !== target.discRecordId) throw new Error("Disc Identification target changed");
        if (controller.signal.aborted) return;
        setReview((previous) => previous ?? current);
        setObservation(current);
        setLastKnown(false);
        setReadFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setReadFailed(true);
        setLastKnown(true);
      }
      nextRead = setTimeout(() => void read(), 1_000);
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(nextRead);
    };
  }, [url, target.discRecordId, target.inspectionId]);

  function confirmDismissal() {
    if (confirming) return;
    const focused = document.activeElement;
    returnTo.current = focused instanceof HTMLElement && dialog.current?.contains(focused) ? focused : null;
    setConfirming(true);
  }

  useLayoutEffect(() => {
    function back(event: PopStateEvent) {
      if (event.state?.[discIdentificationHistoryKey] === target.historyId) return;
      if (!finishing.current && (dirty || inFlight.current)) {
        window.history.pushState({ ...window.history.state, [discIdentificationHistoryKey]: target.historyId }, "");
        if (!inFlight.current) confirmDismissal();
        return;
      }
      dialog.current?.close();
      onDismiss(receipt.current);
    }
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  });

  function close() {
    if (inFlight.current || finishing.current) return;
    if (dirty) confirmDismissal();
    else finish();
  }

  function finish(saved: DiscIdentificationSaved | null = null) {
    if (finishing.current) return;
    finishing.current = true;
    receipt.current = saved;
    window.history.back();
  }

  function continueEditing() {
    setConfirming(false);
    // Wait until the form is visible again before restoring focus.
    requestAnimationFrame(() => (returnTo.current?.isConnected ? returnTo.current : closeButton.current)?.focus());
  }

  function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab") return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      "button:enabled, input:enabled, select:enabled, a[href]",
    )).filter((control) => control.getClientRects().length > 0);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  async function save(action: "save" | "mark-unidentified", openCataloging = false) {
    if (!review || !(action === "save" ? (openCataloging ? canSaveAndOpen : canSaveDecision) : canSave) ||
        inFlight.current || finishing.current) return;
    const title = fields.title.trim();
    const seasonNumber = editedSeason === "" ? null : Number(editedSeason);
    if (action === "save" && hasIdentityDraft && seasonNumber !== null && (!Number.isSafeInteger(seasonNumber) || seasonNumber < 0)) {
      setSaveError("Enter a non-negative whole Season number, or leave it blank.");
      return;
    }
    const input = {
      action,
      expectedDecisionRevision: review.decisionRevision,
      ...(action === "save" && hasIdentityDraft ? manual ? { kind: fields.kind, title, seasonNumber }
        : { candidate: candidate?.selection, seasonNumber } : {}),
      ...(action === "save" && releaseDraft !== null ? { releaseId: releaseDraft || null } : {}),
    };
    const serialized = JSON.stringify(input);
    const key = pending.current?.input === serialized ? pending.current.key : createMutationKey();
    pending.current = { input: serialized, key };
    inFlight.current = true;
    (openCataloging ? saveAndOpenButton.current : action === "save" ? saveButton.current : unidentifiedButton.current)?.focus();
    setSaveState("saving");
    setSaveError("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, mutationKey: key }),
        signal: AbortSignal.timeout(12_000),
      });
      if (response.status >= 500) throw new Error("Save unavailable");
      if (!response.ok) {
        const failure = await response.json();
        setSaveState(response.status === 409 ? "conflict" : "ready");
        setSaveError(failure?.error?.message ?? "Disc Identification could not be saved.");
        return;
      }
      const saved: DiscIdentificationDecision = await response.json();
      if (saved.discRecordId !== target.discRecordId || (openCataloging && !saved.identity)) throw new Error("Save unavailable");
      finish({ decision: saved, openCataloging, kind: action === "save" && !hasIdentityDraft ? "release-context" : "identification" });
    } catch {
      setSaveState("retry");
      setSaveError("The save could not be confirmed. Submit the same decision to check the original save.");
    } finally {
      inFlight.current = false;
    }
  }

  function chooseCandidate(choice: DiscIdentificationCandidate) {
    const sameSubject = (subject: typeof choice.subject | undefined) =>
      subject?.source === choice.subject.source && subject.kind === choice.subject.kind && subject.id === choice.subject.id;
    if (!sameSubject(candidate?.subject)) {
      setCandidateSeason(sameSubject(review?.identity?.subject) ? initial.season : "");
    }
    setCandidate(choice);
    setManual(false);
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="disc-identification-heading"
    onCancel={(event) => {
      event.preventDefault();
      if (confirming) continueEditing();
      else close();
    }} onKeyDown={trapTab}>
    <header className={styles.header}>
      <h2 id="disc-identification-heading">Disc Identification</h2>
      {!confirming && <button ref={closeButton} type="button" onClick={close} aria-disabled={saving}>Close</button>}
    </header>
    {confirming && <>
      <p role="status">Discard unsaved identification changes?</p>
      <div className={styles.actions}>
        <button ref={keepEditing} type="button" onClick={continueEditing}>Keep editing</button>
        <button type="button" onClick={() => finish()}>Discard changes</button>
      </div>
    </>}
    <div hidden={confirming}>
      <ArchiveStatus archive={observation?.archive ?? null} lastKnown={lastKnown} />
      <dl className={styles.facts}>
        <div><dt>Observed label</dt><dd>{(review ? review.observedLabel : target.label) ?? "Unavailable"}</dd></div>
        {observation && <>
          <div><dt>Saved identity</dt><dd>
            {observation.identity ? <>
              {observation.identity.title} · {observation.identity.kind === "movie" ? "Movie" : "TV Show"}
              {observation.identity.seasonNumber !== null && ` · Season ${observation.identity.seasonNumber}`}
            </> : observation.provenance ? "Marked unidentified" : "No identification saved"}
          </dd></div>
          {observation.provenance?.kind === "operator" && <div><dt>Provenance</dt><dd>Operator decision</dd></div>}
          {observation.lookup.message && <div><dt>Automatic lookup</dt><dd role="status">{observation.lookup.message}</dd></div>}
        </>}
      </dl>
      <p role="status" className={styles.driveMessage}>{driveMessage}</p>
      {!review && <p role="status">{readFailed ? "Disc Identification is unavailable. Retrying…" : "Loading identification…"}</p>}
      {review && <>
        <DiscIdentificationSearchFields url={url} discRecordId={target.discRecordId} query={query} onQueryChange={setQueryDraft} selected={manual ? null : candidate}
          choose={chooseCandidate} disabled={saving} />
        {!manual && candidate && <p className={styles.selection} role="status">Selected candidate · {candidate.title} · {candidate.subject.kind === "movie" ? "Movie" : "TV Show"}
          {candidate.year !== null && ` · ${candidate.year}`}</p>}
        <button type="button" aria-expanded={manual} aria-controls="manual-disc-identification"
          disabled={saving} onClick={() => setManual(!manual)}>{manual ? "Use search results" : "Enter a title manually"}</button>
        <form noValidate={!hasIdentityDraft} onSubmit={(event) => {
          event.preventDefault();
          void save("save", (event.nativeEvent as SubmitEvent).submitter === saveAndOpenButton.current && showSaveAndOpen);
        }}>
        <fieldset id="manual-disc-identification" hidden={!manual} disabled={!manual || saving} className={styles.fields}>
          <legend>Manual identification</legend>
          <label>Type
            <select value={fields.kind} onChange={(event) => setDraft({
              ...fields, kind: event.target.value === "tv_show" ? "tv_show" : "movie",
            })}>
              <option value="movie">Movie</option>
              <option value="tv_show">TV Show</option>
            </select>
          </label>
          <label>Title
            <input type="text" required maxLength={500} value={fields.title}
              onChange={(event) => setDraft({ ...fields, title: event.target.value })} />
          </label>
          {fields.kind === "tv_show" && <label><span className={styles.fieldLabel}>Season <small>(optional)</small></span>
            <input type="number" min="0" step="1" value={fields.season}
              onChange={(event) => setDraft({ ...fields, season: event.target.value })} />
          </label>}
        </fieldset>
        {!manual && candidate?.subject.kind === "tv_show" && <label className={styles.candidateSeason}>
          <span className={styles.fieldLabel}>Season <small>(optional)</small></span>
          <input type="number" min="0" step="1" disabled={saving} value={candidateSeason}
            onChange={(event) => setCandidateSeason(event.target.value)} />
        </label>}
        {(releaseMemberships.length > 0 || unavailableSelection) && <div className={styles.fields}>
          <label><span className={styles.fieldLabel}>Release context <small>(optional)</small></span>
            <select value={selectedReleaseId} disabled={saving} onChange={(event) => {
              const releaseId = event.target.value;
              setReleaseDraft(releaseId === (observation?.releaseId ?? "") ? null : releaseId);
            }}>
              <option value="">No Release context</option>
              {unavailableSelection && <option value={selectedReleaseId} disabled>Membership unavailable</option>}
              {releaseMemberships.map(({ releaseId, label, details }) => <option key={releaseId} value={releaseId}>
                {label}{details && ` · ${details}`}
              </option>)}
            </select>
          </label>
          {selectedMembership && <p>
            Printed disc number {selectedMembership.discNumber ?? "unrecorded"} · Role {selectedMembership.role ?? "unrecorded"}
          </p>}
        </div>}
        {saveError && <p role="alert" className={styles.error}>{saveError}</p>}
        {changesMappingContext && <p role="status">
          Changing the identified work or Season requires reviewing prior title mappings.
        </p>}
        <p className={styles.saveStatus} role="status">{saving ? "Saving identification…" : ""}</p>
        <div className={styles.actions}>
          <button ref={unidentifiedButton} type="button" aria-disabled={!canSave}
            onClick={() => void save("mark-unidentified")}>Mark unidentified</button>
          <button ref={saveButton} type="submit" className={styles.save} aria-disabled={!canSaveDecision}>Save</button>
          {showSaveAndOpen && <button ref={saveAndOpenButton} type="submit" className={styles.save}
            aria-disabled={!canSaveAndOpen}>Save and open Cataloging</button>}
        </div>
        </form>
        <TmdbCredits id="disc-identification-credits" className={styles.credits} />
      </>}
    </div>
  </dialog>;
}
