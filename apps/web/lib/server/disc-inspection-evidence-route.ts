import {
  DiscInspectionEvidenceError,
  readDiscInspectionHistory,
  readDiscInspectionReport,
} from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../data-access";
import { noStoreJsonResponse } from "./trusted-mutation-route";

const errorStatuses = { INVALID_ARGUMENTS: 400, NOT_FOUND: 404, STALE_CURSOR: 409 };

export function createDiscInspectionEvidenceResponse(
  resource: "history" | "report",
  request: Request,
  getAccess: () => DataAccess = getDataAccess,
): Response {
  const query = new URL(request.url).searchParams;
  const kind = query.get("kind") ?? undefined;
  const id = query.get("id") ?? undefined;
  try {
    const access = getAccess();
    const result = resource === "report" ? readDiscInspectionReport(access, {
      kind, id, attemptId: query.get("attemptId") ?? undefined,
    }) : readDiscInspectionHistory(access, {
      kind, id,
      collection: query.get("collection") ?? undefined,
      title: query.get("title") ?? undefined,
      limit: query.get("limit") ?? undefined,
      cursor: query.get("cursor") ?? undefined,
    });
    return noStoreJsonResponse(result);
  } catch (error) {
    if (error instanceof DiscInspectionEvidenceError) {
      return noStoreJsonResponse({ error: { code: error.code, message: error.message } }, errorStatuses[error.code]);
    }
    return noStoreJsonResponse({
      error: { code: "DISC_INTAKE_UNAVAILABLE", message: "Disc intake read is temporarily unavailable." },
    }, 503);
  }
}
