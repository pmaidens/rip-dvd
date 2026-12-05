import { createApplicationOperations, PreviousDiscsListChangedError } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";
import { noStoreJsonResponse } from "../../../../lib/server/trusted-mutation-route";

export const dynamic = "force-dynamic";

export async function createPreviousDiscsRoute(request: Request, getAccess: () => DataAccess = getDataAccess) {
  const cursor = new URL(request.url).searchParams.get("cursor") ?? undefined;
  try {
    return noStoreJsonResponse(await createApplicationOperations(getAccess()).readPreviousDiscs(cursor, request.signal));
  } catch (error) {
    if (error instanceof PreviousDiscsListChangedError) {
      return noStoreJsonResponse({
        error: { code: error.code, message: error.message, listRevision: error.listRevision },
      }, 409);
    }
    return noStoreJsonResponse({
      error: { code: "DISC_INTAKE_UNAVAILABLE", message: "Disc intake read is temporarily unavailable." },
    }, 503);
  }
}

export function GET(request: Request) {
  return createPreviousDiscsRoute(request);
}
