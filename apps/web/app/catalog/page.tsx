import { createApplicationOperations, InvalidDiscCatalogInputError, StaleDiscCatalogCursorError } from "@rip-dvd/application";
import Link from "next/link";

import { CatalogDirectory } from "../../components/catalog-directory";
import { displayTerm } from "../../lib/display-term";
import { getDataAccess } from "../../lib/data-access";
import styles from "../../components/disc-intake-details.module.css";

export const dynamic = "force-dynamic";

export default async function CatalogPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams;
  const params = new URLSearchParams();
  if (typeof cursor === "string") params.set("cursor", cursor);
  let page: ReturnType<ReturnType<typeof createApplicationOperations>["listDiscCatalogs"]> | null = null;
  try {
    page = createApplicationOperations(getDataAccess()).listDiscCatalogs(params);
  } catch (error) {
    if (!(error instanceof InvalidDiscCatalogInputError || error instanceof StaleDiscCatalogCursorError)) throw error;
  }

  return <CatalogDirectory title="Disc Catalogs" href="/catalog" params={params} page={page}>
    <p>To start Cataloging an inserted disc, open <Link href="/discs/candidate">Disc intake</Link>.</p>
    <p>To review a saved source or find legacy history, open <Link href="/discs/archives" prefetch={false}>Archive Reviews</Link>.</p>
    {page === null ? <p role="status">This page is unavailable. <Link href="/catalog">Start from the first page</Link>.</p>
      : page.items.length === 0 ? <p>No Disc Catalogs yet.</p>
      : <ul className={styles.items}>{page.items.map((catalog) => <li key={catalog.discRecordId} className={styles.attempt}>
        <Link href={`/catalog/discs/${encodeURIComponent(catalog.discRecordId)}`}>
          {catalog.identification?.title || catalog.observedLabel || "Unlabelled disc"}
        </Link>
        <span>{displayTerm(catalog.state)}</span>
      </li>)}</ul>}
  </CatalogDirectory>;
}
