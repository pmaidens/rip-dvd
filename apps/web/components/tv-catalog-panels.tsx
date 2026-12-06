import { useRef, type Ref } from "react";
import type { TvPlacementEvidence } from "@rip-dvd/data-access";

import { formatDuration } from "../lib/display-value";
import { activeDispositions, episodeCode, episodeKey, type Episode, type EpisodeChoice, type EpisodeOverride,
  type Suggestion, type Title, type TitleChange, type TitleProposal, type Workspace } from "./tv-catalog-pass";
import styles from "./tv-catalog-workspace.module.css";

function placementEvidence(evidence: TvPlacementEvidence) {
  switch (evidence.code) {
    case "BRIEF_SILENT_CLIP": return "Single chapter, at most three seconds, with no audio or subtitles.";
    case "DISC_LABEL_EPISODE_RANGE": return `The disc label lists Episodes ${evidence.first}–${evidence.last}.`;
    case "TMDB_DVD_ORDER": return `TMDB DVD order places this Episode at position ${evidence.order} on disc ${evidence.discNumber}.`;
    case "UNIQUE_EPISODE_RUNTIME": return "This runtime matches one Episode in the Season Roster.";
    case "INSPECTED_TITLE_ORDER": return `This is Episode-length title ${evidence.position} in the inspected order.`;
    case "EPISODE_RUNTIME": return `Inspected runtime ${formatDuration(evidence.inspectedSeconds)} · expected ${formatDuration(evidence.expectedSeconds)}.`;
    case "OTHER_DISC_COVERAGE": return evidence.sources.length ? "This Episode already has another disc source." : null;
  }
}

function proposalLabel(proposal: TitleProposal, season: number, choices: readonly EpisodeChoice[]) {
  const episode = proposal.episode;
  if (!episode) return proposal.action === "dismiss" ? "Dismiss this short silent clip" : null;
  const current = choices.find(({ target }) => episodeKey(target) === episodeKey(episode.target));
  return `${episodeCode(season, current?.number ?? episode.episodeNumber)} · ${current?.title ?? episode.title}`;
}

function mappingLabel(disposition: NonNullable<Title["draftDispositions"]>[number]) {
  if (disposition.action === "dismiss") return disposition.reason;
  const name = disposition.label || disposition.targetName || disposition.role.replaceAll("_", " ");
  return disposition.role === "episode" && disposition.seasonNumber != null
    ? `${episodeCode(disposition.seasonNumber, disposition.episodeNumber)} · ${name}` : name;
}

function focusLoadedRow(row: HTMLLIElement | null) {
  row?.focus();
}

function TitleRow({ title, proposal, change, season, choices, editing, edit, undo, focus }: {
  title: Title; proposal?: TitleProposal; change?: TitleChange; season: number | null; choices: readonly EpisodeChoice[];
  editing: boolean; edit: () => void; undo: () => void; focus: boolean;
}) {
  const dispositionButton = useRef<HTMLButtonElement>(null);
  const dispositions = activeDispositions(title);
  const dismissed = dispositions.some(({ action }) => action === "dismiss");
  const proposed = season !== null && proposal ? proposalLabel(proposal, season, choices) : null;
  const target = change?.target;
  const currentChoice = target && choices.find((choice) => episodeKey(choice.target) === episodeKey(target));
  const pendingLabel = currentChoice && season !== null
    ? `${episodeCode(season, currentChoice.number)} · ${currentChoice.title}` : change?.label;
  const status = change ? (change.unresolved ? "Unresolved" : "Pending edit") : dispositions.length
    ? dismissed ? "Dismissed" : title.draftDispositions ? "Mapped in draft" : "Mapped"
    : proposal?.action === "map" ? "Proposed placement" : proposal?.action === "dismiss" ? "Proposed dismissal"
      : title.reviewRequiredDispositions.length || proposal?.alternativeCount || proposed ? "Needs review" : "Unresolved";
  const evidence = change ? [] : dispositions.length
    ? dispositions.flatMap((item) => item.placementEvidence) : proposal?.evidence ?? [];
  const explanations = [...new Set(evidence.map(placementEvidence).filter((item): item is string => item !== null))];
  return <li className={styles.titleRow} tabIndex={-1} ref={focus ? focusLoadedRow : undefined}>
    <div className={styles.rowHeading}><h3>{title.name}</h3>
      <span className={styles.muted}>
        {"durationSeconds" in title && typeof title.durationSeconds === "number" ? formatDuration(title.durationSeconds) : ""}
        {"chapterCount" in title && typeof title.chapterCount === "number"
          ? ` · ${title.chapterCount} ${title.chapterCount === 1 ? "chapter" : "chapters"}` : ""}
      </span>
    </div>
    <span className={styles.titleStatus}>{status}</span>
    {change ? <p>{pendingLabel}</p> : dispositions.length ? <ul className={styles.plainList}>{dispositions.map((item) =>
      <li key={item.action === "map" ? item.mappingId : item.layoutTitleId}>{mappingLabel(item)}</li>)}</ul>
      : proposed && <p>{proposed}</p>}
    {title.reviewRequiredDispositions.length > 0 && <details open>
      <summary>Prior dispositions to review</summary>
      <ul>{title.reviewRequiredDispositions.map((item) => <li key={item.action === "map" ? item.mappingId : item.layoutTitleId}>
        {mappingLabel(item)}
      </li>)}</ul>
    </details>}
    {title.draftDispositions && title.completedDispositions.length > 0 && <details>
      <summary>Current completed dispositions</summary>
      <ul>{title.completedDispositions.map((item) => <li key={item.action === "map" ? item.mappingId : item.layoutTitleId}>
        {mappingLabel(item)}
      </li>)}</ul>
    </details>}
    {!change && (explanations.length > 0 || Boolean(proposal?.alternativeCount && proposal.action === "review")) && <details>
      <summary>{dismissed || proposal?.action === "dismiss" ? "Why dismiss this title?" : "Placement evidence"}</summary>
      <ul>{explanations.map((line) => <li key={line}>{line}</li>)}</ul>
      {proposal?.action === "review" && proposal.alternativeCount > 0 && <p>
        Possible matches ({proposal.alternativeCount}) · {proposal.alternatives.map((alternative) => {
          const proposed = choices.find(({ target }) => episodeKey(target) === `tmdb-episode-${alternative.providerEpisodeId}`);
          const localNumber = proposed?.number ?? alternative.episodeNumber;
          const name = proposed?.title ?? alternative.title;
          const label = localNumber === null ? `TMDB Episode ${alternative.providerEpisodeNumber}` : `Episode ${localNumber}`;
          return `${label}${name ? ` · ${name}` : ""}`;
        }).join(", ")}
      </p>}
    </details>}
    {editing && <div className={styles.actions}>
      <button ref={dispositionButton} type="button" aria-label={`Set disposition for ${title.name}`} onClick={edit}>
        Set disposition
      </button>
      {!change && (dismissed || proposal?.action === "dismiss") && <button type="button"
        aria-label={`Undo dismissal for ${title.name}`} onClick={() => {
          undo();
          dispositionButton.current?.focus();
        }}>Undo dismissal</button>}
    </div>}
  </li>;
}

const coverageText = {
  cataloged_here: "Cataloged on this disc", cataloged_elsewhere: "Cataloged on another disc", missing: "Missing from discs",
  proposed: "Proposed placement", conflicting: "Needs review",
};

function hasAmbiguousPlacement(proposal: Suggestion | null, target: string) {
  return proposal?.titles.some(({ action, alternatives, episode }) => action === "review" && !episode &&
    alternatives.some(({ providerEpisodeId }) => `tmdb-episode-${providerEpisodeId}` === target));
}

export type CatalogRowFocus = { kind: "title" | "episode" | "proposal"; key: string };

type PanelState = {
  editing: boolean; loading: boolean; dirty: boolean; canLoadMore: boolean;
  loadedRow: CatalogRowFocus | null;
  nextCursor: string | null; loadMore: () => void;
  season: number | null; proposal: Suggestion | null; suggestion: Suggestion | null;
  edits: ReadonlyMap<string, TitleChange>;
};

export function TvDiscInbox({ heading, candidateCount, season, unresolved, proposal, suggestion, titleRows, placements, edits,
  choices, editing, loading, dirty, useProposal, includeProposal, editTitle, undoDismissal, loadedRow, canLoadMore, nextCursor, loadMore,
}: PanelState & {
  heading: Ref<HTMLHeadingElement>; candidateCount: number; unresolved: number; titleRows: readonly Title[];
  placements: ReadonlyMap<string, TitleProposal>; choices: readonly EpisodeChoice[];
  useProposal: boolean; includeProposal: (include: boolean) => void;
  editTitle: (title: Title) => void; undoDismissal: (title: Title) => void;
}) {
  return <section className={styles.panel} aria-labelledby="tv-disc-inbox">
    <h2 id="tv-disc-inbox" ref={heading} tabIndex={-1}>Disc inbox</h2>
    <p className={styles.muted}>{candidateCount} inspected titles · {unresolved} unresolved
      {dirty || proposal?.draft ? " with selections below" : ""}</p>
    {suggestion?.draft && <label className={styles.check}>
      <input type="checkbox" checked={useProposal} disabled={!editing || loading || dirty}
        onChange={(event) => includeProposal(event.currentTarget.checked)} /> Include proposed dispositions and reviewed roster additions
    </label>}
    {titleRows.length === 0 && <p>No inspected titles to catalog.</p>}
    <ul className={styles.plainList}>{titleRows.map((title) => {
      const item = placements.get(title.layoutTitleId);
      return <TitleRow key={title.layoutTitleId} title={title} proposal={item}
        change={edits.get(title.layoutTitleId)} season={season} choices={choices}
        editing={editing && !loading && title.catalogCandidate} edit={() => editTitle(title)}
        undo={() => undoDismissal(title)} focus={loadedRow?.kind === "title" && loadedRow.key === title.layoutTitleId} />;
    })}</ul>
    {nextCursor && <button type="button" disabled={!canLoadMore}
      onClick={loadMore}>Load more titles</button>}
  </section>;
}

export function TvSeasonRoster({ season, roster, summary, proposal, suggestion, changes, edits, overrides, manualChoices, providerChoices,
  providerLimit, dirty, editing, canEditApprovedEpisodes, loading, loadedRow, canLoadMore, nextCursor, loadMore,
  addEpisode, editEpisode, editProposedEpisode, showMoreProposals,
}: PanelState & {
  roster: readonly Episode[]; summary: Workspace["roster"]; changes: readonly TitleChange[]; overrides: readonly EpisodeOverride[];
  manualChoices: readonly EpisodeChoice[]; providerChoices: readonly EpisodeChoice[]; providerLimit: number;
  canEditApprovedEpisodes: boolean;
  addEpisode: () => void; editEpisode: (episode: Episode, trigger: HTMLButtonElement) => void;
  editProposedEpisode: (choice: EpisodeChoice) => void; showMoreProposals: () => void;
}) {
  return <section className={styles.panel} aria-labelledby="tv-season-roster">
    <div className={styles.rowHeading}>
      <h2 id="tv-season-roster" tabIndex={-1}>Season Roster</h2>
      {editing && <button type="button" disabled={loading} onClick={addEpisode}>Add Episode</button>}
    </div>
    {season === null ? <p>Select a Season to see its Episodes.</p>
      : roster.length + providerChoices.length + manualChoices.length === 0 && !loading && <p>No Episodes in this Season yet.</p>}
    {summary && <p className={styles.muted}>
      {summary.episodeCount} approved · {summary.coveredByOtherDiscs} covered by other discs
    </p>}
    <ul className={styles.plainList}>{roster.map((episode) => {
      const { coverage, metadata } = episode;
      const selected = changes.find(({ target }) => target && "episodeId" in target && target.episodeId === episode.id);
      const proposedTitle = proposal?.titles.find((item) => item.episode && "episodeId" in item.episode.target &&
        item.episode.target.episodeId === episode.id && !edits.has(item.layoutTitleId));
      const ambiguous = episode.metadata.provider &&
        hasAmbiguousPlacement(proposal, `tmdb-episode-${episode.metadata.provider.tmdbEpisodeId}`);
      const status = selected ? "Pending placement" : coverage.conflicts.length ? coverageText.conflicting
        : proposedTitle?.action === "review" ? "Review alternate source"
        : coverage.currentDisc.draft?.length ? "Mapped in draft" : coverage.currentDisc.completed.length ? coverageText.cataloged_here
          : coverage.uncertainSources.length || (ambiguous && !proposedTitle) ? "Uncertain placement"
        : coverage.status === "proposed" && !proposedTitle
          ? coverage.otherDiscCount ? coverageText.cataloged_elsewhere : coverageText.missing : coverageText[coverage.status];
      return <li key={episode.id} className={styles.episodeRow} tabIndex={-1}
        ref={loadedRow?.kind === "episode" && loadedRow.key === episode.id ? focusLoadedRow : undefined}>
        <span className={styles.code}>{episode.code ?? "Unnumbered"}</span>
        <div><strong>{episode.name}</strong><p className={styles.coverage} data-coverage={coverage.status}>{status}
          {selected ? ` · ${selected.title.name}` : proposedTitle ? ` · Title ${proposedTitle.titleNumber}` : ""}</p>
          {coverage.otherDiscCount > 0 && <p className={styles.muted}>{coverage.otherDiscCount} other disc(s)
            {coverage.alternateSources.some(({ savedArchiveIds }) => savedArchiveIds.length) ? " · saved source available" : ""}</p>}
          {episode.missingName && <p className={styles.muted}>Name unverified</p>}
          <p className={styles.muted}>{metadata.source === "tmdb" ? "TMDB" : "Local"}
            {metadata.localOverrides && (metadata.localOverrides.name || metadata.localOverrides.number) && " · local override"}</p>
          {coverage.conflicts.length > 0 && <p className={styles.muted}>
            {coverage.conflicts.map(({ code }) => code.toLowerCase().replaceAll("_", " ")).join(" · ")}
          </p>}
        </div>
        {canEditApprovedEpisodes && <button type="button" disabled={loading || dirty}
          title={dirty ? "Save this pass before editing shared Episode details." : undefined}
          aria-label={`Edit shared Episode details for ${episode.name}`}
          onClick={(event) => editEpisode(episode, event.currentTarget)}>Edit</button>}
      </li>;
    })}</ul>
    {nextCursor && roster.length < (summary?.episodeCount ?? 0) && <button type="button" disabled={!canLoadMore}
      onClick={loadMore}>Load more Episodes</button>}
    {season !== null && <ul className={styles.plainList}>{[...manualChoices, ...providerChoices.slice(0, providerLimit)].map((choice) => {
      const key = episodeKey(choice.target);
      const placement = proposal?.titles.find(({ episode, action, layoutTitleId }) =>
        action === "map" && episode && episodeKey(episode.target) === key && !edits.has(layoutTitleId));
      const pendingPlacement = changes.find(({ target }) => target && episodeKey(target) === key);
      return <li key={key} className={styles.episodeRow} tabIndex={-1}
        ref={loadedRow?.kind === "proposal" && loadedRow.key === key ? focusLoadedRow : undefined}>
        <span className={styles.code}>{episodeCode(season, choice.number)}</span>
        <div><strong>{choice.title}</strong><p className={styles.muted}>{key.startsWith("tmdb-episode-") ? "Proposed · TMDB" : "Pending · Local"}
          {overrides.some(({ entryId }) => entryId === key) && " · local override"}</p>
          <p className={styles.coverage}>
            {pendingPlacement ? `Pending placement · ${pendingPlacement.title.name}`
                  : placement ? `Proposed placement · Title ${placement.titleNumber}`
                    : hasAmbiguousPlacement(proposal, key) ? "Uncertain placement" : "Missing from discs"}
          </p>
        </div>
        {editing && <button type="button" disabled={loading} aria-label={`Edit Episode details for ${choice.title}`}
          onClick={() => editProposedEpisode(choice)}>Edit</button>}
      </li>;
    })}</ul>}
    {providerChoices.length > providerLimit && <button type="button"
      onClick={showMoreProposals}>Show more proposed Episodes</button>}
    {suggestion?.rosterChanges.some(({ kind }) => kind !== "addition") && <details>
      <summary>Provider metadata to review</summary>
      <ul>{suggestion.rosterChanges.filter(({ kind }) => kind !== "addition").map(({ kind, provider, local }, index) => <li key={index}>
        {local && `Local Episode ${local.episodeNumber} · ${local.title}. `}
        {provider && `TMDB Episode ${provider.number} · ${provider.title ?? "Unnamed"}. `}
        {kind.replaceAll("_", " ")}
      </li>)}</ul>
    </details>}
  </section>;
}
