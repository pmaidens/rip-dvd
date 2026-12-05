"use client";

import { useRef, useState } from "react";

import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import { ReadStatus, RecoveryButton, words } from "./disc-intake-detail-evidence";
import styles from "./disc-intake-details.module.css";

interface SourceEvidencePage {
  available: boolean;
  unavailableReason: string | null;
  previousCursor: string | null;
  nextCursor: string | null;
  checkpoint?: { revision: number };
  revision?: { number: number } | null;
  progress?: { unresolvedSectorCount: number } | null;
  evidence?: { unresolvedSectorCount: number } | null;
  ranges: readonly { startLba: number; sectorCount: number; classification: string }[] | null;
}

export function ArchiveSourceEvidence({ archiveId, recoveryId, summaryRevision }: {
  archiveId: string;
  recoveryId?: string;
  summaryRevision?: number;
}) {
  const [cursor, setCursor] = useState<string>();
  const region = useRef<HTMLDivElement>(null);
  const resource = recoveryId
    ? `/api/archive-recoveries/${encodeURIComponent(recoveryId)}/ranges`
    : `/api/archive-evidence/${encodeURIComponent(archiveId)}`;
  const read = useDiscIntakeRead<SourceEvidencePage>(cursor ? `${resource}?cursor=${encodeURIComponent(cursor)}` : resource);
  const page = read.value;
  const reason = page?.unavailableReason;
  const stale = reason === "DVD_EVIDENCE_CURSOR_STALE" || reason === "DVD_RECOVERY_RANGE_CURSOR_STALE";
  const revision = page?.checkpoint?.revision ?? page?.revision?.number;
  const unresolved = page?.progress?.unresolvedSectorCount ?? page?.evidence?.unresolvedSectorCount;

  function firstPage() {
    if (cursor) setCursor(undefined);
    else read.reload();
  }

  return <div className={styles.collection} role="group" aria-label="Checkpoint source ranges" ref={region} tabIndex={-1}>
    <h3>Unrecovered Source</h3>
    <ReadStatus read={read} missing="The source record is unavailable." retry={() => read.reload()}
      startOver={firstPage} focusTarget={region} />
    {stale ? <div className={styles.controls}>
      <p role="status">The checkpoint changed. Start again to read the current ranges.</p>
      <RecoveryButton target={region} recover={firstPage}>First page</RecoveryButton>
    </div> : page && !page.available ? <div className={styles.controls}>
      <p role="status">{reason === "DVD_EVIDENCE_NOT_RECORDED" ? "No checkpoint evidence was recorded." : "Checkpoint evidence is unavailable."}</p>
      <RecoveryButton target={region} recover={() => read.reload()}>Check for evidence</RecoveryButton>
    </div> : null}

    {page?.available && <>
      <p>Evidence from checkpoint revision {revision}
        {summaryRevision !== undefined && revision !== summaryRevision && " · Differs from the latest header observation"}
      </p>
      {unresolved !== undefined && <p>{unresolved.toLocaleString()} unresolved sectors</p>}
      {page.ranges?.length ? <ul className={styles.evidenceItems}>
        {page.ranges.map(({ startLba, sectorCount, classification }) =>
          <li key={startLba}>LBA {startLba.toLocaleString()} · {sectorCount.toLocaleString()} sectors · {words(classification)}</li>
        )}
      </ul> : <p>No source ranges recorded at this checkpoint.</p>}
    </>}
    {!stale && (cursor || page?.nextCursor) && <div className={styles.controls} role="group" aria-label="Page checkpoint evidence">
      <button type="button" aria-disabled={!page?.previousCursor || !!read.error} onClick={() => {
        if (page?.previousCursor && !read.error) setCursor(page.previousCursor);
      }}>Previous page</button>
      <button type="button" aria-disabled={!page?.nextCursor || !!read.error} onClick={() => {
        if (page?.nextCursor && !read.error) setCursor(page.nextCursor);
      }}>Next page</button>
    </div>}
    {page?.available && <button type="button" onClick={firstPage}>Refresh evidence</button>}
  </div>;
}
