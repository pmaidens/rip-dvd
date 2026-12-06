"use client";

import type { DiscCatalogSource, MovieCatalogEdit, ReviewedMovieOverlap, TitleDisposition } from "@rip-dvd/data-access";
import { useState, type FormEvent } from "react";

import styles from "./disc-intake-details.module.css";
import { useMovieCatalogEditor } from "./movie-disc-catalog";

type Mapping = Extract<TitleDisposition, { action: "map" }> & { targetName?: string | null };
type Disposition = TitleDisposition & { targetName?: string | null };
type Role = Extract<MovieCatalogEdit, { action: "map" }>["role"];
const roles = [
  { value: "main_feature", name: "Main feature" }, { value: "bonus_feature", name: "Bonus feature" },
  { value: "trailer", name: "Trailer" }, { value: "other", name: "Other" },
] as const;

function overlap(left: DiscCatalogSource, right: DiscCatalogSource) {
  return left.kind === "whole_title" || right.kind === "whole_title" ||
    (left.chapterStart <= right.chapterEnd && right.chapterStart <= left.chapterEnd);
}

function sourceName(source: DiscCatalogSource) {
  return source.kind === "whole_title" ? "Whole title" : `Chapters ${source.chapterStart}–${source.chapterEnd}`;
}

export function MovieDiscCatalogTitle({ name, layoutTitleId, chapterCount, dispositions }: {
  name: string;
  layoutTitleId: string;
  chapterCount: number;
  dispositions: readonly Disposition[];
}) {
  const editor = useMovieCatalogEditor();
  const [editing, setEditing] = useState(false);
  const [action, setAction] = useState<"map" | "dismiss">("map");
  const [role, setRole] = useState<Role>("main_feature");
  const [range, setRange] = useState(false);
  const [start, setStart] = useState("1");
  const [end, setEnd] = useState(String(chapterCount));
  const [extraId, setExtraId] = useState("");
  const [extraTitle, setExtraTitle] = useState("");
  const [label, setLabel] = useState("");
  const [reason, setReason] = useState("");
  const [reviewed, setReviewed] = useState<string | null>(null);
  if (!editor) return null;

  const { disabled, save } = editor;
  const extras = editor.extras.filter((extra) => extra.kind === role);
  const existingExtra = extras.find(({ id }) => id === extraId);
  const feature = role === "main_feature";
  const source: DiscCatalogSource = range && !feature
    ? { kind: "chapter_range", layoutTitleId, chapterStart: Number(start), chapterEnd: Number(end) }
    : { kind: "whole_title", layoutTitleId };
  const rangeValid = source.kind === "whole_title" || (source.chapterStart >= 1 && source.chapterStart <= source.chapterEnd &&
    source.chapterEnd <= chapterCount && Number.isInteger(source.chapterStart) && Number.isInteger(source.chapterEnd));
  const mappings = dispositions.filter((item): item is Mapping => item.action === "map");
  const conflicts = mappings.filter((item) => overlap(source, item.source) && !(
    item.role === role && (feature || item.mediaItemId === existingExtra?.id) && sourceName(source) === sourceName(item.source)
  ));
  const reviewKey = JSON.stringify([source, role, existingExtra?.id, extraTitle.trim(), conflicts.map(({ mappingId }) => mappingId)]);
  const hasReviewed = reviewed === reviewKey;
  const extraNameRequired = !feature && !existingExtra;

  function resetEditor() {
    setEditing(false);
    setExtraTitle("");
    setLabel("");
    setReason("");
    setReviewed(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    if (action === "dismiss") {
      if (reason.trim() && !mappings.length && await save([{ action, layoutTitleId, reason: reason.trim() }])) resetEditor();
      return;
    }
    if (!rangeValid || (extraNameRequired && !extraTitle.trim()) || (conflicts.length > 0 && !hasReviewed)) return;
    const labelField = label.trim() ? { label: label.trim() } : {};
    const edit: Extract<MovieCatalogEdit, { action: "map" }> = role === "main_feature"
      ? { action, role, source: { kind: "whole_title", layoutTitleId }, target: { identifiedMovie: true }, ...labelField }
      : { action, role, source, target: existingExtra ? { mediaItemId: existingExtra.id } : { createExtra: { title: extraTitle.trim() } }, ...labelField };
    const reviewedTarget: ReviewedMovieOverlap["target"] = edit.role === "main_feature" ? edit.target
      : "createExtra" in edit.target ? { ...edit.target, role: edit.role } : edit.target;
    const reviewedOverlaps = conflicts.length ? [
      { source, target: reviewedTarget },
      ...conflicts.map((item) => ({ source: item.source, target: { mediaItemId: item.mediaItemId } })),
    ] : undefined;
    if (await save([edit], reviewedOverlaps)) resetEditor();
  }

  return <div className={styles.movieTitleEditor}>
    {dispositions.length > 0 && <ul className={styles.evidenceItems}>
      {dispositions.map((item) => <li key={item.action === "map" ? item.mappingId : layoutTitleId}>
        <button type="button" disabled={disabled} onClick={() => void save([{
          action: "remove_disposition", layoutTitleId, ...(item.action === "map" && { mappingId: item.mappingId }),
        }])}>{item.action === "dismiss" ? "Undo dismissal" : `Remove ${item.label || item.targetName || item.role.replaceAll("_", " ")} · ${sourceName(item.source)}`}</button>
      </li>)}
    </ul>}
    {!editing ? <button type="button" disabled={disabled} onClick={() => setEditing(true)}>Edit {name}</button> :
      <form aria-label={`Edit ${name}`} onSubmit={(event) => void submit(event)}>
        <fieldset disabled={disabled} className={styles.movieTitleFields}>
          <legend>Edit {name}</legend>
          <label>Disposition
            <select value={action} onChange={(event) => setAction(event.currentTarget.value === "dismiss" ? "dismiss" : "map")}>
              <option value="map">Map title</option>
              <option value="dismiss" disabled={mappings.length > 0}>Dismiss title</option>
            </select>
          </label>
          {action === "dismiss" ? <label>Dismissal reason
            <input required maxLength={2000} value={reason} onChange={(event) => setReason(event.currentTarget.value)} />
          </label> : <>
            <label>Role
              <select value={role} onChange={(event) => {
                const next = roles.find(({ value }) => value === event.currentTarget.value);
                if (next) setRole(next.value);
                setExtraId("");
              }}>{roles.map(({ value, name: roleName }) => <option key={value} value={value}>{roleName}</option>)}</select>
            </label>
            {!feature && <>
              {extras.length > 0 && <label>Media Item
                <select value={existingExtra?.id ?? ""} onChange={(event) => setExtraId(event.currentTarget.value)}>
                  <option value="">Create named extra</option>
                  {extras.map((extra) => <option key={extra.id} value={extra.id}>{extra.title}</option>)}
                </select>
              </label>}
              {extraNameRequired && <label>Extra title
                <input required maxLength={2000} value={extraTitle} onChange={(event) => setExtraTitle(event.currentTarget.value)} />
              </label>}
              <label>Source
                <select value={range ? "chapters" : "title"} onChange={(event) => setRange(event.currentTarget.value === "chapters")}>
                  <option value="title">Whole title</option>
                  <option value="chapters" disabled={chapterCount < 1}>Inclusive chapter range</option>
                </select>
              </label>
              {range && <div className={styles.controls}>
                <label>First chapter <input type="number" required min={1} max={chapterCount} value={start}
                  onChange={(event) => setStart(event.currentTarget.value)} /></label>
                <label>Last chapter <input type="number" required min={1} max={chapterCount} value={end}
                  onChange={(event) => setEnd(event.currentTarget.value)} /></label>
              </div>}
              {!rangeValid && <p>Choose an inclusive range within the inspected chapters.</p>}
            </>}
            <label>Mapping label (optional)
              <input maxLength={2000} value={label} onChange={(event) => setLabel(event.currentTarget.value)} />
            </label>
            {conflicts.length > 0 && <section aria-label="Overlapping mappings">
              <p>{sourceName(source)} overlaps these saved draft mappings:</p>
              <ul className={styles.evidenceItems}>{conflicts.map((item) =>
                <li key={item.mappingId}>{item.label || item.targetName || item.role.replaceAll("_", " ")} · {sourceName(item.source)}</li>)}</ul>
              <label className={styles.acknowledgement}>
                <input type="checkbox" checked={hasReviewed} onChange={(event) => setReviewed(event.currentTarget.checked ? reviewKey : null)} />
                Keep these intentional overlaps
              </label>
            </section>}
          </>}
          <div className={styles.controls}>
            <button type="submit" disabled={action === "map" && (!rangeValid || (conflicts.length > 0 && !hasReviewed))}>Save draft</button>
            <button type="button" onClick={resetEditor}>Cancel edit</button>
          </div>
        </fieldset>
      </form>}
  </div>;
}
