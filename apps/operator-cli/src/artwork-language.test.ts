import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("persists the shared Artwork language and replays its receipt after a newer save", async () => {
  const fixture = createOperatorWorkflowFixture();
  const get = () => fixture.run(["artwork-language", "get"]);
  const set = (key: string, expectedRevision: number, language: string) =>
    fixture.run(["artwork-language", "set", "--key", key, "--json", JSON.stringify({ expectedRevision, language })]);
  const english = { schemaVersion: 1, revision: 0, language: "en" };
  const french = { schemaVersion: 1, revision: 1, language: "fr" };
  const japanese = { schemaVersion: 1, revision: 2, language: "ja" };
  try {
    expect(await get()).toMatchObject({ exitCode: 0, result: english });
    expect(await set("synthetic-language-first", 0, " FR ")).toMatchObject({ exitCode: 0, result: french });
    expect(await get()).toMatchObject({ exitCode: 0, result: french });
    expect(await set("synthetic-language-stale", 0, "ja")).toMatchObject({
      exitCode: 2, result: { error: { code: "ARTWORK_LANGUAGE_REVISION_CHANGED", current: french } },
    });
    expect(await set("synthetic-language-second", 1, "ja")).toMatchObject({ exitCode: 0, result: japanese });
    expect(await set("synthetic-language-first", 0, "fr")).toMatchObject({ exitCode: 0, result: french });
    expect(await set("synthetic-language-first", 0, "ja")).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
    expect(await set("synthetic-language-first", 2, "fr")).toMatchObject({
      exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
    });
    expect(await set("synthetic-language-unsupported", 2, "zz")).toMatchObject({
      exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
    });
    expect(await get()).toMatchObject({ exitCode: 0, result: japanese });
  } finally {
    fixture.dispose();
  }
});
