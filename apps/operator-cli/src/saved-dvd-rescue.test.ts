import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { claimNextEncodeJob, encodeOutputArtifactIdentity, type EncodeQueueBindingResolution } from "@rip-dvd/application";
import type { CatalogMapping, SavedDvdRescueAcceptance } from "@rip-dvd/data-access";
import { expect, it, vi } from "vitest";

import { withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { seedReviewedMovieEncoding } from "./archive-playback.test-support.js";
import { retainSyntheticFailedOutput } from "./encode-output-failed.test-support.js";
import { publishSyntheticClaim } from "./encode-output-provenance.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { completeSyntheticSavedRescueCatalog, correctSyntheticSavedRescueCatalog, nativeRescueFixtures,
  rescueSidecarInput, seedSavedDvdRescue, writeSyntheticSavedRescueInspector } from "./saved-dvd-rescue.test-support.js";

it.each([false, true])("queues an unaffected chapter range without acceptance (Catalog first: %s)", async (catalogFirst) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const clean = { startLba: 0, sectorCount: 1 };
    const missing = { startLba: 1, sectorCount: 1 };
    const complete = (range: typeof clean) => ({ complete: true, ranges: [range] });
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, sourceMaps: [
      { navigation: complete(clean), chapters: [complete(clean), complete(missing)] },
      { navigation: complete(clean), chapters: [complete(missing), { complete: false, ranges: [] }] },
    ] });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const chooseReview = async (action: "archive_only" | "reopen") => {
      const { expected } = (await cli.run(["archive-review", "show", id])).result as { expected: unknown };
      const input = { action, expected };
      const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
      expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = preview.result as { previewToken: string };
      expect(await cli.run(["archive-review", "commit", id, "--key", `synthetic-unaffected-${action}`, "--stdin"], undefined,
        JSON.stringify({ ...input, previewToken, acknowledge: true }))).toMatchObject({ exitCode: 0 });
    };
    if (!catalogFirst) await chooseReview("archive_only");
    const prior = catalogFirst ? completeSyntheticSavedRescueCatalog(access, movie, true, { reviewOverlappingWholeTitle: true }) : null;
    const input = { action: "record_saved_rescue", evidence: {
      ...evidence, playbackObservation: { ...evidence.playbackObservation, titleNumber: 2, chapterEnd: 2 },
    } };
    const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
    const { previewToken } = preview.result as { previewToken: string };
    expect(await cli.run(["archive-review", "commit", id, "--key", "synthetic-source-map", "--stdin"], undefined,
      JSON.stringify({ ...input, previewToken, acknowledge: true }))).toMatchObject({ exitCode: 0 });
    const completed = prior ?? completeSyntheticSavedRescueCatalog(access, movie, true);
    if (catalogFirst) await chooseReview("archive_only");
    expect(await cli.run(["encode-queue"])).toMatchObject({ exitCode: 0, result: { selections: [] } });
    await chooseReview("reopen");
    expect(await cli.run(["archive-review", "show", id])).toMatchObject({ exitCode: 0, result: { rescue: {
      playbackObservation: { titleNumber: 2, chapterEnd: 2, sampleDecode: "succeeded" },
      inspection: { paths: [
        { titleNumber: 1, damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: 1, uniqueSourceSectorCount: 2,
          knownUnrecoveredSourceRanges: [missing], knownUnrecoveredSourceRangesTruncated: false } },
        { titleNumber: 2, damage: { mappingComplete: false, knownUnrecoveredSourceSectorCount: 1, uniqueSourceSectorCount: null,
          knownUnrecoveredSourceRanges: [missing], knownUnrecoveredSourceRangesTruncated: false } },
      ] },
      mappings: expect.arrayContaining([
        expect.objectContaining({ titleNumber: 1, chapterStart: 1, chapterEnd: 1, acceptance: null, blockingReasons: [],
          damage: expect.objectContaining({ mappingComplete: true, knownUnrecoveredSourceSectorCount: 0, uniqueSourceSectorCount: 1 }) }),
        expect.objectContaining({ titleNumber: 2, acceptance: null, blockingReasons: [
          expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" }),
        ] }),
        ...(catalogFirst ? [expect.objectContaining({ titleNumber: 1, chapterStart: 1, chapterEnd: 2,
          blockingReasons: [expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" })] })] : []),
      ]),
    } } });
    const profile = access.encodingProfiles.create({ key: "synthetic-unaffected", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const profileArgs = ["--encoding-profile-id", profile.id];
    const queue = await cli.run(["encode-queue", ...profileArgs]);
    expect(queue).toMatchObject({ exitCode: 0, result: { selections: [
      { bindingId: expect.any(String), completedRevisionId: completed.id, logicalJob: null },
    ] } });
    const { selections: [{ bindingId }] } = queue.result as { selections: [{ bindingId: string }] };
    const pair = ["--binding-id", bindingId, "--completed-revision-id", completed.id];
    const resolve = await cli.run(["encode-resolve", ...pair, ...profileArgs]);
    const { resolvedBindings: [binding] } = resolve.result as { resolvedBindings: [EncodeQueueBindingResolution] };
    expect(binding).toMatchObject({ current: { expectedSourceDecision: { acceptanceIdentity: null } }, blockingReasons: [] });
    const enqueue = (name: string) => cli.run(["encode-enqueue", ...pair, ...profileArgs, "--key", name,
      "--output-path", join(cli.mediaLibraryPath, "synthetic-unaffected.mkv"),
      "--source-decision", JSON.stringify(binding.current!.expectedSourceDecision)]);
    const scheduled = await enqueue("synthetic-unaffected-encode");
    expect(scheduled).toMatchObject({ exitCode: 0, result: { job: { status: "queued" } } });
    const { job } = scheduled.result as { job: { id: string } };
    if (catalogFirst) {
      const { mappingId } = completed.dispositions.find((item): item is CatalogMapping =>
        item.action === "map" && item.role === "bonus_feature" && item.source.kind === "whole_title")!;
      const approval = { action: "accept_saved_rescue_title_damage", mappingId, operator: "Synthetic Operator" };
      const planned = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(approval));
      expect(planned).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = planned.result as { previewToken: string };
      expect(await cli.run(["archive-review", "commit", id, "--key", "synthetic-overlapping-acceptance", "--stdin"], undefined,
        JSON.stringify({ ...approval, previewToken, acknowledge: true }))).toMatchObject({ exitCode: 0 });
      const claim = await claimNextEncodeJob(access, "synthetic-worker", cli.originalsLibraryPath);
      expect(claim).toMatchObject({ id: job.id });
      expect(access.encodeJobs.findClaimSnapshot(claim!.claimToken)).toMatchObject({ source: {
        acceptance: null, damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: 0 },
        resolvedSource: { chapterStart: 1, chapterEnd: 1 }, rescueEvidence: { source: { sha256: evidence.sourceSha256 } },
      } });
      publishSyntheticClaim(access, claim!);
      expect(await cli.run(["encode-output", "inspect", encodeOutputArtifactIdentity(claim!.id)], undefined, undefined,
        { encodeOutputMediaProbe: async () => ({ durationSeconds: 10, streams: [] }) })).toMatchObject({
        exitCode: 0, result: { artifact: { sourceDamage: { knownSourceDamage: false, unknownImpact: false },
          validation: { result: "passed" } } },
      });
    } else {
      const changed = Buffer.from(bytes);
      changed[0] = 7;
      writeFileSync(archivePath, changed);
      expect(await enqueue("synthetic-unaffected-stale")).toMatchObject({
        exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING" } },
      });
      expect(await claimNextEncodeJob(access, "synthetic-worker", cli.originalsLibraryPath)).toBeNull();
    }
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("records a retained rescue before Cataloging and invalidates its evidence when the saved bytes change", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, rescueMap, archivePath, bytes, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    // Older publications stored a content fingerprint, while Cataloging uses
    // the canonical layout of the archived job's original DVD inspection.
    rescueMap.fingerprint = `sha256:${"a".repeat(64)}`;
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare("UPDATE original_disc_archives SET fingerprint = ? WHERE id = ?").run(rescueMap.fingerprint, id);
    });
    const sha256 = evidence.sourceSha256;
    const input = { action: "record_saved_rescue", evidence: { ...evidence, ...rescueSidecarInput(rescueMap) } };
    const preview = (payload: unknown) => cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(payload));
    const commit = (payload: unknown, key = "synthetic-import") =>
      cli.run(["archive-review", "commit", id, "--key", key, "--stdin"], undefined, JSON.stringify(payload));
    const show = () => cli.run(["archive-review", "show", id]);

    const invalidBitmap = structuredClone(rescueMap);
    invalidBitmap.recoveryProtocol.badSectorBitmapHex = "82";
    const malformed = { ...input, evidence: { ...input.evidence, ...rescueSidecarInput(invalidBitmap) } };
    expect(await preview(malformed)).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    const mismatch = structuredClone(input);
    mismatch.evidence.archiveJobId = "different-job" as typeof evidence.archiveJobId;
    expect(await preview(mismatch)).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });

    const transplantedMap = structuredClone(rescueMap);
    transplantedMap.imageFilesystemIdentity = "1:3";
    transplantedMap.recoveryProtocol.badSectorBitmapHex = "01";
    const transplanted = rescueSidecarInput(transplantedMap);
    expect(await preview({ ...input, evidence: { ...input.evidence, rescueMapJson: transplanted.rescueMapJson } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });
    const wrongPlaceholders = { ...input, evidence: { ...input.evidence, ...transplanted } };
    const placeholderPreview = (await preview(wrongPlaceholders)).result as { previewToken: string };
    expect(await commit({ ...wrongPlaceholders, previewToken: placeholderPreview.previewToken, acknowledge: true },
      "synthetic-wrong-placeholders")).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });

    const review = await preview(input);
    expect(review).toMatchObject({ exitCode: 0, result: {
      previewToken: expect.any(String), expected: { archiveReviewRevision: expect.any(String), checkpoint: null },
      acknowledgementRequired: true, affectedIds: { originalDiscArchiveId: id }, blockingReasons: [],
    } });
    const confirmed = { ...input, previewToken: (review.result as { previewToken: string }).previewToken, acknowledge: true };
    const differentBytes = { ...input, evidence: { ...input.evidence, sourceSha256: "a".repeat(64) } };
    const different = await preview(differentBytes);
    expect(await commit({ ...differentBytes, previewToken: (different.result as { previewToken: string }).previewToken,
      acknowledge: true }, "synthetic-wrong-iso")).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_SOURCE_MISMATCH" } } });

    // The native inspector is qualified against authored DVD media in the Docker gate.
    // Exercise the CLI and database with both outcomes from its process protocol.
    writeSyntheticSavedRescueInspector(cli.operatorHostPath);
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const absentTitle = { ...input, evidence: { ...input.evidence,
      playbackObservation: { ...evidence.playbackObservation, titleNumber: 99 } } };
    const absentTitlePreview = (await preview(absentTitle)).result as { previewToken: string };
    expect(await commit({ ...absentTitle, previewToken: absentTitlePreview.previewToken, acknowledge: true },
      "synthetic-rescue-absent-title")).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_OBSERVATION_MISMATCH" } } });
    const saved = await commit(confirmed);
    expect(saved).toMatchObject({ exitCode: 0, result: { rescue: {
      source: { sha256, sizeBytes: bytes.length }, unrecoveredSource: { badSectorCount: 1, badAreaCount: 1 },
      playbackObservation: { sampleDecode: "succeeded", provenance: "operator_reported",
        decoder: { name: "Synthetic DVD decoder", version: "1", settings: ["default angle"] } },
      inspection: { paths: [
        { state: "proved", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2, damageImpact: "unknown" },
        { state: "unresolved", titleNumber: 2, reason: { code: "RESCUE_ANGLE_UNSUPPORTED" } },
      ] },
    } } });
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      archive: { integrity: "unknown" }, rescue: { state: "verified" },
      cataloging: { completedRevisionId: null }, encodingReadiness: { sourceReady: false },
    } });

    const completed = completeSyntheticSavedRescueCatalog(access, movie);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      rescue: { state: "verified", completedRevisionId: completed.id,
        mappings: [
          { state: "compatible", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2, damageImpact: "unknown" },
          { state: "unresolved", reason: { code: "RESCUE_ANGLE_UNSUPPORTED" } },
        ] },
      encodingReadiness: { sourceReady: false },
    } });
    const reviewState = (await show()).result as {
      rescue: { mappings: Array<{ mappingId: string }> };
    };
    const acceptance = {
      action: "accept_saved_rescue_title_damage",
      mappingId: reviewState.rescue.mappings[0]!.mappingId,
      operator: "Synthetic Operator",
    };
    expect(await preview({ ...acceptance, mappingId: reviewState.rescue.mappings[1]!.mappingId }))
      .toMatchObject({ exitCode: 0, result: { previewToken: null, blockingReasons: [{ code: "RESCUE_ANGLE_UNSUPPORTED" }] } });
    const priorPreview = await preview(acceptance);
    for (const action of ["archive_only", "reopen"]) {
      const { expected } = (await show()).result as { expected: unknown };
      const choice = { action, expected };
      const planned = await preview(choice);
      expect(planned).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = planned.result as { previewToken: string };
      expect(await commit({ ...choice, previewToken, acknowledge: true }, `synthetic-rescue-${action}`)).toMatchObject({ exitCode: 0 });
    }
    expect(await commit({ ...acceptance, previewToken: (priorPreview.result as { previewToken: string }).previewToken,
      acknowledge: true }, "synthetic-old-acceptance")).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } } });
    const acceptedPreview = await preview(acceptance);
    expect(acceptedPreview).toMatchObject({ exitCode: 0, result: {
      previewToken: expect.any(String), damageImpact: "unknown",
      selection: { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 },
    } });
    const acceptedInput = { ...acceptance, previewToken: (acceptedPreview.result as { previewToken: string }).previewToken,
      acknowledge: true };
    const accepted = await commit(acceptedInput, "synthetic-title-acceptance");
    expect(accepted).toMatchObject({ exitCode: 0, result: {
      decision: { id: expect.any(String), operator: "Synthetic Operator", source: { sha256 }, damageImpact: "unknown" },
    } });
    expect(await commit(acceptedInput, "synthetic-title-acceptance")).toEqual(accepted);
    const { decision } = accepted.result as { decision: { id: string } };
    expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", decision.id]))
      .toMatchObject({ exitCode: 0, result: { items: [{ operation: "archive_review.accept_saved_rescue_title_damage", outcome: accepted.result }] } });
    const profile = access.encodingProfiles.create({ key: "synthetic-rescue", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const queue = await cli.run(["encode-queue", "--encoding-profile-id", profile.id]);
    expect(queue).toMatchObject({ exitCode: 0, result: {
      selections: [{ bindingId: expect.any(String), completedRevisionId: completed.id, logicalJob: null }],
    } });
    const { selections: [{ bindingId }] } = queue.result as { selections: [{ bindingId: string }] };
    const pair = ["--binding-id", bindingId, "--completed-revision-id", completed.id];
    const profileArgs = ["--encoding-profile-id", profile.id];
    const resolve = await cli.run(["encode-resolve", ...pair, ...profileArgs]);
    const { resolvedBindings: [binding] } = resolve.result as { resolvedBindings: [EncodeQueueBindingResolution] };
    expect(binding).toMatchObject({ current: { expectedSourceDecision: { checkpoint: null, acceptanceIdentity: decision.id } }, blockingReasons: [] });
    const decisionArgs = ["--source-decision", JSON.stringify(binding.current!.expectedSourceDecision)];
    const enqueue = ["encode-enqueue", ...pair, ...profileArgs, "--key", "synthetic-rescue-queue",
      "--output-path", join(cli.mediaLibraryPath, "synthetic-rescue.mkv")];
    expect(await cli.run(enqueue)).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ENCODE_SOURCE_DECISION" } } });
    const scheduled = await cli.run([...enqueue, ...decisionArgs]);
    expect(scheduled).toMatchObject({ exitCode: 0, result: { job: { status: "queued" } } });
    const { job } = scheduled.result as { job: { id: string } };
    expect(access.encodeJobs.claimNext("synthetic-legacy-worker")).toBeNull();
    const ordinary = await seedReviewedMovieEncoding(cli, "-order");
    const lowerPriority = ordinary.access.encodeJobs.enqueue({ discSelectionId: ordinary.selection.id,
      encodingProfileId: ordinary.profile.id, priority: -5, outputPath: join(cli.mediaLibraryPath, "synthetic-ordinary.mkv") });
    ordinary.access.close();
    access.encodingProfiles.setActive({ id: profile.id, mediaDomain: "dvd_video", isActive: false });
    const claim = await claimNextEncodeJob(access, "synthetic-rescue-worker", cli.originalsLibraryPath);
    expect(claim).toMatchObject({ id: job.id });
    access.encodingProfiles.setActive({ id: profile.id, mediaDomain: "dvd_video", isActive: true });
    const ordinaryClaim = await claimNextEncodeJob(access, "synthetic-rescue-worker", cli.originalsLibraryPath);
    expect(ordinaryClaim).toMatchObject({ id: lowerPriority.id });
    access.encodeJobs.fail(ordinaryClaim!, "Synthetic ordinary queue comparison");
    const failed = retainSyntheticFailedOutput(access, claim!, cli.mediaLibraryPath);
    const inspectOutput = (identity: string) => cli.run(["encode-output", "inspect", identity], undefined, undefined, {
      encodeOutputMediaProbe: async () => ({ durationSeconds: 10, streams: [] }),
    });
    expect(await inspectOutput(`encode-output-v1.failed.${failed.id}`)).toMatchObject({ exitCode: 0, result: { artifact: {
      state: "validation_failed", validation: { result: "failed" }, file: { completeness: "complete" },
      provenance: { sourceSnapshot: { source: { acceptance: decision, resolvedSource: { titleNumber: 1, chapterEnd: 2 } } } },
    } } });
    const requeue = ["encode-requeue", "--encode-job-id", job.id, ...pair, ...decisionArgs];
    expect(await cli.run([...requeue, "--key", "synthetic-rescue-requeue"]))
      .toMatchObject({ exitCode: 0, result: { job: { id: job.id, status: "queued" } } });
    const nextClaim = await claimNextEncodeJob(access, "synthetic-rescue-worker", cli.originalsLibraryPath);
    expect(nextClaim).toMatchObject({ id: job.id });
    publishSyntheticClaim(access, nextClaim!);
    expect(await inspectOutput(encodeOutputArtifactIdentity(nextClaim!.id))).toMatchObject({ exitCode: 0, result: { artifact: {
      state: "published", validation: { result: "passed" }, encodeJob: { status: "completed" },
      provenance: { sourceSnapshot: { source: { acceptance: decision, resolvedSource: { titleNumber: 1, chapterEnd: 2 } } } },
    } } });
    const retryPreview = await cli.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(retryPreview).toMatchObject({ exitCode: 0, result: { available: true, acknowledgementRequired: true } });
    const { revision } = retryPreview.result as { revision: string };
    expect(await cli.run([...requeue, "--key", "synthetic-rescue-normal-retry", "--revision", revision, "--acknowledge"]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "queued" } } });
    const next = { ...input, evidence: { ...input.evidence,
      playbackObservation: { ...evidence.playbackObservation, sampleDecode: "failed" } } };
    const nextPreview = (await preview(next)).result as { previewToken: string };
    expect(await commit({ ...next, previewToken: nextPreview.previewToken, acknowledge: true }, "synthetic-rescue-next"))
      .toMatchObject({ exitCode: 0 });
    expect(await claimNextEncodeJob(access, "synthetic-rescue-worker", cli.originalsLibraryPath)).toBeNull();
    expect(await cli.run(["encode-cancel", "--encode-job-id", job.id, "--key", "synthetic-rescue-cancel-stale"]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "cancelled" } } });
    expect(await cli.run([...requeue, "--key", "synthetic-rescue-stale-requeue"]))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING" } } });
    const refreshedAcceptance = await preview(acceptance);
    expect(await commit({ ...acceptance, previewToken: (refreshedAcceptance.result as { previewToken: string }).previewToken,
      acknowledge: true }, "synthetic-refreshed-acceptance")).toMatchObject({ exitCode: 0 });
    const refreshedRetry = await cli.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(refreshedRetry).toMatchObject({ exitCode: 0, result: { available: true } });
    const retry = refreshedRetry.result as { bindingId: string; revision: string; expectedSourceDecision: unknown };
    expect(retry.bindingId).not.toBe(bindingId);
    expect(await cli.run(["encode-requeue", "--encode-job-id", job.id, "--binding-id", retry.bindingId,
      "--completed-revision-id", completed.id, "--key", "synthetic-rescue-current-requeue",
      "--source-decision", JSON.stringify(retry.expectedSourceDecision), "--revision", retry.revision, "--acknowledge"]))
      .toMatchObject({ exitCode: 0, result: { job: { id: job.id, status: "queued", catalogBinding: { bindingId } } } });
    const retried = await claimNextEncodeJob(access, "synthetic-rescue-worker", cli.originalsLibraryPath);
    expect(retried).toMatchObject({ id: job.id });
    expect(access.encodeJobs.findClaimSnapshot(retried!.claimToken)).toMatchObject({
      source: { decision: { selectionIdentity: retry.bindingId, catalogMappingProjectionId: completed.id } },
    });
    const { rescue: { id: receiptId } } = saved.result as { rescue: { id: string } };
    expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", receiptId]))
      .toMatchObject({ exitCode: 0, result: { items: [{ operation: "archive_review.record_saved_rescue", outcome: saved.result }] } });

    const replacement = `${archivePath}.synthetic-replacement`;
    const replacementBytes = Buffer.from(bytes);
    replacementBytes[0] = 7; // Change a recovered sector and leave the reported zero fill intact.
    writeFileSync(replacement, replacementBytes);
    renameSync(replacement, archivePath);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      rescue: { state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" }, mappings: [] },
    } });
    const replacementSha256 = createHash("sha256").update(replacementBytes).digest("hex");
    expect(await preview({ ...input, evidence: { ...input.evidence, sourceSha256: replacementSha256 } }))
      .toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });
    expect(await commit(confirmed)).toEqual(saved);
    const refreshed = (await preview(input)).result as { previewToken: string };
    expect(await commit({ ...confirmed, previewToken: refreshed.previewToken }, "synthetic-rescue-retry")).toMatchObject({
      exitCode: 2, result: { error: { code: "RESCUE_SOURCE_MISMATCH" } },
    });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it.runIf(Boolean(nativeRescueFixtures)).each(["proved", "unresolved"] as const)(
  "records the actual native inspection of a %s DVD in the public CLI", async (nativeFixture) => {
    const cli = createOperatorWorkflowFixture();
    const access = cli.openAccess();
    try {
      const { id, evidence } = seedSavedDvdRescue(access, cli.originalsLibraryPath, "Synthetic Authored Rescue", { nativeFixture });
      const input = { action: "record_saved_rescue", evidence };
      const review = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
      expect(review.exitCode).toBe(0);
      const { previewToken } = review.result as { previewToken: string };
      const recorded = await cli.run(["archive-review", "commit", id, "--key", "synthetic-native-rescue", "--stdin"], undefined,
        JSON.stringify({ ...input, previewToken, acknowledge: true }));
      const path = nativeFixture === "proved"
        ? { state: "proved", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2, damageImpact: "unaffected",
          damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: 0, uniqueSourceSectorCount: expect.any(Number) } }
        : { state: "unresolved", titleNumber: 1, reason: { code: "RESCUE_NAVIGATION_UNREADABLE" } };
      expect(recorded).toMatchObject({ exitCode: 0, result: { rescue: { inspection: { paths: [path] } } } });
      expect(await cli.run(["archive-review", "show", id])).toMatchObject({
        exitCode: 0, result: { archive: { integrity: "unknown" }, rescue: { state: "verified", inspection: { paths: [path] } } },
      });
    } finally {
      access.close();
      cli.dispose();
    }
  },
);

it.each(["whole title", "chapter range"] as const)("reuses a reviewed %s only for covered saved rescue playback", async (scope) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const savedDirectory = join(cli.originalsLibraryPath, "synthetic-saved");
    mkdirSync(savedDirectory);
    const { id, evidence, movie } = seedSavedDvdRescue(access, savedDirectory, undefined, { titleChapters: [2, 4] });
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, secondChapters: 4 });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    completeSyntheticSavedRescueCatalog(access, movie);
    const [featureTitle, extraTitle] = access.discCatalog.read(movie.id).layout!.titles;
    const mapping = (role: CatalogMapping["role"]) => access.discCatalog.read(movie.id).completed!.dispositions
      .find((item): item is CatalogMapping => item.action === "map" && item.role === role)!;
    const feature = mapping("main_feature");
    const { mediaItemId } = mapping("bonus_feature");
    const changeRange = (key: string, chapterStart: number, chapterEnd: number, layoutTitleId = extraTitle!.layoutTitleId) => {
      const current = mapping("bonus_feature");
      return correctSyntheticSavedRescueCatalog(cli, access, movie, [
        { action: "remove_disposition", layoutTitleId: current.source.layoutTitleId, mappingId: current.mappingId },
        ...(layoutTitleId === extraTitle!.layoutTitleId ? [] : [
          { action: "remove_disposition" as const, layoutTitleId, mappingId: feature.mappingId },
          { action: "dismiss" as const, layoutTitleId: extraTitle!.layoutTitleId, reason: "Use the alternate path" },
        ]),
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId, chapterStart, chapterEnd },
          target: { mediaItemId } },
      ], key);
    };
    if (scope === "chapter range") await changeRange("synthetic-reviewed-range", 2, 3);
    const review = async (input: object, key: string) => {
      const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
      expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = preview.result as { previewToken: string };
      return cli.run(["archive-review", "commit", id, "--stdin", "--key", key], undefined,
        JSON.stringify({ ...input, previewToken, acknowledge: true }));
    };
    expect(await review({ action: "record_saved_rescue", evidence }, "synthetic-scope-evidence")).toMatchObject({ exitCode: 0 });
    const accepted = await review({ action: "accept_saved_rescue_title_damage", mappingId: mapping("bonus_feature").mappingId,
      operator: "Synthetic Operator" }, "synthetic-scope-approval");
    expect(accepted).toMatchObject({ exitCode: 0, result: { decision: { selection: { titleNumber: 2, effectiveAngle: 1,
      ...(scope === "whole title" ? { chapterStart: 1, chapterEnd: 4 } : { chapterStart: 2, chapterEnd: 3 }) } } } });
    const { decision } = accepted.result as { decision: SavedDvdRescueAcceptance };
    const profile = access.encodingProfiles.create({ key: "synthetic-scope-profile", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const profileArgs = ["--encoding-profile-id", profile.id];
    const queue = (group = "not_encoded") => cli.run(["encode-queue", ...profileArgs, "--history-group", group]);
    const show = () => cli.run(["archive-review", "show", id]);
    const simulateUpgrade = (damagedEvidence = false) => {
      const db = new DatabaseSync(cli.databasePath);
      try {
        db.prepare("DELETE FROM mutation_invocations WHERE operation = 'disc_catalog.reconcile_covered_rescue_selections'").run();
        if (damagedEvidence) {
          db.prepare("UPDATE saved_dvd_rescue_reviews SET record = json_remove(record, '$.inspection') WHERE archive_id = ?").run(id);
        }
      } finally {
        db.close();
      }
    };
    const unavailable = savedDirectory + "-offline";
    const simulateOutage = scope === "whole title";
    // Move the containing directory without changing the ISO's file identity.
    if (simulateOutage) renameSync(savedDirectory, unavailable);
    let narrowed;
    try {
      narrowed = await changeRange("synthetic-narrower-range", 2, 2);
      if (simulateOutage) {
        expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: {
          state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" },
        } } });
        expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });
      }
    } finally {
      if (simulateOutage) renameSync(unavailable, savedDirectory);
    }
    if (scope === "chapter range") {
      // Under the exact-match policy, saving this revision allocated no Disc Selection for the narrowed range.
      const selection = access.catalog.listDiscSelections({ originalDiscArchiveId: id }).find(({ sourceIdentity }) =>
        sourceIdentity.kind === "dvd_chapters" && sourceIdentity.chapterStart === 2 && sourceIdentity.chapterEnd === 2)!;
      access.catalog.deleteDiscSelection(selection.id);
      simulateUpgrade();
    }
    expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: { mappings: expect.arrayContaining([
      expect.objectContaining({ titleNumber: 2, chapterStart: 2, chapterEnd: 2, acceptance: decision, blockingReasons: [] }),
    ]) } } });
    const listed = await queue();
    expect(listed).toMatchObject({ exitCode: 0, result: { selections: [
      { bindingId: expect.any(String), completedRevisionId: narrowed.id, logicalJob: null },
    ] } });
    const { selections: [{ bindingId }] } = listed.result as { selections: [{ bindingId: string }] };
    const pair = ["--binding-id", bindingId, "--completed-revision-id", narrowed.id];
    const resolved = await cli.run(["encode-resolve", ...pair, ...profileArgs]);
    expect(resolved).toMatchObject({ exitCode: 0, result: { resolvedBindings: [{
      current: { playback: { titleNumber: 2, chapterStart: 2, chapterEnd: 2 },
        expectedSourceDecision: { acceptanceIdentity: decision.id, catalogMappingProjectionId: narrowed.id } },
      blockingReasons: [],
    }] } });
    const { resolvedBindings: [binding] } = resolved.result as { resolvedBindings: [EncodeQueueBindingResolution] };
    const enqueue = ["encode-enqueue", ...pair, ...profileArgs, "--key", "synthetic-scope-enqueue",
      "--source-decision", JSON.stringify(binding.current!.expectedSourceDecision),
      "--output-path", join(cli.mediaLibraryPath, "synthetic-narrowed-selection.mkv")];
    if (simulateOutage) {
      renameSync(savedDirectory, unavailable);
      try {
        expect(await cli.run(enqueue)).toMatchObject({ exitCode: 2, result: { error: {
          code: "STALE_ENCODE_BINDING", current: { completedRevisionId: narrowed.id },
          blockingReasons: expect.arrayContaining([expect.objectContaining({ code: "RESCUE_SOURCE_CHANGED" })]),
        } } });
      } finally {
        renameSync(unavailable, savedDirectory);
      }
    }
    const enqueued = await cli.run(enqueue);
    expect(enqueued).toMatchObject({ exitCode: 0, result: { job: { status: "queued" } } });
    const { job } = enqueued.result as { job: { id: string } };
    expect(await cli.run(["encode-cancel", "--encode-job-id", job.id, "--key", "synthetic-scope-cancel"]))
      .toMatchObject({ exitCode: 0, result: { job: { status: "cancelled" } } });

    const edited = await correctSyntheticSavedRescueCatalog(cli, access, movie, [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: featureTitle!.layoutTitleId },
        target: { identifiedMovie: true }, label: "Synthetic feature edit" },
    ], "synthetic-unrelated-change");
    const requeue = ["encode-requeue", "--encode-job-id", job.id];
    expect(await cli.run([...requeue, ...pair, "--key", "synthetic-scope-stale-retry",
      "--source-decision", JSON.stringify(binding.current!.expectedSourceDecision)]))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING" } } });
    const retry = await cli.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(retry).toMatchObject({ exitCode: 0, result: { available: true, completedRevisionId: edited.id,
      expectedSourceDecision: { acceptanceIdentity: decision.id, catalogMappingProjectionId: edited.id } } });
    const current = retry.result as { bindingId: string; expectedSourceDecision: unknown };
    expect(current.bindingId).not.toBe(bindingId);
    expect(await cli.run([...requeue, "--binding-id", current.bindingId, "--completed-revision-id", edited.id,
      "--source-decision", JSON.stringify(current.expectedSourceDecision), "--key", "synthetic-scope-retry"]))
      .toMatchObject({ exitCode: 0, result: { job: { id: job.id, status: "queued" } } });
    const claim = await claimNextEncodeJob(access, "synthetic-scope-worker", cli.originalsLibraryPath);
    expect(claim).toMatchObject({ id: job.id });
    publishSyntheticClaim(access, claim!);
    expect(await cli.run(["encode-output", "inspect", encodeOutputArtifactIdentity(claim!.id)], undefined, undefined, {
      encodeOutputMediaProbe: async () => ({ durationSeconds: 10, streams: [] }),
    })).toMatchObject({ exitCode: 0, result: { artifact: { state: "published", provenance: { sourceSnapshot: { source: {
      decision: { selectionIdentity: current.bindingId, catalogMappingProjectionId: edited.id },
      resolvedSource: { titleNumber: 2, effectiveAngle: 1, chapterStart: 2, chapterEnd: 2 },
      acceptance: decision, output: { selectionArguments: expect.arrayContaining(["--chapters", "2-2"]) },
    } } } } } });

    async function expectUncovered(titleNumber: number) {
      expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: { mappings: expect.arrayContaining([
        expect.objectContaining({ titleNumber, state: "compatible", acceptance: null, blockingReasons: [
          expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" }),
        ] }),
      ]) } } });
      expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });
    }
    if (scope === "chapter range") {
      await changeRange("synthetic-expanded-range", 1, 3);
      await expectUncovered(2);
      await changeRange("synthetic-restored-range", 2, 2);
      expect(await queue("re_encode")).toMatchObject({ exitCode: 0, result: { selections: [{ logicalJob: { id: job.id } }] } });
      await changeRange("synthetic-broader-approval", 1, 4);
      expect(await review({ action: "accept_saved_rescue_title_damage", mappingId: mapping("bonus_feature").mappingId,
        operator: "Synthetic Second Operator" }, "synthetic-record-broader-approval")).toMatchObject({ exitCode: 0 });
      await changeRange("synthetic-exact-approval-precedence", 2, 3);
      expect(await show()).toMatchObject({ exitCode: 0, result: { rescue: { mappings: expect.arrayContaining([
        expect.objectContaining({ titleNumber: 2, chapterStart: 2, chapterEnd: 3, acceptance: decision }),
      ]) } } });
    }
    await changeRange("synthetic-other-path", 2, 2, featureTitle!.layoutTitleId);
    await expectUncovered(1);
    if (scope === "chapter range") {
      simulateUpgrade(true);
      expect(await queue()).toMatchObject({ exitCode: 0, result: { selections: [] } });
    }
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("accepts a complete legacy version 2 map retained after an out-of-range resume", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, rescueMap, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const versionTwoMap = { ...rescueMap, schemaVersion: 2, imageByteCount: bytes.length,
      boundaryFailureProtocol: {
        protocolVersion: 1, classifierVersion: "scsi-read-classifier-v2", category: "out_of_range",
        declaredByteCount: bytes.length, retainedImageByteCount: bytes.length,
        firstFailingLba: 1, informationLba: 1, requestedLba: 1, requestedBlockCount: 1, retryOrdinal: 1,
        scsiStatus: 2, hostStatus: 0, driverStatus: 8, senseResponseCode: 112, senseKey: 5, asc: 33, ascq: 0,
      } };
    const input = { action: "record_saved_rescue", evidence: { ...evidence, ...rescueSidecarInput(versionTwoMap) } };
    const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
    expect(preview.exitCode).toBe(0);
    const { previewToken } = preview.result as { previewToken: string };
    expect(await cli.run(["archive-review", "commit", id, "--key", "synthetic-legacy-resume", "--stdin"], undefined,
      JSON.stringify({ ...input, previewToken, acknowledge: true }))).toMatchObject({
      exitCode: 0, result: { rescue: { provenance: { rescueMapVersion: 2 } } },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("binds a shortened version 3 rescue to the verified publication extent", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, rescueMap, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined, { correctedExtent: true });
    const input = { action: "record_saved_rescue", evidence };
    const preview = (payload: unknown) => cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(payload));
    const review = await preview(input);
    expect(review).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String), blockingReasons: [] } });

    const { imageByteCount, boundaryFailureProtocol, ...map } = rescueMap;
    const wrongDeclaredByteCount = map.declaredByteCount + map.sectorSizeBytes;
    const savedSectorCount = bytes.length / map.sectorSizeBytes;
    const wrongBoundary = { ...rescueMap, declaredByteCount: wrongDeclaredByteCount, totalSectorCount: map.totalSectorCount + 1,
      boundaryFailureProtocol: { ...boundaryFailureProtocol, declaredByteCount: wrongDeclaredByteCount } };
    const fullExtentMap = { ...map, schemaVersion: 1, declaredByteCount: imageByteCount, totalSectorCount: savedSectorCount };
    for (const mismatch of [wrongBoundary, fullExtentMap]) {
      expect(await preview({ ...input, evidence: { ...evidence, ...rescueSidecarInput(mismatch) } }))
        .toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });
    }

    const { previewToken } = review.result as { previewToken: string };
    const extent = { provenance: { rescueMapVersion: 3 }, source: { sizeBytes: bytes.length },
      unrecoveredSource: { totalSectorCount: savedSectorCount, badSectorCount: 1 } };
    const recorded = await cli.run(["archive-review", "commit", id, "--key", "synthetic-corrected-rescue", "--stdin"], undefined,
      JSON.stringify({ ...input, previewToken, acknowledge: true }));
    expect(recorded).toMatchObject({ exitCode: 0, result: { rescue: extent } });
    expect(await cli.run(["archive-review", "show", id])).toMatchObject({
      exitCode: 0, result: { rescue: { state: "verified", ...extent } },
    });
  } finally {
    access.close();
    cli.dispose();
  }
});
