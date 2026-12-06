"use client";

import type { createApplicationOperations } from "@rip-dvd/application";
import type { DiscCatalogExpected, MovieCatalogEdit, PreviewDiscCatalogInput } from "@rip-dvd/data-access";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, useTransition, type ReactNode } from "react";

import { createMutationKey } from "../lib/mutation-key";
import styles from "./disc-intake-details.module.css";

type Suggestion = Extract<Awaited<ReturnType<ReturnType<typeof createApplicationOperations>["suggestDiscCatalog"]>>, { kind: "movie" }>;
type MoviePreview = ReturnType<ReturnType<typeof createApplicationOperations>["previewDiscCatalogCorrection"]>;
type MovieWrite = PreviewDiscCatalogInput & { kind: "movie" };
type Editor = {
  disabled: boolean;
  extras: Suggestion["extras"];
  save: (edits: readonly MovieCatalogEdit[], reviewedMovieOverlaps?: MovieWrite["reviewedMovieOverlaps"]) => Promise<boolean>;
};
const MovieCatalogEditor = createContext<Editor | null>(null);

function revisionKey({ identificationRevision, layoutRevision, draftRevision }: DiscCatalogExpected) {
  return JSON.stringify([identificationRevision, layoutRevision, draftRevision]);
}

function responseMessage(result: { error?: string | { message?: string } }) {
  return typeof result.error === "string" ? result.error : result.error?.message;
}

type PreviewBinding = MoviePreview["affectedBindings"][number]["after"][number];

function PlaybackBindingList({ items }: {
  items: readonly Pick<PreviewBinding, "playback" | "reasons" | "readinessReasons" | "role" | "mediaTitle" | "inspectedTitleNumber">[];
}) {
  if (!items.length) return <p>No mappings.</p>;
  return <ul className={styles.evidenceItems}>{items.map(({
    role, playback, reasons, readinessReasons, mediaTitle, inspectedTitleNumber,
  }, index) => {
    const messages = [...new Set([...reasons, ...readinessReasons].map(({ message }) => message))];
    const source = playback
      ? `Saved Title ${playback.titleNumber}${playback.chapterStart !== null ? `, chapters ${playback.chapterStart}–${playback.chapterEnd}` : ""} · Angle ${playback.effectiveAngle}`
      : "Playback unresolved";
    return <li key={index}>
      {mediaTitle ?? role.replaceAll("_", " ")}
      {inspectedTitleNumber != null && ` · Inspected Title ${inspectedTitleNumber}`}
      {" · "}{source}
      {messages.map((message) => <p key={message}>{message}</p>)}
    </li>;
  })}</ul>;
}

export function MovieDiscCatalog({ id, expected, editing, completedRevisionId, unresolvedCount, firstPageHref, children }: {
  id: MovieWrite["discRecordId"];
  expected: DiscCatalogExpected;
  editing: boolean;
  completedRevisionId: string | null;
  unresolvedCount: number;
  firstPageHref: string | null;
  children: ReactNode;
}) {
  const router = useRouter();
  const path = `/api/disc-catalogs/${encodeURIComponent(id)}`;
  const storageKey = `rip-dvd.disc-catalog.movie:${id}`;
  const revision = revisionKey(expected);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState("");
  const [refreshing, startRefresh] = useTransition();
  const [staleRevision, setStaleRevision] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [suggestionError, setSuggestionError] = useState(false);
  const [reloadSuggestion, setReloadSuggestion] = useState(0);
  const [preview, setPreview] = useState<{ input: MovieWrite; result: MoviePreview } | null>(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  const currentSuggestion = suggestion && revisionKey(suggestion.expected) === revision ? suggestion : null;
  const currentPreview = preview && revisionKey(preview.input.expected) === revision && preview.result.completedRevisionId === completedRevisionId
    ? preview : null;
  const disabled = !ready || sending || refreshing || pending !== null || staleRevision === revision;
  const canEdit = editing && !currentSuggestion?.questions.some(({ code }) => code === "IDENTIFY_MOVIE");

  useEffect(() => {
    mounted.current = true;
    try { setPending(sessionStorage.getItem(storageKey)); } catch { /* The current page keeps the pending request. */ }
    setReady(true);
    return () => { mounted.current = false; };
  }, [storageKey]);

  useEffect(() => {
    if (!editing) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${path}/suggestion`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) });
        const result: Suggestion = await response.json();
        if (!response.ok || result.kind !== "movie" || result.discRecordId !== id) throw new Error("Suggestion unavailable");
        if (!controller.signal.aborted) {
          setSuggestion(result);
          setSuggestionError(revisionKey(result.expected) !== revision);
        }
      } catch {
        if (!controller.signal.aborted) setSuggestionError(true);
      }
    })();
    return () => controller.abort();
  }, [editing, id, path, reloadSuggestion, revision]);

  function write(intent: MovieWrite["intent"], edits: readonly MovieCatalogEdit[], reviewedMovieOverlaps?: MovieWrite["reviewedMovieOverlaps"]): MovieWrite {
    return { kind: "movie", discRecordId: id, intent, expected, edits, ...(reviewedMovieOverlaps && { reviewedMovieOverlaps }) };
  }

  async function submit(body: string) {
    if (busy.current) return false;
    busy.current = true;
    setPending(body);
    setSending(true);
    setStatus("Saving Disc Catalog…");
    try { sessionStorage.setItem(storageKey, body); } catch { /* The current page keeps the pending request. */ }
    try {
      const response = await fetch(`${path}/movie`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(12_000),
      });
      const result = await response.json();
      const success = response.ok && result.schemaVersion === 1 && result.discRecordId === id && result.expected;
      const rejection = responseMessage(result);
      if (!success && (!rejection || ![400, 403, 404, 409, 415].includes(response.status))) {
        throw new Error("Disc Catalog response unavailable");
      }
      try {
        if (sessionStorage.getItem(storageKey) === body) sessionStorage.removeItem(storageKey);
      } catch { /* Storage is optional. */ }
      if (!mounted.current) return false;
      setPending(null);
      setPreview(null);
      if (success) {
        setStatus(result.draft ? "Movie Catalog draft saved." : "Movie Catalog completed.");
        startRefresh(() => {
          if (firstPageHref) router.replace(firstPageHref);
          else router.refresh();
        });
        return true;
      }
      setStatus(rejection!);
      if (result.error?.code === "STALE_CATALOG_REVISION") setStaleRevision(revision);
      return false;
    } catch {
      if (mounted.current) setStatus("The result is unconfirmed. Retry the original save.");
      return false;
    } finally {
      busy.current = false;
      if (mounted.current) setSending(false);
    }
  }

  function save(input: MovieWrite, previewToken?: string) {
    return submit(JSON.stringify({ ...input, mutationKey: createMutationKey(), ...(previewToken && { previewToken, acknowledge: true }) }));
  }

  async function previewCorrection() {
    if (disabled || busy.current) return;
    busy.current = true;
    const input = write("complete", []);
    setSending(true);
    setStatus("Preparing correction preview…");
    try {
      const response = await fetch(`${path}/preview`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(12_000),
      });
      const result = await response.json();
      if (!mounted.current) return;
      if (!response.ok) {
        setStatus(responseMessage(result) ?? "The correction preview is unavailable.");
        if (result.error?.code === "STALE_CATALOG_REVISION") setStaleRevision(revision);
        return;
      }
      if (result.schemaVersion !== 1 || result.discRecordId !== id || typeof result.previewToken !== "string") throw new Error("Invalid preview");
      setPreview({ input, result });
      setStatus("");
    } catch {
      if (mounted.current) setStatus("The correction preview is unavailable.");
    } finally {
      busy.current = false;
      if (mounted.current) setSending(false);
    }
  }

  const acceptance = currentSuggestion?.acceptance;
  return <MovieCatalogEditor.Provider value={canEdit ? {
    disabled: disabled || currentPreview !== null,
    extras: currentSuggestion?.extras ?? [],
    save: (edits, overlaps) => save(write("save_draft", edits, overlaps)),
  } : null}>
    {(editing || pending || status) && <section className={styles.panel} aria-label="Movie Cataloging">
      <h2>Movie Cataloging</h2>
      {currentSuggestion?.questions.map(({ code, message }) => <p key={code}>{message}</p>)}
      {suggestionError && <div className={styles.controls}>
        <p>Movie suggestions are unavailable.</p>
        <button type="button" onClick={() => { setSuggestionError(false); setReloadSuggestion((count) => count + 1); router.refresh(); }}>Reload suggestions</button>
      </div>}
      {acceptance && !currentPreview && <>
        <ul className={styles.evidenceItems}>{currentSuggestion.titles.map((title) => {
          if (title.action === "map") return <li key={title.layoutTitleId}>Title {title.titleNumber} · Main feature suggested by duration</li>;
          if (title.action === "dismiss") return <li key={title.layoutTitleId}>Title {title.titleNumber} · Dismiss · {title.reason}</li>;
          return null;
        })}</ul>
        <button type="button" disabled={disabled} onClick={() => void save(acceptance)}>Confirm Movie proposal</button>
      </>}
      {canEdit && expected.draftRevision && unresolvedCount === 0 && !currentPreview && (
        completedRevisionId
          ? <button type="button" disabled={disabled} onClick={() => void previewCorrection()}>Preview correction</button>
          : <button type="button" disabled={disabled} onClick={() => void save(write("complete", []))}>Complete Movie Catalog</button>
      )}
      {currentPreview && <section aria-label="Correction preview">
        <h3>Review correction</h3>
        <p>Completing this draft makes its mappings current. The previous revision stays in history.</p>
        <ul className={styles.evidenceItems}>
          {currentPreview.result.titles?.map((title, index) => <li key={index}>Title {title.titleNumber} · {title.action === "dismiss"
            ? `Dismissed · ${title.reason}`
            : `${title.label || title.target.title}${title.source.kind === "chapter_range"
              ? ` · Chapters ${title.source.chapterStart}–${title.source.chapterEnd}` : ""} · ${title.suggestedOutputName ?? "Output name unavailable"}`
          }{title.action === "map" && title.requiresDistinctName && " · Encoding requires a distinct output name"}</li>)}
        </ul>
        <p>Archive Review verifies saved-source playback bindings before Encoding.</p>
        <p>{currentPreview.result.archiveIds.length} saved archives · {currentPreview.result.affectedWork.length} active Encode Jobs</p>
        {currentPreview.result.affectedBindings.length > 0 && <details>
          <summary>Playback bindings</summary>
          <ul>{currentPreview.result.affectedBindings.map(({ archiveId, before, after }) => <li key={archiveId}>
            <Link href={`/discs/archives/${encodeURIComponent(archiveId)}/review`}>Review saved archive</Link>
            <h4>Current bindings</h4>
            <PlaybackBindingList items={before.items.map((item) => ({ ...item, role: item.mapping.role }))} />
            <h4>Proposed bindings</h4>
            <PlaybackBindingList items={after} />
          </li>)}</ul>
        </details>}
        {currentPreview.result.affectedWork.length > 0 && <ul>{currentPreview.result.affectedWork.map((job) => <li key={job.id}>{job.status} · {job.outputPath}</li>)}</ul>}
        <div className={styles.controls}>
          <button type="button" disabled={disabled} onClick={() => void save(currentPreview.input, currentPreview.result.previewToken)}>Confirm correction</button>
          <button type="button" disabled={sending} onClick={() => setPreview(null)}>Cancel preview</button>
        </div>
      </section>}
      {pending && !sending && <button type="button" onClick={() => void submit(pending)}>Retry original save</button>}
      {staleRevision === revision && <button type="button" onClick={() => {
        setStaleRevision(null);
        setReloadSuggestion((count) => count + 1);
        startRefresh(() => {
          if (firstPageHref) router.replace(firstPageHref);
          else router.refresh();
        });
      }}>Review current Disc Catalog</button>}
      {status && <p role="status">{status}</p>}
    </section>}
    {children}
  </MovieCatalogEditor.Provider>;
}

export function useMovieCatalogEditor() {
  return useContext(MovieCatalogEditor);
}
