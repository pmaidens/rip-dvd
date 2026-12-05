import { createApplicationOperations, InvalidMutationKeyError } from "@rip-dvd/application";
import { loadConfig } from "@rip-dvd/config";
import { MutationKeyConflictError, OpticalDriveOrderSaveError, type DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { noStoreJsonResponse, runTrustedMutationRoute } from "../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

const unavailableMessage = "The Optical Drive order is unavailable.";
const unavailable = () => noStoreJsonResponse({ error: {
  code: "DRIVE_ORDER_UNAVAILABLE", message: unavailableMessage,
} }, 503);

export async function createOpticalDriveOrderRoute(
  request: Request,
  getAccess: () => DataAccess = getDataAccess,
  getTrustedOrigin: () => string = () => loadConfig().webTrustedOrigin,
): Promise<Response> {
  if (request.method === "GET") {
    try {
      return noStoreJsonResponse(createApplicationOperations(getAccess()).readOpticalDriveOrder());
    } catch {
      return unavailable();
    }
  }
  const response = await runTrustedMutationRoute(request, {
    method: "POST", getTrustedOrigin, notFoundError: unavailableMessage, unavailableError: unavailableMessage,
  }, async () => {
    const input: unknown = await request.json().catch(() => null);
    try {
      return noStoreJsonResponse(createApplicationOperations(getAccess()).setOpticalDriveOrder(input));
    } catch (error) {
      if (error instanceof InvalidMutationKeyError) {
        return noStoreJsonResponse({ error: { code: "INVALID_MUTATION_KEY", message: error.message } }, 400);
      }
      if (error instanceof OpticalDriveOrderSaveError) {
        return noStoreJsonResponse({ error: { code: error.code, message: error.message, current: error.current } },
          error.code === "INVALID_ARGUMENTS" ? 400 : 409);
      }
      if (error instanceof MutationKeyConflictError) {
        return noStoreJsonResponse({ error: { code: "MUTATION_KEY_CONFLICT", message: error.message } }, 409);
      }
      throw error;
    }
  });
  return response.status === 503 ? unavailable() : response;
}

export function GET(request: Request): Promise<Response> {
  return createOpticalDriveOrderRoute(request);
}

export function POST(request: Request): Promise<Response> {
  return createOpticalDriveOrderRoute(request);
}
