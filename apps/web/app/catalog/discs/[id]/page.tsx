import {
  createApplicationOperations, InvalidDiscCatalogInputError, InvalidSeasonWorkspaceQueryError,
  StaleDiscCatalogCursorError, StaleSeasonWorkspaceCursorError,
} from "@rip-dvd/application";
import { RecordNotFoundError, type TitleDisposition } from "@rip-dvd/data-access";
import Link from "next/link";
import { notFound } from "next/navigation";

import { IdentifyCatalogDisc, ReopenDiscCatalog } from "../../../../components/disc-catalog-controls";
import styles from "../../../../components/disc-intake-details.module.css";
import { MovieDiscCatalog } from "../../../../components/movie-disc-catalog";
import { MovieDiscCatalogTitle } from "../../../../components/movie-disc-catalog-title";
import { ReleaseField } from "../../../../components/release-field";
import { TvCatalogWorkspace } from "../../../../components/tv-catalog-workspace";
import workspaceStyles from "../../../../components/tv-catalog-workspace.module.css";
import { getDataAccess } from "../../../../lib/data-access";
import { candidateHref, catalogReturnFocus, discCatalogHref, identificationReturnFocus } from "../../../../lib/disc-inspection-navigation";
import { formatDuration } from "../../../../lib/display-value";

export const dynamic = "force-dynamic";

type Operations = ReturnType<typeof createApplicationOperations>;
type Show = ReturnType<Operations["readSeasonWorkspace"]>;
type History = ReturnType<Operations["readDiscCatalogHistory"]>;
type TargetNames = ReturnType<Operations["readDiscCatalogPage"]>["targetNames"];
type DisplayDisposition = TitleDisposition & { targetName?: string | null };

const stateText = {
  not_started: "Cataloging has not started", draft: "Cataloging in progress",
  completed: "Cataloging complete", needs_mapping_review: "Mapping review required",
};

function Dispositions({ values }: { values: readonly DisplayDisposition[] }) {
  if (!values.length) return <p>No dispositions recorded.</p>;
  return <ul className={styles.evidenceItems}>{values.map((value) => value.action === "dismiss"
    ? <li key={value.layoutTitleId}>Dismissed · {value.reason}{value.evidence.kind === "proposal" && " · Suggested"}</li>
    : <li key={value.mappingId}>{value.label || value.targetName || value.role.replaceAll("_", " ")}
      {value.source.kind === "chapter_range" && ` · Chapters ${value.source.chapterStart}–${value.source.chapterEnd}`}
      {value.evidence.kind === "legacy" && " · Legacy mapping"}
    </li>)}</ul>;
}

function PageLinks({ page, href }: {
  page: { previousCursor: string | null; nextCursor: string | null }; href: (cursor: string) => string;
}) {
  if (!page.previousCursor && !page.nextCursor) return null;
  return <nav className={styles.controls} aria-label="Pagination">
    {page.previousCursor && <Link href={href(page.previousCursor)}>Previous page</Link>}
    {page.nextCursor && <Link href={href(page.nextCursor)}>Next page</Link>}
  </nav>;
}

function CatalogTitles({ catalog, href, editMovie }: { catalog: Show; href: (cursor: string) => string; editMovie: boolean }) {
  return <section className={styles.panel} aria-labelledby="catalog-titles">
    <h2 id="catalog-titles">{catalog.page.collection === "dispositions" ? "Title Dispositions" : "Inspected titles"}</h2>
    <p>{catalog.candidateCount} candidates · {catalog.unresolvedCandidateCount} unresolved</p>
    {catalog.page.availability === "unavailable" && <p>Inspection title evidence is unavailable.</p>}
    {catalog.unresolvedLegacySelectionCount > 0 && <p>{catalog.unresolvedLegacySelectionCount} legacy selections need review.</p>}
    <ul className={styles.items}>{catalog.page.items.map((item) => {
      if (item.kind === "legacy_issue") return <li key={item.selectionId} className={styles.attempt}>
        <h3>Legacy Disc Selection</h3>
        {"reason" in item && <p>{item.reason.replaceAll("_", " ")}</p>}
        <p>Selection <code>{item.selectionId}</code></p>
        <Link href={`/discs/archives/${encodeURIComponent(item.archiveId)}`}>Inspect archive evidence</Link>
      </li>;
      if (item.kind !== "title") return null;
      return <li key={item.layoutTitleId} className={styles.attempt}>
        <h3>{item.name}</h3>
        {"durationSeconds" in item && "chapterCount" in item && <p>{[
          typeof item.durationSeconds === "number" ? formatDuration(item.durationSeconds) : null,
          typeof item.chapterCount === "number" ? `${item.chapterCount} chapters` : null,
        ].filter(Boolean).join(" · ")}</p>}
        {item.draftDispositions && <section aria-label="Draft dispositions"><h4>Draft</h4>
          <Dispositions values={item.draftDispositions} />
        </section>}
        {catalog.completedRevisionId && <section aria-label="Completed dispositions"><h4>Current completed revision</h4>
          <Dispositions values={item.completedDispositions} />
        </section>}
        {editMovie && item.catalogCandidate && "chapterCount" in item && typeof item.chapterCount === "number" && <MovieDiscCatalogTitle
          name={item.name} layoutTitleId={item.layoutTitleId} chapterCount={item.chapterCount} dispositions={item.draftDispositions?.filter((value) => !item.reviewRequiredDispositions.some((review) =>
            value.action === "map" && review.action === "map" ? value.mappingId === review.mappingId
              : value.action === "dismiss" && review.action === "dismiss" && value.layoutTitleId === review.layoutTitleId)) ?? []} />}
        {item.reviewRequiredDispositions.length > 0 && <section aria-label="Dispositions to review"><h4>Needs review</h4>
          <Dispositions values={item.reviewRequiredDispositions} />
        </section>}
      </li>;
    })}</ul>
    <PageLinks page={catalog.page} href={href} />
  </section>;
}

function CatalogHistory({ page, revisionId, completedRevisionId, titleNames, targetNames, href }: {
  page: History; revisionId?: string; completedRevisionId: string | null;
  titleNames: ReadonlyMap<string, string>; targetNames: TargetNames;
  href: (options?: { cursor?: string; revisionId?: string }) => string;
}) {
  return <section className={styles.panel} aria-labelledby="catalog-history">
    <h2 id="catalog-history">Revision history</h2>
    {revisionId && <Link href={href()}>All completed revisions</Link>}
    {page.count === 0 && <p>No completed revisions.</p>}
    <ol className={styles.items}>{page.items.map((revision) => <li key={revision.id} className={styles.attempt}>
      <p><time dateTime={revision.createdAt}>{revision.createdAt.slice(0, 10)} {revision.createdAt.slice(11, 19)} UTC</time>
        {revision.id === completedRevisionId && <span className={styles.current}> · Current completed revision</span>}</p>
      <p>{revision.kind === "movie" ? "Movie" : "TV Show"} · {revision.dispositions.length} dispositions</p>
      {revisionId ? <>
        <ol className={styles.items}>{revision.dispositions.map((value) => {
          const titleId = value.action === "dismiss" ? value.layoutTitleId : value.source.layoutTitleId;
          const targetName = value.action === "map" ? targetNames.get(value.mediaItemId) : undefined;
          return <li key={value.action === "map" ? value.mappingId : titleId} className={styles.attempt}>
            <p>{titleNames.get(titleId) ?? <>Inspected title reference <code>{titleId}</code></>}</p>
            <Dispositions values={[value]} />
            {targetName && <p>Current Catalog name · {targetName}</p>}
            {value.action === "map" && <p>Media Item <code>{value.mediaItemId}</code></p>}
          </li>;
        })}</ol>
        {revision.migrationProvenance.length > 0 && <details className={styles.disclosure}>
          <summary>Legacy Disc Selections</summary>
          <ul>{revision.migrationProvenance.map((selection) => <li key={`${selection.selectionId}:${selection.playback.proofId}`}>
            <code>{selection.selectionId}</code> · Saved title {selection.playback.titleNumber}
          </li>)}</ul>
        </details>}
      </> : <Link href={href({ revisionId: revision.id })}>View revision</Link>}
    </li>)}</ol>
    <PageLinks page={page} href={(cursor) => href({ cursor, revisionId })} />
  </section>;
}

export default async function DiscCatalogPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ drive?: string; from?: string; view?: string; revisionId?: string; cursor?: string; seasonNumber?: string }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const driveId = typeof query.drive === "string" ? query.drive : undefined;
  const fromIdentification = query.from === "identification";
  const revisionId = typeof query.revisionId === "string" ? query.revisionId : undefined;
  const cursor = typeof query.cursor === "string" ? query.cursor : undefined;
  const season = typeof query.seasonNumber === "string" ? query.seasonNumber : undefined;
  const view = query.view === "history" || query.view === "dispositions" ? query.view : undefined;
  const href = (options: Omit<NonNullable<Parameters<typeof discCatalogHref>[1]>, "drive" | "from"> = {}) =>
    discCatalogHref(id, { ...options, drive: driveId, from: fromIdentification ? "identification" : undefined });
  let catalog: Show;
  let history: History | null;
  let targetNames: TargetNames;
  let tv: ReturnType<Operations["readDiscCatalogPage"]>["tv"];
  try {
    const operations = createApplicationOperations(getDataAccess());
    const titles = new URLSearchParams({ collection: view === "dispositions" ? "dispositions" : "titles" });
    if (!view && season !== undefined) titles.set("seasonNumber", season);
    if (cursor && view !== "history") titles.set("cursor", cursor);
    const options = view === "history" ? new URLSearchParams() : undefined;
    if (cursor) options?.set("cursor", cursor);
    if (revisionId) options?.set("revisionId", revisionId);
    ({ catalog, history, targetNames, tv } = operations.readDiscCatalogPage(id, titles, options));
  } catch (error) {
    if (error instanceof RecordNotFoundError) notFound();
    if (!(error instanceof StaleDiscCatalogCursorError || error instanceof StaleSeasonWorkspaceCursorError ||
      error instanceof InvalidDiscCatalogInputError || error instanceof InvalidSeasonWorkspaceQueryError)) throw error;
    return <main className={styles.details}><h1>Disc Catalog</h1><p>This page is unavailable.</p>
      <Link href={href({ view })}>Start from the first page</Link>
    </main>;
  }
  const titleNames = new Map(catalog.page.items.flatMap((item) => item.kind === "title" ? [[item.layoutTitleId, item.name]] : []));
  const editMovie = catalog.identification?.kind === "movie" && view === undefined;
  const inspectedTitles = <CatalogTitles catalog={catalog} editMovie={editMovie} href={(pageCursor) => href({ view, cursor: pageCursor })} />;
  const returnFocus = fromIdentification ? identificationReturnFocus(id) : catalogReturnFocus(id);
  const discName = catalog.identification?.title || catalog.observedLabel || "Unidentified disc";
  const hasStructuredCatalog = Boolean(catalog.identification || catalog.draftRevision || catalog.completedRevisionId);
  return <main className={tv ? `${styles.details} ${workspaceStyles.workspace}` : styles.details}>
    <header className={styles.header}><div>
      <Link href={candidateHref(driveId, returnFocus)}>Back to Disc intake</Link>
      <h1>{discName}</h1>
      {catalog.identification?.kind === "tv_show" && catalog.observedLabel && <p>Disc label · {catalog.observedLabel}</p>}
    </div></header>
    <dl className={styles.facts}>
      <div><dt>Disc Catalog</dt><dd>{stateText[catalog.state]}</dd></div>
      <div><dt>Disc Identification</dt><dd>{catalog.identification?.kind === "movie" ? "Movie"
        : catalog.identification?.kind === "tv_show" ? "TV Show" : "Unidentified"}</dd></div>
      {catalog.identification?.kind === "tv_show" && catalog.identification.seasonNumber !== null &&
        <div><dt>Identified Season</dt><dd>{catalog.identification.seasonNumber}</dd></div>}
      {hasStructuredCatalog && <ReleaseField key={id} discRecordId={id} discName={catalog.observedLabel || discName} />}
      {!tv && <div><dt>Saved source</dt><dd>{catalog.savedArchives.length ? `${catalog.savedArchives.length} saved` : "No saved archive"}</dd></div>}
    </dl>
    {catalog.subjectConflict && <p>The identified Media Item is unavailable. Review Disc Identification before mapping.</p>}
    {catalog.season?.state === "conflicting" && <p>The selected Season number has conflicting Catalog entries.</p>}
    {catalog.mappingReviewReason && <p role="status">
      {catalog.mappingReviewReason === "season_changed" ? "The identified Season changed." : "The saved identification changed."}
      {" Review the prior title mappings before completing Cataloging."}
    </p>}
    <IdentifyCatalogDisc key={id} id={id} label={catalog.observedLabel} editing={catalog.identification !== null}
      afterSaveHref={catalog.identification?.kind === "tv_show" && season !== undefined ? href() : undefined} />
    <nav className={styles.controls} aria-label="Disc Catalog">
      <Link href={href()} aria-current={view === undefined ? "page" : undefined}>Cataloging</Link>
      <Link href={href({ view: "dispositions" })} aria-current={view === "dispositions" ? "page" : undefined}>Dispositions</Link>
      <Link href={href({ view: "history" })} aria-current={view === "history" ? "page" : undefined}>Revision history</Link>
      {!tv && catalog.savedArchives.map(({ id: archiveId }) => <Link key={archiveId}
        href={`/discs/archives/${encodeURIComponent(archiveId)}`}>View saved archive</Link>)}
    </nav>
    {history ? <CatalogHistory page={history} revisionId={revisionId} completedRevisionId={catalog.completedRevisionId}
      titleNames={titleNames} targetNames={targetNames}
      href={(options) => href({ ...options, view: "history" })} /> : <>
      {catalog.draftRevision && catalog.completedRevisionId && <p role="status">Correction draft open. The completed revision is still current.</p>}
      <ReopenDiscCatalog key={id} id={id} completedRevisionId={catalog.completedRevisionId} review={catalog.actions.reopen && catalog.completedRevisionId ? {
        completedRevisionId: catalog.completedRevisionId,
        expected: { identificationRevision: catalog.identificationRevision, layoutRevision: catalog.layoutRevision, draftRevision: catalog.draftRevision },
      } : null} />
      {tv ? <TvCatalogWorkspace
        key={JSON.stringify([id, catalog.identificationRevision, catalog.layoutRevision, catalog.draftRevision,
          catalog.completedRevisionId, catalog.season?.number, catalog.roster?.revision])}
        catalog={catalog} initialRoster={tv.roster} archive={tv.archive} workspaceHref={href()} />
        : editMovie ? <MovieDiscCatalog key={`movie-${id}`} id={catalog.discRecordId} expected={{
        identificationRevision: catalog.identificationRevision, layoutRevision: catalog.layoutRevision, draftRevision: catalog.draftRevision,
      }} editing={Boolean(catalog.layoutRevision && !catalog.subjectConflict && (!catalog.completedRevisionId || catalog.draftRevision))}
        completedRevisionId={catalog.completedRevisionId} unresolvedCount={catalog.unresolvedCandidateCount}
        firstPageHref={cursor ? href() : null}>
        {inspectedTitles}
      </MovieDiscCatalog> : inspectedTitles}
    </>}
  </main>;
}
