import type { DataAccess } from "@rip-dvd/data-access";

import { discCatalogMutationRoute } from "../../../../../lib/server/disc-catalog-route";

export function previewDiscCatalogRoute(request: Request, id: string, getAccess?: () => DataAccess, getTrustedOrigin?: () => string) {
  return discCatalogMutationRoute(request, id, "previewDiscCatalogCorrection", getAccess, getTrustedOrigin);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return previewDiscCatalogRoute(request, (await params).id);
}
