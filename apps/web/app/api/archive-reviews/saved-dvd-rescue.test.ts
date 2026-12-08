import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { nativeRescueFixtures, rescueSidecarInput, seedSavedDvdRescue } from "../../../../operator-cli/src/saved-dvd-rescue.test-support";
import { archiveReviewDecisionRoute, readArchiveReviewRoute } from "./http";

const fixtures = nativeRescueFixtures ? (["proved", "unresolved", "corrected"] as const) : (["synthetic", "corrected"] as const);
it.each(fixtures)("uses the same saved-rescue evidence, validation and invalidation as the JSON CLI (%s)", async (fixture) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const nativeFixture = fixture === "proved" || fixture === "unresolved" ? fixture : undefined;
    const { id, evidence, rescueMap, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined,
      { nativeFixture, correctedExtent: fixture === "corrected" });
    const origin = "http://operator.example";
    const url = `${origin}/api/archive-reviews/${id}`;
    const options = [() => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath] as const;
    const post = (operation: "preview" | "commit", input: unknown) => archiveReviewDecisionRoute(new Request(
      `${url}/${operation === "preview" ? "preview" : "decisions"}`, { method: "POST",
        headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(input) },
    ), id, operation, ...options);
    const show = async () => {
      const response = await readArchiveReviewRoute(new Request(url), { view: "show", id }, () => access, () => cli.originalsLibraryPath);
      expect(response.status).toBe(200);
      return response.json();
    };

    const input = { action: "record_saved_rescue", evidence };
    const wrongCounts = structuredClone(rescueMap);
    wrongCounts.recoveryProtocol.badAreaCount = 2;
    const malformed = { ...input, evidence: { ...evidence, ...rescueSidecarInput(wrongCounts) } };
    const rejected = await post("preview", malformed);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(malformed))).result);

    const oversized = { ...input, evidence: { ...evidence,
      ...rescueSidecarInput({ ...rescueMap, preparedImageBasename: "é".repeat(1_200_000) }) } };
    const oversizedResponse = await post("preview", oversized);
    expect(oversizedResponse.status).toBe(400);
    expect(await oversizedResponse.json()).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(oversized))).result);

    const response = await post("preview", input);
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(input))).result);
    const confirmed = { ...input, previewToken: preview.previewToken, acknowledge: true };
    const key = "synthetic-http-rescue";
    const saved = await post("commit", { ...confirmed, mutationKey: key });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual((await cli.run(["archive-review", "commit", id, "--key", key, "--stdin"],
      undefined, JSON.stringify(confirmed))).result);
    const projected = await show();
    expect(projected).toEqual((await cli.run(["archive-review", "show", id])).result);
    if (nativeFixture) expect(projected).toMatchObject({ rescue: { inspection: { paths: [{ state: nativeFixture }] } } });
    if (fixture === "corrected") expect(projected).toMatchObject({ rescue: { provenance: { rescueMapVersion: 3 } } });
    const history = new URLSearchParams({ collection: "committed-outcomes", historyId: projected.rescue.id });
    const historyResponse = await readArchiveReviewRoute(new Request(`${url}/history?${history}`),
      { view: "history", id }, () => access);
    expect(historyResponse.status).toBe(200);
    expect(await historyResponse.json()).toEqual((await cli.run(["archive-review", "history", id,
      "--collection", "committed-outcomes", "--history-id", projected.rescue.id])).result);

    writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
    const changed = await show();
    expect(changed).toMatchObject({ rescue: { state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" } } });
    expect(changed).toEqual((await cli.run(["archive-review", "show", id])).result);
  } finally {
    access.close();
    cli.dispose();
  }
});
