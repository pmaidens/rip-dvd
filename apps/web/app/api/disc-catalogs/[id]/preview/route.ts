import {
  createApplicationOperations, DISC_CATALOG_UNAVAILABLE,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../../lib/data-access";
import { discCatalogResponse } from "../../../../../lib/server/disc-catalog-route";
import { runTrustedMutationRoute } from "../../../../../lib/server/trusted-mutation-route";

export async function previewDiscCatalogRoute(
  request: Request, id: string, getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
) {
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Disc Record not found.", unavailableError: DISC_CATALOG_UNAVAILABLE,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    return discCatalogResponse(() => createApplicationOperations(getAccess()).previewDiscCatalogCorrection(id, input));
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return previewDiscCatalogRoute(request, (await params).id);
}
