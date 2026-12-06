import {
  configuredTmdbCatalogLookup, createApplicationOperations, describeReleaseError, InvalidDiscIdentificationInputError, InvalidMutationKeyError,
  type CatalogMetadataLookup,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import {
  DiscIdentificationRevisionChangedError, InvalidDiscIdentificationCandidateError, MutationKeyConflictError,
  RecordNotFoundError, type DataAccess,
} from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

const unavailableMessage = "Disc Identification is unavailable.";

function errorResponse(code: string, message: string, status: number) {
  return noStoreJsonResponse({ error: { code, message } }, status);
}

async function respond(operation: () => unknown) {
  try {
    return noStoreJsonResponse(await operation());
  } catch (error) {
    if (error instanceof InvalidDiscIdentificationInputError || error instanceof InvalidDiscIdentificationCandidateError) {
      return errorResponse("INVALID_ARGUMENTS", error.message, 400);
    }
    if (error instanceof InvalidMutationKeyError) return errorResponse("INVALID_MUTATION_KEY", error.message, 400);
    if (error instanceof RecordNotFoundError) return errorResponse("NOT_FOUND", error.message, 404);
    if (error instanceof DiscIdentificationRevisionChangedError) {
      return errorResponse("DISC_IDENTIFICATION_REVISION_CHANGED", error.message, 409);
    }
    if (error instanceof MutationKeyConflictError) return errorResponse("MUTATION_KEY_CONFLICT", error.message, 409);
    const releaseFailure = describeReleaseError(error);
    if (releaseFailure?.code === "RELEASE_MEMBERSHIP_CHANGED") return noStoreJsonResponse({ error: releaseFailure }, 409);
    return errorResponse("DISC_IDENTIFICATION_UNAVAILABLE", unavailableMessage, 503);
  }
}

export async function createDiscIdentificationRoute(
  request: Request,
  id: string,
  getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
  getLookup: () => Pick<CatalogMetadataLookup, "search"> | null = configuredTmdbCatalogLookup,
): Promise<Response> {
  if (request.method === "GET") {
    const parameters = new URL(request.url).searchParams;
    return respond(() => {
      const operations = createApplicationOperations(getAccess());
      if (parameters.has("preview") || parameters.has("queryId")) {
        if ([...parameters.keys()].some((name) => name !== "preview" && name !== "queryId") ||
            parameters.getAll("preview").length !== 1 || parameters.getAll("queryId").length !== 1) {
          throw new InvalidDiscIdentificationInputError("Provide one preview handle and one query ID.");
        }
        return operations.resolveDiscIdentificationPreview(id, {
          queryId: parameters.get("queryId") ?? undefined, handle: parameters.get("preview") ?? undefined,
        });
      }
      if (parameters.has("query") || parameters.has("source")) {
        if ([...parameters.keys()].some((name) => name !== "query" && name !== "source") ||
            parameters.getAll("query").length > 1 || parameters.getAll("source").length > 1) {
          throw new InvalidDiscIdentificationInputError("Provide one title query and optionally one search source.");
        }
        return operations.searchDiscIdentification(id, {
          query: parameters.get("query") ?? undefined, source: parameters.get("source") ?? undefined,
        }, getLookup);
      }
      return operations.readDiscIdentification(id, parameters.get("inspection") ?? undefined);
    });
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
