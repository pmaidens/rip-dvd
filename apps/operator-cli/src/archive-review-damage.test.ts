import { join } from "node:path";
import { createArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { seedArchiveDamageReview } from "./archive-playback.test-support.js";
import { seedDamagePreview } from "./damage-preview.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("accepts damage for the reviewed binding without a legacy Disc Selection and retains the decision after Recovery", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, manifest, items } = await seedArchiveDamageReview(cli);
  try {
    const run = (verb: string, ...args: string[]) => cli.run(["archive-review", verb, archive.id, ...args]);
    const shown = await run("show");
    expect(shown).toMatchObject({ exitCode: 0, result: { actions: expect.arrayContaining([
      expect.objectContaining({ action: "accept_title_damage", available: true }),
      expect.objectContaining({ action: "withdraw_title_damage", available: false,
        reasons: [expect.objectContaining({ code: "ACCEPTANCE_NOT_RECORDED" })] }),
    ]) } });
    const excluded = items.find((item) => item.observation.displayTitleNumber === 2)!;
    const request = {
      action: "accept_title_damage", expected: (shown.result as { expected: unknown }).expected,
      operator: "Synthetic operator", excludedTitleIdentityIds: [excluded.titleIdentityId],
    };
    expect(await run("preview", "--json", JSON.stringify({ ...request, expected: {
      ...(request.expected as object), completedRevisionId: "synthetic-older-catalog",
    } }))).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    const preview = await run("preview", "--json", JSON.stringify(request));
    expect(preview).toMatchObject({ exitCode: 0, result: {
      action: "accept_title_damage", requiresAcknowledgement: true, previewToken: expect.any(String), blockingReasons: [],
    } });
    const { previewToken, evidence } = preview.result as { previewToken: string; evidence: unknown };
    const commit = (key: string, damageAcknowledgement: boolean) => run("commit", "--key", key, "--json", JSON.stringify({
      ...request, previewToken, evidence, acknowledge: true, damageAcknowledgement,
    }));
    expect(await commit("synthetic-missing-ack", false)).toMatchObject({ exitCode: 2 });
    const ownership = createArchiveImageOwnership();
    await ownership.withWriter({ archiveId: archive.id, imagePath: archive.archivePath,
      originalsLibraryPath: cli.originalsLibraryPath, signal: new AbortController().signal, async task() {
        expect(await commit("synthetic-ownership-guard", true)).toMatchObject({
          exitCode: 2, result: { error: { code: "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE" } },
        });
      } });
    const accepted = await commit("synthetic-archive-damage", true);
    expect(accepted).toMatchObject({ exitCode: 0, result: { decision: {
      decision: "accepted", reviewSetIdentity: expect.any(String), excludedTitleIdentityIds: [excluded.titleIdentityId],
      snapshot: { damageAcknowledgement: true, archiveReview: { expected: { checkpoint: { manifestId: manifest.id } },
        bindings: expect.arrayContaining([expect.objectContaining({ playback: expect.objectContaining({ titleNumber: 1, effectiveAngle: 1 }) })]) },
        reviewedContent: [{ sourceIdentity: { displayTitleNumber: 1 } }] },
    } } });
    const { decision } = accepted.result as { decision: { id: string } };
    expect(await run("show")).toMatchObject({ result: { binding: { reviewEvidence: { titleDamage: {
      state: "accepted", currentDecisionId: decision.id,
    } } } } });

    const stalePreview = await run("preview", "--json", JSON.stringify(request));
    expect(stalePreview.exitCode).toBe(0);
    await advanceCommittedArchiveEvidence(cli, manifest);
    expect(await run("commit", "--key", "synthetic-stale-archive-damage", "--json", JSON.stringify({
      ...request, previewToken: (stalePreview.result as { previewToken: string }).previewToken,
      evidence: (stalePreview.result as { evidence: unknown }).evidence,
      acknowledge: true, damageAcknowledgement: true,
    }))).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } } });
    expect(await commit("synthetic-archive-damage", true)).toEqual(accepted);
    expect(await run("history", "--collection", "decisions", "--history-id", decision.id)).toMatchObject({
      exitCode: 0, result: { count: 1, items: [{ id: decision.id, current: false, decision: { decision: "accepted" } }] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("checks the original acceptance and the reviewed queue and claim impact on withdrawal", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, selection, extraSelection, items } = await seedArchiveDamageReview(cli, {
    legacyMainFeature: true, legacyExtra: true, twoMainFeatures: true,
  });
  try {
    const profile = access.encodingProfiles.create({ key: "synthetic-withdrawal-profile", displayName: "Synthetic profile",
      mediaDomain: "dvd_video", settings: { preset: "Fast 1080p30", container: "mkv" } });
    const jobId = "synthetic-damage-withdrawal-job";
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare(`INSERT INTO encode_jobs (id, disc_selection_id, encoding_profile_id, output_path, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', 1, 1)`).run(jobId, selection!.id, profile.id, join(cli.mediaLibraryPath, "synthetic-output.mkv"));
      db.exec(`WITH RECURSIVE sequence(value) AS (
        VALUES (1) UNION ALL SELECT value + 1 FROM sequence WHERE value < 4097
      ) INSERT INTO encoding_profiles (id, key, display_name, media_domain, version, is_active, settings, created_at, updated_at)
        SELECT printf('synthetic-excluded-profile-%04d', value), printf('synthetic-excluded-profile-%04d', value),
          'Synthetic excluded profile', 'dvd_video', 1, 0, '{"preset":"Fast 480p30"}', 1, 1 FROM sequence`);
      db.prepare(`INSERT INTO encode_jobs (id, disc_selection_id, encoding_profile_id, output_path, status, created_at, updated_at)
        SELECT 'synthetic-job-' || id, ?, id, ? || '/' || id || '.mkv', 'queued', 1, 1
        FROM encoding_profiles WHERE key LIKE 'synthetic-excluded-profile-%'`).run(extraSelection!.id, cli.mediaLibraryPath);
    });
    const { result } = await cli.run(["archive-review", "show", archive.id]);
    const expected = (result as { expected: unknown }).expected;
    const run = (verb: string, input: object, key?: string) => cli.run(["archive-review", verb, archive.id,
      "--json", JSON.stringify(input), ...(key ? ["--key", key] : [])]);
    const common = { expected, operator: "Synthetic reviewer" };
    const { binding: { items: bindings } } = result as { binding: { items: { id: string; playback: { titleNumber: number; titleIdentityId: string } }[] } };
    const mainFeatureResolutions = bindings.map(({ id, playback }) => ({ bindingId: id, titleIdentityId: playback.titleIdentityId }));
    const ambiguous = await run("preview", { ...common, action: "accept_title_damage", mainFeatureResolutions });
    expect(ambiguous).toMatchObject({ exitCode: 0, result: { previewToken: null,
      blockingReasons: [{ code: "MAIN_FEATURE_RESOLUTION_AMBIGUOUS" }] } });
    const excludedTitleIdentityIds = [items.find(({ observation }) => observation.displayTitleNumber === 2)!.titleIdentityId];
    const firstPreview = await run("preview", { ...common, action: "accept_title_damage", excludedTitleIdentityIds });
    expect(firstPreview).toMatchObject({ exitCode: 0, result: { previewToken: null,
      blockingReasons: [{ code: "MAIN_FEATURE_RESOLUTION_REQUIRED" }] } });
    const main = bindings.find(({ playback }) => playback.titleNumber === 1)!;
    const request = { ...common, action: "accept_title_damage", excludedTitleIdentityIds,
      mainFeatureResolutions: [{ bindingId: main.id, titleIdentityId: main.playback.titleIdentityId }] };
    const preview = await run("preview", request);
    expect(preview).toMatchObject({ exitCode: 0, result: { affectedWork: [{ id: jobId, status: "queued" }] } });
    const { previewToken, evidence } = preview.result as { previewToken: string; evidence: unknown };
    const receipt = await run("commit", { ...request, previewToken, evidence, acknowledge: true, damageAcknowledgement: true },
      "synthetic-accepted-before-withdrawal");
    expect(receipt).toMatchObject({ exitCode: 0, result: { decision: { decision: "accepted" } } });
    const { decision: accepted } = receipt.result as { decision: { id: string } };
    const withdrawal = { ...common, action: "withdraw_title_damage", acceptedDecisionId: accepted.id };
    const wrong = await run("preview", { ...withdrawal, acceptedDecisionId: "synthetic-other-decision" });
    expect(wrong).toMatchObject({ exitCode: 0, result: { previewToken: null, blockingReasons: [{ code: "ACCEPTANCE_CHANGED" }] } });
    const old = await run("preview", withdrawal);
    expect(old).toMatchObject({ exitCode: 0, result: { affectedWork: [{ id: jobId, status: "queued" }] } });
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare(`UPDATE encode_jobs SET status = 'running', claim_token = 'synthetic-claim', claimed_by = 'synthetic-worker',
        claimed_at = 2, started_at = 2, updated_at = 2 WHERE id = ?`).run(jobId);
    });
    const commit = (plan: typeof old, mutationKey: string) => run("commit", { ...withdrawal, acknowledge: true,
      previewToken: (plan.result as { previewToken: string }).previewToken }, mutationKey);
    expect(await commit(old, "synthetic-stale-withdrawal")).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } } });
    const current = await run("preview", withdrawal);
    expect(current).toMatchObject({ exitCode: 0, result: { affectedWork: [{ id: jobId, status: "running" }] } });
    const withdrawn = await commit(current, "synthetic-recorded-withdrawal");
    expect(withdrawn).toMatchObject({ exitCode: 0, result: { decision: { decision: "withdrawn", acceptedDecisionId: accepted.id },
      affectedWork: [{ id: jobId, status: "running" }] } });
    expect(await commit(current, "synthetic-recorded-withdrawal")).toEqual(withdrawn);
    expect(await run("preview", withdrawal)).toMatchObject({ exitCode: 0, result: { previewToken: null,
      blockingReasons: [{ code: "ACCEPTANCE_WITHDRAWN" }] } });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "decisions", "--disc-selection-id", selection!.id]))
      .toMatchObject({ exitCode: 0, result: { count: 2, items: [{ decision: { decision: "withdrawn" } }, { id: accepted.id }] } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("finds the canonical Damage Preview request after its reviewed checkpoint advances", async () => {
  const cli = createOperatorWorkflowFixture();
  try {
    const { archive, manifest, input } = await seedDamagePreview(cli);
    const preflight = await cli.run(["damage-preview", "availability", archive.id, "--json", JSON.stringify(input)]);
    const { preflightToken } = preflight.result as { preflightToken: string };
    const requested = await cli.run(["damage-preview", "request", archive.id, "--key", "synthetic-archive-review-preview",
      "--json", JSON.stringify({ selection: input, preflightToken })]);
    expect(requested).toMatchObject({ exitCode: 0, result: { id: expect.any(String) } });
    const { id } = requested.result as { id: string };
    const history = () => cli.run(["archive-review", "history", archive.id, "--collection", "damage-previews", "--history-id", id]);
    expect(await history()).toMatchObject({ exitCode: 0, result: { count: 1, items: [{ id, revision: 1, current: true }] } });
    await advanceCommittedArchiveEvidence(cli, manifest, { publishFilesystemCheckpoint: true });
    expect(await history()).toMatchObject({ exitCode: 0, result: { items: [{ id, revision: 1, current: false }] } });
    expect(await cli.run(["damage-preview", "inspect", id])).toMatchObject({ exitCode: 0, result: { id,
      provenance: { checkpoint: { manifestId: manifest.id } } } });
  } finally {
    cli.dispose();
  }
});

it("blocks damage decisions while a stopped Recovery has pending checkpoint reconciliation", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive } = await seedArchiveDamageReview(cli);
  try {
    const run = (verb: string, ...args: string[]) => cli.run(["archive-review", verb, archive.id, ...args]);
    const { result } = await run("show");
    const common = { expected: (result as { expected: unknown }).expected, operator: "Synthetic reviewer" };
    const request = { ...common, action: "accept_title_damage" };
    const preview = await run("preview", "--json", JSON.stringify(request));
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const recovery = access.catalog.findArchiveRecovery(archive.id)!;
    access.dvdRecoveryReconciliations.submit({ archiveRecoveryId: recovery.id, mutationKey: "synthetic-review-reconciliation" });
    const blocker = expect.objectContaining({ code: "CONSISTENCY_FAULT" });
    expect(await run("show")).toMatchObject({ exitCode: 0, result: { actions: expect.arrayContaining([
      expect.objectContaining({ action: "accept_title_damage", available: false, reasons: [blocker] }),
      expect.objectContaining({ action: "withdraw_title_damage", available: false, reasons: [blocker] }),
    ]) } });
    for (const plan of [request, { ...common, action: "withdraw_title_damage", acceptedDecisionId: "synthetic-accepted-decision" }]) {
      expect(await run("preview", "--json", JSON.stringify(plan))).toMatchObject({ exitCode: 0, result: {
        previewToken: null, blockingReasons: [blocker],
      } });
    }
    const { previewToken, evidence } = preview.result as { previewToken: string; evidence: unknown };
    expect(await run("commit", "--key", "synthetic-blocked-by-reconciliation", "--json", JSON.stringify({
      ...request, previewToken, evidence, acknowledge: true, damageAcknowledgement: true,
    }))).toMatchObject({ exitCode: 2, result: { error: { code: "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", reasons: [blocker] } } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("confirms a clean reviewed set without requiring an acknowledgement of damage", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, items } = await seedArchiveDamageReview(cli, { distinctTitleExtents: true });
  try {
    const { result } = await cli.run(["archive-review", "show", archive.id]);
    const clean = { action: "accept_title_damage", expected: (result as { expected: unknown }).expected, operator: "Synthetic reviewer",
      excludedTitleIdentityIds: [items.find(({ observation }) => observation.displayTitleNumber === 2)!.titleIdentityId] };
    const preview = await cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(clean)]);
    expect(preview).toMatchObject({ exitCode: 0, result: { requiresAcknowledgement: true, damageAcknowledgementRequired: false } });
    const { previewToken, evidence } = preview.result as { previewToken: string; evidence: unknown };
    const commit = (acknowledge: boolean) => cli.run(["archive-review", "commit", archive.id, "--key", "synthetic-clean-decision",
      "--json", JSON.stringify({ ...clean, previewToken, evidence, acknowledge })]);
    expect(await commit(false)).toMatchObject({ exitCode: 2 });
    expect(await commit(true)).toMatchObject({ exitCode: 0, result: { decision: { decision: "not_required" } } });
  } finally {
    access.close();
    cli.dispose();
  }
});
