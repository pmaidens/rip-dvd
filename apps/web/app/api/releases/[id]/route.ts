import { getReleaseRoute } from "../../../../lib/server/release-route";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return getReleaseRoute(request, id);
}
