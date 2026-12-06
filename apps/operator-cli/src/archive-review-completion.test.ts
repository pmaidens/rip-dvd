import { join } from "node:path";

import { correctMoviePlayback, seedArchivePlayback, seedBoundCheckpointEncoding, seedReviewedMovieEncoding } from "./archive-playback.test-support.js";

import { expect, it } from "vitest";

import { seedLegacySourceCorrection } from "./archive-review-completion.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("confirms the source and queues only the acknowledged replacements, with same-key replay", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, binding, completed, predecessors, corrected, replacementFor } = await seedLegacySourceCorrection(cli, 2);
  try {
    const run = (verb: string, ...args: string[]) => cli.run(["archive-review", verb, archive.id, ...args]);
    const history = () => run("history", "--collection", "encode-jobs");
    const read = await run("show");
    expect(read).toMatchObject({ exitCode: 0, result: { review: { outcome: "needs_review" } } });
    expect(await history()).toMatchObject({ result: { items: [{ id: predecessors[0]!.id }, { id: predecessors[1]!.id }] } });
    const { expected } = read.result as { expected: unknown };
    const firstPage = await run("show", "--limit", "1");
    expect(firstPage).toMatchObject({ result: { legacySourceReview: { replacementChoices: [expect.any(Object)], nextCursor: expect.any(String) } } });
    const { legacySourceReview: { nextCursor } } = firstPage.result as { legacySourceReview: { nextCursor: string } };
    const secondPage = await run("show", "--limit", "1", "--replacement-cursor", nextCursor);
    expect(secondPage).toMatchObject({ result: { legacySourceReview: { replacementChoices: [expect.any(Object)], nextCursor: null } } });
    expect(secondPage.result).not.toEqual(firstPage.result);
    const request = { action: "confirm_legacy_review", expected, replacementEncodes: [replacementFor(0)] };
    const preview = await run("preview", "--json", JSON.stringify(request));
    expect(preview).toMatchObject({ exitCode: 0, result: {
      action: request.action, previewToken: expect.any(String), blockingReasons: [],
      effects: { reviewOutcome: "reviewed_with_selections", replacementEncodes: [{
        ...replacementFor(0), completedRevisionId: completed.id, replacementDiscSelectionId: corrected.id,
        playback: binding.playback, proof: binding.proof, predecessorStatus: "completed",
        reservation: "transfer", replacesExistingOutput: true,
      }] },
    } });
    const { previewToken } = preview.result as { previewToken: string };
    const reviewed = { ...request, previewToken, acknowledge: true };
    const key = "synthetic-archive-review-confirm";
    const commit = (input: typeof reviewed, mutationKey = key) => run("commit", "--key", mutationKey, "--json", JSON.stringify(input));
    expect(await commit({ ...reviewed, replacementEncodes: [replacementFor(1)] })).toMatchObject({ exitCode: 2 });
    expect(await run("show")).toMatchObject({ result: { review: { outcome: "needs_review" } } });
    expect(await history()).toMatchObject({ result: { items: [{ id: predecessors[0]!.id }, { id: predecessors[1]!.id }] } });
    const result = await commit(reviewed);
    expect(result).toMatchObject({ exitCode: 0, result: {
      review: { outcome: "reviewed_with_selections" }, replacementEncodeJobs: [{
        id: expect.any(String), predecessorEncodeJobId: predecessors[0]!.id, discSelectionId: corrected.id,
        catalogBinding: { bindingId: binding.id, completedRevisionId: completed.id },
        priority: 17, status: "queued", outputPath: predecessors[0]!.outputPath,
      }],
    } });
    expect(await commit(reviewed)).toEqual(result);
    const relocated = { mediaLibraryPath: () => join(cli.mediaLibraryPath, "relocated") };
    expect(await cli.run(["archive-review", "commit", archive.id, "--key", key, "--json", JSON.stringify(reviewed)],
      undefined, undefined, relocated)).toEqual(result);
    const { expected: confirmed } = (await run("show")).result as { expected: unknown };
    const laterRequest = { action: "queue_replacements", expected: confirmed, replacementEncodes: [replacementFor(1)] };
    const laterPreview = await run("preview", "--json", JSON.stringify(laterRequest));
    expect(laterPreview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const outsideLibrary = { exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS",
      message: expect.stringContaining("inside the media library") } } };
    expect(await cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(laterRequest)],
      undefined, undefined, relocated)).toMatchObject(outsideLibrary);
    const laterToken = (laterPreview.result as { previewToken: string }).previewToken;
    expect(await cli.run(["archive-review", "commit", archive.id, "--key", "synthetic-relocated-library", "--json",
      JSON.stringify({ ...laterRequest, previewToken: laterToken, acknowledge: true })], undefined, undefined, relocated))
      .toMatchObject(outsideLibrary);
    expect(await run("show", "--limit", "1", "--replacement-cursor", nextCursor)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CURSOR" } },
    });
    expect(await commit({ ...reviewed, replacementEncodes: [] })).toMatchObject({ result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    const { replacementEncodeJobs: [job] } = result.result as { replacementEncodeJobs: [{ id: string }] };
    expect(await history()).toMatchObject({ result: { items: [
      { id: predecessors[0]!.id }, { id: predecessors[1]!.id }, { id: job.id },
    ] } });
    expect(await run("history", "--collection", "committed-outcomes", "--history-id", key)).toMatchObject({
      exitCode: 0, result: { items: [{ operation: "archive_review.confirm_legacy_review", outcome: result.result }] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("rechecks the source revision and destination reservations before recording confirmation", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, binding, completed, predecessors, replacementFor } = await seedLegacySourceCorrection(cli, 2);
  try {
    const run = (verb: string, input?: object, key?: string) => cli.run(["archive-review", verb, archive.id,
      ...(input ? ["--json", JSON.stringify(input)] : []), ...(key ? ["--key", key] : [])]);
    const read = await run("show");
    const { expected } = read.result as { expected: { sourceRevision: string; completedRevisionId: string } };
    const action = "confirm_legacy_review";
    const available = { action, expected, replacementEncodes: [replacementFor(0)] };
    const occupied = { ...available, replacementEncodes: [{ ...replacementFor(0), outputPath: predecessors[1]!.outputPath }] };
    expect(await run("preview", occupied)).toMatchObject({ result: { previewToken: null,
      blockingReasons: [{ code: "CORRECTED_REPLACEMENT_REJECTED", message: expect.stringContaining("already assigned") }],
    } });
    expect(await run("preview", { ...available, expected: { ...expected, sourceRevision: "a".repeat(64) } })).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW", current: expected } },
    });
    expect(await run("preview", { ...available, expected: { ...expected, completedRevisionId: "synthetic-stale-revision" } })).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION", current: expected } },
    });

    const request = { ...available, replacementEncodes: [] };
    const preview = await run("preview", request);
    const { previewToken } = preview.result as { previewToken: string };
    expect(await run("commit", { ...request, previewToken, acknowledge: true }, "synthetic-review-only")).toMatchObject({
      exitCode: 0, result: { review: { outcome: "reviewed_with_selections" }, replacementEncodeJobs: [] },
    });
    const { expected: current } = (await run("show")).result as { expected: unknown };
    const later = { ...available, action: "queue_replacements", expected: current };
    const contestedPath = join(cli.mediaLibraryPath, "synthetic-contested-destination.mkv");
    const contested = { ...later, replacementEncodes: [{ ...replacementFor(0), outputPath: contestedPath }] };
    const offered = await run("preview", contested);
    expect(offered).toMatchObject({ result: { previewToken: expect.any(String), effects: { replacementEncodes: [{ reservation: "new" }] } } });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-reserve-corrected-destination",
      "--encoding-profile-id", predecessors[1]!.encodingProfileId, "--output-path", contestedPath,
      "--binding-id", binding.id, "--completed-revision-id", completed.id])).toMatchObject({ exitCode: 0 });
    expect(await run("commit", { ...contested, acknowledge: true, previewToken: (offered.result as { previewToken: string }).previewToken },
      "synthetic-review-conflict")).toMatchObject({ exitCode: 2, result: { error: { code: "ARCHIVE_REVIEW_COMPLETION_REJECTED" } } });
    const laterPreview = await run("preview", later);
    expect(laterPreview).toMatchObject({ result: { previewToken: expect.any(String) } });
    const acknowledged = { ...later, previewToken: (laterPreview.result as { previewToken: string }).previewToken, acknowledge: true };
    expect(await run("commit", acknowledged, "synthetic-review-later")).toMatchObject({ exitCode: 0,
      result: { replacementEncodeJobs: [{ predecessorEncodeJobId: predecessors[0]!.id }] },
    });
    expect(await run("commit", acknowledged, "synthetic-review-duplicate")).toMatchObject({ exitCode: 2 });
  } finally {
    access.close();
    cli.dispose();
  }
});

it.each(["bound", "migrated", "bound-pending"] as const)("plans a corrected replacement for a %s predecessor", async (kind) => {
  const cli = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(cli);
  const { access, archive, pair, pairArgs, profile, selection } = seeded;
  try {
    const outputPath = join(cli.mediaLibraryPath, "synthetic-versioned-correction.mkv");
    let predecessorId: string;
    if (kind !== "migrated") {
      const first = await cli.run(["encode-enqueue", "--key", "synthetic-first-binding", "--encoding-profile-id", profile.id,
        "--output-path", outputPath, ...pairArgs]);
      expect(first).toMatchObject({ exitCode: 0, result: { job: { catalogBinding: pair } } });
      predecessorId = (first.result as { job: { id: string } }).job.id;
    } else {
      predecessorId = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id, outputPath }).id;
      const plan = await cli.run(["legacy-catalog-migration", "plan"]);
      const [unit] = (plan.result as { units: unknown[] }).units;
      expect(await cli.run(["legacy-catalog-migration", "apply", "--json", JSON.stringify(unit)])).toMatchObject({ exitCode: 0,
        result: { unit: { selections: [expect.objectContaining({ status: "linked", selectionId: selection.id })] } },
      });
    }
    if (kind !== "bound-pending") access.encodeJobs.complete(access.encodeJobs.claimNext("synthetic-legacy-source-worker")!);
    const corrected = await correctMoviePlayback(cli, seeded);
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "encode-jobs"])).toMatchObject({
      result: { count: 1, items: [{ id: predecessorId, job: { catalogBinding: kind === "migrated" ? null : pair } }] },
    });
    const read = await cli.run(["archive-review", "show", archive.id]);
    expect(read).toMatchObject({ exitCode: 0, result: { legacySourceReview: { replacementChoices: [expect.objectContaining({ bindingId: corrected.bindingId })] } } });
    const { expected } = read.result as { expected: unknown };
    const request = { action: "queue_replacements", expected, replacementEncodes: [{ predecessorEncodeJobId: predecessorId,
      bindingId: corrected.bindingId, encodingProfileId: profile.id, outputPath }] };
    const previewRequest = (input: typeof request) => cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(input)]);
    if (kind === "bound-pending") {
      expect(await previewRequest(request)).toMatchObject({ exitCode: 0, result: { previewToken: null, blockingReasons: [{
        code: "CORRECTED_REPLACEMENT_REJECTED", message: expect.stringContaining("still requires this destination"),
      }] } });
      const anotherPath = join(cli.mediaLibraryPath, "synthetic-separate-destination.mkv");
      expect(await previewRequest({ ...request, replacementEncodes: [{ ...request.replacementEncodes[0]!, outputPath: anotherPath }] }))
        .toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), effects: { replacementEncodes: [{
          reservation: "new", predecessorReady: false, replacesOutputIfPredecessorPublishes: false,
        }] } } });
      const predecessor = access.encodeJobs.claimNext("synthetic-legacy-source-worker");
      expect(predecessor).toMatchObject({ id: predecessorId });
      access.encodeJobs.complete(predecessor!);
    }
    const preview = await previewRequest(request);
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), effects: { replacementEncodes: [{
      predecessorEncodeJobId: predecessorId, replacementDiscSelectionId: null, playback: { titleNumber: 2 }, profile: { id: profile.id },
      replacesExistingOutput: true, replacesOutputIfPredecessorPublishes: false,
    }] } } });
    const { previewToken } = preview.result as { previewToken: string };
    const args = ["archive-review", "commit", archive.id, "--key", "synthetic-versioned-replacement",
      "--json", JSON.stringify({ ...request, previewToken, acknowledge: true })];
    const result = await cli.run(args);
    expect(result).toMatchObject({ exitCode: 0, result: { replacementEncodeJobs: [{ predecessorEncodeJobId: predecessorId,
      discSelectionId: expect.any(String), catalogBinding: corrected, outputPath, status: "queued" }] } });
    expect(await cli.run(args)).toEqual(result);
    const claim = access.encodeJobs.claimNext("synthetic-corrected-source-worker");
    expect(claim).toMatchObject({ predecessorEncodeJobId: predecessorId, replaceExistingOutput: true });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "legacy-selections", "--history-id", claim!.discSelectionId]))
      .toMatchObject({ result: { items: [{ selection: { sourceIdentity: { kind: "dvd_title", titleNumber: 2 } } }] } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("confirms a proved saved source after Cataloging without queuing any Encode Jobs", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const run = (verb: string, ...args: string[]) => cli.run(["archive-review", verb, archive.id, ...args]);
    const status = () => run("show");
    const profile = access.encodingProfiles.create({ key: "synthetic-post-confirmation", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    expect(await status()).toMatchObject({ result: { actions: expect.arrayContaining([
      { action: "confirm_legacy_review", available: false, reasons: [expect.objectContaining({ code: "CATALOGING_INCOMPLETE" })] },
    ]) } });
    movie.complete("complete", "synthetic-catalog-without-selection");
    const { expected } = (await status()).result as { expected: unknown };
    const request = { action: "confirm_legacy_review", expected, replacementEncodes: [] };
    const preview = await run("preview", "--json", JSON.stringify(request));
    expect(preview).toMatchObject({ result: { previewToken: expect.any(String), effects: {
      confirmedBindings: [{ playback: { titleNumber: 1 }, replacementDiscSelectionId: null }], replacementEncodes: [],
    } } });
    const { previewToken } = preview.result as { previewToken: string };
    expect(await run("commit", "--key", "synthetic-confirmation-without-selection", "--json",
      JSON.stringify({ ...request, previewToken, acknowledge: true }))).toMatchObject({ exitCode: 0 });
    expect(await run("history", "--collection", "encode-jobs")).toMatchObject({ result: { count: 0 } });
    expect(await cli.run(["encode-queue", "--encoding-profile-id", profile.id])).toMatchObject({ exitCode: 0,
      result: { selections: [{ bindingId: expect.any(String), completedRevisionId: expect.any(String) }] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("omits a predecessor when its original playback remains mapped alongside a new alternate cut", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, movie, pair, pairArgs, profile } = await seedReviewedMovieEncoding(cli);
  try {
    const enqueue = await cli.run(["encode-enqueue", "--key", "synthetic-original-cut", "--encoding-profile-id", profile.id,
      "--output-path", join(cli.mediaLibraryPath, "synthetic-original-cut.mkv"), ...pairArgs]);
    expect(enqueue.exitCode).toBe(0);
    expect(await cli.run(["archive-review", "show", archive.id, "--limit", "1"])).toMatchObject({ exitCode: 0,
      result: { legacySourceReview: { replacementChoices: [], nextCursor: null }, actions: expect.arrayContaining([
        expect.objectContaining({ action: "queue_replacements", available: true, requiresSelection: true }),
      ]) },
    });
    const catalog = access.discCatalog.reopen({ discRecordId: movie.id, mutationKey: "synthetic-alternate-cut-draft",
      completedRevisionId: pair.completedRevisionId, expected: access.discCatalog.read(movie.id).expected });
    const extraTitle = catalog.layout!.titles[1]!.layoutTitleId;
    const edit = { kind: "movie", intent: "complete", expected: catalog.expected, subject: { mediaItemId: movie.movie.id }, edits: [
      { action: "remove_disposition", layoutTitleId: extraTitle },
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: extraTitle }, target: { identifiedMovie: true } },
    ] } as const;
    const preview = await cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(edit)]);
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const { previewToken } = preview.result as { previewToken: string };
    expect(await cli.run(["disc-catalog", "save-movie", movie.id, "--key", "synthetic-alternate-cut-completion", "--json",
      JSON.stringify({ ...edit, previewToken, acknowledge: true })])).toMatchObject({ exitCode: 0 });
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({ exitCode: 0,
      result: { binding: { items: expect.arrayContaining([
        expect.objectContaining({ playback: expect.objectContaining({ titleNumber: 1 }) }),
        expect.objectContaining({ playback: expect.objectContaining({ titleNumber: 2 }) }),
      ]) }, legacySourceReview: { replacementChoices: [] } },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("keeps legacy confirmation and replacement admission closed on checkpointed sources", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive } = await seedBoundCheckpointEncoding(cli);
  try {
    const read = await cli.run(["archive-review", "show", archive.id]);
    expect(read).toMatchObject({ exitCode: 0, result: { evidence: { checkpoint: expect.any(Object) } } });
    const { expected } = read.result as { expected: unknown };
    const request = { action: "confirm_legacy_review", expected, replacementEncodes: [] };
    expect(await cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(request)])).toMatchObject({
      exitCode: 0, result: { previewToken: null, blockingReasons: [{ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE" }] },
    });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "encode-jobs"])).toMatchObject({ result: { count: 0 } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("omits an untouched alternate cut when the migrated predecessor's cut is dismissed", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const cut = (titleNumber: number) => access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id,
      mediaItemId: movie.movie.id, sourceIdentity: { kind: "dvd_title", titleNumber } });
    const original = cut(1);
    cut(2);
    access.catalog.completeCatalogReview(archive.id, access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
      "reviewed_with_selections");
    const profile = access.encodingProfiles.create({ key: "synthetic-legacy-alternate-cut", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    access.encodeJobs.enqueue({ discSelectionId: original.id, encodingProfileId: profile.id,
      outputPath: join(cli.mediaLibraryPath, "synthetic-legacy-alternate-cut.mkv") });
    const plan = await cli.run(["legacy-catalog-migration", "plan"]);
    const { units: [unit] } = plan.result as { units: unknown[] };
    expect(await cli.run(["legacy-catalog-migration", "apply", "--json", JSON.stringify(unit)])).toMatchObject({
      exitCode: 0, result: { unit: { selections: [{ status: "linked" }, { status: "linked" }] } },
    });
    const staged = access.discCatalog.read(movie.id);
    const write = { kind: "movie" as const, intent: "complete" as const, subject: { mediaItemId: movie.movie.id } };
    const first = access.discCatalog.save({ ...write, discRecordId: movie.id, expected: staged.expected,
      mutationKey: "synthetic-confirm-migrated-alternates", edits: [] });
    const draft = access.discCatalog.reopen({ discRecordId: movie.id, mutationKey: "synthetic-dismiss-alternate-draft",
      completedRevisionId: first.completed!.id, expected: first.expected });
    const layoutTitleId = draft.layout!.titles[0]!.layoutTitleId;
    const correction = { ...write, expected: draft.expected, edits: [
      { action: "remove_disposition", layoutTitleId }, { action: "dismiss", layoutTitleId, reason: "Synthetic alternate cut" },
    ] } as const;
    const preview = await cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(correction)]);
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const { previewToken } = preview.result as { previewToken: string };
    expect(await cli.run(["disc-catalog", "save-movie", movie.id, "--key", "synthetic-dismiss-migrated-cut",
      "--json", JSON.stringify({ ...correction, previewToken, acknowledge: true })])).toMatchObject({ exitCode: 0 });
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({ exitCode: 0, result: {
      binding: { items: [{ playback: { titleNumber: 2 } }] }, legacySourceReview: { replacementChoices: [] },
    } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("discloses a conditional overwrite while preserving the legacy cancellation and replacement batch", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, expected, predecessors, replacementFor } = await seedLegacySourceCorrection(cli, 1, true);
  try {
    const request = { action: "confirm_legacy_review", expected, replacementEncodes: [replacementFor(0)] };
    const preview = await cli.run(["archive-review", "preview", archive.id, "--json", JSON.stringify(request)]);
    expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), effects: { replacementEncodes: [{
      reservation: "transfer", predecessorReady: false, predecessorStatus: "cancellation_requested",
      replacesExistingOutput: false, replacesOutputIfPredecessorPublishes: true,
    }] } } });
    const { previewToken } = preview.result as { previewToken: string };
    expect(await cli.run(["archive-review", "commit", archive.id, "--key", "synthetic-cancelling-predecessor", "--json",
      JSON.stringify({ ...request, previewToken, acknowledge: true })])).toMatchObject({ exitCode: 0, result: {
      review: { outcome: "reviewed_with_selections" }, replacementEncodeJobs: [{ predecessorEncodeJobId: predecessors[0]!.id }],
    } });
    expect(access.encodeJobs.claimNext("synthetic-replacement-awaiting-predecessor")).toBeNull();
  } finally {
    access.close();
    cli.dispose();
  }
});
