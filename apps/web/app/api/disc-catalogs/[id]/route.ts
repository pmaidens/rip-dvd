import { createApplicationOperations } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { discCatalogResponse } from "../../../../lib/server/disc-catalog-route";

export const dynamic = "force-dynamic";

export function readDiscCatalogRoute(request: Request, id: string, getAccess: () => DataAccess = getDataAccess) {
  return discCatalogResponse(() => createApplicationOperations(getAccess())
    .readSeasonWorkspace(id, new URL(request.url).searchParams));
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return readDiscCatalogRoute(request, (await params).id);
}
