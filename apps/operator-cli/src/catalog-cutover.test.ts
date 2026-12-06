import { afterEach, expect, it } from "vitest";

import { createOperatorWorkflowFixture, seedCatalogReviewQueue } from "./operator-workflow.test-support.js";

const fixtures: ReturnType<typeof createOperatorWorkflowFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.dispose()));

it("retires the archive-centric commands while keeping the saved archive available to Archive Review", async () => {
  const fixture = createOperatorWorkflowFixture();
  fixtures.push(fixture);
  const [archive] = seedCatalogReviewQueue(fixture, 1);
  const id = archive!.id;
  const before = await fixture.run(["archive-review", "show", id]);
  expect(before).toMatchObject({ exitCode: 0, result: { archive: { id } } });

  for (const action of [
    "list", "show", "suggest", "apply-proposal", "preview-completion", "complete", "archive-only", "reopen",
    "damage", "preview-damage-acceptance", "preview-title-damage-acceptance", "accept-damage",
    "preview-withdrawal", "withdraw-damage", "preview-rearchive-proposal", "save-rearchive-proposal",
    "preview-rearchive-acceptance", "accept-rearchive",
  ]) {
    expect(await fixture.run(["catalog-review", action, ...(action === "list" ? [] : [id])])).toMatchObject({
      exitCode: 2, result: { error: { code: "LEGACY_COMMAND_RETIRED", message: expect.stringContaining("archive-review") } },
    });
  }
  for (const action of ["show", "preview", "create", "update", "repair", "correct", "delete"]) {
    expect(await fixture.run(["disc-selection", action, ...(action === "preview" ? ["update"] : []), id])).toMatchObject({
      exitCode: 2, result: { error: { code: "LEGACY_COMMAND_RETIRED", message: expect.stringContaining("disc-catalog") } },
    });
  }
  const retiredInputs = [
    ["catalog-review", "show", id, "--selection-offset", "1", "--correction-offset", "2",
      "--correction-job-offset", "3", "--correction-output-offset", "4",
      "--replacement-offset", "5", "--replacement-profile-offset", "6"],
    ["catalog-review", "suggest", id, "--tmdb-id", "42", "--media-type", "movie"],
    ["disc-selection", "create", id, "--key", "synthetic-retired-selection",
      "--media-item-id", "synthetic-legacy-media", "--source-kind", "dvd_title", "--title-number", "1"],
  ];
  for (const args of retiredInputs) {
    expect(await fixture.run(args)).toMatchObject({ exitCode: 2, result: { error: { code: "LEGACY_COMMAND_RETIRED" } } });
  }
  for (const command of ["catalog-review", "disc-selection"]) {
    expect(await fixture.run(["help", command])).toMatchObject({
      exitCode: 2, result: { error: { code: "LEGACY_COMMAND_RETIRED" } },
    });
  }
  expect((await fixture.run(["commands"])).result).toMatchObject({
    commands: expect.arrayContaining(["disc-catalog", "archive-review", "damage-preview"]),
  });
  expect((await fixture.run(["commands"])).stdout).not.toMatch(/"catalog-review"|"disc-selection"/);
  expect(await fixture.run(["archive-review", "show", id])).toEqual(before);
});

it("rejects selection-only Encoding flags before opening the database", async () => {
  const fixture = createOperatorWorkflowFixture();
  fixtures.push(fixture);
  let opened = false;
  const openAccess = () => {
    opened = true;
    throw new Error("Retired input reached SQLite");
  };
  for (const command of ["encode-resolve", "encode-enqueue", "encode-requeue-preview", "encode-requeue"]) {
    expect(await fixture.run([command, "--disc-selection-id", "synthetic-legacy-selection"],
      undefined, undefined, { openAccess })).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
  }
  expect(opened).toBe(false);
});
