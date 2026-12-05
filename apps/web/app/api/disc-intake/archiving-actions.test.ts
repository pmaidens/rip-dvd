import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it } from "vitest";

import { inspectSyntheticDvd } from "../../../../operator-cli/src/disc-record.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { createArchiveRequestCancellationRoute } from "../archive-requests/[id]/route";
import { createArchiveRequestRetryRoute } from "../archive-requests/[id]/retry/route";
import { createArchiveRequestsRoute } from "../archive-requests/route";
import { createDiscInspectionRetryRoute } from "../disc-inspections/[id]/retry/route";

const origin = "http://operator.example";

function mutation(path: string, method: string, input: object) {
  return new Request(origin + path, {
    method,
    headers: { "Content-Type": "application/json", Origin: origin, Host: "operator.example" },
    body: JSON.stringify(input),
  });
}

it("shares reviewed archive submission, retry and cancellation results with the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const dependencies = [() => access, () => origin] as const;
  try {
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName: "synthetic-archiving-parity" });
    const review = { inspectionId: inspection.id, previousRequestId: null };
    const created = await createArchiveRequestsRoute(mutation("/api/archive-requests", "POST", {
      detectedDiscId: disc.id, mutationKey: "synthetic-http-submit", review,
    }), ...dependencies);
    expect(created.status).toBe(201);
    const outcome = await created.json();
    expect(await fixture.run(["submit-archive-request", "--detected-disc-id", disc.id, "--key", "synthetic-http-submit",
      "--json", JSON.stringify({ previousRequestId: null, inspectionId: inspection.id })]))
      .toMatchObject({ exitCode: 0, result: outcome });
    const id = outcome.archiveRequest.id;
    const path = `/api/archive-requests/${id}`;
    const cancel = async (mutationKey: string, review: object, status: number) => {
      const response = await createArchiveRequestCancellationRoute(mutation(path, "DELETE", { mutationKey, review }), id, ...dependencies);
      expect(response.status).toBe(status);
      const result = await response.json();
      expect(await fixture.run(["cancel-archive-request", "--archive-request-id", id, "--key", mutationKey, "--json", JSON.stringify(review)]))
        .toMatchObject({ exitCode: status === 200 ? 0 : 2, result });
      return result;
    };
    const first = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const staleWaiting = await cancel("synthetic-waiting", { status: "pending", attemptId: null }, 409);
    expect(staleWaiting).toMatchObject({ error: { code: "STALE_ARCHIVING_REVIEW", current: { id, status: "running", attemptId: first.id } } });
    access.archiveJobs.fail(first, "Synthetic Archive Job failure");
    const retryReview = { status: "needs_attention", attemptId: first.id };
    const retried = await createArchiveRequestRetryRoute(mutation(path + "/retry", "POST", {
      mutationKey: "synthetic-http-retry", review: retryReview,
    }), id, ...dependencies);
    expect(retried.status).toBe(200);
    expect(await fixture.run(["retry-archive-request", "--archive-request-id", id, "--key", "synthetic-http-retry",
      "--json", JSON.stringify(retryReview)])).toMatchObject({ exitCode: 0, result: await retried.json() });
    const current = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const runningReview = { status: "running", attemptId: current.id };
    const accepted = await cancel("synthetic-cancel-running", runningReview, 200);
    expect(accepted).toMatchObject({ archiveRequest: { id, status: "cancellation_requested" } });
    access.archiveJobs.abort(current, "Synthetic device work settled");
    expect(await cancel("synthetic-cancel-running", runningReview, 200)).toEqual(accepted);
    expect(await cancel("synthetic-cancel-running", { status: "pending", attemptId: first.id }, 409))
      .toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

    const newRequest = await createArchiveRequestsRoute(mutation("/api/archive-requests", "POST", {
      detectedDiscId: disc.id, mutationKey: "synthetic-http-again",
      review: { inspectionId: inspection.id, previousRequestId: id },
    }), ...dependencies);
    expect(newRequest.status).toBe(201);
    const { archiveRequest: replacement } = await newRequest.json();
    expect(replacement.id).not.toBe(id);
    const saving = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const saved = access.archiveJobs.publish(saving, {
      archivePath: join(fixture.originalsLibraryPath, "synthetic-archiving-parity.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy"),
    });
    const savedReview = { status: "running", attemptId: saving.id };
    const late = await createArchiveRequestCancellationRoute(
      mutation(`/api/archive-requests/${replacement.id}`, "DELETE", { mutationKey: "synthetic-late-cancel", review: savedReview }),
      replacement.id, ...dependencies,
    );
    expect(late.status).toBe(409);
    const result = await late.json();
    expect(result).toMatchObject({ error: { code: "STALE_ARCHIVING_REVIEW", current: { savedArchiveId: saved.originalDiscArchiveId } } });
    expect(await fixture.run(["cancel-archive-request", "--archive-request-id", replacement.id, "--key", "synthetic-late-cancel",
      "--json", JSON.stringify(savedReview)])).toMatchObject({ exitCode: 2, result });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the same stale inspection review and rejects malformed review input", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-inspection-parity", isEnabled: true, isPresent: true });
    const failure = access.discInspections.beginOrResume({
      opticalDriveId: drive.id, mediaGeneration: "synthetic-failed", mediaCapacityBytes: null,
    });
    const { id } = access.discInspections.record(failure.claim!, { type: "fail", reasonCode: "drive_not_ready" });
    const path = `/api/disc-inspections/${id}/retry`;
    const invoke = (review: object, mutationKey: string) => createDiscInspectionRetryRoute(
      mutation(path, "POST", { review, mutationKey }), id, () => access, () => origin,
    );
    const stale = await invoke({ attemptId: "synthetic-other-attempt" }, "synthetic-retry-inspection");
    expect(stale.status).toBe(409);
    const result = await stale.json();
    expect(result).toMatchObject({ error: { code: "STALE_ARCHIVING_REVIEW", current: { id } } });
    expect(await fixture.run(["retry-disc-inspection", "--disc-inspection-id", id, "--key", "synthetic-retry-inspection",
      "--json", '{"attemptId":"synthetic-other-attempt"}'])).toMatchObject({ exitCode: 2, result });
    const malformed = await invoke({ attemptId: null }, "synthetic-invalid-review");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: "INVALID_ARCHIVING_REVIEW" } });
  } finally {
    access.close();
    fixture.dispose();
  }
});
