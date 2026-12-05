import { createDiscInspectionEvidenceResponse } from "../../../../lib/server/disc-inspection-evidence-route";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  return createDiscInspectionEvidenceResponse("history", request);
}
