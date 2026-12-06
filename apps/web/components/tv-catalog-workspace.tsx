"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { createApplicationOperations } from "@rip-dvd/application";
import type { DiscCatalogExpected } from "@rip-dvd/data-access";

import { playbackLabel } from "../lib/display-value";
import { createMutationKey } from "../lib/mutation-key";
import { CatalogDialog, EpisodeFields, SharedEpisodeEditor, TitleEditor } from "./tv-catalog-forms";
import { buildTvPass, countUnresolved, episodeKey, type Episode,
  type EpisodeChoice, type EpisodeOverride, type ManualEpisode, type Suggestion, type Title, type TitleChange,
  type TvPass, type Workspace } from "./tv-catalog-pass";
import { TvDiscInbox, TvSeasonRoster, type CatalogRowFocus } from "./tv-catalog-panels";
import styles from "./tv-catalog-workspace.module.css";

const pageSize = 20;
type ArchiveStatus = ReturnType<ReturnType<typeof createApplicationOperations>["readDiscIdentification"]>["archive"];
type WriteResult = ReturnType<ReturnType<typeof createApplicationOperations>["saveTvCatalog"]>;
type CorrectionPreview = ReturnType<ReturnType<typeof createApplicationOperations>["previewDiscCatalogCorrection"]>;
type RequestProblem = { message: string; stale?: boolean; pagination?: boolean };

type Editor = { kind: "title"; title: Title } | { kind: "new_episode" } | { kind: "override"; choice: EpisodeChoice }
  | { kind: "shared_episode"; episode: Episode };

class CatalogRequestError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly coverageChanged: boolean) {
    super(message);
  }

  get stale() {
    return this.code === "STALE_CATALOG_REVISION" || this.code === "STALE_CURSOR" ||
      (this.code === "CATALOG_SOURCE_OVERLAP" && this.coverageChanged);
  }
}

async function readJson<T>(url: string, signal: AbortSignal, body?: string): Promise<T> {
  const response = await fetch(url, { signal, cache: "no-store", ...(body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }) });
  const data = await response.json();
  if (!response.ok) throw new CatalogRequestError(
    typeof data.error === "string" ? data.error : data.error?.message ?? "The Disc Catalog request failed.",
    data.error?.code ?? "", response.status, Array.isArray(data.error?.coverage),
  );
  if (data.schemaVersion !== 1) throw new Error("The Disc Catalog response is unavailable.");
  return data;
}

function ArchiveAvailability({ id, initial, initialArchives }: {
  id: string; initial: ArchiveStatus; initialArchives: Workspace["savedArchives"];
}) {
  const [status, setStatus] = useState(initial);
  const [archives, setArchives] = useState(initialArchives);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function readArchive() {
      if (pending || document.visibilityState === "hidden") return;
      pending = true;
      try {
        const { archive } = await readJson<{ archive: ArchiveStatus }>(
          `/api/disc-identification/${encodeURIComponent(id)}`, controller.signal,
        );
        if (controller.signal.aborted) return;
        setStatus(archive);
        if (archive?.state === "saved") {
          const current = await readJson<Workspace>(`/api/disc-catalogs/${encodeURIComponent(id)}?collection=titles&limit=1`, controller.signal);
          if (!controller.signal.aborted) setArchives(current.savedArchives);
        }
      } catch {
        // A temporary read failure leaves the last observed archive state visible.
      } finally {
        pending = false;
      }
    }
    const timer = window.setInterval(() => void readArchive(), 8_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [id]);
  const description = status?.state === "archiving" ? `Archiving in progress${status.percent != null ? ` · ${status.percent}%` : ""}`
    : status?.state === "failed" ? "The latest Archiving attempt failed."
      : status?.state === "cancelled" ? "The latest Archiving attempt was cancelled." : null;
  return <section className={styles.archive} aria-label="Archive Review">
    {description && <span>{description}</span>}
    {archives.length ? archives.map(({ id: archiveId }, index) => <Link key={archiveId}
      href={`/discs/archives/${encodeURIComponent(archiveId)}/review`}>
      {archives.length === 1 ? "Review archive" : `Review archive ${index + 1}`}
    </Link>) : !description && <span>No saved archive</span>}
  </section>;
}

function readParams(season: number | null, collection?: "roster" | "titles", cursor?: string | null) {
  const url = new URLSearchParams();
  if (season !== null) url.set("seasonNumber", String(season));
  if (collection) url.set("collection", collection);
  if (cursor) url.set("cursor", cursor);
  return url;
}

function episodeChoice(episode: Episode): EpisodeChoice {
  const { id, name, episodeNumber, coverage } = episode;
  const needsReview = coverage.alternateSources.length > 0 ||
    coverage.conflicts.some(({ code }) => code === "ALTERNATE_SOURCES_CHANGED");
  return { target: { episodeId: id }, title: name, number: episodeNumber, ...(needsReview ? {
    sourceDetails: coverage.alternateSources,
    overlap: { episodeId: id, sources: coverage.alternateSources.map(({ episodeId, discRecordId, completedRevisionId, mappingId }) =>
      ({ episodeId, discRecordId, completedRevisionId, mappingId })) },
  } : {}) };
}

function sameExpected(left: DiscCatalogExpected, right: DiscCatalogExpected) {
  return left.draftRevision === right.draftRevision && left.layoutRevision === right.layoutRevision &&
    left.identificationRevision === right.identificationRevision;
}

export function TvCatalogWorkspace({ catalog, initialRoster, archive, workspaceHref }: {
  catalog: Workspace; initialRoster: Workspace; archive: ArchiveStatus; workspaceHref: string;
}) {
  const router = useRouter();
  const id = catalog.discRecordId;
  const season = catalog.season?.number ?? null;
  const canEdit = catalog.availability.mapping === "available" && season !== null;
  const endpoint = `/api/disc-catalogs/${encodeURIComponent(id)}`;
  const storageKey = `rip-dvd.tv-catalog.pass:${id}`;
  const inbox = useRef<HTMLHeadingElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const completionTrigger = useRef<HTMLButtonElement>(null);
  const episodeEditorTrigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  type Page = Pick<Workspace["page"], "nextCursor"> & { items: Workspace["page"]["items"][number][] };
  const [titlePage, setTitlePage] = useState<Page>(catalog.page);
  const [rosterPage, setRosterPage] = useState<Page>(initialRoster.page);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [loading, setLoading] = useState(canEdit);
  const [loadingPage, setLoadingPage] = useState(false);
  const [loadedRow, setLoadedRow] = useState<CatalogRowFocus | null>(null);
  const [lookupError, setLookupError] = useState("");
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [useProposal, setUseProposal] = useState(true);
  const [providerLimit, setProviderLimit] = useState(pageSize);
  const [manual, setManual] = useState<ManualEpisode[]>([]);
  const [overrides, setOverrides] = useState<EpisodeOverride[]>([]);
  const [changes, setChanges] = useState<TitleChange[]>([]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [nextSeason, setNextSeason] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<RequestProblem | null>(null);
  const [confirmation, setConfirmation] = useState<{ preview: CorrectionPreview; pass: TvPass } | null>(null);
  const [status, setStatus] = useState("");
  const proposedTitleNumbers = new Map(confirmation?.preview.futureOutputs.map(({ source, titleNumber }) =>
    [source.layoutTitleId, titleNumber]));

  useEffect(() => {
    mounted.current = true;
    try {
      setPending(sessionStorage.getItem(storageKey));
      const message = sessionStorage.getItem(`${storageKey}.result`);
      if (message) {
        sessionStorage.removeItem(`${storageKey}.result`);
        setStatus(message);
        inbox.current?.focus();
      }
    } catch { /* The current page can still submit and retry. */ }
    setReady(true);
    return () => { mounted.current = false; };
  }, [storageKey]);

  useEffect(() => {
    if (!canEdit) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    async function load() {
      setLoading(true);
      setLookupError("");
      try {
        const result = await readJson<Suggestion>(`${endpoint}/suggestion?${readParams(season)}`, signal);
        if (controller.signal.aborted) return;
        if (!sameExpected(catalog, result.expected) || result.questions.some(({ code }) => code === "CATALOG_CONTEXT_CHANGED")) {
          setProblem({ stale: true, message: "Disc Identification or the draft changed. Load the current Cataloging revision." });
          return;
        }
        setSuggestion(result);
        if (result.proposalRef) {
          const [titles, roster] = await Promise.all((["titles", "roster"] as const).map((collection) =>
            readJson<Workspace>(`${endpoint}?${readParams(season, collection)}`, signal)));
          if (controller.signal.aborted || !titles || !roster) return;
          if (!sameExpected(titles, catalog) || !sameExpected(roster, catalog) ||
            titles.roster?.revision !== catalog.roster?.revision || roster.roster?.revision !== catalog.roster?.revision) {
            setProblem({ stale: true, message: "Disc Identification or the draft changed. Load the current Cataloging revision." });
            return;
          }
          setTitlePage(titles.page);
          setRosterPage(roster.page);
        }
      } catch {
        if (!controller.signal.aborted) setLookupError("Suggestions are unavailable. Use the local roster or try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [canEdit, endpoint, season, lookupAttempt, catalog]);

  const proposal = useProposal ? suggestion : null;
  const dirty = changes.length > 0 || manual.length > 0 || overrides.length > 0;
  const blocked = !ready || sending || Boolean(pending) || Boolean(problem?.stale);
  const editing = canEdit && !blocked;
  const canLoadMore = !loading && !loadingPage && !problem?.stale;
  const editedManual = editor?.kind === "override"
    ? manual.find(({ clientRef }) => clientRef === episodeKey(editor.choice.target)) : undefined;
  const titleRows = titlePage.items.filter((item): item is Title => item.kind === "title");
  const roster = rosterPage.items.filter((item): item is Episode => item.kind === "episode");
  const placements = new Map(proposal?.titles.map((item) => [item.layoutTitleId, item]));
  const edits = new Map(changes.map((change) => [change.title.layoutTitleId, change]));
  const acceptedEntries = new Set(proposal?.rosterAdoption?.acceptedEntryIds);
  const providerChoices: EpisodeChoice[] = (proposal?.rosterChanges ?? []).flatMap(({ provider: item }) => {
    const clientRef = item && `tmdb-episode-${item.id}`;
    if (!clientRef || !item.title || !acceptedEntries.has(clientRef)) return [];
    const local = overrides.find(({ entryId }) => entryId === clientRef);
    return [{ target: { clientRef }, title: local?.title ?? item.title, number: local?.episodeNumber ?? item.number }];
  });
  const manualChoices: EpisodeChoice[] = manual.map(({ clientRef, title, episodeNumber }) => ({
    target: { clientRef }, title: title ?? `Episode ${episodeNumber}`, number: episodeNumber,
  }));
  const choices = [...roster.filter(({ metadata }) => metadata.ambiguity.length === 0).map(episodeChoice),
    ...manualChoices, ...providerChoices.slice(0, providerLimit)].sort((left, right) =>
    (left.number ?? Infinity) - (right.number ?? Infinity));
  const unresolved = countUnresolved(catalog, proposal?.titles ?? [], changes);
  const saveable = dirty || Boolean(proposal?.draft);
  const requiresReviewedPass = Boolean(proposal?.draft && !proposal.acceptance);
  const canComplete = unresolved === 0 && !requiresReviewedPass && (saveable || catalog.draftRevision !== null);

  async function loadMore(collection: "roster" | "titles", cursor: string) {
    setLoadingPage(true);
    setProblem((previous) => previous?.pagination && !previous.stale ? null : previous);
    try {
      const next = await readJson<Workspace>(`${endpoint}?${readParams(season, collection, cursor)}`, AbortSignal.timeout(12_000));
      const setPage = collection === "roster" ? setRosterPage : setTitlePage;
      setPage((previous) => ({ ...next.page, items: [...previous.items, ...next.page.items] }));
      const firstRow = next.page.items[0];
      if (firstRow?.kind === "title") setLoadedRow({ kind: "title", key: firstRow.layoutTitleId });
      if (firstRow?.kind === "episode") setLoadedRow({ kind: "episode", key: firstRow.id });
      setStatus(collection === "roster" ? "More Episodes loaded." : "More titles loaded.");
    } catch (error) {
      showProblem({ pagination: true, stale: error instanceof CatalogRequestError && error.stale,
        message: error instanceof CatalogRequestError ? error.message : "Could not load the next page. Try again." });
    } finally { setLoadingPage(false); }
  }

  function openSeason(number: number) {
    const url = new URL(workspaceHref, window.location.origin);
    url.searchParams.set("seasonNumber", String(number));
    router.push(url.pathname + url.search);
  }

  function showProblem(value: RequestProblem) {
    setProblem((previous) => previous?.stale ? previous : value);
    requestAnimationFrame(() => feedback.current?.focus());
  }

  async function send(body: string, seasonAfterSave: number | null = null) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setProblem(null);
    setConfirmation(null);
    setPending(body);
    setNextSeason(seasonAfterSave);
    try { sessionStorage.setItem(storageKey, body); } catch { /* The in-memory request can still be replayed. */ }
    let confirmed = false;
    try {
      const result = await readJson<WriteResult>(`${endpoint}/tv`, AbortSignal.timeout(15_000), body);
      confirmed = true;
      if (!mounted.current) return;
      const message = result.draft ? "Draft saved." : "Cataloging complete.";
      setStatus(message);
      try { sessionStorage.setItem(`${storageKey}.result`, message); } catch { /* The status is also announced here. */ }
      if (seasonAfterSave === null) router.refresh();
      else openSeason(seasonAfterSave);
    } catch (error) {
      const rejected = error instanceof CatalogRequestError && error.status >= 400 && error.status < 500;
      confirmed = rejected;
      if (!mounted.current) return;
      showProblem(rejected ? { message: error.message, stale: error.stale }
        : { message: "The save result is unconfirmed. Retry the same request to recover its result." });
    } finally {
      inFlight.current = false;
      if (confirmed) {
        try { if (sessionStorage.getItem(storageKey) === body) sessionStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
      }
      if (mounted.current) {
        if (confirmed) setPending(null);
        setSending(false);
      }
    }
  }

  async function save(intent: TvPass["intent"], seasonAfterSave: number | null = null) {
    if (blocked || inFlight.current || loading) return;
    const pass = buildTvPass({ catalog, suggestion, useProposal, changes, manual, overrides, intent });
    if (!pass) return;
    if (intent === "complete" && catalog.completedRevisionId) {
      inFlight.current = true;
      setSending(true);
      setProblem(null);
      try {
        const preview = await readJson<CorrectionPreview>(
          `${endpoint}/preview`, AbortSignal.timeout(12_000), JSON.stringify(pass),
        );
        if (mounted.current) setConfirmation({ preview, pass });
      } catch (error) {
        if (mounted.current) showProblem({ message: error instanceof CatalogRequestError ? error.message : "Could not preview completion. Try again.",
          stale: error instanceof CatalogRequestError && error.stale });
      } finally {
        inFlight.current = false;
        if (mounted.current) setSending(false);
      }
      return;
    }
    await send(JSON.stringify({ ...pass, mutationKey: createMutationKey() }), seasonAfterSave);
  }

  function switchSeason(number: number) {
    if (number === season || blocked || loading) return;
    if (saveable && canEdit) void save("save_draft", number);
    else openSeason(number);
  }

  function stageTitle(title: Title, change: TitleChange | null) {
    setChanges((previous) => [...previous.filter((item) => item.title.layoutTitleId !== title.layoutTitleId), ...(change ? [change] : [])]);
    setEditor(null);
  }

  function discardPendingEpisode(clientRef: string) {
    setManual((previous) => previous.filter((episode) => episode.clientRef !== clientRef));
    setChanges((previous) => previous.filter(({ target }) => !target || episodeKey(target) !== clientRef));
    setEditor(null);
    requestAnimationFrame(() => document.getElementById("tv-season-roster")?.focus());
  }

  return <>
    <ArchiveAvailability id={id} initial={archive} initialArchives={catalog.savedArchives} />
    <section className={styles.toolbar} aria-label="Season pass">
      <div><strong>{season === null ? "Choose a Season" : season === 0 ? "Specials" : `Season ${season}`}</strong>
        {catalog.season?.state === "subject_unresolved" && !catalog.proposedSubjectId && <span> · New Show</span>}
        {catalog.season?.state === "new_season" && <span> · New Season</span>}
      </div>
      {catalog.seasons.length > 0 && <nav className={styles.actions} aria-label="Existing Seasons">
        {Array.from(new Map(catalog.seasons.map((item) => [item.number, item])).values()).map(({ number, name }) => <button
          key={number} type="button" aria-current={number === season ? "true" : undefined} disabled={blocked || dirty || number === season}
          onClick={() => openSeason(number)}>{name}</button>)}
      </nav>}
      <form className={styles.actions} onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        switchSeason(Number(new FormData(event.currentTarget).get("season")));
      }}>
        <label>Season number <input name="season" type="number" min={0} max={Number.MAX_SAFE_INTEGER} required /></label>
        <button type="submit" disabled={blocked || loading}>
          {saveable && canEdit ? "Save & map another Season" : "Open Season"}
        </button>
      </form>
    </section>
    {catalog.inspection.state === "unavailable" && <p role="status">Complete Disc Inspection to get the DVD title layout.</p>}
    {catalog.state === "needs_mapping_review" && !catalog.mappingReviewReason &&
      <p role="status">Review the affected prior dispositions before completing Cataloging.</p>}
    {catalog.unresolvedLegacySelectionCount > 0 && <p>{catalog.unresolvedLegacySelectionCount} legacy selection(s) need review.
      {" "}<Link href={workspaceHref + (workspaceHref.includes("?") ? "&" : "?") + "view=dispositions"}>Inspect dispositions</Link>
    </p>}
    {loading && <p role="status">Loading Episode metadata and title suggestions…</p>}
    {lookupError && <p role="status">{lookupError} <button type="button" disabled={blocked || dirty}
      onClick={() => setLookupAttempt((attempt) => attempt + 1)}>Retry suggestions</button></p>}
    {suggestion?.questions.length ? <ul className={styles.notices} aria-label="Placement questions">
      {Array.from(new Set(suggestion.questions.map(({ message }) => message))).map((message) => <li key={message}>{message}</li>)}
    </ul> : null}
    <div className={styles.columns}>
      <TvDiscInbox heading={inbox} candidateCount={catalog.candidateCount} unresolved={unresolved}
        season={season} titleRows={titleRows} placements={placements} edits={edits} choices={choices}
        dirty={dirty} proposal={proposal} suggestion={suggestion} useProposal={useProposal} includeProposal={setUseProposal}
        editing={editing} loading={loading} loadedRow={loadedRow} canLoadMore={canLoadMore}
        nextCursor={titlePage.nextCursor}
        editTitle={(title) => setEditor({ kind: "title", title })}
        undoDismissal={(title) => stageTitle(title, { title, label: "Dismissal removed", unresolved: true,
          edits: [{ action: "remove_disposition", layoutTitleId: title.layoutTitleId }] })}
        loadMore={() => { if (titlePage.nextCursor) void loadMore("titles", titlePage.nextCursor); }} />
      <TvSeasonRoster season={season} roster={roster} summary={initialRoster.roster} proposal={proposal} suggestion={suggestion}
        changes={changes} edits={edits} overrides={overrides} manualChoices={manualChoices} providerChoices={providerChoices}
        providerLimit={providerLimit} dirty={dirty} editing={editing} canEditApprovedEpisodes={!blocked}
        loading={loading} loadedRow={loadedRow} canLoadMore={canLoadMore}
        nextCursor={rosterPage.nextCursor} addEpisode={() => setEditor({ kind: "new_episode" })}
        editEpisode={(episode, trigger) => {
          episodeEditorTrigger.current = trigger;
          setEditor({ kind: "shared_episode", episode });
        }}
        editProposedEpisode={(choice) => setEditor({ kind: "override", choice })}
        showMoreProposals={() => {
          const first = providerChoices[providerLimit];
          if (!first) return;
          setProviderLimit((limit) => limit + pageSize);
          setLoadedRow({ kind: "proposal", key: episodeKey(first.target) });
        }}
        loadMore={() => { if (rosterPage.nextCursor) void loadMore("roster", rosterPage.nextCursor); }} />
    </div>
    <section className={styles.toolbar} aria-label="Save Cataloging">
      {requiresReviewedPass && unresolved === 0 && <p>Save the reviewed Season pass before completing.</p>}
      <div className={styles.actions}>
        {pending && !sending && <button type="button" onClick={() => void send(pending, nextSeason)}>Retry save</button>}
        {canEdit && <>
          <button type="button" disabled={blocked || loading || !saveable} onClick={() => void save("save_draft")}>Save draft</button>
          <button ref={completionTrigger} className={styles.primary} type="button" disabled={blocked || loading || !canComplete}
            onClick={() => void save("complete")}>
            {catalog.completedRevisionId ? "Review correction" : proposal?.acceptance && !dirty ? "Confirm & complete" : "Complete Cataloging"}
          </button>
        </>}
        {problem?.stale && <button type="button" onClick={() => window.location.reload()}>Load current revision</button>}
      </div>
      {problem && <p role="alert" ref={feedback} tabIndex={-1}>{problem.message}</p>}
      <p role="status">{sending ? "Saving Cataloging…" : status || (catalog.state === "completed" ? "Cataloging complete." : "")}</p>
    </section>
    {editor?.kind === "title" && season !== null && <TitleEditor title={editor.title} season={season} episodes={choices}
      proposal={placements.get(editor.title.layoutTitleId)} change={edits.get(editor.title.layoutTitleId)}
      close={() => setEditor(null)} onSave={(change) => stageTitle(editor.title, change)} />}
    {editor?.kind === "new_episode" && <EpisodeFields heading="Add local Episode" allowPlaceholder
      close={() => setEditor(null)} onSave={(item) => { setManual([...manual, item]); setEditor(null); }} />}
    {editor?.kind === "shared_episode" && <SharedEpisodeEditor episode={editor.episode} close={() => setEditor(null)}
      returnFocusTo={episodeEditorTrigger}
      saved={() => {
        setEditor(null);
        try { sessionStorage.setItem(`${storageKey}.result`, "Shared Episode details saved."); } catch { /* Storage is optional. */ }
        router.refresh();
      }} />}
    {editor?.kind === "override" && <EpisodeFields heading="Edit Episode details"
      initial={editedManual ? { number: editedManual.episodeNumber, title: editedManual.title ?? "",
        placeholder: editedManual.acceptNumberedPlaceholder } : editor.choice}
      allowPlaceholder={Boolean(editedManual)} close={() => setEditor(null)}
      discard={editedManual ? () => discardPendingEpisode(editedManual.clientRef) : undefined}
      onSave={(item) => {
        const key = episodeKey(editor.choice.target);
        if (key.startsWith("tmdb-episode-") && item.title) setOverrides((previous) => [
          ...previous.filter(({ entryId }) => entryId !== key), { entryId: key, episodeNumber: item.episodeNumber, title: item.title! },
        ]);
        else setManual((previous) => previous.map((episode) => episode.clientRef === key ? { ...item, clientRef: key } : episode));
        setEditor(null);
      }} />}
    {confirmation && <CatalogDialog heading="Complete Cataloging correction" close={() => setConfirmation(null)}
      returnFocusTo={completionTrigger}>
      <p>Previous revision · {confirmation.preview.previousDispositions.length} dispositions.</p>
      <h3>Playback bindings</h3>
      {confirmation.preview.affectedBindings.length === 0 ? <p>No saved playback sources.</p> :
        <ul>{confirmation.preview.affectedBindings.map(({ archiveId, before, after }, index) => <li key={archiveId}>
          <Link href={`/discs/archives/${encodeURIComponent(archiveId)}/review`} target="_blank" rel="noreferrer">
            Saved archive {index + 1}
          </Link>
          <p>Current playback paths</p>
          {before.items.length === 0 ? <p>No current bindings.</p> : <ul>{before.items.map((item) => <li key={item.id}>
            {item.inspectedTitleNumber !== null && `Inspected Title ${item.inspectedTitleNumber} · `}
            {item.mediaTitle && `${item.mediaTitle} · `}{item.playback ? playbackLabel(item.playback)
              : item.reasons[0]?.message ?? "Playback binding unavailable"}
          </li>)}</ul>}
          <p>Playback paths after completion</p>
          {after.length === 0 ? <p>No bindings after completion.</p> : <ul>{after.map((item) => {
            const titleNumber = proposedTitleNumbers.get(item.source.layoutTitleId);
            return <li key={item.source.layoutTitleId}>
              {titleNumber != null && `Inspected Title ${titleNumber} · `}
              {item.playback ? playbackLabel(item.playback) : item.reasons[0]?.message ?? "Playback binding unavailable"}
            </li>;
          })}</ul>}
        </li>)}</ul>}
      <h3>Active Encode Jobs</h3>
      {confirmation.preview.affectedWork.length === 0 ? <p>No active Encode Jobs for these archives.</p> :
        <ul>{confirmation.preview.affectedWork.map(({ id, status: jobStatus, outputPath }) => <li key={id}>
          {outputPath.split("/").at(-1)} · {jobStatus.replaceAll("_", " ")}
        </li>)}</ul>}
      <h3>Suggested paths in the Media library</h3>
      {confirmation.preview.futureOutputs.length === 0 ? <p>No mapped targets shown in this pass.</p> :
        <ul>{confirmation.preview.futureOutputs.map(({ source, titleNumber, relativePath, requiresDistinctName }) => <li key={source.layoutTitleId}>
          {titleNumber !== null && `Title ${titleNumber} · `}
          <span className={styles.outputPath}>{relativePath ?? "Output path unavailable"}</span>
          {requiresDistinctName && " · Source qualifier required"}
        </li>)}</ul>}
      <p>Saved sources need playback revalidation. Encoding may append a source qualifier. Published files keep their current names.</p>
      <div className={styles.actions}>
        <button type="button" onClick={() => void send(JSON.stringify({ ...confirmation.pass,
          previewToken: confirmation.preview.previewToken, acknowledge: true, mutationKey: createMutationKey(),
        }))}>Acknowledge & complete</button>
        <button type="button" onClick={() => setConfirmation(null)}>Cancel</button>
      </div>
    </CatalogDialog>}
  </>;
}
