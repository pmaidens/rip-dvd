import Link from "next/link";
import { redirect } from "next/navigation";
import { inspectOperations } from "@rip-dvd/application";

import { getDataAccess } from "../../../lib/data-access";
import { archiveDetailHref } from "../../../lib/disc-inspection-navigation";

export const dynamic = "force-dynamic";

export default async function NotificationTargetPage({ searchParams }: {
  searchParams: Promise<{ kind?: string; id?: string }>;
}) {
  const { kind, id } = await searchParams;
  const validId = typeof id === "string" && id.trim().length > 0 && id.length <= 256;
  if (kind === "original-disc-archives" && validId) {
    redirect(archiveDetailHref(kind, id, { origin: "notifications" }));
  }

  let href: string | undefined;
  let temporaryFailure = false;
  if (kind === "archive-jobs" && validId) {
    try {
      const result = inspectOperations(getDataAccess(), kind, { id, view: "summary" });
      if ("item" in result && result.item && "target" in result.item && "hasReport" in result.item) {
        const { target, hasReport } = result.item;
        href = archiveDetailHref(target.kind, target.id, {
          origin: "notifications",
          ...(hasReport ? { attemptId: id } : {}),
        });
      }
    } catch {
      temporaryFailure = true;
    }
  }
  if (href) redirect(href);

  return <main className="notification-settings">
    <h1>{kind === "archive-jobs" ? "Archive Job" : "Original Disc Archive"}</h1>
    <p>{temporaryFailure ? "The notification target is temporarily unavailable." : "This notification target is no longer available. Open the current operations views to inspect the work."}</p>
    {temporaryFailure && kind && id && <p>
      <a href={`/notifications/target?${new URLSearchParams({ kind, id })}`}>Try again</a>
    </p>}
    <p><Link href="/discs">Disc intake and Archive Jobs</Link></p>
    <p><Link href="/catalog">Disc Catalogs</Link> · <Link href="/discs/archives">Archive Reviews</Link></p>
    <p><Link href="/settings#notifications">Notification settings</Link></p>
  </main>;
}
