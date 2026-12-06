import { createApplicationOperations, describeReleaseError, RELEASE_UNAVAILABLE } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "./trusted-mutation-route";

const defaults = {
  getAccess: getDataAccess,
  getTrustedOrigin: () => loadConfig().webTrustedOrigin,
} satisfies { getAccess: () => DataAccess; getTrustedOrigin: () => string };

function releaseResponse(run: () => unknown) {
  try {
    return noStoreJsonResponse(run());
  } catch (error) {
    const failure = describeReleaseError(error);
    if (!failure) {
      return noStoreJsonResponse({ error: { code: "RELEASE_UNAVAILABLE", message: RELEASE_UNAVAILABLE } }, 503);
    }
    const status = failure.code === "NOT_FOUND" ? 404 :
      failure.code === "INVALID_ARGUMENTS" || failure.code === "INVALID_MUTATION_KEY" ? 400 : 409;
    return noStoreJsonResponse({ error: failure }, status);
  }
}

export function getReleaseRoute(request: Request, releaseId?: string, { getAccess } = defaults): Response {
  return releaseResponse(() => {
    const parameters = new URL(request.url).searchParams;
    const operations = createApplicationOperations(getAccess());
    return releaseId === undefined ? operations.searchReleases(parameters) : operations.showRelease(releaseId, parameters);
  });
}

export function postReleaseRoute(request: Request, releaseId?: string, { getAccess, getTrustedOrigin } = defaults): Promise<Response> {
  return runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: RELEASE_UNAVAILABLE, unavailableError: RELEASE_UNAVAILABLE,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    return releaseResponse(() => {
      const operations = createApplicationOperations(getAccess());
      return releaseId === undefined ? operations.createRelease(input) : operations.putReleaseMembership(releaseId, input);
    });
  });
}

export function deleteReleaseMembershipRoute(request: Request, releaseId: string, { getAccess, getTrustedOrigin } = defaults): Promise<Response> {
  return runTrustedMutationRoute(request, {
    method: "DELETE", getTrustedOrigin, notFoundError: RELEASE_UNAVAILABLE, unavailableError: RELEASE_UNAVAILABLE,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    return releaseResponse(() => createApplicationOperations(getAccess()).removeReleaseMembership(releaseId, input));
  });
}
