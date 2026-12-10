import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expect, it, vi } from "vitest";

import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import {
  completeSyntheticSavedRescueCatalog, correctSyntheticSavedRescueCatalog, nativeRescueFixtures, rescueSidecarInput, seedSavedDvdRescue, writeSyntheticSavedRescueInspector,
} from "../../../../operator-cli/src/saved-dvd-rescue.test-support";
import { createEncodeJobsRoute } from "../encode-jobs/route";
import { createOperationsResponse } from "../operations/route";
import { archiveReviewDecisionRoute, readArchiveReviewRoute } from "./http";

const fixtures = nativeRescueFixtures ? (["proved", "unresolved", "corrected"] as const) : (["synthetic", "corrected"] as const);

it("shares explicit playback binding for equal saved rescue title metadata with the JSON CLI", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined,
      { titleDurationsSeconds: [2500, 2500] });
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, secondDurationSeconds: 2500 });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const run = (action: string, input?: unknown, key?: string) => cli.run([
      "archive-review", action, id, ...(input ? ["--stdin"] : []), ...(key ? ["--key", key] : []),
    ], undefined, input === undefined ? undefined : JSON.stringify(input));
    const selection = { titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2 };
    expect(await run("commit", {
      action: "handoff_saved_rescue_approval", evidence,
      approval: { accepted: true, operator: "Synthetic reviewer", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256, selections: [selection] },
    }, "synthetic-rescue-http-ambiguous")).toMatchObject({ exitCode: 0 });
    completeSyntheticSavedRescueCatalog(access, movie);
    const { result } = await run("show");
    const { expected, binding: { items: [feature] } } = result as {
      expected: unknown; binding: { items: [{ mapping: { mappingId: string } }] };
    };
    const origin = "http://operator.example";
    const post = (operation: "preview" | "commit", input: unknown) => archiveReviewDecisionRoute(new Request(
      `${origin}/api/archive-reviews/${id}/${operation === "preview" ? "preview" : "decisions"}`, { method: "POST",
        headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(input) },
    ), id, operation, () => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath);
    const input = { action: "bind_playback", expected, mappingId: feature.mapping.mappingId, playback: selection };
    const preview = await post("preview", input);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json();
    expect(previewBody).toMatchObject({ previewToken: expect.any(String), blockingReasons: [] });
    expect(previewBody).toEqual((await run("preview", input)).result);
    const confirmed = { ...input, acknowledge: true, previewToken: previewBody.previewToken };
    const key = "synthetic-rescue-reviewed-path";
    const commit = await post("commit", { ...confirmed, mutationKey: key });
    expect(commit.status).toBe(200);
    expect(await commit.json()).toEqual((await run("commit", confirmed, key)).result);
    expect(await run("show")).toMatchObject({ exitCode: 0, result: {
      binding: { items: [{ playback: selection, reviewed: true, readinessReasons: [] }, { playback: null }] },
    } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("shares the publication approval and its validation between the CLI and Archive Review before Cataloging", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    writeSyntheticSavedRescueInspector(cli.operatorHostPath);
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const origin = "http://operator.example";
    const url = `${origin}/api/archive-reviews/${id}`;
    const key = "synthetic-publication-http";
    const post = (body: object) => archiveReviewDecisionRoute(new Request(`${url}/decisions`, {
      method: "POST", body: JSON.stringify({ ...body, mutationKey: key }),
      headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" },
    }), id, "commit", () => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath);
    const commit = (body: unknown) =>
      cli.run(["archive-review", "commit", id, "--key", key, "--stdin"], undefined, JSON.stringify(body));
    const selection = { titleNumber: 1, effectiveAngle: 1, chapterStart: 2, chapterEnd: 2 };
    const input = {
      action: "handoff_saved_rescue_approval", evidence,
      approval: { accepted: true, operator: "Synthetic Operator", sourceSha256: evidence.sourceSha256,
        rescueMapSha256: evidence.rescueMapSha256, selections: [selection] },
    };
    const invalid = { ...input, approval: { ...input.approval, selections: [{ ...selection, titleNumber: 2 }] } };
    const denied = await post(invalid);
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual((await commit(invalid)).result);

    const recorded = await commit(input);
    expect(recorded).toMatchObject({ exitCode: 0, result: { decisions: [{ id: expect.any(String), selection }] } });
    const replay = await post(input);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(recorded.result);
    const { decisions: [{ id: historyId }] } = recorded.result as { decisions: [{ id: string }] };
    const history = new URLSearchParams({ collection: "committed-outcomes", historyId });
    const receipt = await readArchiveReviewRoute(new Request(`${url}/history?${history}`), { view: "history", id }, () => access);
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toEqual((await cli.run(["archive-review", "history", id,
      "--collection", "committed-outcomes", "--history-id", historyId])).result);
    const show = await readArchiveReviewRoute(new Request(url), { view: "show", id }, () => access, () => cli.originalsLibraryPath);
    expect(show.status).toBe(200);
    expect(await show.json()).toEqual((await cli.run(["archive-review", "show", id])).result);
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it.each(fixtures)("uses the same saved-rescue evidence, validation and invalidation as the JSON CLI (%s)", async (fixture) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const nativeFixture = fixture === "proved" || fixture === "unresolved" ? fixture : undefined;
    const { id, evidence, rescueMap, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined,
      { nativeFixture, correctedExtent: fixture === "corrected" });
    const origin = "http://operator.example";
    const url = `${origin}/api/archive-reviews/${id}`;
    const options = [() => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath] as const;
    const post = (operation: "preview" | "commit", input: unknown) => archiveReviewDecisionRoute(new Request(
      `${url}/${operation === "preview" ? "preview" : "decisions"}`, { method: "POST",
        headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(input) },
    ), id, operation, ...options);
    const show = async () => {
      const response = await readArchiveReviewRoute(new Request(url), { view: "show", id }, () => access, () => cli.originalsLibraryPath);
      expect(response.status).toBe(200);
      return response.json();
    };

    const input = { action: "record_saved_rescue", evidence };
    const wrongCounts = structuredClone(rescueMap);
    wrongCounts.recoveryProtocol.badAreaCount = 2;
    const malformed = { ...input, evidence: { ...evidence, ...rescueSidecarInput(wrongCounts) } };
    const rejected = await post("preview", malformed);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(malformed))).result);

    const oversized = { ...input, evidence: { ...evidence,
      ...rescueSidecarInput({ ...rescueMap, preparedImageBasename: "é".repeat(1_200_000) }) } };
    const oversizedResponse = await post("preview", oversized);
    expect(oversizedResponse.status).toBe(400);
    expect(await oversizedResponse.json()).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(oversized))).result);

    const response = await post("preview", input);
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview).toEqual((await cli.run(["archive-review", "preview", id, "--stdin"],
      undefined, JSON.stringify(input))).result);
    const confirmed = { ...input, previewToken: preview.previewToken, acknowledge: true };
    const key = "synthetic-http-rescue";
    const saved = await post("commit", { ...confirmed, mutationKey: key });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual((await cli.run(["archive-review", "commit", id, "--key", key, "--stdin"],
      undefined, JSON.stringify(confirmed))).result);
    const projected = await show();
    expect(projected).toEqual((await cli.run(["archive-review", "show", id])).result);
    if (nativeFixture) expect(projected).toMatchObject({ rescue: { inspection: { paths: [{ state: nativeFixture }] } } });
    if (fixture === "corrected") expect(projected).toMatchObject({ rescue: { provenance: { rescueMapVersion: 3 } } });
    const history = new URLSearchParams({ collection: "committed-outcomes", historyId: projected.rescue.id });
    const historyResponse = await readArchiveReviewRoute(new Request(`${url}/history?${history}`),
      { view: "history", id }, () => access);
    expect(historyResponse.status).toBe(200);
    expect(await historyResponse.json()).toEqual((await cli.run(["archive-review", "history", id,
      "--collection", "committed-outcomes", "--history-id", projected.rescue.id])).result);

    writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
    const changed = await show();
    expect(changed).toMatchObject({ rescue: { state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" } } });
    expect(changed).toEqual((await cli.run(["archive-review", "show", id])).result);
  } finally {
    access.close();
    cli.dispose();
  }
});

it.each([false, true])("uses the same saved rescue Encoding decision over HTTP and the JSON CLI (unaffected: %s)", async (unaffected) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const navigation = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
    const missing = { complete: true, ranges: [{ startLba: 1, sectorCount: 1 }] };
    const unmapped = { complete: false, ranges: [] };
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, sourceMaps: [
      { navigation, chapters: unaffected ? [navigation, navigation] : [navigation, missing] },
      { navigation, chapters: [missing, unmapped] },
    ] });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const completed = completeSyntheticSavedRescueCatalog(access, movie);
    const profile = access.encodingProfiles.create({ key: "synthetic-rescue-parity", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const origin = "http://operator.example";
    const request = (path: string, body: unknown) => new Request(origin + path, { method: "POST",
      headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const archivePathname = `/api/archive-reviews/${id}`;
    const archiveCli = (verb: string, body: unknown, key?: string) =>
      cli.run(["archive-review", verb, id, "--stdin", ...(key ? ["--key", key] : [])], undefined, JSON.stringify(body));
    const importInput = { action: "record_saved_rescue", evidence: {
      ...evidence, playbackObservation: { ...evidence.playbackObservation, titleNumber: 2, chapterEnd: 2 },
    } };
    const importPreview = (await archiveCli("preview", importInput)).result as { previewToken: string };
    expect(await archiveCli("commit", { ...importInput, previewToken: importPreview.previewToken, acknowledge: true }, "synthetic-parity-rescue"))
      .toMatchObject({ exitCode: 0 });
    const currentReview = await readArchiveReviewRoute(new Request(origin + archivePathname),
      { view: "show", id }, () => access, () => cli.originalsLibraryPath);
    const reviewed = await currentReview.json();
    expect(reviewed).toEqual((await cli.run(["archive-review", "show", id])).result);
    expect(reviewed.rescue.playbackObservation).toMatchObject({ titleNumber: 2, chapterEnd: 2, sampleDecode: "succeeded" });
    expect(reviewed.rescue.mappings).toMatchObject([
      { damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: unaffected ? 0 : 1 } },
      { damage: { mappingComplete: false, knownUnrecoveredSourceSectorCount: 1 } },
    ]);
    const [first, second] = reviewed.rescue.mappings;
    const input = { action: "accept_saved_rescue_title_damage", mappingId: first.mappingId,
      operator: "Synthetic Operator", observedPlaybackDamage: true };
    const post = (verb: "preview" | "commit", body: unknown) => archiveReviewDecisionRoute(
      request(`${archivePathname}/${verb === "preview" ? "preview" : "decisions"}`, body), id, verb,
      () => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath);
    const preview = await post("preview", input);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json();
    expect(previewBody).toEqual((await archiveCli("preview", input)).result);
    if (unaffected) {
      expect(previewBody).toMatchObject({ previewToken: null, blockingReasons: [{ code: "TITLE_DAMAGE_ACCEPTANCE_NOT_REQUIRED" }] });
    } else {
      const confirmed = { ...input, previewToken: previewBody.previewToken, acknowledge: true };
      const key = "synthetic-parity-acceptance";
      const accepted = await post("commit", { ...confirmed, mutationKey: key });
      expect(accepted.status).toBe(200);
      const decision = await accepted.json();
      expect(decision).toMatchObject({ decision: { damageImpact: "known" } });
      expect(decision).toEqual((await archiveCli("commit", confirmed, key)).result);
    }
    const pair = { bindingId: first.bindingId, completedRevisionId: completed.id };
    const pairArgs = ["--binding-id", pair.bindingId, "--completed-revision-id", pair.completedRevisionId];
    const profileArgs = ["--encoding-profile-id", profile.id];
    const resolved = (await cli.run(["encode-resolve", ...profileArgs, ...pairArgs,
      "--binding-id", second.bindingId, "--completed-revision-id", completed.id])).result as {
        resolvedBindings: [{ current: { expectedSourceDecision: unknown } }, { blockingReasons: unknown[] }];
      };
    expect(resolved.resolvedBindings[1].blockingReasons).toEqual([expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" })]);
    const expectedSourceDecision = resolved.resolvedBindings[0].current.expectedSourceDecision;
    expect(expectedSourceDecision).toMatchObject({ acceptanceIdentity: unaffected ? null : expect.any(String) });
    const outputPath = join(cli.mediaLibraryPath, "synthetic-http-rescue.mkv");
    const enqueue = (mutationKey: string) => createEncodeJobsRoute(request("/api/encode-jobs",
      { ...pair, mutationKey, outputPath, expectedSourceDecision, encodingProfileId: profile.id }),
    () => access, () => ({ ...cli, webTrustedOrigin: origin }));
    const enqueueCli = (mutationKey: string) => cli.run(["encode-enqueue", ...pairArgs, ...profileArgs, "--key", mutationKey,
      "--output-path", outputPath, "--source-decision", JSON.stringify(expectedSourceDecision)]);
    const scheduled = await enqueue("synthetic-parity-encode");
    expect(scheduled.ok).toBe(true);
    const cliScheduled = await enqueueCli("synthetic-parity-encode");
    expect(cliScheduled).toMatchObject({ exitCode: 0, result: await scheduled.json() });
    writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
    const changed = await enqueue("synthetic-parity-changed");
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual((await enqueueCli("synthetic-parity-changed")).result);
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it.each(["whole title", "chapter range"] as const)("shares approval coverage for a %s between HTTP and the JSON CLI", async (scope) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath, undefined,
      { titleChapters: [2, 4] });
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, secondChapters: 4 });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    completeSyntheticSavedRescueCatalog(access, movie);
    const changeRange = (chapterStart: number, chapterEnd: number, key: string) => {
      const binding = access.archivePlayback.read(id).items.find(({ mapping }) => mapping.role === "bonus_feature")!;
      const { source: { layoutTitleId }, mappingId, mediaItemId } = binding.mapping;
      return correctSyntheticSavedRescueCatalog(cli, access, movie, [
        { action: "remove_disposition", layoutTitleId, mappingId },
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId, chapterStart, chapterEnd },
          target: { mediaItemId } },
      ], key);
    };
    if (scope === "chapter range") await changeRange(2, 3, "synthetic-parity-reviewed-range");
    const profile = access.encodingProfiles.create({ key: "synthetic-rescue-parity", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const origin = "http://operator.example";
    const request = (path: string, body: unknown) => new Request(origin + path, { method: "POST",
      headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const archivePathname = `/api/archive-reviews/${id}`;
    const archiveCli = (verb: string, body: unknown, key?: string) =>
      cli.run(["archive-review", verb, id, "--stdin", ...(key ? ["--key", key] : [])], undefined, JSON.stringify(body));
    const importInput = { action: "record_saved_rescue", evidence };
    const importPreview = (await archiveCli("preview", importInput)).result as { previewToken: string };
    expect(await archiveCli("commit", { ...importInput, previewToken: importPreview.previewToken, acknowledge: true }, "synthetic-parity-rescue"))
      .toMatchObject({ exitCode: 0 });
    const initial = access.archivePlayback.read(id).items.find(({ mapping }) => mapping.role === "bonus_feature")!;
    const input = { action: "accept_saved_rescue_title_damage", mappingId: initial.mapping.mappingId,
      operator: "Synthetic Operator", observedPlaybackDamage: true };
    const post = (verb: "preview" | "commit", body: unknown) => archiveReviewDecisionRoute(
      request(`${archivePathname}/${verb === "preview" ? "preview" : "decisions"}`, body), id, verb,
      () => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath);
    const preview = await post("preview", input);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json();
    expect(previewBody).toEqual((await archiveCli("preview", input)).result);
    const confirmed = { ...input, previewToken: previewBody.previewToken, acknowledge: true };
    const key = "synthetic-parity-acceptance";
    const accepted = await post("commit", { ...confirmed, mutationKey: key });
    expect(accepted.status).toBe(200);
    const acceptance = await accepted.json();
    expect(acceptance).toEqual((await archiveCli("commit", confirmed, key)).result);
    const showParity = async () => {
      const response = await readArchiveReviewRoute(new Request(origin + archivePathname), { view: "show", id },
        () => access, () => cli.originalsLibraryPath);
      expect(response.status).toBe(200);
      const review = await response.json();
      expect(review).toEqual((await cli.run(["archive-review", "show", id])).result);
      return review;
    };
    await changeRange(2, 2, "synthetic-parity-narrower-range");
    const narrowed = await showParity();
    expect(narrowed.rescue.mappings).toMatchObject([
      { titleNumber: 1, acceptance: null, blockingReasons: [{ code: "TITLE_DAMAGE_REVIEW_REQUIRED", message: expect.stringMatching(/path and angle/) }] },
      { titleNumber: 2, chapterStart: 2, chapterEnd: 2, acceptance: acceptance.decision, blockingReasons: [] },
    ]);
    const [feature, extra] = access.archivePlayback.read(id).items;
    const completed = await correctSyntheticSavedRescueCatalog(cli, access, movie, [
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.mapping.source.layoutTitleId },
        target: { identifiedMovie: true }, label: "Synthetic HTTP edit" },
    ], "synthetic-parity-unrelated-change");
    const edited = await showParity();
    expect(edited.rescue).toMatchObject({ completedRevisionId: completed.id, mappings: expect.arrayContaining([
      expect.objectContaining({ titleNumber: 2, acceptance: acceptance.decision, blockingReasons: [] }),
    ]) });
    const updated = access.archivePlayback.read(id).items.find(({ mapping }) => mapping.mappingId === extra!.mapping.mappingId)!;
    const pair = { bindingId: updated.id, completedRevisionId: completed.id };
    const pairArgs = ["--binding-id", pair.bindingId, "--completed-revision-id", pair.completedRevisionId];
    const profileArgs = ["--encoding-profile-id", profile.id];
    const resolved = (await cli.run(["encode-resolve", ...profileArgs, ...pairArgs])).result as {
      resolvedBindings: [{ current: { expectedSourceDecision: unknown } }];
    };
    const expectedSourceDecision = resolved.resolvedBindings[0].current.expectedSourceDecision;
    const outputPath = join(cli.mediaLibraryPath, "synthetic-http-rescue.mkv");
    const enqueue = (mutationKey: string, binding = pair, decision = expectedSourceDecision) => createEncodeJobsRoute(request("/api/encode-jobs",
      { ...binding, mutationKey, outputPath, ...(decision ? { expectedSourceDecision: decision } : {}), encodingProfileId: profile.id }),
    () => access, () => ({ ...cli, webTrustedOrigin: origin }));
    const enqueueCli = (mutationKey: string, binding = pair, decision = expectedSourceDecision) => cli.run([
      "encode-enqueue", "--binding-id", binding.bindingId, "--completed-revision-id", binding.completedRevisionId, ...profileArgs,
      "--key", mutationKey, "--output-path", outputPath, ...(decision ? ["--source-decision", JSON.stringify(decision)] : []),
    ]);
    const scheduled = await enqueue("synthetic-parity-encode");
    expect(scheduled.ok).toBe(true);
    const cliScheduled = await enqueueCli("synthetic-parity-encode");
    expect(cliScheduled).toMatchObject({ exitCode: 0, result: await scheduled.json() });
    if (scope === "chapter range") {
      await changeRange(1, 3, "synthetic-parity-expanded-range");
      const expanded = await showParity();
      expect(expanded.rescue.mappings).toEqual(expect.arrayContaining([
        expect.objectContaining({ titleNumber: 2, acceptance: null, blockingReasons: [
          expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED", message: expect.stringMatching(/extends beyond/) }),
        ] }),
      ]));
      const expandedBinding = { bindingId: expanded.rescue.mappings.find(({ titleNumber }: { titleNumber: number }) => titleNumber === 2).bindingId,
        completedRevisionId: expanded.rescue.completedRevisionId };
      const refused = await enqueue("synthetic-parity-expand", expandedBinding, null);
      expect(refused.status).toBe(409);
      const rejection = await refused.json();
      expect(rejection).toMatchObject({ error: { code: "TITLE_DAMAGE_REVIEW_REQUIRED" } });
      expect(rejection).toEqual((await enqueueCli("synthetic-parity-expand", expandedBinding, null)).result);
    } else {
      const updatedEvidence = { ...importInput, evidence: { ...evidence,
        playbackObservation: { ...evidence.playbackObservation, sampleDecode: "failed" } } };
      const refreshed = (await archiveCli("preview", updatedEvidence)).result as { previewToken: string };
      expect(await archiveCli("commit", { ...updatedEvidence, previewToken: refreshed.previewToken, acknowledge: true },
        "synthetic-parity-new-evidence")).toMatchObject({ exitCode: 0 });
      expect((await showParity()).rescue.mappings).toEqual(expect.arrayContaining([
        expect.objectContaining({ titleNumber: 2, chapterStart: 2, chapterEnd: 2, acceptance: null, blockingReasons: [
          expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED", message: expect.stringMatching(/earlier saved rescue evidence/) }),
        ] }),
      ]));
    }
    writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
    const changed = await enqueue("synthetic-parity-changed");
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual((await enqueueCli("synthetic-parity-changed")).result);
    expect((await showParity()).rescue).toMatchObject({ state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" } });
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});

it("withdraws the same exact decision over HTTP and the JSON CLI", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, movie, archivePath, bytes } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const completed = completeSyntheticSavedRescueCatalog(access, movie);
    const profile = access.encodingProfiles.create({ key: "synthetic-rescue-parity", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const origin = "http://operator.example";
    const request = (path: string, body: unknown) => new Request(origin + path, { method: "POST",
      headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const archivePathname = `/api/archive-reviews/${id}`;
    const archiveCli = (verb: string, body: unknown, key?: string) =>
      cli.run(["archive-review", verb, id, "--stdin", ...(key ? ["--key", key] : [])], undefined, JSON.stringify(body));
    const importInput = { action: "record_saved_rescue", evidence };
    const importPreview = (await archiveCli("preview", importInput)).result as { previewToken: string };
    expect(await archiveCli("commit", { ...importInput, previewToken: importPreview.previewToken, acknowledge: true }, "synthetic-parity-rescue"))
      .toMatchObject({ exitCode: 0 });
    const [first, second] = access.archivePlayback.read(id).items;
    const input = { action: "accept_saved_rescue_title_damage", mappingId: first!.mapping.mappingId,
      operator: "Synthetic Operator", observedPlaybackDamage: true };
    const post = (verb: "preview" | "commit", body: unknown) => archiveReviewDecisionRoute(
      request(`${archivePathname}/${verb === "preview" ? "preview" : "decisions"}`, body), id, verb,
      () => access, () => origin, () => cli.mediaLibraryPath, () => cli.originalsLibraryPath);
    const preview = await post("preview", input);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json();
    expect(previewBody).toEqual((await archiveCli("preview", input)).result);
    const confirmed = { ...input, previewToken: previewBody.previewToken, acknowledge: true };
    const key = "synthetic-parity-acceptance";
    const accepted = await post("commit", { ...confirmed, mutationKey: key });
    expect(accepted.status).toBe(200);
    const acceptance = await accepted.json();
    expect(acceptance).toEqual((await archiveCli("commit", confirmed, key)).result);
    const pair = { bindingId: first!.id, completedRevisionId: completed.id };
    const pairArgs = ["--binding-id", pair.bindingId, "--completed-revision-id", pair.completedRevisionId];
    const profileArgs = ["--encoding-profile-id", profile.id];
    const resolved = (await cli.run(["encode-resolve", ...profileArgs, ...pairArgs,
      "--binding-id", second!.id, "--completed-revision-id", completed.id])).result as {
        resolvedBindings: [{ current: { expectedSourceDecision: unknown } }, { blockingReasons: unknown[] }];
      };
    expect(resolved.resolvedBindings[1].blockingReasons).toEqual([expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" })]);
    const independentInput = { ...input, mappingId: second!.mapping.mappingId };
    const independentPreview = (await archiveCli("preview", independentInput)).result as { previewToken: string };
    expect(await archiveCli("commit", { ...independentInput, previewToken: independentPreview.previewToken, acknowledge: true },
      "synthetic-parity-independent-acceptance")).toMatchObject({ exitCode: 0 });
    const independentArgs = ["--binding-id", second!.id, "--completed-revision-id", completed.id, ...profileArgs];
    const independent = await cli.run(["encode-resolve", ...independentArgs]);
    const { resolvedBindings: [{ current: independentSource }] } = independent.result as {
      resolvedBindings: [{ current: { expectedSourceDecision: unknown } }];
    };
    const independentPath = join(cli.mediaLibraryPath, "synthetic-independent-rescue.mkv");
    const independentScheduled = await cli.run(["encode-enqueue", ...independentArgs, "--key", "synthetic-parity-independent",
      "--output-path", independentPath,
      "--source-decision", JSON.stringify(independentSource.expectedSourceDecision)]);
    expect(independentScheduled).toMatchObject({ exitCode: 0 });
    const expectedSourceDecision = resolved.resolvedBindings[0].current.expectedSourceDecision;
    const outputPath = join(cli.mediaLibraryPath, "synthetic-http-rescue.mkv");
    const enqueue = (mutationKey: string) => createEncodeJobsRoute(request("/api/encode-jobs",
      { ...pair, mutationKey, outputPath, expectedSourceDecision, encodingProfileId: profile.id }),
    () => access, () => ({ ...cli, webTrustedOrigin: origin }));
    const enqueueCli = (mutationKey: string) => cli.run(["encode-enqueue", ...pairArgs, ...profileArgs, "--key", mutationKey,
      "--output-path", outputPath, "--source-decision", JSON.stringify(expectedSourceDecision)]);
    const scheduled = await enqueue("synthetic-parity-encode");
    expect(scheduled.ok).toBe(true);
    const cliScheduled = await enqueueCli("synthetic-parity-encode");
    expect(cliScheduled).toMatchObject({ exitCode: 0, result: await scheduled.json() });
    const { job } = cliScheduled.result as { job: { id: string } };
    const withdrawal = { action: "withdraw_saved_rescue_title_damage", acceptedDecisionId: acceptance.decision.id, operator: input.operator };
    const malformed = { ...withdrawal, acceptedDecisionId: "" };
    const invalid = await post("preview", malformed);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual((await archiveCli("preview", malformed)).result);
    const reviewed = await post("preview", withdrawal);
    expect(reviewed.status).toBe(200);
    const reviewedBody = await reviewed.json();
    expect(reviewedBody).toMatchObject({ acceptedDecision: acceptance.decision, affectedWork: [{ id: job.id, status: "queued" }] });
    expect(reviewedBody).toEqual((await archiveCli("preview", withdrawal)).result);
    const withdrawalInput = { ...withdrawal, previewToken: reviewedBody.previewToken, acknowledge: true };
    const withdrawalKey = "synthetic-parity-withdrawal";
    const staleInput = { ...withdrawalInput, previewToken: "0".repeat(64) };
    const stale = await post("commit", { ...staleInput, mutationKey: withdrawalKey });
    expect(stale.status).toBe(409);
    const staleBody = await stale.json();
    expect(staleBody).toMatchObject({ error: {
      code: "STALE_ARCHIVE_REVIEW",
      affectedIds: { originalDiscArchiveId: id, acceptedDecisionId: acceptance.decision.id },
      current: { acceptedDecisionId: acceptance.decision.id, affectedWork: [{ id: job.id, status: "queued" }] },
      reasons: [{ code: "STALE_ARCHIVE_REVIEW" }],
    } });
    expect(staleBody).toEqual((await archiveCli("commit", staleInput, withdrawalKey)).result);
    const withdrawn = await post("commit", { ...withdrawalInput, mutationKey: withdrawalKey });
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toEqual((await archiveCli("commit", withdrawalInput, withdrawalKey)).result);
    const status = await createOperationsResponse(access, new Request(`${origin}/api/operations?kind=encode-jobs&id=${job.id}`),
      cli.originalsLibraryPath, cli.mediaLibraryPath);
    expect(status.status).toBe(200);
    const statusBody = await status.json();
    expect(statusBody).toMatchObject({ item: { status: "queued", claimBlockingReason: { code: "TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN" } } });
    expect(statusBody).toEqual((await cli.run(["inspect", "encode-jobs", job.id])).result);
    const { job: independentJob } = independentScheduled.result as { job: { id: string } };
    const independentStatus = await createOperationsResponse(access, new Request(`${origin}/api/operations?kind=encode-jobs&id=${independentJob.id}`),
      cli.originalsLibraryPath, cli.mediaLibraryPath);
    const independentBody = await independentStatus.json();
    expect(independentStatus.status).toBe(200);
    expect(independentBody).toMatchObject({ item: { id: independentJob.id, status: "queued" } });
    expect(independentBody.item).not.toHaveProperty("claimBlockingReason");
    expect(independentBody).toEqual((await cli.run(["inspect", "encode-jobs", independentJob.id])).result);
    const blocked = await enqueue("synthetic-parity-blocked");
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual((await enqueueCli("synthetic-parity-blocked")).result);

    writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
    const changedKey = "synthetic-parity-changed";
    const changed = await createEncodeJobsRoute(request("/api/encode-jobs", {
      bindingId: second!.id, completedRevisionId: completed.id, encodingProfileId: profile.id,
      expectedSourceDecision: independentSource.expectedSourceDecision, outputPath: independentPath, mutationKey: changedKey,
    }), () => access, () => ({ ...cli, webTrustedOrigin: origin }));
    expect(changed.status).toBe(409);
    const changedBody = await changed.json();
    expect(changedBody).toMatchObject({ error: {
      blockingReasons: expect.arrayContaining([expect.objectContaining({ code: "RESCUE_SOURCE_CHANGED" })]),
    } });
    expect(changedBody).toEqual((await cli.run(["encode-enqueue", ...independentArgs, "--key", changedKey,
      "--output-path", independentPath, "--source-decision", JSON.stringify(independentSource.expectedSourceDecision)])).result);
  } finally {
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
});
