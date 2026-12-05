import { createApplicationOperations } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { noStoreJsonResponse } from "../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export function createDiscIntakeRoute(getAccess: () => DataAccess = getDataAccess): Response {
  try {
    return noStoreJsonResponse(createApplicationOperations(getAccess()).readDiscIntakeOverview());
  } catch {
    return noStoreJsonResponse({ error: "Disc intake observations are unavailable." }, 503);
  }
}

export function GET(): Response {
  return createDiscIntakeRoute();
}
