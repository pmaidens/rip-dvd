import type { ArchiveReview } from "@rip-dvd/application";
import { join } from "node:path";
import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { afterEach, expect, it } from "vitest";

import { advanceCommittedArchiveEvidence, seedCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { createOperatorWorkflowFixture, seedCatalogReviewQueue } from "./operator-workflow.test-support.js";

const fixtures: ReturnType<typeof createOperatorWorkflowFixture>[] = [];
function fixture() {
  const result = createOperatorWorkflowFixture();
  fixtures.push(result);
  return result;
}
afterEach(() => fixtures.splice(0).forEach((item) => item.dispose()));

it("opens Review by saved archive ID without Cataloging or an association", async () => {
  const cli = fixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(cli, [], false, true);
  const response = await cli.run(["archive-review", "show", archive.id]);
  expect(response).toMatchObject({
    exitCode: 0,
    result: {
      schemaVersion: 1,
      archive: { id: archive.id, integrity: "clean_read" },
      association: { state: "unresolved" },
      cataloging: { state: "missing" },
      binding: { state: "unresolved" },
      evidence: {
        checkpoint: { manifestId: manifest.id, revision: 1 },
        structuralAssessment: { state: expect.any(String) },
      },
    },
  });
  expect(await cli.run(["archive-review", "history", archive.id])).toMatchObject({
    exitCode: 0,
    result: { collection: "checkpoints", items: [{ id: manifest.id, current: true }] },
  });
});

it("records and reopens Archive only on a DVD without a Recovery checkpoint", async () => {
  const cli = fixture();
  const [archive] = seedCatalogReviewQueue(cli, 1);
  const id = archive!.id;
  const show = () => cli.run(["archive-review", "show", id]);
  const initial = await show();
  expect(initial).toMatchObject({ exitCode: 0, result: {
    evidence: { checkpoint: null },
    actions: expect.arrayContaining([{ action: "archive_only", available: true, reasons: [] }]),
  } });
  const decide = (verb: "preview" | "commit", input: unknown, key?: string) =>
    cli.run(["archive-review", verb, id, "--json", JSON.stringify(input), ...(key ? ["--key", key] : [])]);
  const input = { action: "archive_only", expected: (initial.result as ArchiveReview).expected };
  const preview = (await decide("preview", input)).result as { previewToken: string };
  const confirmed = { ...input, previewToken: preview.previewToken, acknowledge: true };
  const archiveOnlyKey = "synthetic-legacy-archive-only";
  const recorded = await decide("commit", confirmed, archiveOnlyKey);
  expect(recorded).toMatchObject({ exitCode: 0, result: {
    decision: { action: "archive_only", checkpoint: null }, review: { outcome: "archive_only" },
  } });
  const archiveOnly = await show();
  const reopen = { action: "reopen", expected: (archiveOnly.result as ArchiveReview).expected };
  const reopening = (await decide("preview", reopen)).result as { previewToken: string };
  expect(await decide("commit", { ...reopen, previewToken: reopening.previewToken, acknowledge: true }, "synthetic-legacy-reopen"))
    .toMatchObject({ exitCode: 0, result: { decision: { action: "reopen", checkpoint: null }, review: { outcome: "needs_review" } } });
  expect(await decide("commit", confirmed, archiveOnlyKey)).toEqual(recorded);
  expect(await decide("commit", confirmed, "synthetic-stale-legacy-review"))
    .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } } });
  expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", archiveOnlyKey]))
    .toMatchObject({ exitCode: 0, result: { items: [{ operation: "archive_review.archive_only", outcome: recorded.result }] } });
});

it("keeps Archive Review available when its stored boundary evidence is incomplete", async () => {
  const cli = fixture();
  const [archive] = seedCatalogReviewQueue(cli, 1);
  const id = archive!.id;
  withEvidenceGuardsDisabled(cli.databasePath, (db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare("UPDATE original_disc_archives SET boundary_reported_size_bytes = 4096 WHERE id = ?").run(id);
  });
  expect(await cli.run(["archive-review", "show", id])).toMatchObject({ exitCode: 0, result: {
    archive: { id, boundaryEvidence: null, boundaryEvidenceUnavailable: true },
  } });
  expect(await cli.run(["archive-review", "history", id, "--collection", "legacy-selections"]))
    .toMatchObject({ exitCode: 0, result: { items: [] } });
});

it("binds decision previews to the saved checkpoint and replays a committed choice after it changes", async () => {
  const cli = fixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(cli, [
    { startLba: 24, sectorCount: 2, classification: "skipped_untested" },
  ], false, true);
  withEvidenceGuardsDisabled(cli.databasePath, (db) => {
    db.prepare("UPDATE original_disc_archives SET catalog_review_outcome = 'needs_review', catalog_reviewed_at = NULL WHERE id = ?").run(archive.id);
    db.prepare("UPDATE archive_recoveries SET status = 'running' WHERE original_disc_archive_id = ?").run(archive.id);
  });
  withEvidenceGuardsDisabled(cli.databasePath, (db) => {
    const assessmentId = `dvd-structural-assessment:${"f".repeat(64)}`;
    db.prepare(`INSERT INTO dvd_structural_assessments (
      id, original_disc_archive_id, manifest_id, manifest_revision, manifest_digest, accepted_end_lba_exclusive, policy_version,
      validity, findings, created_at
    ) VALUES (?, ?, ?, 1, ?, ?, 'dvd-structural-assessment-v1', 'unknown', '[{},{},{}]', 1)`)
      .run(assessmentId, archive.id, manifest.id, manifest.manifestDigest, manifest.acceptedEndLbaExclusive);
    db.prepare(`INSERT INTO dvd_structural_check_attempts (
      original_disc_archive_id, manifest_id, manifest_revision, manifest_digest, accepted_end_lba_exclusive,
      outcome, assessment_id, findings, created_at
    ) VALUES (?, ?, 1, ?, ?, 'completed', ?, '[{},{},{}]', 1)`)
      .run(archive.id, manifest.id, manifest.manifestDigest, manifest.acceptedEndLbaExclusive, assessmentId);
  });
  const run = (verb: string, ...flags: string[]) => cli.run(["archive-review", verb, archive.id, ...flags]);
  expect(await run("show")).toMatchObject({
    exitCode: 0, result: {
      evidence: { checkpoint: { revision: 1 }, structuralAssessment: {
        state: "unavailable", unavailableReasons: [{ code: "SAVED_EVIDENCE_INVALID" }],
      } },
      actions: expect.arrayContaining([expect.objectContaining({ action: "accept_title_damage", available: false,
        reasons: [expect.objectContaining({ code: "SAVED_EVIDENCE_INVALID" })] })]),
      recovery: { status: "running" },
    },
  });
  const source = async () => (await run("show")).result as { expected: unknown };
  expect(await run("preview", "--json", JSON.stringify({ action: "accept_title_damage", operator: "Synthetic reviewer",
    expected: (await source()).expected }))).toMatchObject({ exitCode: 0, result: {
    previewToken: null, blockingReasons: [{ code: "SAVED_EVIDENCE_INVALID" }],
  } });
  const preview = async (action: string, expected: unknown) =>
    run("preview", "--json", JSON.stringify({ action, expected }));
  expect(await preview("archive_only", (await source()).expected)).toMatchObject({
    exitCode: 0, result: { previewToken: null, blockingReasons: [{ code: "RECOVERY_ACTIVE" }] },
  });
  withEvidenceGuardsDisabled(cli.databasePath, (db) => {
    db.prepare("UPDATE archive_recoveries SET status = 'completed' WHERE original_disc_archive_id = ?").run(archive.id);
  });
  async function review(action: string) {
    const { expected } = await source();
    const result = await preview(action, expected);
    expect(result).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), blockingReasons: [] } });
    return { action, expected, previewToken: (result.result as { previewToken: string }).previewToken, acknowledge: true };
  }
  const archiveOnly = await review("archive_only");
  const commit = (input: typeof archiveOnly, key: string) => run("commit", "--key", key, "--json", JSON.stringify(input));
  expect(await commit({ ...archiveOnly, acknowledge: false }, "synthetic-unconfirmed")).toMatchObject({
    exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
  });
  const recorded = await commit(archiveOnly, "synthetic-archive-only");
  expect(recorded).toMatchObject({
    exitCode: 0, result: { decision: { action: "archive_only", checkpoint: { manifestId: manifest.id, revision: 1 } }, review: { outcome: "archive_only" } },
  });
  const priorReopen = await review("reopen");
  const next = advanceCommittedArchiveEvidence(cli, manifest, { publishFilesystemCheckpoint: true });
  expect(await commit(priorReopen, "synthetic-stale-reopen")).toMatchObject({
    exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW", affectedIds: { originalDiscArchiveId: archive.id }, current: { checkpoint: { revision: 2 } } } },
  });
  expect(await commit(archiveOnly, "synthetic-archive-only")).toEqual(recorded);
  const reopen = await review("reopen");
  expect(await commit(reopen, "synthetic-archive-only")).toMatchObject({
    exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } },
  });
  expect(await commit(reopen, "synthetic-reopen")).toMatchObject({
    exitCode: 0, result: { decision: { action: "reopen", checkpoint: { revision: 2 } }, review: { outcome: "needs_review" } },
  });
  expect(await run("history", "--collection", "decisions")).toMatchObject({
    exitCode: 0, result: { items: [{ revision: 2, decision: { choice: "reopen" } }, { revision: 1, decision: { choice: "archive_only" } }] },
  });
  const first = await run("history", "--limit", "1");
  expect(first).toMatchObject({ exitCode: 0, result: {
    count: 2, items: [{ id: next.id, current: true }], nextCursor: expect.any(String),
  } });
  const cursor = (first.result as { nextCursor: string }).nextCursor;
  expect(await run("history", "--limit", "1", "--cursor", cursor)).toMatchObject({
    exitCode: 0, result: { items: [{ id: manifest.id, current: false }] },
  });
  expect(await run("damage", "--collection", "source-ranges", "--history-id", manifest.id)).toMatchObject({
    exitCode: 0, result: { scope: "recorded", current: false, items: [{ startLba: 24, sectorCount: 2, classification: "skipped_untested" }] },
  });
});

it("lists matching saved archives with stable, filter-bound pagination", async () => {
  const cli = fixture();
  const [older, newer, latest] = seedCatalogReviewQueue(cli, 3);
  expect(await cli.run(["archive-review", "show"])).toMatchObject({
    exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } },
  });
  expect(await cli.run(["archive-review", "list", "--limit", "100"])).toMatchObject({
    exitCode: 0, result: { count: 3, items: [{ id: latest!.id }, { id: newer!.id }, { id: older!.id }] },
  });
  const head = await cli.run(["archive-review", "list", "--query", "synthetic review", "--limit", "1"]);
  expect(head).toMatchObject({ exitCode: 0, result: {
    view: "needs_review", count: 3, items: [{ id: latest!.id }], nextCursor: expect.any(String),
  } });
  const { nextCursor } = head.result as { nextCursor: string };
  expect(await cli.run(["archive-review", "list", "--query", "synthetic review", "--limit", "1", "--cursor", nextCursor])).toMatchObject({
    exitCode: 0, result: { items: [{ id: newer!.id }], nextCursor: expect.any(String) },
  });
  expect(await cli.run(["archive-review", "list", "--view", "reviewed", "--cursor", nextCursor])).toMatchObject({
    exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
  });

  const access = cli.openAccess();
  try {
    access.catalog.completeCatalogReview(older!.id, older!.updatedAt, "archive_only");
    expect(await cli.run(["archive-review", "list", "--query", "synthetic review", "--cursor", nextCursor])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR", current: { revision: expect.any(String) } } },
    });
    access.catalog.completeCatalogReview(newer!.id, newer!.updatedAt, "archive_only");
    access.catalog.completeCatalogReview(latest!.id, latest!.updatedAt, "archive_only");
    const reviewed = await cli.run(["archive-review", "list", "--view", "reviewed", "--limit", "2"]);
    expect(reviewed).toMatchObject({
      exitCode: 0, result: { items: [{ id: latest!.id }, { id: newer!.id }], nextCursor: expect.any(String) },
    });
    const next = (reviewed.result as { nextCursor: string }).nextCursor;
    expect(await cli.run(["archive-review", "list", "--view", "reviewed", "--limit", "2", "--cursor", next])).toMatchObject({
      exitCode: 0, result: { items: [{ id: older!.id }] },
    });
  } finally {
    access.close();
  }
});

it("keeps the saved source readable while its linked Disc Catalog is drafted and completed", async () => {
  const cli = fixture();
  const access = cli.openAccess();
  try {
    const { inspection, disc } = inspectSyntheticDvd(access, { driveName: "archive-review-draft", volumeLabel: "SYNTHETIC_REVIEW_DRAFT" });
    const id = inspection.discRecordId!;
    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-review-identification", expectedDecisionRevision: 0,
      identity: { kind: "movie", title: "Synthetic Feature", seasonNumber: null },
    });
    const submitted = await cli.run(["submit-archive-request", "--key", "synthetic-review-request", "--detected-disc-id", disc.id]);
    expect(submitted.exitCode).toBe(0);
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
    const job = access.archiveJobs.publish(claim, {
      archivePath: join(cli.originalsLibraryPath, "synthetic-review-draft.iso"),
      sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    const archiveId = job.originalDiscArchiveId!;
    const read = () => cli.run(["archive-review", "show", archiveId]);
    expect(await read()).toMatchObject({ exitCode: 0, result: { association: { state: "linked", discRecordId: id }, cataloging: { state: "missing" } } });

    const catalog = access.discCatalog.read(id);
    const input = {
      discRecordId: id, kind: "movie",
      edits: [{ action: "dismiss", layoutTitleId: catalog.layout!.titles[0]!.layoutTitleId, reason: "Synthetic sample" }],
    } as const;
    const draft = access.discCatalog.save({
      ...input, subject: { create: { title: "Synthetic Feature" } },
      expected: catalog.expected, mutationKey: "synthetic-review-draft", intent: "save_draft",
    });
    expect(await read()).toMatchObject({ exitCode: 0, result: {
      archive: { id: archiveId, integrity: "clean_read" },
      cataloging: { state: "draft", draftRevisionId: draft.draft!.id, completedRevisionId: null },
      binding: { state: "unresolved" }, evidence: { checkpoint: null },
    } });
    const completed = access.discCatalog.save({
      ...input, expected: draft.expected, mutationKey: "synthetic-review-complete", intent: "complete",
    });
    expect(await read()).toMatchObject({ exitCode: 0, result: {
      archive: { id: archiveId, integrity: "clean_read" },
      cataloging: { state: "completed", completedRevisionId: completed.completed!.id, reasons: [] },
      binding: { state: "unresolved", reasons: [{ code: "PLAYBACK_BINDING_UNRESOLVED" }] },
      evidence: { checkpoint: null },
    } });
    access.discIdentification.save({
      discRecordId: id, mutationKey: "synthetic-review-correct-identification",
      expectedDecisionRevision: completed.identification.decisionRevision,
      identity: { kind: "movie", title: "Synthetic Corrected Feature", seasonNumber: null },
    });
    expect(await read()).toMatchObject({ exitCode: 0, result: {
      archive: { id: archiveId },
      cataloging: { state: "needs_mapping_review", completedRevisionId: completed.completed!.id,
        reasons: [{ code: "MAPPING_REVIEW_REQUIRED" }] },
      binding: { state: "unresolved" },
    } });
  } finally {
    access.close();
  }
});
