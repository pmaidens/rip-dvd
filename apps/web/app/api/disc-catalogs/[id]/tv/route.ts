import {
  createApplicationOperations, DISC_CATALOG_UNAVAILABLE, InvalidMutationKeyError, InvalidTvCatalogAcceptanceError,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import { DiscCatalogError, MutationKeyConflictError, RecordNotFoundError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../../../lib/server/trusted-mutation-route";

function failure(code: string, message: string, status: number, details = {}) {
  return noStoreJsonResponse({ error: { code, message, ...details } }, status);
}

export async function saveTvCatalogRoute(
  request: Request, id: string, getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
) {
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Disc Record not found.", unavailableError: DISC_CATALOG_UNAVAILABLE,
  }, async () => {
    try {
      const input: unknown = await request.json().catch(() => null);
      return noStoreJsonResponse(createApplicationOperations(getAccess()).acceptTvCatalog(id, input));
    } catch (error) {
      if (error instanceof InvalidTvCatalogAcceptanceError) return failure("INVALID_ARGUMENTS", error.message, 400);
      if (error instanceof InvalidMutationKeyError) return failure("INVALID_MUTATION_KEY", error.message, 400);
      if (error instanceof RecordNotFoundError) return failure("NOT_FOUND", error.message, 404);
      if (error instanceof MutationKeyConflictError) return failure("MUTATION_KEY_CONFLICT", error.message, 409);
      if (error instanceof DiscCatalogError) return failure(error.code, error.message, 409, error.details);
      return failure("DISC_CATALOG_UNAVAILABLE", DISC_CATALOG_UNAVAILABLE, 503);
    }
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return saveTvCatalogRoute(request, (await params).id);
}
