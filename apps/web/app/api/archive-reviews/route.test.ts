import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence, seedCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "../../../../operator-cli/src/archive-evidence.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { archiveReviewDecisionRoute, readArchiveReviewRoute } from "./http";

const origin = "http://operator.example";
const base = `${origin}/api/archive-reviews`;

it("returns the same saved source, recorded evidence and errors as the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
    { startLba: 24, sectorCount: 2, classification: "skipped_untested" },
  ]);
  const access = fixture.openAccess();
  try {
    const get = (view: "show" | "history" | "damage", query: string, target = archive.id) =>
      readArchiveReviewRoute(new Request(`${base}/${target}?${query}`), { view, id: target }, () => access);
    const run = (verb: string, ...args: string[]) => fixture.run(["archive-review", verb, ...args]);
    const cases = [
      { view: "show", query: "", flags: [] },
      { view: "history", query: "limit=1", flags: ["--limit", "1"] },
      { view: "damage", query: `collection=source-ranges&historyId=${manifest.id}`,
        flags: ["--collection", "source-ranges", "--history-id", manifest.id] },
    ] as const;
    for (const { view, query, flags } of cases) {
      const response = await get(view, query);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual((await run(view, archive.id, ...flags)).result);
    }
    expect((await get("history", "limit=1&limit=2")).status).toBe(400);
    const malformed = await get("damage", "limit=101");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual((await run("damage", archive.id, "--limit", "101")).result);
    const missing = await get("show", "", "synthetic-missing-archive" as typeof archive.id);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual((await run("show", "synthetic-missing-archive")).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses trusted HTTP admission and the same transactional decision, replay and stale response", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
    { startLba: 24, sectorCount: 2, classification: "skipped_untested" },
  ], false, true);
  withEvidenceGuardsDisabled(fixture.databasePath, (db) => {
    db.prepare("UPDATE original_disc_archives SET catalog_review_outcome = 'needs_review', catalog_reviewed_at = NULL WHERE id = ?").run(archive.id);
    db.prepare("UPDATE archive_recoveries SET status = 'completed' WHERE original_disc_archive_id = ?").run(archive.id);
  });
  const access = fixture.openAccess();
  try {
    const path = `${base}/${archive.id}`;
    const post = (verb: "preview" | "commit", input: unknown, requestOrigin = origin) => archiveReviewDecisionRoute(
      new Request(`${path}/${verb === "commit" ? "decisions" : "preview"}`, {
        method: "POST", headers: { Origin: requestOrigin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(input),
      }),
      archive.id, verb, () => access, () => origin,
    );
    const run = (verb: "preview" | "commit", input: unknown, flags: string[] = []) =>
      fixture.run(["archive-review", verb, archive.id, ...flags, "--json", JSON.stringify(input)]);
    async function review(action: string) {
      const response = await readArchiveReviewRoute(new Request(path), { view: "show", id: archive.id }, () => access);
      const { expected } = await response.json();
      const input = { action, expected };
      const preview = await post("preview", input);
      expect(preview.status).toBe(200);
      const body = await preview.json();
      expect(body).toEqual((await run("preview", input)).result);
      return { ...input, previewToken: body.previewToken, acknowledge: true };
    }
    const input = await review("archive_only");
    const mutationKey = "synthetic-http-archive-only";
    const blocked = await post("commit", { ...input, mutationKey }, "http://untrusted.example");
    expect(blocked.status).toBe(403);
    const commit = await post("commit", { ...input, mutationKey });
    expect(commit.status).toBe(200);
    const recorded = await commit.json();
    expect(recorded).toMatchObject({ review: { outcome: "archive_only" }, decision: { checkpoint: { revision: 1 } } });
    expect(recorded).toEqual((await run("commit", input, ["--key", mutationKey])).result);
    const reopen = await review("reopen");
    advanceCommittedArchiveEvidence(fixture, manifest);
    const stale = await post("commit", { ...reopen, mutationKey: "synthetic-http-stale" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual((await run("commit", reopen, ["--key", "synthetic-http-stale"])).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
