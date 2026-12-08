import {
  ARCHIVE_REVIEW_UNAVAILABLE,
  createApplicationOperations,
  describeArchiveReviewError,
  SAVED_DVD_RESCUE_INPUT_LIMIT,
} from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";

import { getDataAccess } from "../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../lib/server/trusted-mutation-route";

function archiveReviewFailure(error: unknown) {
  const result = describeArchiveReviewError(error);
  if (!result) return noStoreJsonResponse({ error: { code: "ARCHIVE_REVIEW_UNAVAILABLE", message: ARCHIVE_REVIEW_UNAVAILABLE } }, 503);
  const status = result.code === "INVALID_ARGUMENTS" || result.code === "INVALID_MUTATION_KEY" ? 400
    : result.code === "NOT_FOUND" ? 404 : 409;
  return noStoreJsonResponse({ error: result }, status);
}

export async function readArchiveReviewRoute(
  request: Request,
  target: { view: "list" } | { view: "show" | "history" | "damage"; id: string },
  getAccess = getDataAccess,
  getOriginals = () => loadConfig().originalsLibraryPath,
) {
  try {
    const params = new URL(request.url).searchParams;
    const operations = createApplicationOperations(getAccess());
    switch (target.view) {
      case "list": return noStoreJsonResponse(operations.listArchiveReviews(params));
      case "show": return noStoreJsonResponse(operations.readArchiveReview(target.id, params, getOriginals));
      case "history": return noStoreJsonResponse(operations.readArchiveReviewHistory(target.id, params));
      case "damage": return noStoreJsonResponse(await operations.readArchiveReviewDamage(target.id, params));
    }
  } catch (error) {
    return archiveReviewFailure(error);
  }
}

async function readDecisionBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { payload: null };
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SAVED_DVD_RESCUE_INPUT_LIMIT) {
        void reader.cancel().catch(() => undefined);
        return { tooLarge: true } as const;
      }
      text += decoder.decode(value, { stream: true });
    }
    const payload: unknown = JSON.parse(text + decoder.decode());
    return { payload };
  } catch {
    return { payload: null };
  } finally {
    reader.releaseLock();
  }
}

export async function archiveReviewDecisionRoute(
  request: Request,
  id: string,
  operation: "preview" | "commit",
  getAccess = getDataAccess,
  getTrustedOrigin = () => loadConfig().webTrustedOrigin,
  getMediaLibraryPath = () => loadConfig().mediaLibraryPath,
  getOriginals = () => loadConfig().originalsLibraryPath,
) {
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: "Archive Review not found.", unavailableError: ARCHIVE_REVIEW_UNAVAILABLE,
  }, async () => {
    try {
      if (new URL(request.url).searchParams.size !== 0) {
        return noStoreJsonResponse({ error: { code: "INVALID_ARGUMENTS", message: "Unexpected decision query parameters." } }, 400);
      }
      const body = await readDecisionBody(request);
      if (body.tooLarge) {
        return noStoreJsonResponse({ error: { code: "INVALID_ARGUMENTS", message: "Structured input is too large." } }, 400);
      }
      const input = body.payload;
      const operations = createApplicationOperations(getAccess());
      return noStoreJsonResponse(operation === "preview"
        ? operations.previewArchiveReview(id, input, getMediaLibraryPath, getOriginals)
        : await operations.commitArchiveReview(id, input, getMediaLibraryPath, getOriginals));
    } catch (error) {
      return archiveReviewFailure(error);
    }
  });
}
