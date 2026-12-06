import { createApplicationOperations, describeArchiveReviewError } from "@rip-dvd/application";
import Link from "next/link";

import { CatalogDirectory } from "../../../components/catalog-directory";
import { displayTerm } from "../../../lib/display-term";
import styles from "../../../components/disc-intake-details.module.css";
import { getDataAccess } from "../../../lib/data-access";

export const dynamic = "force-dynamic";

export default async function ArchiveReviewsPage({ searchParams }: {
  searchParams: Promise<{ view?: string; cursor?: string; query?: string }>;
}) {
  const { cursor, query, view } = await searchParams;
  const reviewed = view === "reviewed";
  const href = "/discs/archives";
  const params = new URLSearchParams({ view: reviewed ? "reviewed" : "needs_review" });
  if (typeof cursor === "string") params.set("cursor", cursor);
  if (typeof query === "string" && query.trim()) params.set("query", query);
  let page: ReturnType<ReturnType<typeof createApplicationOperations>["listArchiveReviews"]> | null = null;
  try {
    page = createApplicationOperations(getDataAccess()).listArchiveReviews(params);
  } catch (error) {
    const problem = describeArchiveReviewError(error);
    if (problem?.code !== "STALE_CURSOR" && problem?.code !== "INVALID_ARGUMENTS") throw error;
  }

  return <CatalogDirectory title="Archive Reviews" href={href} params={params} page={page}>
    <nav className={styles.controls} aria-label="Archive Review views">
      <Link href={href} aria-current={reviewed ? undefined : "page"}>Needs review</Link>
      <Link href={`${href}?view=reviewed`} aria-current={reviewed ? "page" : undefined}>Reviewed</Link>
    </nav>
    <form action={href} className={styles.controls}>
      <input type="hidden" name="view" value={params.get("view")!} />
      <label>Find archives <input name="query" defaultValue={params.get("query") ?? ""} maxLength={256} /></label>
      <button type="submit">Search</button>
    </form>
    {page === null ? <p role="status">This page is unavailable. <Link href={reviewed ? `${href}?view=reviewed` : href}>Start from the first page</Link>.</p>
      : page.items.length === 0 ? <p>No matching archives.</p>
      : <ul className={styles.items}>{page.items.map((archive) => <li key={archive.id} className={styles.attempt}>
        <Link href={`${href}/${encodeURIComponent(archive.id)}/review`}>{archive.label || "Unlabelled disc"}</Link>
        <span>{displayTerm(archive.reviewOutcome)}</span>
      </li>)}</ul>}
  </CatalogDirectory>;
}
