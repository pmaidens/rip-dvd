import { expect, it, vi } from "vitest";

import { startTimingAttempt } from "../../../../operator-cli/src/archive-job-timing.test-support";
import { seedCommittedArchiveEvidence, advanceCommittedArchiveEvidence } from "../../../../operator-cli/src/archive-evidence.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { createDiscIntakeEvidenceResponse } from "../../../lib/server/disc-intake-evidence-route";
import { createDvdRecoveryRangesRoute } from "../archive-recoveries/[id]/ranges/route";
import { createOperationsResponse } from "../operations/route";

it("returns matching summary, history, scoped reports, and evidence outcomes through HTTP and the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  try {
    const seed = (suffix: string) => {
      const drive = access.catalog.upsertOpticalDrive({
        devicePath: `/dev/synthetic-investigation-${suffix}`, isEnabled: true, isPresent: true,
      });
      const { inspection, claim } = access.discInspections.beginOrResume({
        opticalDriveId: drive.id, mediaGeneration: `synthetic-${suffix}`, mediaCapacityBytes: 2048,
      });
      access.discInspections.record(claim!, { type: "fail", reasonCode: "drive_not_ready" });
      return inspection.id;
    };
    const id = seed("http-owner");
    const other = seed("http-other");
    const common = { kind: "disc-inspections", id };
    const request = (resource: string, params: Record<string, string>) =>
      new Request(`http://rip-dvd.test/api/${resource}?${new URLSearchParams(params)}`);
    const read = (resource: "history" | "report", params: Record<string, string> = {}) =>
      createDiscIntakeEvidenceResponse(resource, request(`disc-intake/${resource}`, { ...common, ...params }), () => access);

    const summary = await createOperationsResponse(access, request("operations", { ...common, view: "summary" }));
    const { item: { observedAt, ...header } } = await summary.json();
    const cli = await fixture.run(["inspect", "disc-inspections", id, "--view", "summary"]);
    expect(observedAt).toEqual(expect.any(String));
    expect(cli.result).toMatchObject({ item: header });

    const history = read("history", { limit: "1" });
    expect(history.status).toBe(200);
    expect(history.headers.get("Cache-Control")).toBe("no-store");
    const historyBody = await history.json();
    const { items: [{ id: attemptId }] } = historyBody;
    expect(historyBody).toEqual((await fixture.run(["disc-intake", "history", "disc-inspections", id, "--limit", "1"])).result);
    expect(await read("report", { attemptId }).json()).toEqual(
      (await fixture.run(["disc-intake", "report", "disc-inspections", id, attemptId])).result,
    );
    expect(await read("history", { collection: "titles" }).json()).toEqual(
      (await fixture.run(["disc-intake", "history", "disc-inspections", id, "--collection", "titles"])).result,
    );

    for (const [response, command, status] of [
      [read("report", { id: other, attemptId }), ["report", "disc-inspections", other, attemptId], 404],
      [read("history", { cursor: "malformed" }), ["history", "disc-inspections", id, "--cursor", "malformed"], 409],
      [read("history", { collection: "chapters" }), ["history", "disc-inspections", id, "--collection", "chapters"], 400],
    ] as const) {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject((await fixture.run(["disc-intake", ...command])).result as object);
    }

    const unavailable = () => { throw new Error("Synthetic unavailable persistence"); };
    const failed = createDiscIntakeEvidenceResponse("report", request("disc-intake/report", { ...common, attemptId }), unavailable);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual((await fixture.run(
      ["disc-intake", "report", "disc-inspections", id, attemptId], undefined, undefined, { openAccess: unavailable },
    )).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("matches Archive Request and Original Disc Archive detail, original job targets and checkpoint reads", async () => {
  const { fixture, access, claim } = await startTimingAttempt();
  const requestId = claim.archiveRequestId;
  const makeRequest = (path: string, query: Record<string, string> = {}) =>
    new Request(`http://rip-dvd.test/api/${path}?${new URLSearchParams(query)}`);
  async function checkSummary(kind: string, id: string) {
    const response = await createOperationsResponse(
      access, makeRequest("operations", { kind, id, view: "summary" }), fixture.originalsLibraryPath,
    );
    expect(response.status).toBe(200);
    const cli = await fixture.run(["inspect", kind, id, "--view", "summary"]);
    expect(cli.exitCode).toBe(0);
    expect(await response.json()).toEqual(cli.result);
  }
  try {
    access.archiveJobs.fail(claim, "Synthetic failure while reading");
    await checkSummary("archive-requests", requestId);
    await checkSummary("archive-jobs", claim.id);
    for (const resource of ["history", "report"] as const) {
      const response = createDiscIntakeEvidenceResponse(resource, makeRequest(`disc-intake/${resource}`, {
        kind: "archive-requests", id: requestId, ...(resource === "report" ? { attemptId: claim.id } : {}),
      }), () => access);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual((await fixture.run([
        "disc-intake", resource, "archive-requests", requestId, ...(resource === "report" ? [claim.id] : []),
      ])).result);
    }
    const wrongParent = createDiscIntakeEvidenceResponse("report", makeRequest("disc-intake/report", {
      kind: "archive-requests", id: "synthetic-wrong-parent", attemptId: claim.id,
    }), () => access);
    expect(wrongParent.status).toBe(404);
    expect(await wrongParent.json()).toEqual((await fixture.run([
      "disc-intake", "report", "archive-requests", "synthetic-wrong-parent", claim.id,
    ])).result);

    const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
      { startLba: 10, sectorCount: 1, classification: "skipped_untested" },
      { startLba: 20, sectorCount: 1, classification: "skipped_untested" },
    ], false, true);
    const recoveryId = "synthetic-committed-recovery";
    await checkSummary("original-disc-archives", archive.id);
    const history = createDiscIntakeEvidenceResponse("history", makeRequest("disc-intake/history", {
      kind: "original-disc-archives", id: archive.id,
    }), () => access);
    expect(history.status).toBe(200);
    const cliHistory = await fixture.run(["disc-intake", "history", "original-disc-archives", archive.id]);
    expect(cliHistory.exitCode).toBe(0);
    expect(await history.json()).toEqual(cliHistory.result);

    const first = await createDvdRecoveryRangesRoute(makeRequest("ranges", { limit: "1" }), recoveryId, () => access);
    expect(first.status).toBe(200);
    const { nextCursor } = await first.json();
    const second = await createDvdRecoveryRangesRoute(makeRequest("ranges", { limit: "1", cursor: nextCursor }), recoveryId, () => access);
    expect(second.status).toBe(200);
    const { previousCursor: cursor } = await second.json();
    expect(cursor).toEqual(expect.any(String));
    advanceCommittedArchiveEvidence(fixture, manifest, { startLba: 10, outcome: "failed", publishFilesystemCheckpoint: true });
    const stale = await createDvdRecoveryRangesRoute(makeRequest("ranges", { cursor }), recoveryId, () => access);
    expect(stale.status).toBe(200);
    const staleResponse = await stale.json();
    expect(staleResponse).toMatchObject({ unavailableReason: "DVD_RECOVERY_RANGE_CURSOR_STALE", ranges: null });
    expect(staleResponse).toEqual((await fixture.run(["archive-recovery", "ranges", recoveryId, "--cursor", cursor])).result);
  } finally {
    access.close();
    fixture.dispose();
    vi.useRealTimers();
  }
});
