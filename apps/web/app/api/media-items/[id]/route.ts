import { createApplicationOperations, InvalidMutationKeyError, parseCatalogReviewCommand } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import { DomainInvariantError, MEDIA_ITEM_KINDS, MutationKeyConflictError, RecordNotFoundError,
  type DataAccess, type MediaItemId } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function createMediaItemPreviewRoute(
  request: Request,
  id: string,
  getAccess: () => DataAccess = getDataAccess,
): Promise<Response> {
  const parameters = new URL(request.url).searchParams;
  const action = parameters.get("action");
  if (request.method !== "GET" || parameters.getAll("action").length !== 1 ||
      (action !== "show" && action !== "update" && action !== "delete") ||
      [...parameters.keys()].some((key) => key !== "action" && key !== "changes") ||
      id.trim().length === 0 || id.length > 256) {
    return Response.json({ error: "Invalid Media Item preview" }, { status: 400 });
  }
  let changes: Parameters<ReturnType<typeof createApplicationOperations>["previewMediaItemChange"]>[2];
  if (action === "update") {
    const values = parameters.getAll("changes");
    let candidate: unknown;
    try { candidate = JSON.parse(values[0] ?? ""); } catch { candidate = null; }
    const parsed = parseCatalogReviewCommand({ action: "update_media_item", mediaItemId: id,
      changes: candidate }, { mediaItemKinds: MEDIA_ITEM_KINDS });
    if (values.length !== 1 || !parsed.ok || parsed.command.action !== "update_media_item") {
      return Response.json({ error: "Invalid Media Item update preview" }, { status: 400 });
    }
    changes = parsed.command.changes;
  } else if (parameters.has("changes")) {
    return Response.json({ error: "Invalid Media Item preview" }, { status: 400 });
  }
  try {
    const operations = createApplicationOperations(getAccess());
    return Response.json(action === "show"
      ? operations.showMediaItem(id as MediaItemId)
      : operations.previewMediaItemChange(id as MediaItemId, action, changes),
    { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return error instanceof RecordNotFoundError
      ? Response.json({ error: "Media Item not found" }, { status: 404 })
      : Response.json({ error: "Media Item preview is unavailable" }, { status: 503 });
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return createMediaItemPreviewRoute(request, id);
}

export async function updateMediaItemRoute(
  request: Request, id: string, getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
) {
  const unavailableError = "The Media Item update is unavailable.";
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Media Item not found.", unavailableError,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !["changes", "acknowledgedRevision", "mutationKey"].includes(key))) {
      return noStoreJsonResponse({ error: "Provide the reviewed Media Item update." }, 400);
    }
    const { changes, acknowledgedRevision, mutationKey } = input as Record<string, unknown>;
    const parsed = parseCatalogReviewCommand({ action: "update_media_item", mediaItemId: id, changes }, { mediaItemKinds: MEDIA_ITEM_KINDS });
    if (!parsed.ok || parsed.command.action !== "update_media_item" || typeof acknowledgedRevision !== "string") {
      return noStoreJsonResponse({ error: parsed.ok ? "Preview and acknowledge the Media Item revision." : parsed.error }, 400);
    }
    try {
      return noStoreJsonResponse(createApplicationOperations(getAccess()).mutateMediaItem({
        command: parsed.command, mutationKey, acknowledgedRevision,
      }));
    } catch (error) {
      if (error instanceof InvalidMutationKeyError) return noStoreJsonResponse({ error: error.message }, 400);
      if (error instanceof DomainInvariantError || error instanceof MutationKeyConflictError) {
        return noStoreJsonResponse({ error: error.message }, 409);
      }
      if (error instanceof RecordNotFoundError) return noStoreJsonResponse({ error: "Media Item not found." }, 404);
      return noStoreJsonResponse({ error: unavailableError }, 503);
    }
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return updateMediaItemRoute(request, (await params).id);
}
