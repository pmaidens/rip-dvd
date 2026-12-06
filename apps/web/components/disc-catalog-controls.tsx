"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { createMutationKey } from "../lib/mutation-key";
import { DiscIdentificationDialog, discIdentificationHistoryKey } from "./disc-identification-dialog";
import styles from "./disc-intake-details.module.css";

export function IdentifyCatalogDisc({ id, label, editing, afterSaveHref }: {
  id: string; label: string | null; editing: boolean; afterSaveHref?: string;
}) {
  const router = useRouter();
  const button = useRef<HTMLButtonElement>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  return <>
    <button ref={button} type="button" onClick={() => {
      const key = createMutationKey();
      window.history.pushState({ ...window.history.state, [discIdentificationHistoryKey]: key }, "");
      setHistoryId(key);
    }}>{editing ? "Edit identification" : "Identify disc"}</button>
    {historyId && <DiscIdentificationDialog target={{ discRecordId: id, historyId, label }} driveMessage=""
      onDismiss={(saved) => {
        setHistoryId(null);
        button.current?.focus();
        if (saved) {
          if (afterSaveHref && saved.kind === "identification") router.replace(afterSaveHref);
          else router.refresh();
        }
      }} />}
  </>;
}

export function ReopenDiscCatalog({ id, completedRevisionId, review }: {
  id: string;
  completedRevisionId: string | null;
  review: { completedRevisionId: string; expected: {
    identificationRevision: string; layoutRevision: string | null; draftRevision: string | null;
  } } | null;
}) {
  const router = useRouter();
  const storageKey = `rip-dvd.disc-catalog.reopen:${id}`;
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState("");
  const [confirmedRevision, setConfirmedRevision] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [editingReason, setEditingReason] = useState(false);
  const [reason, setReason] = useState("");
  const confirmed = confirmedRevision !== null && confirmedRevision === completedRevisionId;
  const status = sending ? "Opening correction draft…" : confirmed ? "Correction draft opened." : message;
  useEffect(() => {
    mounted.current = true;
    try { setPending(sessionStorage.getItem(storageKey)); } catch { /* The current page also keeps the request. */ }
    setReady(true);
    return () => { mounted.current = false; };
  }, [storageKey]);

  async function send(body: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(body);
    setSending(true);
    setMessage("");
    try { sessionStorage.setItem(storageKey, body); } catch { /* The current page also keeps the request. */ }
    try {
      const response = await fetch(`/api/disc-catalogs/${encodeURIComponent(id)}/reopen`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(12_000),
      });
      const result = await response.json();
      if (!mounted.current) return;
      const rejection = typeof result?.error === "string" ? result.error : result?.error?.message;
      if (response.ok && result.schemaVersion === 1 && result.discRecordId === id && typeof result.draft?.id === "string" &&
        typeof result.completed?.id === "string") {
        setConfirmedRevision(result.completed.id);
        setEditingReason(false);
        setReason("");
      } else if ([400, 403, 404, 409, 415].includes(response.status) && typeof rejection === "string") {
        setMessage(rejection);
        setNeedsRefresh(response.status === 409);
      } else {
        throw new Error("Disc Catalog response unavailable");
      }
      setPending(null);
      try {
        if (sessionStorage.getItem(storageKey) === body) sessionStorage.removeItem(storageKey);
      } catch { /* Storage is optional. */ }
    } catch {
      if (mounted.current) setMessage("The result is unconfirmed. Retry the original request or review the current Disc Catalog.");
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        setSending(false);
        router.refresh();
      }
    }
  }

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || !ready || pending || confirmed || needsRefresh) return;
    const reviewedReason = reason.trim();
    void send(JSON.stringify({ ...review, mutationKey: createMutationKey(), ...(reviewedReason && { reason: reviewedReason }) }));
  }

  if (!review && !pending && !status) return null;
  return <section className={styles.panel} aria-label="Cataloging correction">
    {review && !pending && !confirmed && !needsRefresh && (editingReason
      ? <form onSubmit={open}>
        <label>Reason (optional) <input name="reason" maxLength={2_000} value={reason}
          onChange={(event) => setReason(event.currentTarget.value)} /></label>
        <div className={styles.controls}>
          <button type="submit" disabled={!ready}>Open correction draft</button>
          <button type="button" onClick={() => setEditingReason(false)}>Cancel</button>
        </div>
      </form>
      : <button type="button" disabled={!ready} onClick={() => setEditingReason(true)}>Correct Disc Catalog</button>)}
    {pending && !sending && <button type="button" onClick={() => void send(pending)}>Retry opening correction draft</button>}
    {status && <p role="status">{status}</p>}
    {needsRefresh && review && <button type="button" onClick={() => {
      setNeedsRefresh(false);
      setEditingReason(false);
      setMessage("");
      router.refresh();
    }}>Review current revision</button>}
  </section>;
}
