import { readArchiveReviewRoute } from "./http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return readArchiveReviewRoute(request, { view: "list" });
}
