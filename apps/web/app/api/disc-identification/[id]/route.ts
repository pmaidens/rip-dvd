import { createApplicationOperations, InvalidDiscIdentificationInputError, InvalidMutationKeyError } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import {
  DiscIdentificationRevisionChangedError, MutationKeyConflictError, RecordNotFoundError, type DataAccess,
} from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

const unavailableMessage = "Disc Identification is unavailable.";

function errorResponse(code: string, message: string, status: number) {
  return noStoreJsonResponse({ error: { code, message } }, status);
}

function respond(operation: () => unknown) {
  try {
    return noStoreJsonResponse(operation());
  } catch (error) {
    if (error instanceof InvalidDiscIdentificationInputError) return errorResponse("INVALID_ARGUMENTS", error.message, 400);
    if (error instanceof InvalidMutationKeyError) return errorResponse("INVALID_MUTATION_KEY", error.message, 400);
    if (error instanceof RecordNotFoundError) return errorResponse("NOT_FOUND", error.message, 404);
    if (error instanceof DiscIdentificationRevisionChangedError) {
      return errorResponse("DISC_IDENTIFICATION_REVISION_CHANGED", error.message, 409);
    }
    if (error instanceof MutationKeyConflictError) return errorResponse("MUTATION_KEY_CONFLICT", error.message, 409);
    return errorResponse("DISC_IDENTIFICATION_UNAVAILABLE", unavailableMessage, 503);
  }
}

export async function createDiscIdentificationRoute(
  request: Request,
  id: string,
  getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
): Promise<Response> {
  if (request.method === "GET") {
    const inspection = new URL(request.url).searchParams.get("inspection") ?? undefined;
    return respond(() => createApplicationOperations(getAccess()).readDiscIdentification(id, inspection));
  }
  const response = await runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Disc Record not found.", unavailableError: unavailableMessage,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    return respond(() => {
      const { action, ...fields } = input !== null && typeof input === "object" && !Array.isArray(input)
        ? input as Record<string, unknown> : {};
      if (action !== "save" && action !== "mark-unidentified") {
        throw new InvalidDiscIdentificationInputError("Choose save or mark-unidentified.");
      }
      return createApplicationOperations(getAccess()).saveDiscIdentification(id, action, fields);
    });
  });
  return response.status === 503 ? errorResponse("DISC_IDENTIFICATION_UNAVAILABLE", unavailableMessage, 503) : response;
}

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return createDiscIdentificationRoute(request, (await params).id);
}

export async function POST(request: Request, { params }: Context) {
  return createDiscIdentificationRoute(request, (await params).id);
}
