import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createCleanReadArchiveIntegrityEvidence } from "@rip-dvd/data-access";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it } from "vitest";

import { correctMoviePlayback, encodePairArgs, seedArchivePlayback, seedReviewedMovieEncoding } from "./archive-playback.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("schedules a reviewed binding and resolves repeated pairs in input order", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const profile = access.encodingProfiles.create({
      key: "synthetic-fresh-encoding", displayName: "Synthetic DVD", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const draft = movie.complete("save_draft", "synthetic-fresh-encoding-draft").draft!;
    expect(await cli.run(["encode-resolve", "--encoding-profile-id", profile.id,
      "--binding-id", "synthetic-draft-binding", "--completed-revision-id", draft.id])).toMatchObject({
      exitCode: 0, result: { resolvedBindings: [{ logicalJob: null, blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "PLAYBACK_BINDING_UNRESOLVED" }),
      ]) }] },
    });

    const archive = await saveArchive();
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const revision = access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt;
    access.catalog.completeCatalogReview(archive.id, revision, "reviewed_with_selections");
    const queue = () => cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });

    const completed = movie.complete("complete", "synthetic-fresh-encoding-complete").completed!;
    const binding = access.archivePlayback.read(archive.id).items[0]!;
    const pair = ["--binding-id", binding.id, "--completed-revision-id", completed.id];
    const listed = await queue();
    expect(listed).toMatchObject({ exitCode: 0, result: { selections: [{
      bindingId: binding.id, completedRevisionId: completed.id,
      suggestedOutputPath: join(cli.mediaLibraryPath, "Synthetic Playback Feature", "Synthetic Playback Feature.mkv"),
    }] } });

    const outputPath = join(cli.mediaLibraryPath, "synthetic-output.mkv");
    const enqueue = [
      "encode-enqueue", "--key", "synthetic-fresh-encoding-enqueue",
      "--encoding-profile-id", profile.id, "--output-path", outputPath,
    ];
    expect(await cli.run([...enqueue, "--disc-selection-id", selection.id])).toMatchObject({ exitCode: 2 });
    const scheduled = await cli.run([...enqueue, ...pair]);
    expect(scheduled).toMatchObject({ exitCode: 0, result: { job: {
      discSelectionId: selection.id, outputPath, status: "queued",
    } } });
    expect(await cli.run([...enqueue, ...pair])).toEqual(scheduled);

    const resolve = ["encode-resolve", "--encoding-profile-id", profile.id];
    const ready = { bindingId: binding.id, completedRevisionId: completed.id, logicalJob: { status: "queued" } };
    expect(await cli.run([...resolve, ...pair, "--binding-id", "synthetic-unknown-binding",
      "--completed-revision-id", completed.id, ...pair])).toMatchObject({
      exitCode: 0, result: { resolvedBindings: [ready, {
        bindingId: "synthetic-unknown-binding", completedRevisionId: completed.id, logicalJob: null,
      }, ready] },
    });
    expect(await cli.run([...resolve, ...pair, "--binding-id", binding.id])).toMatchObject({ exitCode: 2 });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("discovers every reviewed binding even when bindings share an original selection", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const catalog = access.discCatalog.read(movie.id);
    const [feature, extra] = catalog.layout!.titles;
    const bonus = access.catalog.createMediaItem({
      kind: "bonus_feature", parentId: movie.movie.id, title: "Synthetic Interview",
    });
    const target = { mediaItemId: bonus.id };
    const whole = { kind: "whole_title", layoutTitleId: extra!.layoutTitleId } as const;
    const chapters = { kind: "chapter_range", layoutTitleId: extra!.layoutTitleId,
      chapterStart: 1, chapterEnd: extra!.chapters } as const;
    const saved = await cli.run(["disc-catalog", "save-movie", movie.id, "--key", "synthetic-overlapping-bindings", "--json", JSON.stringify({
      kind: "movie", intent: "complete", expected: catalog.expected, subject: { mediaItemId: movie.movie.id },
      reviewedMovieOverlaps: [{ source: whole, target }, { source: chapters, target }],
      edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: whole, target },
        { action: "map", role: "bonus_feature", source: chapters, target },
      ],
    })]);
    expect(saved).toMatchObject({ exitCode: 0, result: { completed: { dispositions: expect.arrayContaining([
      expect.objectContaining({ source: whole }), expect.objectContaining({ source: chapters }),
    ]) } } });
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: bonus.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: extra!.number } });
    access.catalog.completeCatalogReview(archive.id, access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
      "reviewed_with_selections");
    const profile = access.encodingProfiles.create({ key: "synthetic-overlap-profile", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const { expected, items } = access.archivePlayback.read(archive.id);
    const pairFor = (kind: "whole_title" | "chapter_range") => ({
      bindingId: items.find(({ mapping }) => mapping.mediaItemId === bonus.id && mapping.source.kind === kind)!.id,
      completedRevisionId: expected.completedRevisionId!,
    });
    const pairs = [pairFor("whole_title"), pairFor("chapter_range")] as const;
    expect(pairs).toHaveLength(2);
    expect(await cli.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairs.flatMap(encodePairArgs)]))
      .toMatchObject({ exitCode: 0, result: { resolvedBindings: pairs.map((pair) => ({ ...pair, blockingReasons: [] })) } });

    const queue = ["encode-queue", "--encoding-profile-id", profile.id];
    expect(await cli.run([...queue, "--query", "Synthetic Interview"])).toMatchObject({ exitCode: 0, result: {
      counts: { notEncoded: 2, reEncode: 0 }, page: { total: 2 },
      selections: expect.arrayContaining(pairs.map((pair) => expect.objectContaining({ ...pair, id: selection.id }))),
    } });
    expect(await cli.run([...queue, "--query", "Synthetic Interview chapters"])).toMatchObject({ exitCode: 0, result: {
      counts: { notEncoded: 2, reEncode: 0 }, page: { total: 1 },
      selections: [{ ...pairs[1], sourceDescription: expect.stringContaining("chapters") }],
    } });
    expect(await cli.run([...queue, "--selection-offset", "1"])).toMatchObject({ exitCode: 0, result: {
      counts: { notEncoded: 2, reEncode: 0 }, page: { total: 2, offset: 1 },
      selections: [{ ...[...pairs].sort((a, b) => a.bindingId.localeCompare(b.bindingId))[1], id: selection.id }],
    } });
    const outputPath = join(cli.mediaLibraryPath, "synthetic-reviewed-overlap.mkv");
    const scheduled = await cli.run(["encode-enqueue", "--key", "synthetic-overlap-enqueue",
      "--encoding-profile-id", profile.id, "--output-path", outputPath, ...encodePairArgs(pairs[0]!)]);
    expect(scheduled).toMatchObject({ exitCode: 0, result: { job: { catalogBinding: pairs[0], discSelectionId: selection.id } } });
    const { job: { id } } = scheduled.result as { job: { id: string } };
    expect(await cli.run(["encode-cancel", "--key", "synthetic-overlap-cancel", "--encode-job-id", id]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "cancelled" } } });
    const preview = ["encode-requeue-preview", "--encode-job-id", id];
    expect(await cli.run(preview)).toMatchObject({ exitCode: 0, result: { ...pairs[0], available: true } });
    expect(await cli.run([...preview, ...encodePairArgs(pairs[1])]))
      .toMatchObject({ exitCode: 0, result: { ...pairs[1], available: true } });
    expect(await cli.run(["encode-requeue", "--key", "synthetic-overlap-requeue", "--encode-job-id", id,
      ...encodePairArgs(pairs[1]!)])).toMatchObject({ exitCode: 0, result: { job: {
      id, catalogBinding: pairs[0], discSelectionId: selection.id, status: "queued",
    } } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("keeps published output and original job references when a correction changes future playback", async () => {
  const cli = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(cli);
  const { access, archive, pair, pairArgs, profile, movie, selection } = seeded;
  try {
    const replacement = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: selection.mediaItemId,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 },
    });
    access.catalog.completeCatalogReview(
      archive.id, access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
      "reviewed_with_selections",
    );
    const outputPath = join(cli.mediaLibraryPath, "synthetic-published.mkv");
    const enqueue = [
      "encode-enqueue", "--key", "synthetic-before-correction", "--encoding-profile-id", profile.id,
      "--output-path", outputPath, ...pairArgs,
    ];
    const original = await cli.run(enqueue);
    expect(original).toMatchObject({ exitCode: 0, result: { job: { catalogBinding: pair, discSelectionId: selection.id } } });
    const { job: { id } } = original.result as { job: { id: string } };
    const claim = access.encodeJobs.claimNext("synthetic-publish-worker")!;
    writeFileSync(outputPath, "Synthetic published bytes");
    access.encodeJobs.complete(claim);

    const retryProfile = access.encodingProfiles.create({
      key: "synthetic-encoding-draft-profile", displayName: "Synthetic draft profile", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const draft = access.discCatalog.reopen({
      discRecordId: movie.id, mutationKey: "synthetic-draft-keeps-encoding",
      completedRevisionId: pair.completedRevisionId, expected: access.discCatalog.read(movie.id).expected,
    });
    expect(draft.draft).not.toBeNull();
    const duringDraft = await cli.run([
      "encode-enqueue", "--key", "synthetic-during-correction", "--encoding-profile-id", retryProfile.id,
      "--output-path", join(cli.mediaLibraryPath, "synthetic-during-correction.mkv"), ...pairArgs,
    ]);
    expect(duringDraft).toMatchObject({ exitCode: 0, result: { job: { catalogBinding: pair } } });
    const { job: { id: queuedId } } = duringDraft.result as { job: { id: string } };

    const corrected = await correctMoviePlayback(cli, seeded);
    expect(corrected).not.toEqual(pair);
    expect(await cli.run(enqueue)).toEqual(original);
    expect(await cli.run(enqueue.map((arg) => arg === "synthetic-before-correction" ? "synthetic-stale-pair" : arg)))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING",
        current: { completedRevisionId: corrected.completedRevisionId } } } });
    expect(await cli.run(["encode-requeue", "--key", "synthetic-requeue-changed-source", "--encode-job-id", id,
      ...encodePairArgs(corrected)])).toMatchObject({
      exitCode: 2, result: { error: { code: "ENCODE_JOB_BINDING_MISMATCH" } },
    });
    expect(await cli.run(["encode-requeue-preview", "--encode-job-id", id])).toMatchObject({
      exitCode: 0, result: { available: false, bindingId: null, completedRevisionId: corrected.completedRevisionId },
    });
    expect(await cli.run(["encode-cancel", "--key", "synthetic-cancel-historical-source", "--encode-job-id", queuedId]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "cancelled", catalogBinding: pair } } });
    expect(await cli.run(["inspect", "encode-jobs", id])).toMatchObject({ exitCode: 0, result: { item: {
      status: "completed", catalogBinding: pair, discSelectionId: selection.id, encodingProfileId: profile.id,
    } } });
    expect(readFileSync(outputPath, "utf8")).toBe("Synthetic published bytes");

    expect(await cli.run(["encode-enqueue", "--key", "synthetic-new-pair", "--encoding-profile-id", profile.id,
      "--output-path", join(cli.mediaLibraryPath, "synthetic-corrected.mkv"), ...encodePairArgs(corrected)])).toMatchObject({
      exitCode: 0, result: { job: { catalogBinding: corrected, discSelectionId: replacement.id } },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("suggests outputs using the locally approved TV Season and Episode numbers", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const title = "Synthetic Lighthouse";
    const tmdbId = 25;
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName: "approved-episode", volumeLabel: title });
    const discRecordId = inspection.discRecordId!;
    const subject = { source: "tmdb", kind: "tv_show", id: tmdbId } as const;
    const candidate = { discRecordId, expectedDecisionRevision: 0, queryId: "synthetic-candidate", subject, title };
    access.discIdentification.save({
      discRecordId, expectedDecisionRevision: 0, mutationKey: "synthetic-tv-encoding-identify",
      identity: { kind: "tv_show", title, subject, seasonNumber: 4 },
      candidateReview: { queryId: candidate.queryId, token: access.discIdentification.signCandidate(candidate) },
    });
    const show = access.catalog.createMediaItem({ kind: "tv_show", title, year: 2020,
      tmdbIdentity: { mediaType: "tv_show", tmdbId } });
    const season = access.catalog.createMediaItem({ kind: "season", title: "Locally named season",
      parentId: show.id, seasonNumber: 4 });
    const episode = access.catalog.createMediaItem({ kind: "episode", title: "Arrival",
      parentId: season.id, episodeNumber: 12 });
    const catalog = access.discCatalog.read(discRecordId);
    const completed = access.discCatalog.save({
      discRecordId, kind: "tv_show", intent: "complete", expected: catalog.expected,
      mutationKey: "synthetic-tv-encoding-catalog",
      season: { seasonId: season.id, expectedRosterRevision: access.discCatalog.readRoster(season.id).rosterRevision },
      edits: [{ action: "map", role: "episode", target: { episodeId: episode.id },
        source: { kind: "whole_title", layoutTitleId: catalog.layout!.titles[0]!.layoutTitleId } }],
    });
    const request = await cli.run(["submit-archive-request", "--key", "synthetic-tv-encoding-copy", "--detected-disc-id", disc.id]);
    expect(request.exitCode).toBe(0);
    const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-tv-copy")!;
    const archive = access.archiveJobs.publish(claim, {
      archivePath: join(cli.originalsLibraryPath, "synthetic-episode.iso"), sizeBytes: 4096,
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-tv-copy"),
    });
    const archiveId = archive.originalDiscArchiveId!;
    access.catalog.createDiscSelection({ originalDiscArchiveId: archiveId, mediaItemId: episode.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    access.catalog.completeCatalogReview(
      archiveId, access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!.updatedAt,
      "reviewed_with_selections",
    );
    expect(await cli.run(["encode-queue"])).toMatchObject({ exitCode: 0, result: { selections: [{
      completedRevisionId: completed.completed!.id, mediaItemId: episode.id,
      suggestedOutputPath: join(cli.mediaLibraryPath, "Synthetic Lighthouse (2020)", "Season 04",
        "Synthetic Lighthouse (2020) - S04E12 - Arrival.mkv"),
    }] } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("rechecks the active profile inside the enqueue transaction", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, pairArgs, profile } = await seedReviewedMovieEncoding(cli);
  try {
    const scheduling = cli.openAccess();
    const enqueue = scheduling.encodeJobs.enqueue;
    const openAccess = () => ({
      ...scheduling,
      encodeJobs: {
        ...scheduling.encodeJobs,
        enqueue(input: Parameters<typeof enqueue>[0], assertSourceDecision?: () => void) {
          access.encodingProfiles.setActive({ id: profile.id, isActive: false, mediaDomain: "dvd_video" });
          return enqueue(input, assertSourceDecision);
        },
      },
    });
    const result = await cli.run([
      "encode-enqueue", "--key", "synthetic-profile-race", ...pairArgs, "--encoding-profile-id", profile.id,
      "--output-path", join(cli.mediaLibraryPath, "synthetic-profile-race.mkv"),
    ], undefined, undefined, { openAccess });
    expect(result).toMatchObject({ exitCode: 2, result: { error: {
      code: "ENCODING_PROFILE_UNAVAILABLE", message: expect.stringContaining("active DVD video Encoding Profile"),
    } } });
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    cli.dispose();
  }
});

it("does not report an unrelated archive as current for a mixed pair", async () => {
  const cli = createOperatorWorkflowFixture();
  const first = await seedReviewedMovieEncoding(cli);
  const second = await seedReviewedMovieEncoding(cli, "-second");
  try {
    const resolve = ["encode-resolve", "--encoding-profile-id", first.profile.id];
    const mixed = { bindingId: first.pair.bindingId, completedRevisionId: second.pair.completedRevisionId };
    expect(await cli.run([...resolve, ...first.pairArgs, ...encodePairArgs(mixed), ...second.pairArgs])).toMatchObject({
      exitCode: 0, result: { resolvedBindings: [
        { ...first.pair, current: { originalDiscArchiveId: first.archive.id, sourceReady: true }, blockingReasons: [] },
        { ...mixed, current: null, logicalJob: null, blockingReasons: [{ code: "STALE_ENCODE_BINDING" }] },
        { ...second.pair, current: { originalDiscArchiveId: second.archive.id, sourceReady: true }, blockingReasons: [] },
      ] },
    });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-mixed-binding", ...encodePairArgs(mixed),
      "--encoding-profile-id", first.profile.id, "--output-path", join(cli.mediaLibraryPath, "synthetic-mixed.mkv")])).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING", current: null } },
    });
    expect(first.access.encodeJobs.list()).toEqual([]);
  } finally {
    first.access.close();
    second.access.close();
    cli.dispose();
  }
});

it.each([false, true])("honors a concurrent keyed enqueue after its pair goes stale, payload changed=%s", async (changed) => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, movie, pairArgs, profile, selection } = await seedReviewedMovieEncoding(cli);
  try {
    const scheduling = cli.openAccess();
    const outputPath = join(cli.mediaLibraryPath, "synthetic-raced-receipt.mkv");
    let competingJobId: string | null = null;
    const replay = scheduling.encodeJobs.replayEnqueue;
    const openAccess = () => ({
      ...scheduling,
      encodeJobs: {
        ...scheduling.encodeJobs,
        replayEnqueue(input: Parameters<typeof replay>[0]) {
          const existing = replay(input);
          if (competingJobId === null) {
            const competing = access.encodeJobs.enqueue({
              ...input, discSelectionId: selection.id,
              outputPath: changed ? join(cli.mediaLibraryPath, "synthetic-competing-path.mkv") : outputPath,
            });
            competingJobId = competing.id;
            const current = access.discCatalog.read(movie.id);
            access.discIdentification.save({
              discRecordId: movie.id, expectedDecisionRevision: current.identification.decisionRevision,
              mutationKey: "synthetic-concurrent-encoding-correction",
              identity: { kind: "movie", title: "Synthetic Reidentified Feature", seasonNumber: null },
            });
            expect(access.archivePlayback.read(archive.id).items[0]?.state).toBe("unresolved");
          }
          return existing;
        },
      },
    });
    const result = await cli.run([
      "encode-enqueue", "--key", "synthetic-concurrent-encoding-receipt", ...pairArgs, "--encoding-profile-id", profile.id,
      "--output-path", outputPath,
    ], undefined, undefined, { openAccess });
    expect(result).toMatchObject(changed
      ? { exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } }
      : { exitCode: 0, result: { job: { id: competingJobId, outputPath } } });
    expect(access.encodeJobs.list()).toHaveLength(1);
  } finally {
    access.close();
    cli.dispose();
  }
});

it("keeps a historical job inspectable when current Catalog evidence is unreadable", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, selection, profile, pair, pairArgs } = await seedReviewedMovieEncoding(cli);
  const healthy = await seedReviewedMovieEncoding(cli, "-healthy");
  try {
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(cli.mediaLibraryPath, "synthetic-historical-job.mkv"),
    });
    access.encodeJobs.requestCancellation(job.id);
    const database = new DatabaseSync(cli.databasePath);
    try {
      database.prepare("UPDATE disc_inspection_scans SET scan_data = ? WHERE disc_inspection_id = ?")
        .run("{", movie.inspection.id);
    } finally {
      database.close();
    }
    expect(await cli.run(["inspect", "encode-jobs", job.id])).toMatchObject({
      exitCode: 0, result: { item: { id: job.id, discSelectionId: selection.id, status: "cancelled",
        availableActions: expect.arrayContaining([expect.objectContaining({
          name: "requeue", eligible: false,
          blockingReasons: [expect.objectContaining({ code: "CONSISTENCY_FAULT" })],
        })]) } },
    });
    expect(await cli.run(["encode-resolve", "--encoding-profile-id", profile.id,
      ...healthy.pairArgs, ...pairArgs, ...healthy.pairArgs])).toMatchObject({
      exitCode: 0, result: { resolvedBindings: [
        { ...healthy.pair, blockingReasons: [], current: { sourceReady: true } },
        { ...pair, logicalJob: null, current: null, blockingReasons: [{ code: "CONSISTENCY_FAULT" }] },
        { ...healthy.pair, blockingReasons: [], current: { sourceReady: true } },
      ] },
    });
  } finally {
    access.close();
    healthy.access.close();
    cli.dispose();
  }
});
