import { createDiscIntakeEvidenceResponse } from "../../../../lib/server/disc-intake-evidence-route";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  return createDiscIntakeEvidenceResponse("history", request);
}
