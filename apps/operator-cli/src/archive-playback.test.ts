import { join } from "node:path";
import type { ArchiveReview } from "@rip-dvd/application";
import type { ArchivePlaybackPath } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence } from "./archive-evidence.test-support.js";
import { seedArchivePlayback, seedCheckpointPlayback } from "./archive-playback.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it.each(["archive-first", "catalog-first"])("proves a completed mapping on a saved full copy, %s", async (order) => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    let archive = order === "archive-first" ? await saveArchive() : null;
    if (archive) {
      expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({
        exitCode: 0, result: { binding: { state: "unresolved", items: [] } },
      });
    }
    const completed = movie.complete("complete", "synthetic-playback-completion").completed!;
    archive ??= await saveArchive();
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({
      exitCode: 0, result: {
        cataloging: { completedRevisionId: completed.id },
        binding: { state: "compatible", items: [{ state: "compatible",
          playback: { titleNumber: 1, chapterStart: null, chapterEnd: null, effectiveAngle: 1 },
        }] },
        encodingReadiness: { state: "blocked", reasons: [{ code: "ARCHIVE_REVIEW_REQUIRED" }] },
      },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it.each(["unique", "ambiguous", "changed"])("rechecks %s paths when Recovery advances the checkpoint", async (path) => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, completed, manifest, recordObservations, observation, recordInitialStructure } = await seedCheckpointPlayback(cli);
  const run = (verb: string, ...flags: string[]) => cli.run(["archive-review", verb, archive.id, ...flags]);
  try {
    const original = recordObservations([observation(1)]).items[0]!.observation;
    expect(await run("show")).toMatchObject({ exitCode: 0, result: { binding: { state: "unresolved",
      items: [{ reasons: [{ code: "TITLE_IDENTITY_ORIGIN_UNPROVED" }] }],
    } } });
    await recordInitialStructure();
    const initial = await run("show");
    expect(initial).toMatchObject({ exitCode: 0, result: {
      binding: { state: "compatible", items: [{ playback: { titleNumber: 1, effectiveAngle: 1 } }] },
      encodingReadiness: { state: "blocked", reasons: expect.arrayContaining([{ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE",
        message: expect.any(String) }]) },
    } });
    const { expected: before, binding: { items: [first] } } = initial.result as ArchiveReview;
    const review = (expected: ArchiveReview["expected"], playback: ArchivePlaybackPath) => ({
      action: "bind_playback", expected, mappingId: first!.mapping.mappingId, playback,
    });
    const preview = (request: unknown) => run("preview", "--json", JSON.stringify(request));
    const commit = (request: unknown, key: string) => run("commit", "--key", key, "--json", JSON.stringify(request));
    const requested = review(before, first!.playback!);
    const { result: acceptedPreview } = await preview(requested);
    const confirmed = { ...requested, previewToken: (acceptedPreview as { previewToken: string }).previewToken, acknowledge: true };
    const recorded = await commit(confirmed, "synthetic-prior-playback");
    expect(recorded).toMatchObject({ exitCode: 0, result: { decision: { binding: { reviewed: true } } } });
    const next = advanceCommittedArchiveEvidence(cli, manifest, {
      outcome: "recovered", projectCheckpoint: access.dvdRecovery.reconcileCheckpoint,
    });
    expect(await run("show")).toMatchObject({ exitCode: 0, result: { binding: { items: [
      { reasons: [{ code: "TITLE_IDENTITY_UNAVAILABLE" }] },
    ] } } });
    const observations = path === "unique" ? [observation(4)]
      : path === "ambiguous" ? [observation(4), observation(5)] : [observation(1, 2)];
    recordObservations(observations);
    const read = await run("show");
    const { expected, binding: { items: [current] } } = read.result as ArchiveReview;
    expect(expected.checkpoint?.manifestId).toBe(next.id);
    expect(current?.reviewed).toBe(false);
    if (path === "unique") {
      expect(current).toMatchObject({ state: "compatible", playback: { titleNumber: 4, titleIdentityId: original.titleIdentityId },
        proof: { kind: "title_identity", originalObservationId: original.id } });
    } else {
      expect(current).toMatchObject({ state: "unresolved", reasons: [
        { code: path === "ambiguous" ? "PLAYBACK_PATH_AMBIGUOUS" : "PLAYBACK_PATH_INCOMPATIBLE" },
      ] });
    }
    const proposal = review(expected, { ...first!.playback!, titleNumber: 99 });
    expect(await preview(proposal)).toMatchObject({ exitCode: 0, result: { previewToken: null,
      blockingReasons: expect.arrayContaining([expect.objectContaining({ code: "PLAYBACK_PROPOSAL_UNPROVED" })]),
    } });
    if (path === "ambiguous") {
      const choice = review(expected, current!.candidates[1]!.playback);
      const candidate = await preview(choice);
      const token = (candidate.result as { previewToken: string }).previewToken;
      expect(await commit({ ...choice, previewToken: token, acknowledge: true }, "synthetic-choose-proved-path")).toMatchObject({
        exitCode: 0, result: { decision: { binding: { playback: { titleNumber: 5 }, state: "compatible", reviewed: true } } },
      });
    }
    expect(await commit(confirmed, "synthetic-prior-playback")).toEqual(recorded);
    expect(await commit(confirmed, "synthetic-stale-playback")).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } },
    });
    expect(await run("history", "--collection", "bindings", "--revision", "1")).toMatchObject({
      exitCode: 0, result: { count: expect.any(Number), items: [{
        current: false, expected: { completedRevisionId: completed.id, checkpoint: { revision: 1 } },
        binding: { playback: { titleNumber: 1 }, reviewed: true },
      }] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("previews a correction against saved bindings, retains prior evidence, and changes future output names", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const completed = movie.complete("complete", "synthetic-original-feature");
    const first = completed.completed!.dispositions.find((item) => item.action === "map")!;
    const show = () => cli.run(["archive-review", "show", archive.id]);
    const submitted = await cli.run(["disc-catalog", "reopen", movie.id, "--key", "synthetic-correction-start",
      "--json", JSON.stringify({ expected: completed.expected, completedRevisionId: completed.completed!.id })]);
    expect(submitted.exitCode).toBe(0);
    const draft = access.discCatalog.read(movie.id);
    expect(await show()).toMatchObject({ result: { binding: { state: "compatible" },
      cataloging: { draftRevisionId: draft.draft!.id, completedRevisionId: completed.completed!.id },
    } });
    const [firstTitle, secondTitle] = draft.layout!.titles;
    const changes = {
      discRecordId: movie.id, expected: draft.expected, kind: "movie", intent: "complete",
      edits: [
        { action: "remove_disposition", layoutTitleId: firstTitle!.layoutTitleId, mappingId: first.mappingId },
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: secondTitle!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId: firstTitle!.layoutTitleId,
          chapterStart: 1, chapterEnd: 2 }, target: { createExtra: { title: "Synthetic Bonus" } } },
      ],
    } as const;
    const preview = () => cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(changes)]);
    const initial = await preview();
    expect(initial).toMatchObject({ exitCode: 0, result: {
      affectedBindings: [{ archiveId: archive.id, before: { items: [{ playback: { titleNumber: 1 } }] },
        after: expect.arrayContaining([
          expect.objectContaining({ role: "main_feature", playback: expect.objectContaining({ titleNumber: 2 }) }),
          expect.objectContaining({ role: "bonus_feature", playback: expect.objectContaining({ titleNumber: 1, chapterStart: 1, chapterEnd: 2, effectiveAngle: 1 }) }),
        ]) }],
      futureOutputs: expect.arrayContaining([
        expect.objectContaining({ relativePath: "Synthetic Playback Feature/extras/Synthetic Bonus.mkv" }),
      ]),
      affectedWork: [],
    } });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id, sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    const archiveRevision = access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt;
    access.catalog.completeCatalogReview(archive.id, archiveRevision, "reviewed_with_selections");
    const profile = access.encodingProfiles.create({
      key: "synthetic-correction-profile", displayName: "Synthetic", mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" },
    });
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(cli.mediaLibraryPath, "synthetic-correction-original.mkv") });
    const finish = (result: unknown) => access.discCatalog.save({
      ...changes, mutationKey: "synthetic-apply-correction", acknowledge: true,
      previewToken: (result as { previewToken: string }).previewToken,
    });
    expect(() => finish(initial.result)).toThrow(expect.objectContaining({ code: "STALE_CATALOG_REVISION" }));
    const refreshed = await preview();
    expect(refreshed).toMatchObject({ exitCode: 0, result: { affectedWork: [{ id: job.id, status: "queued" }] } });
    const correction = finish(refreshed.result);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      cataloging: { completedRevisionId: correction.completed!.id },
      binding: { state: "compatible" },
      encodingReadiness: { state: "blocked", reasons: [{ code: "PLAYBACK_REVIEW_REQUIRED" }] },
    } });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "bindings"])).toMatchObject({
      exitCode: 0, result: { items: [{ current: false, expected: { completedRevisionId: completed.completed!.id },
        binding: { mapping: { mappingId: first.mappingId }, playback: { titleNumber: 1 } } }] },
    });
    expect(access.encodeJobs.find(job.id)).toMatchObject({ status: "queued", discSelectionId: selection.id, outputPath: job.outputPath });
  } finally {
    access.close();
    cli.dispose();
  }
});
