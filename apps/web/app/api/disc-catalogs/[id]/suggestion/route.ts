import {
  configuredTmdbCatalogLookup, createApplicationOperations, DISC_CATALOG_UNAVAILABLE, InvalidSeasonWorkspaceQueryError,
} from "@rip-dvd/application";
import { RecordNotFoundError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../../lib/data-access";
import { noStoreJsonResponse } from "../../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export async function readDiscCatalogSuggestionRoute(
  request: Request, id: string, getAccess: () => DataAccess = getDataAccess,
  getProvider: Parameters<ReturnType<typeof createApplicationOperations>["suggestDiscCatalog"]>[2] = configuredTmdbCatalogLookup,
) {
  try {
    const parameters = new URL(request.url).searchParams;
    const result = await createApplicationOperations(getAccess()).suggestDiscCatalog(id, parameters, getProvider);
    return noStoreJsonResponse(result);
  } catch (error) {
    if (error instanceof InvalidSeasonWorkspaceQueryError) {
      return noStoreJsonResponse({ error: { code: "INVALID_ARGUMENTS", message: error.message } }, 400);
    }
    if (error instanceof RecordNotFoundError) {
      return noStoreJsonResponse({ error: { code: "NOT_FOUND", message: error.message } }, 404);
    }
    return noStoreJsonResponse({ error: { code: "DISC_CATALOG_UNAVAILABLE", message: DISC_CATALOG_UNAVAILABLE } }, 503);
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return readDiscCatalogSuggestionRoute(request, (await params).id);
}
