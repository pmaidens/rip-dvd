import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { createDiscInspectionEvidenceResponse } from "../../../lib/server/disc-inspection-evidence-route";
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
      createDiscInspectionEvidenceResponse(resource, request(`disc-intake/${resource}`, { ...common, ...params }), () => access);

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
    const failed = createDiscInspectionEvidenceResponse("report", request("disc-intake/report", { ...common, attemptId }), unavailable);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual((await fixture.run(
      ["disc-intake", "report", "disc-inspections", id, attemptId], undefined, undefined, { openAccess: unavailable },
    )).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
