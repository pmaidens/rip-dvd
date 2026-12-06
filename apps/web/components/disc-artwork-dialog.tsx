"use client";

import type { ArtworkChangeAction, ArtworkOptions } from "@rip-dvd/application";
import type { ArtworkPreference } from "@rip-dvd/data-access";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { TmdbCredits } from "./tmdb-credits";
import styles from "./disc-identification-dialog.module.css";

export type DiscArtworkTarget = {
  discRecordId: string;
  subjectRevision: number;
  inspectionId: string;
  driveId: string;
  title: string;
  width?: number;
};

const explanations: Record<NonNullable<ArtworkOptions["fallbackReason"]> | ArtworkOptions["discovery"]["state"], string> = {
  generic: "You selected generic artwork.",
  unidentified: "The disc is unidentified.",
  unlinked_subject: "The identification has no linked artwork provider.",
  permission_unavailable: "Provider artwork permission is unavailable.",
  unconfigured: "The artwork provider is unconfigured.",
  no_asset: "No suitable poster is available.",
  no_matching_language: "No poster matches the artwork language preferences.",
  unsuitable: "No suitable poster is available.",
  withdrawn: "The poster was withdrawn.",
  missing_file: "The exact poster file is unavailable.",
  cache_unavailable: "The artwork cache is unavailable.",
  provider_unavailable: "The artwork provider is unavailable.",
  rate_limited: "The artwork provider is rate limiting requests.",
  fetch_failed: "Some provider images could not be downloaded.",
  checked: "",
};

type Poster = ArtworkOptions["options"][number];

function PosterPreview({ poster, onFailure }: { poster: Poster; onFailure?(): void }) {
  const [failed, setFailed] = useState(false);
  return <span className={styles.posterFrame} aria-hidden="true">
    {!failed && <img src={poster.media.url} alt="" className={styles.poster}
      onError={() => { setFailed(true); onFailure?.(); }} />}
  </span>;
}

function posterDetails(poster: Poster) {
  const { language, subject } = poster.provenance;
  const source = subject.seasonNumber !== undefined ? `Season ${subject.seasonNumber}` : subject.mediaType === "movie" ? "Movie" : "Show";
  const languageName = language ? new Intl.DisplayNames(["en"], { type: "language" }).of(language) : "No language tag";
  return `${source} · ${languageName}`;
}

function choiceValue(choice: ArtworkPreference["choice"]) {
  return choice.kind === "poster" ? choice.versionId : choice.kind;
}

function CurrentArtwork({ poster, choice, failed, onFailure }: {
  poster: Poster | null; choice: ArtworkPreference["choice"]; failed: boolean; onFailure(): void;
}) {
  return <>
    <div className={styles.artworkCurrent}>
      {poster ? <PosterPreview key={poster.media.versionId} poster={poster} onFailure={onFailure} />
        : <span className={styles.posterFrame} aria-hidden="true" />}
      <dl>
        <div><dt>Saved preference</dt><dd>{choice.kind === "poster" ? "Pinned poster"
          : choice.kind === "generic" ? "Generic artwork" : "Default artwork"}</dd></div>
        <div><dt>Current image</dt><dd>{poster && !failed ? posterDetails(poster) : "Local disc and title"}</dd></div>
      </dl>
    </div>
    {failed && <p role="status">The current poster could not be loaded.</p>}
  </>;
}

export function DiscArtworkDialog({ target, driveMessage, onDismiss }: {
  target: DiscArtworkTarget;
  driveMessage: string;
  onDismiss(saved?: ArtworkPreference): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const pending = useRef<{ body: string; key: string } | null>(null);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ArtworkOptions | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [failedCurrentVersion, setFailedCurrentVersion] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState<{ message: string; reload: boolean; close: boolean } | null>(null);
  const url = `/api/artwork/${encodeURIComponent(target.discRecordId)}`;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus();
    return () => element.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const query = new URLSearchParams({ view: "options", subjectRevision: String(target.subjectRevision) });
        if (target.width !== undefined) query.set("width", String(target.width));
        const response = await fetch(`${url}?${query}`, {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
        });
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok && result.error?.code === "ARTWORK_SUBJECT_CHANGED") {
          setProblem({ message: "Disc Identification changed. Reopen Change artwork to review the current subject.", reload: false, close: true });
          return;
        }
        if (!response.ok || result.schemaVersion !== 1 || result.discRecordId !== target.discRecordId ||
            result.subjectRevision !== target.subjectRevision) throw new Error("Artwork options unavailable.");
        setReview(result);
      } catch {
        if (!controller.signal.aborted) {
          setProblem({ message: "Artwork options could not be loaded.", reload: true, close: false });
        }
      }
    }
    void read();
    return () => controller.abort();
  }, [url, target.discRecordId, target.subjectRevision, target.width, attempt]);

  function reload() {
    pending.current = null;
    setReview(null);
    setSelected(null);
    setFailedCurrentVersion(null);
    setProblem(null);
    setAttempt((previous) => previous + 1);
    closeButton.current?.focus();
  }

  const value = selected ?? (review ? choiceValue(review.choice) : "");
  const poster = review?.poster.state === "available" ? review.poster : null;
  const currentPreviewFailed = poster !== null && failedCurrentVersion === poster.media.versionId;
  const available = value === "default" || value === "generic" || review?.options.some(({ media }) => media.versionId === value);
  const restoration = review?.restoration?.state;

  async function save() {
    if (!review || !available || saving.current || problem?.reload || problem?.close) return;
    const action: ArtworkChangeAction = value === "default" ? "reset" : value === "generic" ? "use-generic" : "select";
    const body = {
      action, expectedSubjectRevision: review.subjectRevision, expectedArtworkRevision: review.artworkRevision,
      ...(action === "select" ? { versionId: value } : {}),
    };
    const input = JSON.stringify(body);
    if (pending.current?.body !== input) pending.current = { body: input, key: createMutationKey() };
    saving.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, mutationKey: pending.current.key }),
        signal: AbortSignal.timeout(10_000),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status < 500) {
          const close = result.error?.code === "ARTWORK_SUBJECT_CHANGED";
          setProblem({ message: result.error?.message ?? "Artwork could not be saved.", close, reload: !close });
          return;
        }
        throw new Error("Artwork save unavailable.");
      }
      if (result.discRecordId !== target.discRecordId || result.subjectRevision !== target.subjectRevision) {
        throw new Error("Unexpected artwork save response.");
      }
      onDismiss(result);
    } catch {
      setProblem({ message: "The save could not be confirmed. Retry to use the same save request.", reload: false, close: false });
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="disc-artwork-heading"
    onCancel={(event) => { event.preventDefault(); if (!saving.current) onDismiss(); }}>
    <header className={styles.header}>
      <div><h2 id="disc-artwork-heading">Change artwork</h2><p className={styles.artworkTitle}>{target.title}</p></div>
      <button type="button" ref={closeButton} disabled={busy} onClick={() => onDismiss()}>Close</button>
    </header>
    <p role="status" className={styles.driveMessage}>{driveMessage}</p>
    {!review && !problem && <p role="status">Checking artwork options…</p>}
    {problem && <p role="alert" className={styles.error}>{problem.message}</p>}
    {problem?.reload && <button type="button" onClick={reload}>Reload artwork options</button>}
    {review && <>
      <CurrentArtwork poster={poster} choice={review.choice} failed={currentPreviewFailed}
        onFailure={() => setFailedCurrentVersion(poster?.media.versionId ?? null)} />
      {review.fallbackReason && <p>{explanations[review.fallbackReason]}</p>}
      {restoration && restoration !== "restored" && restoration !== review.discovery.state &&
        <p>{restoration === "different_bytes" ? "The provider supplied a different version of the pinned poster."
          : restoration === "fetch_failed" ? "The pinned poster could not be downloaded." : explanations[restoration]}</p>}
      {["provider_unavailable", "rate_limited", "fetch_failed", "cache_unavailable", "unconfigured"].some(
        (state) => state === review.discovery.state,
      ) && review.discovery.state !== review.fallbackReason && <p role="status">{explanations[review.discovery.state]}</p>}
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <fieldset className={styles.results} disabled={busy || Boolean(problem?.reload || problem?.close)}>
          <legend>Artwork preference</legend>
          <label className={styles.candidate}>
            <input type="radio" name="artwork" value="default" checked={value === "default"} onChange={() => setSelected("default")} />
            Reset to default
          </label>
          <label className={styles.candidate}>
            <input type="radio" name="artwork" value="generic" checked={value === "generic"} onChange={() => setSelected("generic")} />
            Use generic artwork
          </label>
          <div className={styles.artworkOptions}>
            {review.options.map((option, index) => <label key={option.media.versionId} className={styles.candidate}>
              <input type="radio" name="artwork" value={option.media.versionId} checked={value === option.media.versionId}
                onChange={() => setSelected(option.media.versionId)} />
              <PosterPreview poster={option} />
              <span>Poster {index + 1}<small>{posterDetails(option)}</small>
                {!currentPreviewFailed && option.media.versionId === review.rendered.posterVersionId && <small>Current image</small>}
              </span>
            </label>)}
          </div>
        </fieldset>
        <div className={styles.actions}>
          <button type="submit" className={styles.save}
            disabled={busy || !available || value === choiceValue(review.choice) || Boolean(problem?.reload || problem?.close)}>
            {busy ? "Saving…" : "Save artwork"}
          </button>
        </div>
      </form>
      {(poster || review.options.length > 0) && <TmdbCredits id="disc-artwork-credits" className={styles.credits} />}
    </>}
  </dialog>;
}
