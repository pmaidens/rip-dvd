"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import type { createApplicationOperations } from "@rip-dvd/application";
import type { CatalogExtraRole, TvCatalogEdit } from "@rip-dvd/data-access";

import { createMutationKey } from "../lib/mutation-key";
import detailsStyles from "./disc-intake-details.module.css";
import { activeDispositions, episodeCode, episodeKey, type Episode, type EpisodeChoice, type ManualEpisode,
  type Title, type TitleChange, type TitleProposal } from "./tv-catalog-pass";
import styles from "./tv-catalog-workspace.module.css";

export function CatalogDialog({ heading, children, close, returnFocusTo }: {
  heading: string; children: ReactNode; close: () => void; returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const trigger = returnFocusTo?.current ?? document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (trigger instanceof HTMLElement) trigger.focus();
    };
  }, [returnFocusTo]);
  return <dialog ref={dialog} className={detailsStyles.sourceDialog} aria-labelledby="tv-catalog-dialog-title"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <h2 id="tv-catalog-dialog-title">{heading}</h2>
    {children}
  </dialog>;
}

export function EpisodeFields({ heading, initial, allowPlaceholder, onSave, close, children, busy, submitLabel, discard, returnFocusTo }: {
  heading: string;
  initial?: { number: number | null; title: string; placeholder?: boolean };
  allowPlaceholder: boolean;
  onSave: (details: ManualEpisode) => void;
  close: () => void;
  children?: ReactNode;
  busy?: boolean;
  submitLabel?: string;
  discard?: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const [name, setName] = useState(initial?.title ?? "");
  const [placeholder, setPlaceholder] = useState(initial?.placeholder ?? false);
  return <CatalogDialog heading={heading} close={close} returnFocusTo={returnFocusTo}>
    {children}
    <form className={styles.fields} onSubmit={(event) => {
      event.preventDefault();
      if (!name.trim() && !placeholder) return;
      const data = new FormData(event.currentTarget);
      const episodeNumber = Number(data.get("episodeNumber"));
      onSave({ clientRef: createMutationKey(), episodeNumber,
        ...(name.trim() ? { title: name.trim() } : { acceptNumberedPlaceholder: true }) });
    }}>
      <label>Episode number<input name="episodeNumber" required type="number" min="1" max={Number.MAX_SAFE_INTEGER}
        defaultValue={initial?.number ?? undefined} /></label>
      <label>Episode name<input value={name} onChange={(event) => setName(event.currentTarget.value)}
        required={!placeholder} maxLength={2000} /></label>
      {allowPlaceholder && <label className={styles.check}>
        <input type="checkbox" checked={placeholder} onChange={(event) => setPlaceholder(event.currentTarget.checked)} />
        Accept a numbered placeholder if the name is blank
      </label>}
      <div className={styles.actions}>
        <button type="submit" disabled={busy || (!name.trim() && !placeholder)}>{submitLabel ?? "Save Episode details"}</button>
        {discard && <button type="button" onClick={discard}>Discard pending Episode</button>}
        <button type="button" disabled={busy} onClick={close}>Cancel</button>
      </div>
    </form>
  </CatalogDialog>;
}

type EpisodePreview = ReturnType<ReturnType<typeof createApplicationOperations>["previewMediaItemChange"]>;

export function SharedEpisodeEditor({ episode, close, saved, returnFocusTo }: {
  episode: Episode; close: () => void; saved: () => void; returnFocusTo: RefObject<HTMLElement | null>;
}) {
  const endpoint = `/api/media-items/${encodeURIComponent(episode.id)}`;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [preview, setPreview] = useState<EpisodePreview | null>(null);
  const [request, setRequest] = useState<string | null>(null);

  async function review(details: ManualEpisode) {
    if (busy || !details.title) return;
    setBusy(true);
    setMessage("");
    try {
      const changes = {
        ...(details.title !== episode.name ? { title: details.title } : {}),
        ...(details.episodeNumber !== episode.episodeNumber ? { episodeNumber: details.episodeNumber } : {}),
      };
      if (Object.keys(changes).length === 0) throw new Error("Change the Episode name or number to preview an update.");
      if (changes.title && changes.title.length > 256) throw new Error("Enter an Episode name of up to 256 characters.");
      const params = new URLSearchParams({ action: "update", changes: JSON.stringify(changes) });
      const response = await fetch(`${endpoint}?${params}`, { signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw new Error("Could not preview Episode details. Try again.");
      const result: EpisodePreview = await response.json();
      if (result.itemRevision !== episode.itemRevision) {
        throw new Error("This Episode changed. Reload the Season Roster before editing it.");
      }
      if (result.availability.state !== "available") throw new Error(result.availability.reason ?? "The change is unavailable.");
      setRequest(JSON.stringify({ changes, mutationKey: createMutationKey(), acknowledgedRevision: result.revision }));
      setPreview(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not preview Episode details.");
    } finally { setBusy(false); }
  }

  async function confirm() {
    if (busy || !request) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, { method: "POST", body: request, signal: AbortSignal.timeout(12_000),
        headers: { "Content-Type": "application/json" } });
      const result = await response.json();
      if (!response.ok) {
        setMessage(result.error ?? "The save result is unconfirmed. Retry the same request.");
        if (response.status < 500) setRequest(null);
      } else saved();
    } catch { setMessage("The save result is unconfirmed. Retry the same request."); }
    finally { setBusy(false); }
  }

  const dismiss = () => { if (!busy) close(); };
  if (!preview) return <EpisodeFields heading="Edit shared Episode details" allowPlaceholder={false}
    initial={{ number: episode.episodeNumber, title: episode.name }}
    onSave={(details) => void review(details)} close={dismiss} busy={busy} submitLabel="Preview Episode change"
    returnFocusTo={returnFocusTo}>
    <p>The local Episode details apply to every disc linked to this Episode.</p>
    {message && <p role="alert">{message}</p>}
  </EpisodeFields>;
  return <CatalogDialog heading="Review shared Episode change" close={dismiss} returnFocusTo={returnFocusTo}>
    <p>{episode.name} · Episode {episode.episodeNumber} → {preview.proposedMediaItem?.title} · Episode {preview.proposedMediaItem?.episodeNumber}</p>
    <p>{preview.impact.affectedCatalogCount} affected Disc Catalog(s) · {preview.impact.affectedArchiveCount} affected archive(s).</p>
    {(preview.impact.affectedDiscRecordIds.length > 0 || preview.impact.affectedArchiveIds.length > 0) && <ul>
      {preview.impact.affectedDiscRecordIds.map((id, index) => <li key={id}>
        <Link href={`/catalog/discs/${encodeURIComponent(id)}`} target="_blank" rel="noreferrer">Disc Catalog {index + 1}</Link>
      </li>)}
      {preview.impact.affectedArchiveIds.map((id, index) => <li key={id}>
        <Link href={`/discs/archives/${encodeURIComponent(id)}/review`} target="_blank" rel="noreferrer">Saved archive {index + 1}</Link>
      </li>)}
    </ul>}
    {preview.outputNames?.proposed && <>
      <p>Base filename for future Encodes · <strong>{preview.outputNames.proposed}</strong></p>
      <p>Encoding can append a source qualifier when this Episode has multiple selections.</p>
    </>}
    <p>Published files keep their current names and locations.</p>
    {message && <p role="alert">{message}</p>}
    <div className={styles.actions}>
      <button type="button" disabled={busy || !request} onClick={() => void confirm()}>Save shared Episode details</button>
      <button type="button" disabled={busy} onClick={dismiss}>Close</button>
    </div>
  </CatalogDialog>;
}

const extraRoles = {
  bonus_feature: "Bonus feature", trailer: "Trailer", other: "Other content",
} satisfies Record<CatalogExtraRole, string>;

export function TitleEditor({ title, season, proposal, episodes, change, onSave, close }: {
  title: Title; season: number; proposal?: TitleProposal; episodes: readonly EpisodeChoice[]; change?: TitleChange;
  onSave: (change: TitleChange | null) => void; close: () => void;
}) {
  const saved = activeDispositions(title);
  const savedEpisode = [...saved, ...title.reviewRequiredDispositions].find((item) => item.action === "map" && item.role === "episode");
  const suggestedTarget = proposal?.episode?.target;
  const initialEpisode = change?.target ?? (savedEpisode?.action === "map" ? { episodeId: savedEpisode.mediaItemId } : suggestedTarget);
  const staged = change?.edits.find((edit) => edit.action === "dismiss" || edit.action === "map");
  const [selection, setSelection] = useState(change?.unresolved ? "unresolved"
    : staged?.action === "dismiss" ? "dismiss"
      : staged?.action === "map" && staged.role !== "episode" ? staged.role
        : initialEpisode ? episodeKey(initialEpisode) : "");
  const [reviewed, setReviewed] = useState(false);
  const selected = episodes.find(({ target }) => episodeKey(target) === selection);
  const extraRole = Object.keys(extraRoles).find((key) => key === selection) as CatalogExtraRole | undefined;
  const [dispositionText, setDispositionText] = useState(staged?.action === "dismiss" ? staged.reason
    : staged?.action === "map" && "createExtra" in staged.target ? staged.target.createExtra.title : "");
  const removing = selection === "unresolved";
  const dismissing = selection === "dismiss";
  const scriptSuggestion = proposal?.action === "map" || proposal?.action === "dismiss";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selection || (!removing && !dismissing && !extraRole && !selected) || (selected?.overlap && !reviewed)) return;
    const name = dispositionText.trim();
    if ((extraRole || dismissing) && !name) return;
    const layoutTitleId = title.layoutTitleId;
    const removals: TvCatalogEdit[] = saved.flatMap((item) => item.action === "map"
      ? (removing || dismissing || item.source.kind !== "whole_title")
        ? [{ action: "remove_disposition" as const, layoutTitleId, mappingId: item.mappingId }] : []
      : removing ? [{ action: "remove_disposition" as const, layoutTitleId }] : []);
    if (removing && !saved.length && scriptSuggestion) removals.push({ action: "remove_disposition", layoutTitleId });
    const source = { kind: "whole_title" as const, layoutTitleId };
    const edit: TvCatalogEdit | null = selected
      ? { action: "map", role: "episode", source, target: selected.target }
      : extraRole ? { action: "map", role: extraRole, source, target: { createExtra: { title: name } } }
        : dismissing ? { action: "dismiss", layoutTitleId, reason: name } : null;
    onSave({ title, edits: edit ? [...removals, edit] : removals, unresolved: removing, overlap: selected?.overlap,
      target: selected?.target, label: selected ? `${episodeCode(season, selected.number)} · ${selected.title}`
        : removing ? "Unresolved" : dismissing ? `Dismissed · ${name}` : name });
  }

  return <CatalogDialog heading={`Set disposition for ${title.name}`} close={close}>
    <form className={styles.fields} onSubmit={submit}>
      <label>Title disposition<select required value={selection} onChange={(event) => {
        setSelection(event.currentTarget.value);
        setReviewed(false);
      }}>
        <option value="">Choose a disposition</option>
        {episodes.map(({ title: name, number, target, sourceDetails }) => <option key={episodeKey(target)} value={episodeKey(target)}>
          {episodeCode(season, number)} · {name}{sourceDetails?.length ? " (on another disc)" : ""}
        </option>)}
        {Object.entries(extraRoles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        <option value="dismiss">Dismiss this title</option>
        <option value="unresolved">Leave unresolved</option>
      </select></label>
      {(dismissing || extraRole) && <label>{dismissing ? "Reason for dismissal" : "Extra name"}
        <input value={dispositionText} onChange={(event) => setDispositionText(event.currentTarget.value)}
          required maxLength={2000} />
      </label>}
      {selected?.overlap && <div>
        <strong>Other sources for this Episode</strong>
        {selected.sourceDetails?.length ? <ul>{selected.sourceDetails.map(({ discRecordId, discLabel, mappingId, savedArchiveIds }) => <li key={mappingId}>
          <Link href={`/catalog/discs/${encodeURIComponent(discRecordId)}`} target="_blank" rel="noreferrer">
            {discLabel ?? "Open Disc Catalog"}
          </Link>
          {savedArchiveIds.length ? ` · ${savedArchiveIds.length} saved source(s)` : " · No saved source"}
        </li>)}</ul> : <p>Other-disc coverage changed. There are currently no alternate sources.</p>}
        <label className={styles.check}>
          <input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.currentTarget.checked)} required />
          {selected.sourceDetails?.length ? "I reviewed the other disc sources. Add this disc as another source."
            : "I reviewed the current coverage. Keep this disc’s mapping."}
        </label>
      </div>}
      <div className={styles.actions}>
        <button type="submit">Set disposition</button>
        {change && <button type="button" onClick={() => onSave(null)}>Discard title edit</button>}
        <button type="button" onClick={close}>Cancel</button>
      </div>
    </form>
  </CatalogDialog>;
}
