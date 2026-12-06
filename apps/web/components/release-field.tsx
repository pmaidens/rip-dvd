"use client";

import type { ReleaseDetails, ReleaseMembership, ReleaseRemoval, ReleaseSave, ReleaseSearch, ReleaseSummary } from "@rip-dvd/data-access";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { createMutationKey } from "../lib/mutation-key";
import styles from "./release-field.module.css";

const endpoint = "/api/releases";
const historyKey = "discCatalogRelease";
type MemberDraft = { discNumber: string; role: string };
type CreateDraft = MemberDraft & { label: string; details: string };
const blankMember = { discNumber: "", role: "" };
const blankRelease = { ...blankMember, label: "", details: "" };

function memberDraft(membership: ReleaseMembership | null): MemberDraft {
  return membership ? { discNumber: membership.discNumber ?? "", role: membership.role ?? "" } : blankMember;
}

function searchUrl(parameters: Record<string, string>, cursor?: string) {
  return `${endpoint}?${new URLSearchParams({ ...parameters, ...(cursor && { cursor }) })}`;
}

function useReleaseRead<Value>(url: string | null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ url: string; attempt: number; value?: Value; error?: string; stale?: boolean }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    async function load(target: string) {
      try {
        const response = await fetch(target, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) });
        const body = await response.json();
        if (controller.signal.aborted) return;
        setResult(response.ok ? { url: target, attempt, value: body } : {
          url: target, attempt, error: body.error?.message ?? "Release information is unavailable.", stale: body.error?.code === "STALE_CURSOR",
        });
      } catch {
        if (!controller.signal.aborted) setResult({ url: target, attempt, error: "Release information is unavailable." });
      }
    }
    void load(url);
    return () => controller.abort();
  }, [url, attempt]);
  const current = result?.url === url && result.attempt === attempt ? result : undefined;
  return { ...current, loading: Boolean(url && !current), retry: () => setAttempt((value) => value + 1) };
}

export function ReleaseField({ discRecordId, discName }: { discRecordId: string; discName: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const linked = useReleaseRead<ReleaseSearch>(searchUrl({ discRecordId, limit: "2" }));
  const labels = linked.value?.items.map(({ label }) => label) ?? [];
  return <div className={styles.field}>
    <dt>Release <span>(optional)</span></dt>
    <dd>
      <p>{labels.length ? labels.join(" · ") + (linked.value?.nextCursor ? " · More linked Releases" : "")
        : linked.value ? "No Release linked" : linked.error ? "Release information is unavailable." : "Loading Releases…"}</p>
      <button ref={trigger} type="button" aria-haspopup="dialog" onClick={() => {
        const id = createMutationKey();
        window.history.pushState({ ...window.history.state, [historyKey]: id }, "");
        setHistoryId(id);
        setStatus("");
      }}>Choose Release</button>
      <p className={styles.status} role="status">{status}</p>
      {historyId && <ReleaseDialog discRecordId={discRecordId} discName={discName} historyId={historyId}
        onDismiss={(message) => {
          setHistoryId(null);
          if (message) setStatus(message);
          linked.retry();
          trigger.current?.focus();
        }} />}
    </dd>
  </div>;
}

type View = { kind: "picker" | "create" } | { kind: "inspect"; release: ReleaseSummary; from: "picker" | "create" };
type Dismissal = "close" | "picker" | "create";
type Pending = { url: string; body: string } & ({ method: "POST" } | { method: "DELETE"; label: string });
type MembershipEdit = { revision: number | null; original: MemberDraft; draft: MemberDraft };
type RemovalReview = { release: ReleaseSummary; revision: number };

function ReleaseDialog({ discRecordId, discName, historyId, onDismiss }: {
  discRecordId: string; discName: string; historyId: string; onDismiss: (message: string | null) => void;
}) {
  const headingId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const retrySave = useRef<HTMLButtonElement>(null);
  const saveProblem = useRef<HTMLParagraphElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const memberForm = useRef<HTMLFormElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const cancelRemovalButton = useRef<HTMLButtonElement>(null);
  const returnFocusTo = useRef<HTMLElement | null>(null);
  const inFlight = useRef(false);
  const finishing = useRef(false);

  const [view, setView] = useState<View>({ kind: "picker" });
  const [dismissal, setDismissal] = useState<Dismissal | null>(null);
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState("");
  const [pickerCursor, setPickerCursor] = useState<string>();
  const [detailsCursor, setDetailsCursor] = useState<string>();
  const [comparison, setComparison] = useState<{ label: string; cursor?: string } | null>(null);
  const [draft, setDraft] = useState<CreateDraft>(blankRelease);
  const [memberEdit, setMemberEdit] = useState<MembershipEdit | null>(null);
  const [removal, setRemoval] = useState<RemovalReview | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [sending, setSending] = useState(false);
  const [saveError, setSaveError] = useState("");

  const pickerUrl = searchUrl(query ? { query } : { discRecordId }, pickerCursor);
  const picker = useReleaseRead<ReleaseSearch>(view.kind === "picker" ? pickerUrl : null);
  const compare = useReleaseRead<ReleaseSearch>(comparison
    ? searchUrl({ query: comparison.label, exact: "true" }, comparison.cursor) : null);
  const releaseUrl = view.kind === "inspect" ? `${endpoint}/${encodeURIComponent(view.release.id)}` : null;
  const details = useReleaseRead<ReleaseDetails>(releaseUrl
    ? `${releaseUrl}?${new URLSearchParams({ discRecordId, ...(detailsCursor && { cursor: detailsCursor }) })}` : null);

  const packageDetails = details.value;
  const isLastMember = removal?.release.membershipCount === 1;
  const currentMembership = packageDetails?.currentMembership ?? null;
  const currentRevision = currentMembership?.revision ?? null;
  const memberReviewChanged = memberEdit !== null && memberEdit.revision !== currentRevision;
  const createDirty = Object.values(draft).some(Boolean);
  const memberDirty = memberEdit !== null &&
    (memberEdit.draft.discNumber !== memberEdit.original.discNumber || memberEdit.draft.role !== memberEdit.original.role);
  const dirty = createDirty || memberDirty || pending !== null;

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useLayoutEffect(() => { heading.current?.focus(); }, [view]);
  useLayoutEffect(() => { if (dismissal) keepEditing.current?.focus(); }, [dismissal]);
  useLayoutEffect(() => { if (removal) cancelRemovalButton.current?.focus(); }, [removal]);
  useLayoutEffect(() => {
    if (sending || !saveError) return;
    if (pending) retrySave.current?.focus();
    else saveProblem.current?.focus();
  }, [pending, sending, saveError]);

  function confirmDismissal(target: Dismissal) {
    if (dismissal) return;
    const focused = document.activeElement;
    returnFocusTo.current = focused instanceof HTMLElement && dialog.current?.contains(focused) ? focused : null;
    setDismissal(target);
  }

  useLayoutEffect(() => {
    function back(event: PopStateEvent) {
      if (finishing.current || event.state?.[historyKey] === historyId) return;
      if (dirty || inFlight.current) {
        window.history.pushState({ ...window.history.state, [historyKey]: historyId }, "");
        if (!inFlight.current) confirmDismissal("close");
        return;
      }
      finish(null, false);
    }
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  });

  function finish(message: string | null = null, removeHistoryEntry = true) {
    if (finishing.current) return;
    finishing.current = true;
    const hasHistoryEntry = window.history.state?.[historyKey] === historyId;
    dialog.current?.close();
    onDismiss(message);
    if (removeHistoryEntry && hasHistoryEntry) window.history.back();
  }

  function changeView(target: Dismissal) {
    if (target === "close") {
      finish();
      return;
    }
    if (target === "picker") {
      setDraft(blankRelease);
      setComparison(null);
    }
    setMemberEdit(null);
    setRemoval(null);
    setSaveError("");
    setView({ kind: target });
  }

  function dismiss(target: Dismissal) {
    if (inFlight.current || finishing.current || dismissal) return;
    const wouldDiscard = target === "create" ? memberDirty : dirty;
    if (wouldDiscard) confirmDismissal(target);
    else changeView(target);
  }

  function inspect(release: ReleaseSummary, from: "picker" | "create") {
    setDetailsCursor(undefined);
    setSaveError("");
    setMemberEdit(null);
    setView({ kind: "inspect", release, from });
  }

  async function save(request: Pending) {
    if (inFlight.current || finishing.current) return;
    inFlight.current = true;
    heading.current?.focus();
    setPending(request);
    setSending(true);
    setSaveError("");
    try {
      const response = await fetch(request.url, {
        method: request.method, headers: { "Content-Type": "application/json" }, body: request.body,
        signal: AbortSignal.timeout(12_000),
      });
      if (response.status >= 500) throw new Error("Unconfirmed save");
      const body = await response.json();
      if (!response.ok) {
        setPending(null);
        if (request.method === "DELETE") setRemoval(null);
        setSaveError(body.error?.message ?? "Release could not be saved.");
        if (body.error?.code === "RELEASE_DUPLICATES_CHANGED") setComparison(null);
        if (body.error?.code === "RELEASE_MEMBERSHIP_CHANGED" || (releaseUrl && response.status === 404)) {
          setDetailsCursor(undefined);
          details.retry();
        }
        return;
      }
      if (request.method === "DELETE") {
        const removed = body as ReleaseRemoval;
        finish(`${removed.release ? "Release membership removed" : "Release deleted"} · ${request.label}`);
      } else {
        finish(`Release saved · ${(body as ReleaseSave).release.label}`);
      }
    } catch {
      setSaveError("The save result is unconfirmed. Retry the original save to check it.");
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  function saveNew() {
    const expectedDuplicateToken = compare.value?.duplicateReview;
    if (pending || !expectedDuplicateToken || compare.value?.nextCursor || comparison?.label !== draft.label.trim()) return;
    void save({ method: "POST", url: endpoint,
      body: JSON.stringify({ ...draft, discRecordId, expectedDuplicateToken, mutationKey: createMutationKey() }) });
  }

  function saveMembership() {
    if (pending || !releaseUrl || !packageDetails || memberReviewChanged || (currentMembership && !memberDirty)) return;
    void save({ method: "POST", url: `${releaseUrl}/memberships`, body: JSON.stringify({
      ...(memberEdit?.draft ?? blankMember), discRecordId, expectedMembershipRevision: currentRevision, mutationKey: createMutationKey(),
    }) });
  }

  function removeMembership(emptyRelease?: "keep" | "delete") {
    if (pending || !releaseUrl || !removal) return;
    void save({ method: "DELETE", url: `${releaseUrl}/memberships`, label: releaseName(removal.release), body: JSON.stringify({
      discRecordId, expectedMembershipRevision: removal.revision, expectedLastMember: isLastMember,
      emptyRelease, mutationKey: createMutationKey(),
    }) });
  }

  function cancelRemoval() {
    if (pending) return;
    setRemoval(null);
    requestAnimationFrame(() => removeButton.current?.focus());
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={headingId}
    onCancel={(event) => {
      event.preventDefault();
      if (dismissal) resume();
      else if (removal && !pending) cancelRemoval();
      else dismiss("close");
    }} onKeyDown={trapTab}>
    <header className={styles.header}>
      <div><h2 ref={heading} id={headingId} tabIndex={-1}>{dismissal ? "Discard Release changes?" : removal
        ? "Remove Release membership?" : view.kind === "inspect" ? view.release.label : view.kind === "create" ? "Create Release" : "Choose Release"}</h2>
        {!removal && <p className={styles.discName}>{discName}</p>}
      </div>
      {!dismissal && !removal && <button type="button" disabled={sending} onClick={() => dismiss("close")}>Close</button>}
    </header>
    {dismissal && <>
      <p>{pending ? "The original save may have committed. Keep editing to retry it." : "Your unsaved Release changes will be discarded."}</p>
      <div className={styles.actions}>
        <button ref={keepEditing} type="button" onClick={resume}>Keep editing</button>
        <button type="button" onClick={() => { setDismissal(null); changeView(dismissal); }}>Discard changes</button>
      </div>
    </>}
    {removal && !dismissal && <>
      <p>Remove {discName} from {releaseName(removal.release)}?</p>
      {isLastMember && <p>This is the last known membership. Choose whether to keep the empty Release.</p>}
      <div className={styles.actions}>
        <button ref={cancelRemovalButton} type="button" disabled={Boolean(pending)} onClick={cancelRemoval}>Cancel</button>
        {isLastMember ? <>
          <button type="button" disabled={Boolean(pending)} onClick={() => removeMembership("keep")}>Remove disc and keep Release</button>
          <button type="button" disabled={Boolean(pending)} onClick={() => removeMembership("delete")}>Remove disc and delete Release</button>
        </> : <button type="button" disabled={Boolean(pending)} onClick={() => removeMembership()}>Remove disc</button>}
      </div>
    </>}
    <div hidden={dismissal !== null || removal !== null}>
      {view.kind === "picker" && <>
        <form className={styles.search} onSubmit={(event) => {
          event.preventDefault();
          setPickerCursor(undefined);
          setQuery(searchText.trim());
          picker.retry();
        }}>
          <label>Package label<input type="search" value={searchText} maxLength={200}
            onChange={(event) => setSearchText(event.currentTarget.value)} /></label>
          <button type="submit">Search</button>
        </form>
        <h3>{query ? "Search results" : "Linked Releases"}</h3>
        <ReadStatus read={picker} retry={() => page(() => { if (picker.stale) setPickerCursor(undefined); picker.retry(); })} />
        {picker.value && <ReleaseResults result={picker.value} empty={query ? "No matching Releases." : "No Release linked."}
          select={(release) => inspect(release, "picker")} more={(cursor) => page(() => setPickerCursor(cursor))} />}
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={() => setView({ kind: "create" })}>Create Release</button>
        </div>
      </>}
      {view.kind === "create" && <form className={styles.form} onSubmit={(event) => { event.preventDefault(); saveNew(); }}>
        <label>Package label<input required disabled={Boolean(pending)} value={draft.label} maxLength={200}
          onChange={(event) => { setDraft({ ...draft, label: event.currentTarget.value }); setComparison(null); setSaveError(""); }} /></label>
        <button className={styles.review} type="button" disabled={!draft.label.trim() || Boolean(pending)}
          aria-disabled={compare.loading} onClick={() => {
            if (compare.loading) return;
            setComparison({ label: draft.label.trim() });
            compare.retry();
            setSaveError("");
          }}>Review matching Releases</button>
        <ReadStatus read={compare} retry={() => page(() => {
          if (compare.stale) setComparison({ label: draft.label.trim() });
          compare.retry();
        })} />
        {compare.value && <>
          <h3>Same-label Releases</h3>
          <ReleaseResults result={compare.value} disabled={Boolean(pending)} empty="No Releases share this label." select={(release) => inspect(release, "create")}
            more={(cursor) => page(() => setComparison({ label: draft.label.trim(), cursor }))} />
          {compare.value.items.length > 0 && <p>Use packaging details to distinguish a different Release.</p>}
        </>}
        <label>Packaging details (optional)<textarea rows={2} disabled={Boolean(pending)} value={draft.details} maxLength={500}
          onChange={(event) => setDraft({ ...draft, details: event.currentTarget.value })} /></label>
        <MembershipFields draft={draft} change={(fields) => setDraft({ ...draft, ...fields })} disabled={Boolean(pending)} />
        <div className={styles.actions}>
          <button type="button" disabled={Boolean(pending)} onClick={() => dismiss("picker")}>Back to Releases</button>
          <button type="submit" className={styles.primary}
            disabled={Boolean(pending) || !compare.value?.duplicateReview || Boolean(compare.value.nextCursor)}>Save Release</button>
        </div>
      </form>}
      {view.kind === "inspect" && <>
        <ReadStatus read={details} retry={() => page(() => { if (details.stale) setDetailsCursor(undefined); details.retry(); })} />
        {packageDetails && <>
          <p>{packageDetails.release.details || "No packaging details recorded."}</p>
          <h3>Known memberships ({packageDetails.release.membershipCount})</h3>
          <p>Any other discs in the package are unknown.</p>
          <ul className={styles.results}>{packageDetails.memberships.map((membership) => <li key={membership.discRecordId}>
            <strong>{membership.title || membership.observedLabel || `Disc Record ${membership.discRecordId}`}</strong>
            {membership.title && membership.observedLabel && <span>{membership.observedLabel}</span>}
            <span>{membershipText(membership)}{membership.discRecordId === discRecordId && " · This Disc Record"}</span>
          </li>)}</ul>
          {(detailsCursor || packageDetails.nextCursor) && <div className={styles.actions}>
            {detailsCursor && <button type="button" disabled={Boolean(pending)}
              onClick={() => page(() => setDetailsCursor(undefined))}>First membership page</button>}
            {packageDetails.nextCursor && <button type="button" disabled={Boolean(pending)}
              onClick={() => page(() => setDetailsCursor(packageDetails.nextCursor ?? undefined))}>Next membership page</button>}
          </div>}
          {currentMembership && <>
            <p>This Disc Record is linked · {membershipText(currentMembership)}</p>
            {!memberEdit && <div className={styles.actions}>
              <button ref={editButton} type="button" disabled={Boolean(pending)} onClick={() => {
                const original = memberDraft(currentMembership);
                setMemberEdit({ revision: currentMembership.revision, original, draft: original });
                requestAnimationFrame(() => memberForm.current?.querySelector("input")?.focus());
              }}>Edit membership</button>
              <button ref={removeButton} type="button" disabled={Boolean(pending)} onClick={() => {
                setSaveError("");
                setRemoval({ release: packageDetails.release, revision: currentMembership.revision });
              }}>Remove membership</button>
            </div>}
          </>}
          {(memberEdit || !currentMembership) && <form ref={memberForm} className={styles.form}
            onSubmit={(event) => { event.preventDefault(); saveMembership(); }}>
            <MembershipFields draft={memberEdit?.draft ?? blankMember} change={(draft) =>
              setMemberEdit((previous) => previous ? { ...previous, draft } : { revision: null, original: blankMember, draft })}
              disabled={Boolean(pending)} />
            {memberReviewChanged && <button type="button" onClick={() => {
              if (memberEdit) setMemberEdit({ ...memberEdit, revision: currentRevision, original: memberDraft(currentMembership) });
              setSaveError("");
              requestAnimationFrame(() => memberForm.current?.querySelector("input")?.focus());
            }}>Review current membership</button>}
            <div className={styles.actions}>
              {currentMembership && <button type="button" disabled={Boolean(pending)} onClick={() => {
                setMemberEdit(null);
                setSaveError("");
                requestAnimationFrame(() => editButton.current?.focus());
              }}>Cancel edit</button>}
              <button type="submit" className={styles.primary} disabled={Boolean(pending) || memberReviewChanged || Boolean(currentMembership && !memberDirty)}>
                Save membership
              </button>
            </div>
          </form>}
        </>}
        <button type="button" disabled={Boolean(pending)} onClick={() => dismiss(view.from)}>
          {view.from === "create" ? "Back to Create Release" : "Back to Releases"}
        </button>
      </>}
    </div>
    <div hidden={dismissal !== null}>
      {sending && <p role="status">{pending?.method === "DELETE" ? "Removing membership…" : "Saving Release…"}</p>}
      {saveError && <p ref={saveProblem} role="alert" tabIndex={-1} className={styles.error}>{saveError}</p>}
      {pending && !sending && <button ref={retrySave} className={styles.primary} type="button"
        onClick={() => void save(pending)}>Retry original save</button>}
    </div>
  </dialog>;

  function resume() {
    setDismissal(null);
    requestAnimationFrame(() => (returnFocusTo.current?.isConnected ? returnFocusTo.current : heading.current)?.focus());
  }

  function page(advance: () => void) {
    advance();
    heading.current?.focus();
  }
}

function ReadStatus({ read, retry }: { read: { loading: boolean; error?: string }; retry: () => void }) {
  if (read.loading) return <p role="status">Loading Releases…</p>;
  if (read.error) return <div><p role="alert" className={styles.error}>{read.error}</p>
    <button type="button" onClick={retry}>Retry read</button></div>;
  return null;
}

function ReleaseResults({ result, disabled, empty, select, more }: {
  result: ReleaseSearch; disabled?: boolean; empty: string; select: (release: ReleaseSummary) => void; more: (cursor: string) => void;
}) {
  if (!result.items.length) return <p>{empty}</p>;
  const next = result.nextCursor;
  return <>
    <ul className={styles.results}>{result.items.map((release) => <li key={release.id}>
      <button type="button" disabled={disabled} onClick={() => select(release)}>
        {releaseName(release)}
      </button>
      <span>{release.membershipCount} known {release.membershipCount === 1 ? "membership" : "memberships"}</span>
    </li>)}</ul>
    {next && <button type="button" disabled={disabled} onClick={() => more(next)}>More Releases</button>}
  </>;
}

function releaseName({ label, details }: ReleaseSummary) {
  return details ? `${label} · ${details}` : label;
}

function MembershipFields({ draft, change, disabled }: { draft: MemberDraft; change: (fields: MemberDraft) => void; disabled: boolean }) {
  return <fieldset className={styles.membership} disabled={disabled}>
    <legend>This Disc Record</legend>
    <label>Printed disc number (optional)<input value={draft.discNumber} maxLength={40}
      onChange={(event) => change({ discNumber: event.currentTarget.value, role: draft.role })} /></label>
    <label>Role (optional)<input value={draft.role} maxLength={80}
      onChange={(event) => change({ role: event.currentTarget.value, discNumber: draft.discNumber })} /></label>
  </fieldset>;
}

function membershipText({ discNumber, role }: { discNumber: string | null; role: string | null }) {
  return [discNumber && `Disc ${discNumber}`, role].filter(Boolean).join(" · ") || "No printed number or role recorded";
}

function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled")]
    .filter((control) => control.getClientRects().length > 0);
  const active = document.activeElement;
  if (!active || !controls.length) return;
  const order = event.shiftKey ? controls.toReversed() : controls;
  const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const next = order.find((control) => active.compareDocumentPosition(control) & direction) ?? order[0];
  event.preventDefault();
  next?.focus();
}
