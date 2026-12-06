import { postReleaseRoute } from "../../../../../lib/server/release-route";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return postReleaseRoute(request, id);
}
