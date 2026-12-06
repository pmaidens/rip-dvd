import { createApplicationOperations } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../lib/data-access";
import { discCatalogResponse } from "../../../lib/server/disc-catalog-route";

export const dynamic = "force-dynamic";

export function listDiscCatalogsRoute(request: Request, getAccess: () => DataAccess = getDataAccess) {
  return discCatalogResponse(() => createApplicationOperations(getAccess()).listDiscCatalogs(new URL(request.url).searchParams));
}

export function GET(request: Request) {
  return listDiscCatalogsRoute(request);
}
