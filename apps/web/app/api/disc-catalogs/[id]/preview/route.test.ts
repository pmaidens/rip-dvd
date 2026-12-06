import { expect, it } from "vitest";

import { seedArchivePlayback } from "../../../../../../operator-cli/src/archive-playback.test-support";
import { createOperatorWorkflowFixture } from "../../../../../../operator-cli/src/operator-workflow.test-support";
import { previewDiscCatalogRoute } from "./route";

it("previews the same archive bindings and future outputs through HTTP and the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(fixture);
  try {
    const archive = await saveArchive();
    const completed = movie.complete("complete", "synthetic-http-catalog-complete");
    const draft = access.discCatalog.reopen({
      discRecordId: movie.id, mutationKey: "synthetic-http-catalog-reopen", expected: completed.expected,
      completedRevisionId: completed.completed!.id,
    });
    const input = { kind: "movie", expected: draft.expected, intent: "complete", edits: [] };
    const origin = "http://operator.example";
    const response = await previewDiscCatalogRoute(new Request(`${origin}/api/disc-catalogs/${movie.id}/preview`, {
      method: "POST", headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }), movie.id, () => access, () => origin);
    expect(response.status).toBe(200);
    const { previewToken, ...http } = await response.json();
    const result = await fixture.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(input)]);
    expect(result.exitCode).toBe(0);
    const { previewToken: cliToken, ...cli } = result.result as typeof http & { previewToken: string };
    expect(previewToken).toEqual(expect.any(String));
    expect(cliToken).toEqual(expect.any(String));
    expect(http).toEqual(cli);
    expect(http).toMatchObject({
      affectedBindings: [{ archiveId: archive.id, before: { items: [{ playback: { titleNumber: 1 } }] } }],
      futureOutputs: [{ relativePath: "Synthetic Playback Feature/Synthetic Playback Feature.mkv" }],
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});
