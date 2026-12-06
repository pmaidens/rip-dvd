import type { DataAccess } from "@rip-dvd/data-access";

import { discCatalogMutationRoute } from "../../../../../lib/server/disc-catalog-route";

export function saveTvCatalogRoute(request: Request, id: string, getAccess?: () => DataAccess, getTrustedOrigin?: () => string) {
  return discCatalogMutationRoute(request, id, "saveTvCatalog", getAccess, getTrustedOrigin);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return saveTvCatalogRoute(request, (await params).id);
}
