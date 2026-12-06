import { archiveReviewDecisionRoute } from "../../http";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return archiveReviewDecisionRoute(request, (await params).id, "preview");
}
