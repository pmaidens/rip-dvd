import {
  createApplicationOperations,
  DISC_CATALOG_UNAVAILABLE,
  InvalidSeasonWorkspaceQueryError,
  StaleSeasonWorkspaceCursorError,
} from "@rip-dvd/application";
import { RecordNotFoundError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export function readDiscCatalogRoute(request: Request, id: string, getAccess: () => DataAccess = getDataAccess) {
  try {
    const parameters = new URL(request.url).searchParams;
    return noStoreJsonResponse(createApplicationOperations(getAccess()).readSeasonWorkspace(id, parameters));
  } catch (error) {
    if (error instanceof InvalidSeasonWorkspaceQueryError) {
      return noStoreJsonResponse({ error: { code: "INVALID_ARGUMENTS", message: error.message } }, 400);
    }
    if (error instanceof RecordNotFoundError) {
      return noStoreJsonResponse({ error: { code: "NOT_FOUND", message: error.message } }, 404);
    }
    if (error instanceof StaleSeasonWorkspaceCursorError) {
      return noStoreJsonResponse({ error: { code: "STALE_CURSOR", message: error.message, current: error.current } }, 409);
    }
    return noStoreJsonResponse({ error: { code: "DISC_CATALOG_UNAVAILABLE", message: DISC_CATALOG_UNAVAILABLE } }, 503);
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return readDiscCatalogRoute(request, (await params).id);
}
