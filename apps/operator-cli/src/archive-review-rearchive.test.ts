import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ArchiveReview } from "@rip-dvd/application";
import type { EncodeJobId, OriginalDiscArchiveId } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { correctMoviePlayback, encodePairArgs, saveFreshSource, seedReviewedMovieEncoding } from "./archive-playback.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

async function workflow(cli: ReturnType<typeof createOperatorWorkflowFixture>, source: OriginalDiscArchiveId, fresh: OriginalDiscArchiveId) {
  const show = async (id = fresh) => {
    const result = await cli.run(["archive-review", "show", id]);
    expect(result).toMatchObject({ exitCode: 0 });
    return result.result as ArchiveReview;
  };
  const decision = (verb: "preview" | "commit", json: object, key?: string) => cli.run([
    "archive-review", verb, fresh, "--json", JSON.stringify(json), ...(key ? ["--key", key] : []),
  ]);
  const freshReview = await show();
  const binding = freshReview.binding.items[0]!;
  const scope = { sourceArchiveId: source, expected: { prior: (await show(source)).expected, fresh: freshReview.expected } };
  const plan = { ...scope, action: "save_rearchive_plan", bindings: [{ mappingId: binding.mapping.mappingId, playback: binding.playback }] };
  async function preview(input: object) {
    const result = await decision("preview", input);
    expect(result).toMatchObject({ exitCode: 0, result: { blockingReasons: [], previewToken: expect.any(String) } });
    return { ...input, previewToken: (result.result as { previewToken: string }).previewToken, acknowledge: true };
  }
  async function savePlan() {
    const input = await preview(plan);
    const saved = await decision("commit", input, "synthetic-rearchive-plan");
    expect(saved).toMatchObject({ exitCode: 0, result: { plan: { revision: expect.any(String) } } });
    expect(await decision("commit", input, "synthetic-rearchive-plan")).toEqual(saved);
    const planRevision = (saved.result as { plan: { revision: string } }).plan.revision;
    return { ...scope, action: "accept_rearchive", planRevision, replacementEncodes: [] };
  }
  return { plan, binding, show, decision, preview, savePlan };
}

it("keeps the prior source eligible until the saved plan is explicitly accepted", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, profile, pair, movie } = await seedReviewedMovieEncoding(cli);
  try {
    const unmatchedSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 } });
    const currentArchive = access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!;
    access.catalog.completeCatalogReview(archive.id, currentArchive.updatedAt, "reviewed_with_selections");
    const legacyProfile = access.encodingProfiles.create({ key: "synthetic-legacy-reservation", displayName: "Synthetic legacy DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const unmatchedOutput = join(cli.mediaLibraryPath, "synthetic-unmatched.mkv");
    access.encodeJobs.enqueue({ discSelectionId: unmatchedSelection.id, encodingProfileId: legacyProfile.id, outputPath: unmatchedOutput });
    const unmatchedFailure = access.encodeJobs.fail(access.encodeJobs.claimNext("synthetic-legacy-worker")!, "Synthetic legacy failure");

    const freshId = await saveFreshSource(cli, access, archive.id);
    const { plan, binding, show, decision, preview, savePlan } = await workflow(cli, archive.id, freshId);
    const queue = () => cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    const failedOutput = join(cli.mediaLibraryPath, "synthetic-failed.mkv");
    const priorEncode = await cli.run(["encode-enqueue", "--key", "synthetic-prior-failure", "--encoding-profile-id", profile.id,
      "--output-path", failedOutput, ...encodePairArgs(pair)]);
    expect(priorEncode.exitCode).toBe(0);
    const failed = access.encodeJobs.fail(access.encodeJobs.claimNext("synthetic-failed-worker")!, "Synthetic failure");
    const firstSave = await preview(plan);
    const acceptance = await savePlan();
    expect(await decision("commit", firstSave, "synthetic-competing-plan-save"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_REARCHIVE_PLAN" } } });
    expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [pair] } });
    expect(await show()).toMatchObject({ rearchive: { planCurrent: true, decision: null } });
    expect(await decision("preview", acceptance)).toMatchObject({ exitCode: 0, result: {
      work: {
        failedOutputReservationsToRelease: expect.arrayContaining([failed.id, unmatchedFailure.id]),
        availableReplacements: [{ predecessorEncodeJobId: failed.id }],
      },
    } });
    const commit = await preview(acceptance);
    expect(await decision("commit", { ...commit, acknowledge: false }, "synthetic-unconfirmed")).toMatchObject({ exitCode: 2 });
    const accepted = await decision("commit", commit, "synthetic-rearchive-accept");
    expect(accepted).toMatchObject({ exitCode: 0, result: { decision: { sourceArchiveId: archive.id, freshArchiveId: freshId, replacementEncodeJobs: [] } } });
    expect(await decision("commit", commit, "synthetic-rearchive-accept")).toEqual(accepted);
    const { decision: { id: decisionId } } = accepted.result as { decision: { id: string } };
    for (const id of [archive.id, freshId]) {
      expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", decisionId]))
        .toMatchObject({ exitCode: 0, result: { items: [{ operation: "archive_review.accept_rearchive" }] } });
    }
    expect(await decision("commit", { ...commit, planRevision: "a".repeat(64) }, "synthetic-rearchive-accept"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [{ bindingId: binding.id }] } });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-use-released-path", "--encoding-profile-id", profile.id,
      "--output-path", failedOutput, ...encodePairArgs({ ...pair, bindingId: binding.id })])).toMatchObject({ exitCode: 0 });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-use-unmatched-path", "--encoding-profile-id", legacyProfile.id,
      "--output-path", unmatchedOutput, ...encodePairArgs({ ...pair, bindingId: binding.id })])).toMatchObject({ exitCode: 0 });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-block-retired-source", "--encoding-profile-id", profile.id,
      "--output-path", join(cli.mediaLibraryPath, "retired.mkv"), ...encodePairArgs(pair)]))
      .toMatchObject({ exitCode: 2, result: { error: { code: "REARCHIVE_SOURCE_SUPERSEDED" } } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("blocks corrected replacements from a source retired by Re-archive Acceptance", async () => {
  const cli = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(cli);
  const { access, archive, pairArgs, profile } = seeded;
  try {
    const outputPath = join(cli.mediaLibraryPath, "synthetic-retired-source.mkv");
    const queued = await cli.run(["encode-enqueue", "--key", "synthetic-retired-source-original", "--encoding-profile-id", profile.id,
      "--output-path", outputPath, ...pairArgs]);
    expect(queued).toMatchObject({ exitCode: 0 });
    const predecessor = access.encodeJobs.complete(access.encodeJobs.claimNext("synthetic-retired-worker")!);
    const freshId = await saveFreshSource(cli, access, archive.id);
    const { decision, preview, savePlan, show } = await workflow(cli, archive.id, freshId);
    const acceptance = await preview(await savePlan());
    expect(await decision("commit", acceptance, "synthetic-retire-source")).toMatchObject({ exitCode: 0 });
    const corrected = await correctMoviePlayback(cli, seeded);
    const retired = await show(archive.id);
    const replacement = { action: "queue_replacements", expected: retired.expected, replacementEncodes: [{
      predecessorEncodeJobId: predecessor.id, bindingId: corrected.bindingId, encodingProfileId: profile.id, outputPath,
    }] };
    const retirementReasons = [expect.objectContaining({ code: "REARCHIVE_SOURCE_SUPERSEDED" })];
    expect(await cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(replacement)]))
      .toMatchObject({ exitCode: 0, result: { previewToken: null, blockingReasons: retirementReasons } });
    expect(retired).toMatchObject({ legacySourceReview: { replacementChoices: [] }, actions: expect.arrayContaining([
      expect.objectContaining({ action: "confirm_legacy_review", available: false, reasons: retirementReasons }),
      expect.objectContaining({ action: "queue_replacements", available: false, reasons: retirementReasons }),
    ]) });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "encode-jobs"]))
      .toMatchObject({ exitCode: 0, result: { count: 1, items: [{ id: predecessor.id }] } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("queues only explicitly reviewed replacements and preserves the original jobs and published bytes", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, profile, pairArgs, selection, pair } = await seedReviewedMovieEncoding(cli);
  try {
    async function enqueue(suffix: string, encodingProfileId: string) {
      const outputPath = join(cli.mediaLibraryPath, `synthetic-${suffix}.mkv`);
      const queued = await cli.run(["encode-enqueue", "--key", `synthetic-${suffix}`, "--encoding-profile-id", encodingProfileId,
        "--output-path", outputPath, ...pairArgs]);
      expect(queued).toMatchObject({ exitCode: 0 });
      return { id: (queued.result as { job: { id: EncodeJobId } }).job.id, outputPath };
    }
    function otherProfile(suffix: string) {
      return access.encodingProfiles.create({
        key: `synthetic-rearchive-profile-${suffix}`, displayName: `Synthetic ${suffix}`,
        mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" },
      });
    }
    const historical = await enqueue("keep-published", profile.id);
    const first = access.encodeJobs.claimNext("synthetic-publisher")!;
    writeFileSync(historical.outputPath, "Synthetic original output");
    access.encodeJobs.complete(first);

    const omitted = await enqueue("omitted", otherProfile("omitted").id);
    const second = access.encodeJobs.claimNext("synthetic-publisher")!;
    writeFileSync(omitted.outputPath, "Synthetic omitted output");
    access.encodeJobs.complete(second);

    const freshId = await saveFreshSource(cli, access, archive.id);
    const { binding, decision, preview, savePlan } = await workflow(cli, archive.id, freshId);
    const acceptance = await savePlan();
    const selected = { ...acceptance, replacementEncodes: [{
      predecessorEncodeJobId: historical.id, bindingId: binding.id, encodingProfileId: profile.id, outputPath: historical.outputPath,
    }] };
    const unrelatedBinding = { ...selected, replacementEncodes: selected.replacementEncodes.map((job) => ({ ...job, bindingId: pair.bindingId })) };
    expect(await decision("preview", unrelatedBinding)).toMatchObject({ exitCode: 0, result: { previewToken: null,
      blockingReasons: [expect.objectContaining({ code: "REARCHIVE_REPLACEMENT_UNAVAILABLE" })],
    } });
    const initial = await preview(selected);
    const runningProfile = otherProfile("late");
    const affected = await enqueue("late", runningProfile.id);
    const running = access.encodeJobs.claimNext("synthetic-running-predecessor")!;
    expect(running.id).toBe(affected.id);
    expect(await decision("commit", initial, "synthetic-stale-acceptance"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_REARCHIVE_PLAN" } } });

    const withRunning = { ...selected, replacementEncodes: [...selected.replacementEncodes, {
      predecessorEncodeJobId: affected.id, bindingId: binding.id, encodingProfileId: runningProfile.id, outputPath: affected.outputPath,
    }] };
    expect(await decision("preview", withRunning)).toMatchObject({ exitCode: 0, result: { work: {
      availableReplacements: expect.arrayContaining([expect.objectContaining({ predecessorEncodeJobId: affected.id, ready: false })]),
    } } });
    const commit = await preview(withRunning);
    const accepted = await decision("commit", commit, "synthetic-replace-selected");
    expect(accepted).toMatchObject({ exitCode: 0, result: { decision: {
      affectedEncodeJobs: [{ id: affected.id, status: "cancellation_requested" }],
      replacementEncodeJobs: [
        { predecessorEncodeJobId: historical.id, bindingId: binding.id },
        { predecessorEncodeJobId: affected.id, bindingId: binding.id },
      ],
    } } });
    expect(await decision("commit", commit, "synthetic-replace-selected")).toEqual(accepted);
    expect(await cli.run(["archive-review", "commit", freshId, "--key", "synthetic-replace-selected", "--json", JSON.stringify(commit)],
      undefined, undefined, { mediaLibraryPath: () => join(cli.mediaLibraryPath, "relocated") })).toEqual(accepted);
    const [publishedSuccessor, runningSuccessor] =
      (accepted.result as { decision: { replacementEncodeJobs: { id: EncodeJobId }[] } }).decision.replacementEncodeJobs;
    const id = publishedSuccessor!.id;
    const job = (jobId: EncodeJobId) => cli.run(["inspect", "encode-jobs", jobId]);
    expect(await job(id)).toMatchObject({ exitCode: 0, result: { item: {
      status: "queued", predecessorEncodeJobId: historical.id, replaceExistingOutput: true,
      catalogBinding: { bindingId: binding.id, completedRevisionId: pair.completedRevisionId },
    } } });
    expect(await job(runningSuccessor!.id)).toMatchObject({ exitCode: 0, result: { item: {
      status: "queued", predecessorEncodeJobId: affected.id, replaceExistingOutput: false,
    } } });
    expect(access.encodeJobs.claimNext("synthetic-replacement-worker")?.id).toBe(id);
    expect(access.encodeJobs.claimNext("synthetic-other-replacement-worker")).toBeNull();
    for (const original of [historical, omitted]) {
      expect(await job(original.id)).toMatchObject({ exitCode: 0, result: { item: {
        status: "completed", discSelectionId: selection.id, catalogBinding: pair,
      } } });
    }
    expect(readFileSync(historical.outputPath, "utf8")).toBe("Synthetic original output");
    expect(readFileSync(omitted.outputPath, "utf8")).toBe("Synthetic omitted output");
  } finally {
    access.close();
    cli.dispose();
  }
});

it("rejects a stale plan and keeps the closed DVD evidence format blocked with an empty replacement list", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, profile, pair } = await seedReviewedMovieEncoding(cli);
  try {
    const freshId = await saveFreshSource(cli, access, archive.id);
    const { show, decision, preview, savePlan } = await workflow(cli, archive.id, freshId);
    const acceptance = await savePlan();
    const commit = await preview(acceptance);
    withEvidenceGuardsDisabled(cli.databasePath, (database) => {
      database.prepare("UPDATE archive_jobs SET evidence_format = 'dvd-recovery-evidence-v1' WHERE original_disc_archive_id = ?")
        .run(freshId);
    });
    const blocker = expect.objectContaining({ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE" });
    expect(await decision("preview", acceptance)).toMatchObject({
      exitCode: 0, result: { previewToken: null, blockingReasons: expect.arrayContaining([blocker]) },
    });
    expect(await decision("commit", commit, "synthetic-blocked-format"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_REARCHIVE_PLAN", reasons: expect.arrayContaining([blocker]) } } });
    expect(await show()).toMatchObject({ rearchive: { planCurrent: false, decision: null } });
    expect(await cli.run(["encode-queue", "--encoding-profile-id", profile.id]))
      .toMatchObject({ exitCode: 0, result: { selections: [pair] } });
  } finally {
    access.close();
    cli.dispose();
  }
});
