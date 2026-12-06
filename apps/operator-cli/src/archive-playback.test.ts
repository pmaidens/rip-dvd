import { join } from "node:path";
import type { ArchiveReview } from "@rip-dvd/application";
import type { ArchivePlaybackPath } from "@rip-dvd/data-access";
import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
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

it("proves the inspected title on a saved ISO with a verified corrected extent", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, manifest, recordObservations, observation } = await seedCheckpointPlayback(cli, { corrected: true });
  try {
    recordObservations([observation(1)]);
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({
      exitCode: 0, result: {
        archive: { sizeBytes: 2048 },
        expected: { checkpoint: { manifestId: manifest.id } },
        binding: { state: "compatible", items: [{ playback: { titleNumber: 1, effectiveAngle: 1 },
          proof: { kind: "title_identity" } }] },
        encodingReadiness: { admissionAvailable: false },
      },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it.each(["unique", "ambiguous", "changed"])("rechecks %s paths when Recovery advances the checkpoint", async (path) => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, completed, manifest, recordObservations, observation, recordStructure, recordDamage } = await seedCheckpointPlayback(cli);
  const run = (verb: string, ...flags: string[]) => cli.run(["archive-review", verb, archive.id, ...flags]);
  try {
    const original = recordObservations([observation(1)]).items[0]!.observation;
    expect(await run("show")).toMatchObject({ exitCode: 0, result: { binding: { state: "unresolved",
      items: [{ reasons: [{ code: "TITLE_IDENTITY_ORIGIN_UNPROVED" }] }],
    } } });
    await recordStructure();
    const initial = await run("show");
    expect(initial).toMatchObject({ exitCode: 0, result: {
      binding: { state: "compatible", items: [{ playback: { titleNumber: 1, effectiveAngle: 1 } }] },
      encodingReadiness: { state: "blocked", admissionAvailable: false, admissionReasons: expect.arrayContaining([{ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE",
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
      outcome: "recovered", projectCheckpoint: access.dvdRecovery.reconcileCheckpoint, publishFilesystemCheckpoint: true,
    });
    expect(await run("show")).toMatchObject({ exitCode: 0, result: { binding: { items: [
      { reasons: [{ code: "TITLE_IDENTITY_UNAVAILABLE" }] },
    ] } } });
    const observations = path === "unique" ? [observation(4)]
      : path === "ambiguous" ? [observation(4), observation(5)] : [observation(1, 2)];
    const reviewSet = recordObservations(observations);
    const read = await run("show");
    const { expected, binding: { items: [current] } } = read.result as ArchiveReview;
    expect(expected.checkpoint?.manifestId).toBe(next.id);
    expect(current?.reviewed).toBe(false);
    if (path === "unique") {
      expect(current).toMatchObject({ state: "compatible", playback: { titleNumber: 4, titleIdentityId: original.titleIdentityId },
        proof: { kind: "title_identity", originalObservationId: original.id } });
      await recordStructure();
      const continued = reviewSet.items.find((item) => item.presentAtCurrentCheckpoint)!;
      expect(await recordDamage(continued.observation)).not.toBeNull();
      expect(await run("show")).toMatchObject({ exitCode: 0, result: {
        binding: { reviewEvidence: { titleDamage: { state: "not_recorded", currentDecisionId: null } } },
        encodingReadiness: { sourceReady: true, admissionAvailable: false, reasons: [] },
      } });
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
      async function choose(index: number, key: string) {
        const choice = review(expected, current!.candidates[index]!.playback);
        const candidate = await preview(choice);
        expect(candidate).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
        const token = (candidate.result as { previewToken: string }).previewToken;
        const result = await commit({ ...choice, previewToken: token, acknowledge: true }, key);
        expect(result).toMatchObject({ exitCode: 0, result: { decision: {
          binding: { playback: { titleNumber: index + 4 }, state: "compatible", reviewed: true },
        } } });
        return (result.result as { decision: { id: string } }).decision.id;
      }
      const firstChoice = await choose(1, "synthetic-choose-first-path");
      await choose(0, "synthetic-choose-other-path");
      const chosenAgain = await choose(1, "synthetic-choose-first-path-again");
      expect(chosenAgain).not.toBe(firstChoice);
      expect(await run("show")).toMatchObject({ result: {
        binding: { items: [{ playback: { titleNumber: 5 }, reviewReceiptId: chosenAgain }] },
      } });
      expect(await run("history", "--collection", "bindings", "--revision", "2")).toMatchObject({
        result: { items: [{ id: chosenAgain, current: true }, { current: false }, { id: firstChoice, current: false }] },
      });

      for (const action of ["archive_only", "reopen"]) {
        const source = await run("show");
        const input = { action, expected: (source.result as ArchiveReview).expected };
        const choice = await preview(input);
        expect(choice).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
        expect(await commit({ ...input, previewToken: (choice.result as { previewToken: string }).previewToken,
          acknowledge: true }, `synthetic-${action}`)).toMatchObject({ exitCode: 0 });
        expect(await run("show")).toMatchObject({ result: {
          binding: { items: [{ playback: { titleNumber: 5 }, reviewReceiptId: chosenAgain }] },
        } });
        expect(await run("history", "--collection", "bindings", "--history-id", chosenAgain)).toMatchObject({
          exitCode: 0, result: { items: [{ id: chosenAgain, current: true }] },
        });
      }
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

it("retains automatic proof when a new Disc Identification invalidates the completed mapping", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const completed = movie.complete("complete", "synthetic-original-identification");
    const archive = await saveArchive();
    access.discIdentification.save({
      discRecordId: movie.id, mutationKey: "synthetic-change-identification",
      expectedDecisionRevision: completed.identification.decisionRevision,
      identity: { kind: "movie", title: "Synthetic Retitled Feature", seasonNumber: null },
    });
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({
      exitCode: 0, result: { binding: { state: "unresolved", items: [{ reasons: [{ code: "MAPPING_REVIEW_REQUIRED" }] }] } },
    });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "bindings"])).toMatchObject({
      exitCode: 0, result: { items: [{ current: false, binding: { state: "compatible", playback: { titleNumber: 1 } } }] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("flags duplicate future names for distinct chapter selections mapped to one extra", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie } = seedArchivePlayback(cli);
  try {
    const completed = movie.complete("complete", "synthetic-duplicates-completed");
    const draft = access.discCatalog.reopen({
      discRecordId: movie.id, expected: completed.expected, completedRevisionId: completed.completed!.id, mutationKey: "synthetic-duplicates-reopen",
    });
    const extra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic Split Extra", parentId: movie.movie.id });
    const layoutTitleId = draft.layout!.titles[1]!.layoutTitleId;
    const input = { kind: "movie", intent: "complete", expected: draft.expected, edits: [1, 2].map((chapter) => ({
      action: "map", role: "bonus_feature",
      source: { kind: "chapter_range", layoutTitleId, chapterStart: chapter, chapterEnd: chapter },
      target: { mediaItemId: extra.id },
    })) };
    const result = await cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(input)]);
    expect(result).toMatchObject({ exitCode: 0, result: { futureOutputs: [
      { role: "main_feature", requiresDistinctName: false },
      { role: "bonus_feature", requiresDistinctName: true },
      { role: "bonus_feature", requiresDistinctName: true },
    ] } });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("keeps a source decision current only for its exact binding set and preserves its earlier evidence", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, archive, completed, movie, extra, observation, recordObservations, recordStructure, recordDamage } = await seedCheckpointPlayback(cli, { withExtra: true });
  try {
    const { items } = recordObservations([observation(1), observation(2, 2)]);
    const excludedTitle = items.find((item) => item.observation.displayTitleNumber === 2)!.observation;
    access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 }, mediaItemId: movie.movie.id });
    access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 }, mediaItemId: extra!.id });
    await recordStructure();
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare(`UPDATE archive_recoveries SET status = 'stopped', stop_operation_id = 'synthetic-stop',
        stop_requested_at = updated_at, stopped_at = updated_at WHERE original_disc_archive_id = ?`).run(archive.id);
    });
    const assessment = await recordDamage(...items.map((item) => item.observation));
    expect(assessment).not.toBeNull();
    const preview = await cli.run(["catalog-review", "preview-damage-acceptance", archive.id,
      "--exclude-title-identity", excludedTitle.titleIdentityId]);
    expect(preview).toMatchObject({ exitCode: 0, result: { available: true, previewToken: expect.any(String) } });
    const plan = preview.result as {
      previewToken: string; assessmentIdentity: string; reviewSetIdentity: string; catalogMappingProjectionId: string;
      reviewedContentIdentity: string; current: { checkpoint: { revision: number; manifestDigest: string } };
    };
    const result = await cli.run(["catalog-review", "accept-damage", archive.id, "--key", "synthetic-accept-binding-damage",
      "--json", JSON.stringify({
        operator: "Synthetic operator", previewToken: plan.previewToken, checkpointRevision: plan.current.checkpoint.revision,
        checkpointDigest: plan.current.checkpoint.manifestDigest, assessmentIdentity: plan.assessmentIdentity,
        reviewSetIdentity: plan.reviewSetIdentity, catalogMappingProjectionId: plan.catalogMappingProjectionId,
        reviewedContentIdentity: plan.reviewedContentIdentity, excludedTitleIdentityIds: [excludedTitle.titleIdentityId], mainFeatureResolutions: [],
        damageAcknowledgement: true,
      })]);
    expect(result.exitCode).toBe(0);
    const show = () => cli.run(["archive-review", "show", archive.id]);
    const original = await show();
    expect(original).toMatchObject({ exitCode: 0, result: { binding: { reviewEvidence: { titleDamage: { state: "accepted",
      currentDecisionId: expect.any(String) } }, items: [
        { playback: { titleNumber: 1 }, readinessReasons: [] },
        { playback: { titleNumber: 2 }, readinessReasons: [{ code: "TITLE_DAMAGE_REVIEW_REQUIRED" }] },
      ] }, encodingReadiness: { sourceReady: true, admissionAvailable: false } } });
    const old = (original.result as ArchiveReview).binding.reviewEvidence.titleDamage!;
    const current = access.discCatalog.read(movie.id);
    const draft = access.discCatalog.reopen({
      discRecordId: movie.id, expected: current.expected, completedRevisionId: completed.id, mutationKey: "synthetic-reopen-damage-catalog",
    });
    const prior = completed.dispositions.find((item) => item.action === "map")!;
    const changes = { discRecordId: movie.id, kind: "movie", intent: "complete", expected: draft.expected, edits: [
      { action: "remove_disposition", layoutTitleId: prior.source.layoutTitleId, mappingId: prior.mappingId },
      { action: "map", role: "bonus_feature", source: prior.source, target: { createExtra: { title: "Synthetic Cut" } } },
    ] } as const;
    const correction = await cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(changes)]);
    expect(correction.exitCode).toBe(0);
    access.discCatalog.save({ ...changes, mutationKey: "synthetic-save-damage-correction",
      previewToken: (correction.result as { previewToken: string }).previewToken, acknowledge: true });
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      binding: { state: "compatible", reviewEvidence: { titleDamage: { state: "binding_review_required",
        currentDecisionId: null, latestDecisionId: old.currentDecisionId } } },
      encodingReadiness: { sourceReady: false, admissionAvailable: false, reasons: [{ code: "TITLE_DAMAGE_REVIEW_REQUIRED" }] },
    } });
    expect(await cli.run(["archive-review", "history", archive.id, "--collection", "bindings"])).toMatchObject({
      exitCode: 0, result: { count: 2, items: [
        { current: false, reviewEvidence: { titleDamage: { currentDecisionId: old.currentDecisionId } } },
        { current: false, reviewEvidence: { titleDamage: { currentDecisionId: old.currentDecisionId } } },
      ] },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});
