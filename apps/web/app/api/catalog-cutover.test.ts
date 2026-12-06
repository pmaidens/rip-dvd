import { expect, it } from "vitest";

import { createOperatorWorkflowFixture, seedCatalogReviewQueue } from "../../../operator-cli/src/operator-workflow.test-support";
import { archiveReviewDecisionRoute, readArchiveReviewRoute } from "./archive-reviews/http";
import { GET as retiredRead, POST as retiredWrite } from "./catalog-reviews/[...retired]/route";
import { createDashboardEventRoute } from "./dashboard/events/route";
import { createDashboardRoute } from "./dashboard/route";
import { createEncodeJobsRoute } from "./encode-jobs/route";

const origin = "http://localhost:3000";

it("retires Catalog Review requests while retaining Archive Review, dashboard and events", async () => {
  const fixture = createOperatorWorkflowFixture();
  try {
    const [archive] = seedCatalogReviewQueue(fixture, 1);
    const access = fixture.openAccess();
    try {
      const readArchive = () => readArchiveReviewRoute(
        new Request(`${origin}/api/archive-reviews/${archive!.id}`), { view: "show", id: archive!.id }, () => access,
      );
      const before = await (await readArchive()).json();
      expect(before).toMatchObject({ archive: { id: archive!.id } });
      const retired = { error: { code: "LEGACY_CATALOG_REVIEW_RETIRED", message: expect.stringContaining("/api/archive-reviews") } };
      for (const route of [retiredRead, retiredWrite]) {
        const response = route();
        expect(response.status).toBe(410);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(retired);
      }
      for (const field of ["catalogReviewCursor", "catalogReviewView", "catalogReviewQuery", "catalogReviewOutcome"]) {
        const dashboard = createDashboardRoute(() => access, new Request(`${origin}/api/dashboard?${field}=`));
        const events = createDashboardEventRoute(new Request(`${origin}/api/dashboard/events?${field}=`), () => access);
        for (const response of [dashboard, events]) {
          expect(response.status).toBe(410);
          expect(await response.json()).toEqual(retired);
        }
      }
      const dashboard = createDashboardRoute(() => access, new Request(`${origin}/api/dashboard`));
      expect(dashboard.status).toBe(200);
      const activity = ["opticalDrives", "detectedDiscs", "archiveJobs", "encodeJobs", "workerIncidents"];
      const snapshot = await dashboard.json();
      expect(Object.keys(snapshot)).toEqual(expect.arrayContaining(activity));
      expect(snapshot).not.toHaveProperty("catalogReview");

      const controller = new AbortController();
      const events = createDashboardEventRoute(
        new Request(`${origin}/api/dashboard/events`, { signal: controller.signal }), () => access,
      );
      try {
        expect(events.headers.get("content-type")).toContain("text/event-stream");
        const event = await events.body!.getReader().read();
        const payload = new TextDecoder().decode(event.value).split("\n").find((line) => line.startsWith("data: "))!;
        const streamed = JSON.parse(payload.slice(6));
        expect(Object.keys(streamed)).toEqual(expect.arrayContaining(activity));
        expect(streamed).not.toHaveProperty("catalogReview");
      } finally {
        controller.abort();
      }
      expect(await (await readArchive()).json()).toEqual(before);
      expect(await fixture.run(["archive-review", "show", archive!.id])).toMatchObject({ exitCode: 0, result: before });
    } finally {
      access.close();
    }
  } finally {
    fixture.dispose();
  }
});

it("rejects selection-only Encoding requests before opening the database", async () => {
  const config = () => ({ mediaLibraryPath: "/synthetic/media", webTrustedOrigin: origin });
  const openAccess = () => { throw new Error("Retired input reached SQLite"); };
  const url = `${origin}/api/encode-jobs`;
  const headers = { "Content-Type": "application/json", Host: "localhost:3000", Origin: origin };
  const requests = [
    new Request(`${url}?resolveDiscSelectionId=synthetic-legacy-selection&encodingProfileId=synthetic-profile`),
    new Request(url, { method: "POST", headers, body: JSON.stringify({
      discSelectionId: "synthetic-legacy-selection", encodingProfileId: "synthetic-profile", mutationKey: "synthetic-retired-enqueue",
    }) }),
    new Request(url, { method: "PATCH", headers, body: JSON.stringify({
      action: "requeue", encodeJobId: "synthetic-job", discSelectionId: "synthetic-legacy-selection", mutationKey: "synthetic-retired-requeue",
    }) }),
  ];
  for (const request of requests) {
    const response = await createEncodeJobsRoute(request, openAccess, config);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
  }
});

it("shares checkpoint-less Archive only and reopen with the public CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  try {
    const [archive] = seedCatalogReviewQueue(fixture, 1);
    const id = archive!.id;
    const access = fixture.openAccess();
    try {
      const url = `${origin}/api/archive-reviews/${id}`;
      for (const action of ["archive_only", "reopen"]) {
        const shown = await readArchiveReviewRoute(new Request(url), { view: "show", id }, () => access);
        const { expected } = await shown.json();
        const input = { action, expected };
        const preview = await fixture.run(["archive-review", "preview", id, "--json", JSON.stringify(input)]);
        expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), blockingReasons: [] } });
        const { previewToken } = preview.result as { previewToken: string };
        const mutationKey = `synthetic-cutover-${action}`;
        const body = { ...input, previewToken, acknowledge: true };
        const response = await archiveReviewDecisionRoute(new Request(`${url}/decisions`, {
          method: "POST", headers: { Origin: origin, Host: "localhost:3000", "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, mutationKey }),
        }), id, "commit", () => access, () => origin);
        expect(response.status).toBe(200);
        expect(await fixture.run(["archive-review", "commit", id, "--key", mutationKey, "--json", JSON.stringify(body)]))
          .toMatchObject({ exitCode: 0, result: await response.json() });
      }
    } finally {
      access.close();
    }
  } finally {
    fixture.dispose();
  }
});
