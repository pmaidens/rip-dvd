import { expect, it } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support.js";
import { createArtworkLanguageRoute } from "./route";

it("shares the setting, guarded saves and replay receipts between HTTP and the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const access = fixture.openAccess();
  const origin = "http://operator.example";
  const url = `${origin}/api/artwork-language`;
  const route = (request: Request) => createArtworkLanguageRoute(request, () => access, () => origin);
  const get = () => route(new Request(url));
  const post = (input: unknown, requestOrigin = origin) => route(new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: requestOrigin, Host: "operator.example" },
    body: JSON.stringify(input),
  }));
  const cliSet = (key: string, input: { expectedRevision: number; language: string }) =>
    fixture.run(["artwork-language", "set", "--key", key, "--json", JSON.stringify(input)]);
  try {
    const initial = await get();
    expect(initial.headers.get("Cache-Control")).toBe("no-store");
    expect(await initial.json()).toEqual((await fixture.run(["artwork-language", "get"])).result);

    const input = { expectedRevision: 0, language: " FR " };
    const mutationKey = "synthetic-language-http";
    expect((await post({ ...input, mutationKey }, "http://another.example")).status).toBe(403);
    const missingKey = await post(input);
    expect(missingKey.status).toBe(400);
    expect(await missingKey.json()).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
    const invalid = await post({ ...input, language: "fr-CA", mutationKey });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await cliSet(mutationKey, { ...input, language: "fr-CA" })).result);

    const committed = await post({ ...input, mutationKey });
    expect(committed.status).toBe(200);
    const saved = await committed.json();
    expect(saved).toEqual({ schemaVersion: 1, language: "fr", revision: 1 });
    expect(await cliSet(mutationKey, input)).toMatchObject({ exitCode: 0, result: saved });

    const changedInput = { ...input, language: "en" };
    const conflict = await post({ ...changedInput, mutationKey });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual((await cliSet(mutationKey, changedInput)).result);
    const staleKey = "synthetic-stale-language";
    const stale = await post({ ...changedInput, mutationKey: staleKey });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual((await cliSet(staleKey, changedInput)).result);

    const newer = await cliSet("synthetic-language-cli", { expectedRevision: 1, language: "ja" });
    expect(newer.exitCode).toBe(0);
    expect(await (await post({ ...input, mutationKey })).json()).toEqual(saved);
    expect(await (await get()).json()).toEqual(newer.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
