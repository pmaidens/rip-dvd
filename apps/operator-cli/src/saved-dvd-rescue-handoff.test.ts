import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { claimNextEncodeJob } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { completeSyntheticSavedRescueCatalog, createRescueReviewCli, seedSavedDvdRescue, writeSyntheticSavedRescueInspector } from "./saved-dvd-rescue.test-support.js";

it("requires explicit playback binding for equal rescue title metadata and honors approval only on the chosen path", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const originalAudio = { id: 128, languageCode: "en", channels: 2 };
    const alternateAudio = { id: 128, languageCode: "fr", channels: 6 };
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined,
      { titleDurationsSeconds: [2500, 2500], titleAudioStreams: [[originalAudio], [alternateAudio]] });
    const recovered = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
    const damaged = { complete: true, ranges: [{ startLba: 1, sectorCount: 1 }] };
    const sourceMap = { navigation: recovered, chapters: [recovered, damaged] };
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, {
      secondProved: true, secondDurationSeconds: 2500, sourceMaps: [sourceMap, sourceMap], audioStreamIds: [128],
    });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const run = createRescueReviewCli(cli, id);
    const path = (titleNumber: number) => ({ titleNumber, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 });
    const handedOff = await run("commit", {
      action: "handoff_saved_rescue_approval", evidence,
      approval: { accepted: true, operator: "Synthetic reviewer", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256, selections: [path(1)] },
    }, "synthetic-ambiguous-rescue-approval");
    expect(handedOff).toMatchObject({ exitCode: 0 });
    const { decisions: [{ id: acceptanceId }] } = handedOff.result as { decisions: [{ id: string }] };
    const revision = completeSyntheticSavedRescueCatalog(access, movie);
    const original = await run("show");
    expect(original).toMatchObject({ exitCode: 0, result: {
      binding: { items: [
        { state: "unresolved", playback: null, reasons: [{ code: "RESCUE_TITLE_LAYOUT_AMBIGUOUS" }],
          candidates: [{ playback: path(1) }, { playback: path(2) }] },
        { state: "unresolved", playback: null },
      ] },
    } });
    const { expected, binding: { items: [feature] } } = original.result as {
      expected: unknown; binding: { items: [{ mapping: { mappingId: string } }] };
    };
    async function bind(titleNumber: number) {
      const input = { action: "bind_playback", expected, mappingId: feature.mapping.mappingId, playback: path(titleNumber) };
      const result = await run("preview", input);
      expect(result).toMatchObject({ exitCode: 0,
        result: { previewToken: expect.any(String), blockingReasons: [], playback: path(titleNumber) } });
      const { previewToken } = result.result as { previewToken: string };
      return run("commit", { ...input, previewToken, acknowledge: true }, `synthetic-ambiguous-binding-${titleNumber}`);
    }
    const other = await bind(2);
    expect(other).toMatchObject({ exitCode: 0, result: { decision: {
      binding: { reviewed: true, playback: path(2), readinessReasons: [{ code: "TITLE_DAMAGE_REVIEW_REQUIRED" }] },
    } } });
    const { decision: { binding: { id: bindingId } } } = other.result as { decision: { binding: { id: string } } };
    const approval = { action: "accept_saved_rescue_title_damage", mappingId: feature.mapping.mappingId, operator: "Synthetic reviewer" };
    const reviewedDamage = await run("preview", approval);
    expect(reviewedDamage).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), selection: path(2) } });
    const { previewToken } = reviewedDamage.result as { previewToken: string };
    const accepted = await run("commit", { ...approval, previewToken, acknowledge: true }, "synthetic-accept-alternate");
    expect(accepted).toMatchObject({ exitCode: 0, result: { decision: { id: expect.any(String), selection: path(2) } } });
    const { decision: { id: alternateAcceptanceId } } = accepted.result as { decision: { id: string } };
    const profile = access.encodingProfiles.create({ key: "synthetic-reviewed-path", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const pair = ["--binding-id", bindingId, "--completed-revision-id", revision.id, "--encoding-profile-id", profile.id];
    const resolved = await cli.run(["encode-resolve", ...pair]);
    expect(resolved).toMatchObject({ exitCode: 0, result: { resolvedBindings: [{
      current: { playback: path(2), expectedSourceDecision: { acceptanceIdentity: alternateAcceptanceId } }, blockingReasons: [],
    }] } });
    const { resolvedBindings: [{ current: { expectedSourceDecision } }] } = resolved.result as {
      resolvedBindings: [{ current: { expectedSourceDecision: unknown } }];
    };
    expect(await cli.run(["encode-enqueue", ...pair, "--key", "synthetic-ambiguous-rescue-job",
      "--source-decision", JSON.stringify(expectedSourceDecision), "--output-path", join(cli.mediaLibraryPath, "synthetic-reviewed.mkv")]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "queued" } } });
    const claim = await claimNextEncodeJob(access, "synthetic-rescue-path-worker", cli.originalsLibraryPath);
    expect(claim).toMatchObject({ status: "running" });
    expect(access.encodeJobs.findClaimSnapshot(claim!.claimToken)).toMatchObject({ source: {
      resolvedSource: path(2), title: { number: 2, audioStreams: [alternateAudio] },
      output: { audioStreams: [alternateAudio] },
    } });
    const restored = await bind(1);
    expect(restored).toMatchObject({ exitCode: 0, result: { decision: {
      binding: { reviewed: true, playback: path(1), readinessReasons: [] },
    } } });
    const { decision: { binding: { id: restoredId } } } = restored.result as { decision: { binding: { id: string } } };
    expect(await cli.run(["encode-resolve", "--binding-id", restoredId, ...pair.slice(2)]))
      .toMatchObject({ exitCode: 0, result: { resolvedBindings: [{
        current: { playback: path(1), expectedSourceDecision: { acceptanceIdentity: acceptanceId } }, blockingReasons: [],
      }] } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("carries a publication approval into Encoding after Cataloging without requesting a job", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const selection = { titleNumber: 2, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 };
    const partialFeature = { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1 };
    const input = {
      action: "handoff_saved_rescue_approval",
      evidence,
      approval: { accepted: true, operator: "Synthetic Operator",
        sourceSha256: evidence.sourceSha256, rescueMapSha256: evidence.rescueMapSha256, selections: [selection, partialFeature] },
    };
    const submit = (payload: unknown = input, key = "synthetic-publication-approval") =>
      cli.run(["archive-review", "commit", id, "--stdin", "--key", key], undefined, JSON.stringify(payload));
    const queue = () => cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    const jobs = () => cli.run(["inspect", "encode-jobs"]);
    const profile = access.encodingProfiles.create({ key: "synthetic-handoff", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });

    const recorded = await submit();
    expect(recorded).toMatchObject({ exitCode: 0, result: {
      rescue: { id: expect.any(String) },
      decisions: [
        { id: expect.any(String), operator: "Synthetic Operator", selection, damageImpact: "unknown" },
        { id: expect.any(String), selection: partialFeature },
      ],
    } });
    const { rescue, decisions: [decision] } = recorded.result as { rescue: { id: string }; decisions: [{ id: string }] };
    expect(await cli.run(["archive-review", "show", id])).toMatchObject({ exitCode: 0, result: {
      archive: { integrity: "unknown" }, cataloging: { completedRevisionId: null }, rescue: { id: rescue.id, state: "verified" },
    } });
    for (const historyId of [rescue.id, decision.id]) {
      expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", historyId]))
        .toMatchObject({ exitCode: 0, result: { items: [{ outcome: recorded.result }] } });
    }
    expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });
    expect(await jobs()).toMatchObject({ exitCode: 0, result: { items: [] } });

    const catalog = access.discCatalog.read(movie.id);
    const [feature, extra] = catalog.layout!.titles;
    const completion = await cli.run(["disc-catalog", "save-movie", movie.id, "--key", "synthetic-handoff-catalog", "--stdin"],
      undefined, JSON.stringify({
        kind: "movie", intent: "complete", expected: catalog.expected, subject: { mediaItemId: movie.movie.id },
        edits: [
          { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
            target: { identifiedMovie: true } },
          { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId: extra!.layoutTitleId,
            chapterStart: 2, chapterEnd: 2 }, target: { createExtra: { title: "Synthetic Extra" } } },
        ],
      }));
    expect(completion).toMatchObject({ exitCode: 0, result: { completed: { id: expect.any(String) } } });
    const { completed } = completion.result as { completed: { id: string } };
    expect(await submit()).toEqual(recorded);
    expect(await submit({ ...input, approval: { ...input.approval, operator: "Another Operator" } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    const available = await queue();
    expect(available).toMatchObject({ exitCode: 0, result: {
      selections: [{ bindingId: expect.any(String), completedRevisionId: completed.id, logicalJob: null }],
    } });
    expect(await jobs()).toMatchObject({ exitCode: 0, result: { items: [] } });
    const { selections: [{ bindingId }] } = available.result as { selections: [{ bindingId: string }] };
    const binding = ["--binding-id", bindingId, "--completed-revision-id", completed.id, "--encoding-profile-id", profile.id];
    const resolved = await cli.run(["encode-resolve", ...binding]);
    expect(resolved).toMatchObject({ exitCode: 0, result: {
      resolvedBindings: [{ current: { playback: { titleNumber: 2, chapterStart: 2, chapterEnd: 2 },
        expectedSourceDecision: { acceptanceIdentity: decision.id } }, blockingReasons: [] }],
    } });
    const { resolvedBindings: [{ current: { expectedSourceDecision } }] } = resolved.result as {
      resolvedBindings: [{ current: { expectedSourceDecision: unknown } }];
    };
    const enqueued = await cli.run(["encode-enqueue", ...binding, "--source-decision", JSON.stringify(expectedSourceDecision),
      "--output-path", join(cli.mediaLibraryPath, "synthetic-handoff.mkv"), "--key", "synthetic-request-encode"]);
    expect(enqueued).toMatchObject({ exitCode: 0, result: { job: { status: "queued", id: expect.any(String) } } });
    const { job } = enqueued.result as { job: { id: string } };
    const additionalRange = { ...selection, chapterStart: 2 };
    const overlapping = await submit({ ...input, approval: { ...input.approval, selections: [additionalRange] } }, "synthetic-overlapping-approval");
    expect(overlapping).toMatchObject({ exitCode: 0, result: { decisions: [{ selection: additionalRange }] } });
    const { decisions: [independent] } = overlapping.result as { decisions: [{ id: string }] };
    expect(await claimNextEncodeJob(access, "synthetic-handoff-worker", cli.originalsLibraryPath)).toMatchObject({ id: job.id });

    const alternate = access.encodingProfiles.create({ key: "synthetic-alternate-handoff", displayName: "Synthetic Alternate DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const queued = await cli.run(["encode-enqueue", "--binding-id", bindingId, "--completed-revision-id", completed.id,
      "--encoding-profile-id", alternate.id, "--source-decision", JSON.stringify(expectedSourceDecision),
      "--output-path", join(cli.mediaLibraryPath, "synthetic-alternate-handoff.mkv"), "--key", "synthetic-request-alternate-encode"]);
    expect(queued).toMatchObject({ exitCode: 0, result: { job: { status: "queued", id: expect.any(String) } } });
    const { job: alternateJob } = queued.result as { job: { id: string } };

    const withdrawal = { action: "withdraw_saved_rescue_title_damage", acceptedDecisionId: decision.id, operator: "Synthetic Reviewer" };
    const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(withdrawal));
    expect(preview).toMatchObject({ exitCode: 0, result: { affectedWork: expect.arrayContaining([
      expect.objectContaining({ id: job.id, status: "running" }),
      expect.objectContaining({ id: alternateJob.id, status: "queued" }),
    ]) } });
    const { previewToken } = preview.result as { previewToken: string };
    expect(await submit({ ...withdrawal, previewToken, acknowledge: true }, "synthetic-withdraw-handoff"))
      .toMatchObject({ exitCode: 0, result: { decision: { decision: "withdrawn", acceptedDecisionId: decision.id } } });
    expect(await cli.run(["inspect", "encode-jobs", job.id])).toMatchObject({ exitCode: 0, result: { item: {
      status: "running", claimSnapshots: [{ source: { acceptance: { id: decision.id } } }],
    } } });
    expect(await claimNextEncodeJob(access, "synthetic-handoff-worker", cli.originalsLibraryPath)).toBeNull();
    expect(await cli.run(["inspect", "encode-jobs", alternateJob.id])).toMatchObject({ exitCode: 0, result: { item: {
      status: "queued", claimBlockingReason: { code: "TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN" }, claimSnapshots: [],
    } } });

    expect(await submit()).toEqual(recorded);
    const independentlyEligible = { exitCode: 0, result: {
      resolvedBindings: [{ current: { expectedSourceDecision: { acceptanceIdentity: independent.id } }, blockingReasons: [] }],
    } };
    expect(await cli.run(["encode-resolve", ...binding])).toMatchObject(independentlyEligible);
    expect(await submit(input, "synthetic-new-approval-after-withdrawal")).toMatchObject({ exitCode: 0 });
    expect(await cli.run(["encode-resolve", ...binding])).toMatchObject(independentlyEligible);
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("rejects absent or mismatched approval and records a historical publication only with proved scope", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    writeSyntheticSavedRescueInspector(cli.operatorHostPath);
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const selection = { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 };
    const approval = { accepted: true, operator: "Synthetic Operator", sourceSha256: evidence.sourceSha256,
      rescueMapSha256: evidence.rescueMapSha256, selections: [selection] };
    const action = "handoff_saved_rescue_approval";
    const send = (body: unknown, key = "synthetic-historical-approval") =>
      cli.run(["archive-review", "commit", id, "--key", key, "--stdin"], undefined, JSON.stringify(body));
    const show = () => cli.run(["archive-review", "show", id]);
    expect(await send({ action, evidence })).toMatchObject({ exitCode: 2, result: { error: {
      code: "INVALID_ARGUMENTS", message: expect.stringContaining("explicit prior"),
    } } });
    expect(await send({ action, evidence, approval: { ...approval, accepted: false } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    expect(await send({ action, evidence, approval: { ...approval, rescueMapSha256: "a".repeat(64) } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });
    for (const [unproved, code] of [
      [{ ...selection, titleNumber: 2 }, "RESCUE_ANGLE_UNSUPPORTED"],
      [{ ...selection, effectiveAngle: 2 }, "RESCUE_APPROVAL_SCOPE_UNPROVED"],
      [{ ...selection, chapterEnd: 3 }, "RESCUE_APPROVAL_SCOPE_UNPROVED"],
    ] as const) {
      expect(await send({ action, evidence, approval: { ...approval, selections: [selection, unproved] } }))
        .toMatchObject({ exitCode: 2, result: { error: { code: "ARCHIVE_REVIEW_CHOICE_UNAVAILABLE", reason: { code } } } });
    }
    expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: { state: "not_recorded" } } });

    const originalInput = { action: "record_saved_rescue", evidence };
    const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(originalInput));
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const { previewToken } = preview.result as { previewToken: string };
    const original = await send({ ...originalInput, previewToken, acknowledge: true }, "synthetic-existing-evidence");
    expect(original).toMatchObject({ exitCode: 0, result: { rescue: { id: expect.any(String) } } });
    const { rescue } = original.result as { rescue: { id: string } };
    const { playbackObservation: _observation, ...publicationEvidence } = evidence;
    const input = { action, evidence: publicationEvidence, approval };
    const recorded = await send(input);
    expect(recorded).toMatchObject({ exitCode: 0, result: { rescue: { id: rescue.id, playbackObservation: evidence.playbackObservation },
      decisions: [{ receiptId: rescue.id, selection }],
    } });

    const changed = Buffer.from(bytes);
    changed[0] = 7;
    writeFileSync(archivePath, changed);
    expect(await send(input, "synthetic-approval-changed-source"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_SOURCE_MISMATCH" } } });
    expect(await send(input)).toEqual(recorded);
    expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: { state: "stale", id: rescue.id } } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("makes covered bindings available when Archive-only Review reopens after Catalog completion", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    writeSyntheticSavedRescueInspector(cli.operatorHostPath);
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const review = (verb: "preview" | "commit", body: unknown, options: string[] = []) =>
      cli.run(["archive-review", verb, id, "--stdin", ...options], undefined, JSON.stringify(body));
    const handoff = await review("commit", {
      action: "handoff_saved_rescue_approval", evidence, approval: {
        accepted: true, operator: "Synthetic Operator", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256,
        selections: [{ titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 }],
      },
    }, ["--key", "synthetic-archive-only-handoff"]);
    expect(handoff).toMatchObject({ exitCode: 0 });
    const applyChoice = async (action: string) => {
      const shown = await cli.run(["archive-review", "show", id]);
      const { expected } = shown.result as { expected: unknown };
      const preview = await review("preview", { action, expected });
      expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = preview.result as { previewToken: string };
      expect(await review("commit", { action, expected, previewToken, acknowledge: true }, ["--key", `synthetic-${action}`]))
        .toMatchObject({ exitCode: 0 });
    };
    await applyChoice("archive_only");
    const completed = completeSyntheticSavedRescueCatalog(access, movie);
    const profile = access.encodingProfiles.create({ key: "synthetic-reopened", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const queue = () => cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });

    await applyChoice("reopen");
    expect(await queue()).toMatchObject({ exitCode: 0, result: {
      selections: [{ bindingId: expect.any(String), completedRevisionId: completed.id, logicalJob: null }],
    } });
    expect(await cli.run(["inspect", "encode-jobs"])).toMatchObject({ exitCode: 0, result: { items: [] } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("retains an unaffected approval in history while Encoding uses the verified source without acceptance", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const recovered = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
    const unrecovered = { complete: true, ranges: [{ startLba: 1, sectorCount: 1 }] };
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, {
      sourceMaps: [{ navigation: recovered, chapters: [recovered, unrecovered] }],
    });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const unaffected = { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1 };
    const wholeTitle = { ...unaffected, chapterEnd: 2 };
    const input = {
      action: "handoff_saved_rescue_approval", evidence,
      approval: { accepted: true, operator: "Synthetic Operator", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256, selections: [unaffected, wholeTitle] },
    };
    const submit = () => cli.run(["archive-review", "commit", id, "--key", "synthetic-mixed-damage", "--stdin"],
      undefined, JSON.stringify(input));
    const recorded = await submit();
    expect(recorded).toMatchObject({ exitCode: 0, result: { decisions: [
      { id: expect.any(String), decision: "not_required", damageImpact: "unaffected", selection: unaffected },
      { id: expect.any(String), decision: "accepted", damageImpact: "known", selection: wholeTitle,
        damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: 1 } },
    ] } });
    const { decisions: [automatic] } = recorded.result as { decisions: [{ id: string }] };
    expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", automatic.id]))
      .toMatchObject({ exitCode: 0, result: { items: [{ outcome: recorded.result }] } });

    const completed = completeSyntheticSavedRescueCatalog(access, movie, true);
    const profile = access.encodingProfiles.create({ key: "synthetic-unaffected", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const queue = await cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    expect(queue).toMatchObject({ exitCode: 0, result: { selections: [{ bindingId: expect.any(String), logicalJob: null }] } });
    const { selections: [{ bindingId }] } = queue.result as { selections: [{ bindingId: string }] };
    expect(await cli.run(["encode-resolve", "--binding-id", bindingId, "--completed-revision-id", completed.id, "--encoding-profile-id", profile.id]))
      .toMatchObject({ exitCode: 0, result: { resolvedBindings: [{ current: {
        playback: unaffected, expectedSourceDecision: { acceptanceIdentity: null },
      }, blockingReasons: [] }] } });
    expect(await submit()).toEqual(recorded);
    expect(await cli.run(["inspect", "encode-jobs"])).toMatchObject({ exitCode: 0, result: { items: [] } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});
