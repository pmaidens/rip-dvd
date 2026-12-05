import { createApplicationOperations } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { noStoreJsonResponse } from "../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export async function createDiscIntakeRoute(
  getAccess: () => DataAccess = getDataAccess,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return noStoreJsonResponse(await createApplicationOperations(getAccess()).readDiscIntakeOverview(signal));
  } catch {
    return noStoreJsonResponse({ error: "Disc intake observations are unavailable." }, 503);
  }
}

export function GET(request: Request): Promise<Response> {
  return createDiscIntakeRoute(getDataAccess, request.signal);
}
