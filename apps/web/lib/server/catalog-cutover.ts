const legacyDashboardControls = [
  "catalogReviewCursor",
  "catalogReviewView",
  "catalogReviewQuery",
  "catalogReviewOutcome",
];

export function retiredCatalogReviewResponse(): Response {
  return Response.json({
    error: {
      code: "LEGACY_CATALOG_REVIEW_RETIRED",
      message: "Open /api/archive-reviews by Original Disc Archive ID for saved-source review and history. Use /api/disc-catalogs by Disc Record ID for Cataloging.",
    },
  }, { status: 410, headers: { "Cache-Control": "no-store" } });
}

export function retiredDashboardControls(request: Request): Response | undefined {
  const query = new URL(request.url).searchParams;
  if (legacyDashboardControls.some((field) => query.has(field))) {
    return retiredCatalogReviewResponse();
  }
}
