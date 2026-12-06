import {
  InvalidArtworkInputError, InvalidMutationKeyError, createApplicationOperations,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import { DiscArtworkConflictError, MutationKeyConflictError, RecordNotFoundError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

const unavailable = "Artwork is unavailable.";

function errorResponse(code: string, message: string, status: number) {
  return noStoreJsonResponse({ error: { code, message } }, status);
}

async function respond(operation: () => unknown) {
  try {
    return noStoreJsonResponse(await operation());
  } catch (error) {
    if (error instanceof InvalidArtworkInputError) return errorResponse("INVALID_ARGUMENTS", error.message, 400);
    if (error instanceof InvalidMutationKeyError) return errorResponse("INVALID_MUTATION_KEY", error.message, 400);
    if (error instanceof RecordNotFoundError) return errorResponse("NOT_FOUND", error.message, 404);
    if (error instanceof DiscArtworkConflictError) return errorResponse(error.code, error.message, 409);
    if (error instanceof MutationKeyConflictError) return errorResponse("MUTATION_KEY_CONFLICT", error.message, 409);
    return errorResponse("ARTWORK_UNAVAILABLE", unavailable, 503);
  }
}

export async function createArtworkResponse(
  request: Request, id: string, getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
) {
  if (request.method === "GET") {
    const params = new URL(request.url).searchParams;
    return respond(() => {
      const allowed = ["subjectRevision", "width", "view"];
      if ([...params.keys()].some((name) => !allowed.includes(name)) ||
          allowed.some((name) => params.getAll(name).length > 1) ||
          (params.has("view") && params.get("view") !== "options")) {
        throw new InvalidArtworkInputError("Provide at most one subject revision, width and view. The supported view is options.");
      }
      const input = { revision: params.get("subjectRevision") ?? undefined, width: params.get("width") ?? undefined };
      const operations = createApplicationOperations(getAccess());
      return params.has("view") ? operations.readArtworkOptions(id, input) : operations.resolveDiscArtwork(id, input);
    });
  }
  const response = await runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Disc Record not found.", unavailableError: unavailable,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    return respond(() => {
      const { action, ...fields } = input !== null && typeof input === "object" && !Array.isArray(input)
        ? input as Record<string, unknown> : {};
      if (action !== "select" && action !== "use-generic" && action !== "reset") {
        throw new InvalidArtworkInputError("Choose select, use-generic or reset.");
      }
      return createApplicationOperations(getAccess()).changeDiscArtwork(id, action, fields);
    });
  });
  return response.status === 503 ? errorResponse("ARTWORK_UNAVAILABLE", unavailable, 503) : response;
}

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return createArtworkResponse(request, (await params).id);
}

export async function POST(request: Request, { params }: Context) {
  return createArtworkResponse(request, (await params).id);
}
