import { ArtworkSubjectChangedError, InvalidArtworkInputError, createApplicationOperations } from "@rip-dvd/application";
import { RecordNotFoundError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export async function createDefaultArtworkResponse(request: Request, id: string, getAccess: () => DataAccess = getDataAccess) {
  const params = new URL(request.url).searchParams;
  try {
    if ([...params.keys()].some((name) => name !== "subjectRevision") || params.getAll("subjectRevision").length > 1) {
      throw new InvalidArtworkInputError("Provide at most one subject revision.");
    }
    const operations = createApplicationOperations(getAccess());
    return noStoreJsonResponse(await operations.readDefaultArtwork(id, params.get("subjectRevision") ?? undefined));
  } catch (error) {
    if (error instanceof InvalidArtworkInputError) {
      return noStoreJsonResponse({ error: { code: "INVALID_ARGUMENTS", message: error.message } }, 400);
    }
    if (error instanceof RecordNotFoundError) {
      return noStoreJsonResponse({ error: { code: "NOT_FOUND", message: error.message } }, 404);
    }
    if (error instanceof ArtworkSubjectChangedError) {
      return noStoreJsonResponse({ error: { code: "ARTWORK_SUBJECT_CHANGED", message: error.message } }, 409);
    }
    return noStoreJsonResponse({ error: { code: "ARTWORK_UNAVAILABLE", message: "Artwork is unavailable." } }, 503);
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return createDefaultArtworkResponse(request, (await params).id);
}
