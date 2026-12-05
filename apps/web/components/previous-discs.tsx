"use client";

import type { DiscIntakeOverview, PreviousDiscsPage } from "@rip-dvd/application";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { intakeTargetHref } from "../lib/disc-inspection-navigation";
import { useDiscIntakeRead } from "../lib/use-disc-intake-read";
import styles from "./disc-intake-candidate.module.css";

export type PreviousDiscReturn = { focus: string; cursor?: string };

export function PreviousDiscs({ summary, lastKnown, driveId, returnTo, onReturn, intakeHeading, rememberFocus }: {
  summary: DiscIntakeOverview["previousDiscs"];
  lastKnown: boolean;
  driveId?: string;
  returnTo: PreviousDiscReturn | null;
  onReturn: () => void;
  intakeHeading: RefObject<HTMLHeadingElement | null>;
  rememberFocus: (key: string, cursor?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [position, setPosition] = useState<{ revision: string; cursor?: string }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const section = useRef<HTMLElement>(null);
  const focusedControl = useRef<HTMLElement | null>(null);
  const restored = useRef<PreviousDiscReturn | null>(null);
  const { listRevision, totalCount } = summary;
  const cursor = position?.revision === listRevision ? position.cursor : undefined;
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
  const read = useDiscIntakeRead<PreviousDiscsPage>(`/api/disc-intake/previous${query}`, {
    enabled: totalCount > 0 && expanded && !lastKnown, binding: listRevision, intervalMs: 5_000,
  });
  const page = read.value;

  useEffect(() => {
    if (position && position.revision !== listRevision) setPosition(undefined);
    if (totalCount === 0) setExpanded(false);
  }, [position, listRevision, totalCount]);

  useEffect(() => {
    if (!returnTo || lastKnown || restored.current === returnTo) return;
    restored.current = returnTo;
    setExpanded(true);
    setPosition({ revision: listRevision, cursor: returnTo.cursor });
  }, [returnTo, listRevision, lastKnown]);

  useEffect(() => {
    if (read.error === "stale" && cursor) setPosition(undefined);
  }, [read.error, cursor]);

  useLayoutEffect(() => {
    const prior = focusedControl.current;
    if (prior && !prior.isConnected && document.activeElement === document.body) {
      (heading.current ?? intakeHeading.current)?.focus();
      focusedControl.current = null;
    }
  });

  useEffect(() => {
    if (!returnTo || lastKnown || restored.current !== returnTo) return;
    if (totalCount > 0 && (!expanded || position?.cursor !== cursor || read.pending || read.error === "stale")) return;
    const link = Array.from(section.current?.querySelectorAll<HTMLAnchorElement>("[data-intake-focus]") ?? [])
      .find((entry) => entry.dataset.intakeFocus === returnTo.focus);
    (link ?? heading.current ?? intakeHeading.current)?.focus();
    onReturn();
  }, [returnTo, lastKnown, totalCount, expanded, position, cursor, read.pending, read.error, page, intakeHeading, onReturn]);

  if (totalCount === 0) return null;

  function changePage(next: string) {
    heading.current?.focus();
    setPosition({ revision: listRevision, cursor: next });
  }

  return <section ref={section} className={styles.previousDiscs} aria-labelledby="previous-discs-heading"
    onFocus={(event) => { focusedControl.current = event.target; }}
    onBlur={(event) => { if (event.relatedTarget) focusedControl.current = null; }}>
    <h2 ref={heading} id="previous-discs-heading" tabIndex={-1}>
      <button type="button" aria-expanded={expanded} aria-controls="previous-discs-content"
        onClick={() => setExpanded((current) => !current)}>
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> Previous discs <span className={styles.previousCount}>{totalCount}</span>
      </button>
    </h2>
    <div id="previous-discs-content" className={styles.previousContent} hidden={!expanded}>
      {lastKnown && <p role="status">Previous discs will update when observations resume.</p>}
      {!lastKnown && read.pending && !page && <p role="status">Loading previous discs…</p>}
      {!lastKnown && read.error === "temporary" && <p role="status">
        Previous discs temporarily unavailable. <button type="button" onClick={() => read.reload()}>Retry</button>
      </p>}
      {page && <>
        <ul className={styles.previousList}>
          {page.items.map(({ target, label, reason, attention }) => {
            const key = `previous:${target.kind}:${target.id}`;
            return <li key={key}>
              <div>
                <strong>{label}</strong>
                <span data-attention={attention}>{reason.label}</span>
              </div>
              <Link href={intakeTargetHref(target, { driveId, focus: key, previousCursor: cursor })}
                aria-label={`View details for ${label}`} data-intake-focus={key} data-previous-cursor={cursor}
                onNavigate={() => rememberFocus(key, cursor)}>View details</Link>
            </li>;
          })}
        </ul>
        {(page.previousCursor || page.nextCursor) && <nav aria-label="Previous discs pages">
          <button type="button" disabled={!page.previousCursor || lastKnown || read.pending}
            onClick={() => page.previousCursor && changePage(page.previousCursor)}>Previous</button>
          <button type="button" disabled={!page.nextCursor || lastKnown || read.pending}
            onClick={() => page.nextCursor && changePage(page.nextCursor)}>Next</button>
        </nav>}
      </>}
    </div>
  </section>;
}
