import {
  DISC_CATALOG_UNAVAILABLE, InvalidDiscCatalogInputError, InvalidMutationKeyError,
  InvalidSeasonWorkspaceQueryError, InvalidTvCatalogInputError, StaleDiscCatalogCursorError, StaleSeasonWorkspaceCursorError,
} from "@rip-dvd/application";
import { DiscCatalogError, MutationKeyConflictError, RecordNotFoundError } from "@rip-dvd/data-access";

import { noStoreJsonResponse } from "./trusted-mutation-route";

export function discCatalogResponse(operation: () => unknown) {
  try {
    return noStoreJsonResponse(operation());
  } catch (error) {
    const failure = (code: string, message: string, status: number, details = {}) =>
      noStoreJsonResponse({ error: { code, message, ...details } }, status);
    if (error instanceof InvalidDiscCatalogInputError || error instanceof InvalidSeasonWorkspaceQueryError ||
      error instanceof InvalidTvCatalogInputError) return failure("INVALID_ARGUMENTS", error.message, 400);
    if (error instanceof InvalidMutationKeyError) return failure("INVALID_MUTATION_KEY", error.message, 400);
    if (error instanceof RecordNotFoundError) return failure("NOT_FOUND", error.message, 404);
    if (error instanceof MutationKeyConflictError) return failure("MUTATION_KEY_CONFLICT", error.message, 409);
    if (error instanceof DiscCatalogError) return failure(error.code, error.message, 409, error.details);
    if (error instanceof StaleDiscCatalogCursorError || error instanceof StaleSeasonWorkspaceCursorError) {
      return failure("STALE_CURSOR", error.message, 409, { current: error.current });
    }
    return failure("DISC_CATALOG_UNAVAILABLE", DISC_CATALOG_UNAVAILABLE, 503);
  }
}
