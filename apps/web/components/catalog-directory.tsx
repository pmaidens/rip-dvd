import Link from "next/link";
import type { ReactNode } from "react";

import styles from "./disc-intake-details.module.css";

export function CatalogDirectory({ title, children, href, params, page }: {
  title: string;
  children: ReactNode;
  href: string;
  params: URLSearchParams;
  page: { previousCursor: string | null; nextCursor: string | null } | null;
}) {
  function pageHref(cursor: string) {
    const query = new URLSearchParams(params);
    query.set("cursor", cursor);
    return `${href}?${query}`;
  }

  return <main className={styles.details}>
    <header className={styles.header}>
      <h1>{title}</h1>
    </header>
    <section className={styles.panel} aria-label={title}>
      {children}
      {page && (page.previousCursor || page.nextCursor) && <nav className={styles.controls} aria-label="Pages">
        {page.previousCursor && <Link href={pageHref(page.previousCursor)}>Previous page</Link>}
        {page.nextCursor && <Link href={pageHref(page.nextCursor)}>Next page</Link>}
      </nav>}
    </section>
  </main>;
}
