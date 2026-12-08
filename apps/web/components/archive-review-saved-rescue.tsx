"use client";

import type { ArchiveReview, ArchiveReviewPreview } from "@rip-dvd/application";
import { useState } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { DecisionRejection, postDecision } from "./archive-review-request";
import styles from "./disc-intake-details.module.css";

type Rescue = NonNullable<ArchiveReview["rescue"]>;
type Preview = Extract<ArchiveReviewPreview, { action: "record_saved_rescue" }>;

export function ArchiveReviewSavedRescue({
  api, rescue, stale, refresh,
}: { api: string; rescue: Rescue; stale: boolean; refresh: () => void }) {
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
            ? `Angle ${path.effectiveAngle} · Chapters ${path.chapterStart}–${path.chapterEnd} · Damage impact unknown`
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
            ? `Compatible with title ${mapping.titleNumber}, angle ${mapping.effectiveAngle}, chapters ${mapping.chapterStart}–${mapping.chapterEnd}`
            : mapping.reason.message}
        </li>)}</ul>
      </>}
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
