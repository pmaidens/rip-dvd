import { loadConfig } from "@rip-dvd/config";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { DASHBOARD_ACTIVITY_HISTORY_LIMIT } from "../../../lib/dashboard-bounds";
import { readDashboardSnapshot } from "../../../lib/dashboard";
import { retiredDashboardControls } from "../../../lib/server/catalog-cutover";

export const dynamic = "force-dynamic";

export function createDashboardResponse(
  access: DataAccess,
  mediaLibraryPath?: string,
): Response {
  return Response.json(
    readDashboardSnapshot(access, {
      activityLimit: DASHBOARD_ACTIVITY_HISTORY_LIMIT,
      mediaLibraryPath,
    }),
    {
      headers: { "Cache-Control": "no-store" },
    },
  );
}

function dashboardUnavailableResponse(): Response {
  return Response.json(
    { status: "error" },
    {
      headers: { "Cache-Control": "no-store" },
      status: 503,
    },
  );
}

export function createDashboardRoute(
  getAccess: () => DataAccess = getDataAccess,
  request?: Request,
  getMediaLibraryPath?: () => string,
): Response {
  try {
    const retired = request && retiredDashboardControls(request);
    if (retired) return retired;
    return createDashboardResponse(getAccess(), getMediaLibraryPath?.());
  } catch {
    return dashboardUnavailableResponse();
  }
}

export function GET(request: Request): Response {
  return createDashboardRoute(getDataAccess, request, () => loadConfig().mediaLibraryPath);
}
