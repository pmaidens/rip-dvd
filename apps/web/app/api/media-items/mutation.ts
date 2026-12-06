import { createApplicationOperations, InvalidMutationKeyError, parseCatalogReviewCommand } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import {
  DiscCatalogError, DomainInvariantError, MEDIA_ITEM_KINDS, MutationKeyConflictError, RecordNotFoundError,
  type DataAccess,
} from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../lib/server/trusted-mutation-route";

export function mutateMediaItemRoute(
  request: Request,
  id?: string,
  getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
) {
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Media Item not found.",
    unavailableError: "The Media Item operation is unavailable.",
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    const invalidInput = () => noStoreJsonResponse({ error: "Provide a valid Media Item mutation." }, 400);
    if (!input || typeof input !== "object" || Array.isArray(input) || new URL(request.url).searchParams.size > 0) {
      return invalidInput();
    }
    const { action, mediaItem, changes, acknowledgedRevision, mutationKey } = input as Record<string, unknown>;
    const deleting = id !== undefined && action === "delete";
    const fields = id === undefined ? ["mediaItem", "mutationKey"]
      : ["acknowledgedRevision", "mutationKey", deleting ? "action" : "changes"];
    if (Object.keys(input).some((field) => !fields.includes(field))) return invalidInput();
    if (acknowledgedRevision !== undefined && typeof acknowledgedRevision !== "string") {
      return noStoreJsonResponse({ error: "Preview and acknowledge the Media Item revision." }, 400);
    }
    const parsed = parseCatalogReviewCommand(id === undefined
      ? { action: "create_media_item", mediaItem }
      : deleting ? { action: "delete_media_item", mediaItemId: id }
      : { action: "update_media_item", mediaItemId: id, changes }, { mediaItemKinds: MEDIA_ITEM_KINDS });
    if (!parsed.ok) return noStoreJsonResponse({ error: parsed.error }, 400);
    const { command } = parsed;
    if (command.action !== "create_media_item" && command.action !== "update_media_item" && command.action !== "delete_media_item") {
      return invalidInput();
    }
    try {
      return noStoreJsonResponse(createApplicationOperations(getAccess()).mutateMediaItem({
        command, mutationKey, acknowledgedRevision: typeof acknowledgedRevision === "string" ? acknowledgedRevision : undefined,
      }), id === undefined ? 201 : 200);
    } catch (error) {
      if (error instanceof InvalidMutationKeyError) return noStoreJsonResponse({ error: error.message }, 400);
      if (error instanceof DiscCatalogError) {
        return noStoreJsonResponse({ error: { code: error.code, message: error.message, ...error.details } }, 409);
      }
      if (error instanceof DomainInvariantError || error instanceof MutationKeyConflictError) {
        return noStoreJsonResponse({ error: error.message }, 409);
      }
      if (error instanceof RecordNotFoundError) return noStoreJsonResponse({ error: "Media Item not found." }, 404);
      throw error;
    }
  });
}
