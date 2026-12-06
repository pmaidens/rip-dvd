import { getReleaseRoute, postReleaseRoute } from "../../../lib/server/release-route";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return getReleaseRoute(request);
}

export function POST(request: Request) {
  return postReleaseRoute(request);
}
