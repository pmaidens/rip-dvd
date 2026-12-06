import { readArchiveReviewRoute } from "../../http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return readArchiveReviewRoute(request, { view: "history", id: (await params).id });
}
