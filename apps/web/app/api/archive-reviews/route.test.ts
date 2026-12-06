import { applyMappingProposal, executeDiscSelectionCommand, previewDiscSelectionChange } from "@rip-dvd/application";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { saveFreshSource, seedArchiveDamageReview, seedArchivePlayback, seedReviewedMovieEncoding } from "../../../../operator-cli/src/archive-playback.test-support";
import { seedLegacySourceCorrection } from "../../../../operator-cli/src/archive-review-completion.test-support";
import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence, seedCommittedArchiveEvidence, withEvidenceGuardsDisabled } from "../../../../operator-cli/src/archive-evidence.test-support";
import { completeSyntheticLegacyReview, createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { archiveReviewDecisionRoute, readArchiveReviewRoute } from "./http";

const origin = "http://operator.example";
const base = `${origin}/api/archive-reviews`;

it("resolves migrated selection, job and committed outcome IDs with the same scope as the CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(fixture);
  try {
    const archive = await saveArchive();
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    const deletedSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 } });
    const command = { action: "delete_disc_selection", discSelectionId: deletedSelection.id } as const;
    const reviewed = previewDiscSelectionChange(access, archive.id, command);
    if (reviewed.state !== "available") throw new Error(reviewed.reason);
    executeDiscSelectionCommand(access, archive.id, command, {
      mutationKey: "synthetic-http-legacy.delete", expectedCatalogRevision: new Date(reviewed.catalogRevision),
      previewToken: reviewed.previewToken, acknowledged: true,
    });
    const mutationKey = "synthetic-http-legacy.review";
    completeSyntheticLegacyReview(access, archive.id, mutationKey, fixture.mediaLibraryPath);
    const profile = access.encodingProfiles.create({ key: "synthetic-http-history", displayName: "Synthetic",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: `${fixture.mediaLibraryPath}/synthetic-http-history.mkv` });
    const claim = access.encodeJobs.claimNext("synthetic-history-worker")!;
    const cancelKey = "synthetic-http-legacy.cancel";
    const cancelled = access.encodeJobs.requestCancellation(job.id, cancelKey);
    expect(cancelled.claimToken).toBe(claim.claimToken);
    const plan = await fixture.run(["legacy-catalog-migration", "plan"]);
    const { units } = plan.result as { units: unknown[] };
    expect((await fixture.run(["legacy-catalog-migration", "apply", "--json", JSON.stringify(units[0])])).exitCode).toBe(0);
    const cases = [
      ["legacy-selections", selection.id, 200], ["encode-jobs", job.id, 200],
      ["committed-outcomes", mutationKey, 200], ["legacy-selections", "synthetic-missing-selection", 404],
      ["legacy-selections", deletedSelection.id, 200], ["committed-outcomes", deletedSelection.id, 200],
      ["committed-outcomes", cancelKey, 200],
    ] as const;
    for (const [collection, historyId, status] of cases) {
      const query = new URLSearchParams({ collection, historyId });
      const response = await readArchiveReviewRoute(new Request(`${base}/${archive.id}/history?${query}`),
        { view: "history", id: archive.id }, () => access);
      const cli = await fixture.run(["archive-review", "history", archive.id, "--collection", collection, "--history-id", historyId]);
      expect(response.status).toBe(status);
      const result = await response.json();
      expect(result).toEqual(cli.result);
      if (historyId === deletedSelection.id && collection === "legacy-selections") {
        expect(result.items).toEqual([expect.objectContaining({ selection: expect.objectContaining({ id: historyId }),
          migration: expect.objectContaining({ status: "historical", reason: "deleted_before_staging" }) })]);
      }
      if (historyId === cancelKey) {
        const [receipt] = result.items;
        expect(receipt.outcome).toMatchObject({ id: job.id, status: cancelled.status });
        expect(receipt.outcome).not.toHaveProperty("claimToken");
        expect(receipt.outcome).not.toHaveProperty("claimedBy");
      }
    }
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("recovers committed Movie and episodic Mapping Proposals through HTTP and the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const writer = createLegacySidecarDataAccess({ databasePath: fixture.databasePath });
  function seedArchive(variant: "movie" | "tv", fingerprintDigit: string) {
    const drive = writer.catalog.upsertOpticalDrive({ devicePath: `/dev/synthetic-proposal-${variant}`, isPresent: true });
    const fingerprint = `sha256:${fingerprintDigit.repeat(64)}`;
    const disc = writer.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint, volumeLabel: `Synthetic proposal ${variant}`,
      scanData: { schemaVersion: 2, contentId: fingerprint, titles: [1, 2].map((number) => ({
        number, durationSeconds: 3_600, chapters: 8, audioStreams: [], subtitles: [],
      })) },
    });
    writer.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    writer.catalog.updateDetectedDiscStatus(disc.id, "approved");
    return writer.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id, discKind: "dvd", archiveFormat: "iso", fingerprint,
      archivePath: `${fixture.originalsLibraryPath}/synthetic-proposal-${variant}.iso`,
    });
  }
  let movieArchive;
  let tvArchive;
  let movie;
  let tv;
  const movieKey = "synthetic-committed-movie-proposal";
  const tvKey = "synthetic-committed-episodic-proposal";
  try {
    movieArchive = seedArchive("movie", "c");
    tvArchive = seedArchive("tv", "d");
    movie = applyMappingProposal(writer, movieArchive.id, {
      action: "create_mapping_proposal", catalogRevision: movieArchive.updatedAt.toISOString(),
      target: { choice: "create_new", mediaItem: { kind: "movie", title: "Synthetic feature" } },
      discSelection: { sourceIdentity: { kind: "dvd_title", titleNumber: 1 } },
    }, movieKey);
    tv = applyMappingProposal(writer, tvArchive.id, {
      action: "create_episodic_mapping_proposal", catalogRevision: tvArchive.updatedAt.toISOString(),
      tvShow: { choice: "create_new", title: "Synthetic series" },
      season: { choice: "create_new", title: "Season 1", seasonNumber: 1 },
      episodes: [{ titleNumber: 1, episodeNumber: 1, title: "First arrival" },
        { titleNumber: 2, episodeNumber: 2, title: "Second arrival" }],
    }, tvKey);
  } finally {
    writer.close();
  }
  const reader = fixture.openAccess();
  try {
    if (!movie.discSelection || !tv.episodes) throw new Error("Expected the persisted Movie and TV mappings");
    const collection = "committed-outcomes";
    for (const [archiveId, historyId, key, operation, outcome] of [
      [movieArchive.id, movieKey, movieKey, "mapping_proposal.movie", { discSelection: { id: movie.discSelection.id } }],
      [movieArchive.id, movie.discSelection.id, movieKey, "mapping_proposal.movie", { discSelection: { id: movie.discSelection.id } }],
      [tvArchive.id, tvKey, tvKey, "mapping_proposal.episodic", { episodes: tv.episodes }],
      [tvArchive.id, tv.episodes[1]!.discSelection.id, tvKey, "mapping_proposal.episodic", { episodes: tv.episodes }],
      [movieArchive.id, tvKey, null, null, null],
    ] as const) {
      const response = await readArchiveReviewRoute(new Request(`${base}/${archiveId}/history?${new URLSearchParams({ collection, historyId })}`),
        { view: "history", id: archiveId }, () => reader);
      const cli = await fixture.run(["archive-review", "history", archiveId, "--collection", collection, "--history-id", historyId]);
      expect(response.status).toBe(key ? 200 : 404);
      expect(cli.exitCode).toBe(key ? 0 : 2);
      expect(await response.json()).toEqual(cli.result);
      if (key) expect(cli.result).toMatchObject({ items: [{ id: key, operation, outcome }] });
    }
  } finally {
    reader.close();
    fixture.dispose();
  }
});

it("commits the exact damage preview through HTTP and replays the same acceptance and withdrawal through the CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, archive } = await seedArchiveDamageReview(fixture);
  try {
    const get = (view: "show" | "history", query = "") => readArchiveReviewRoute(
      new Request(`${base}/${archive.id}?${query}`), { view, id: archive.id }, () => access);
    const post = (operation: "preview" | "commit", body: unknown) => archiveReviewDecisionRoute(new Request(`${base}/${archive.id}/${operation}`, {
      method: "POST", headers: { origin, host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), archive.id, operation, () => access, () => origin);
    const { expected } = await (await get("show")).json();
    const acceptance = { action: "accept_title_damage", expected, operator: "Synthetic reviewer" };
    const viewed = await post("preview", acceptance);
    expect(viewed.status).toBe(200);
    const { previewToken, evidence } = await viewed.json();
    const commit = { ...acceptance, previewToken, evidence, acknowledge: true, damageAcknowledgement: true };
    const readCli = (verb: string, input: object, mutationKey?: string) => fixture.run(["archive-review", verb, archive.id,
      "--json", JSON.stringify(input), ...(mutationKey ? ["--key", mutationKey] : [])]);
    const invalid = { ...commit, damageAcknowledgement: false };
    const rejection = await post("commit", { ...invalid, mutationKey: "synthetic-http-missing-damage-ack" });
    expect(rejection.status).toBe(400);
    expect((await readCli("commit", invalid, "synthetic-cli-missing-damage-ack")).result).toEqual(await rejection.json());
    const accepted = await post("commit", { ...commit, mutationKey: "synthetic-http-accepted" });
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    expect((await readCli("commit", commit, "synthetic-http-accepted")).result).toEqual(receipt);

    const withdrawal = { action: "withdraw_title_damage", expected, operator: acceptance.operator, acceptedDecisionId: receipt.decision.id };
    const plan = await readCli("preview", withdrawal);
    expect(plan).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const reviewed = { ...withdrawal, previewToken: (plan.result as { previewToken: string }).previewToken, acknowledge: true };
    const withdrawn = await post("commit", { ...reviewed, mutationKey: "synthetic-http-withdrawn" });
    expect(withdrawn.status).toBe(200);
    expect((await readCli("commit", reviewed, "synthetic-http-withdrawn")).result).toEqual(await withdrawn.json());
    const result = await fixture.run(["archive-review", "history", archive.id, "--collection", "decisions"]);
    expect((await (await get("history", "collection=decisions")).json())).toEqual(result.result);
    const wrongCollection = await get("history", "collection=legacy-selections&discSelectionId=synthetic-selection");
    expect(wrongCollection.status).toBe(400);
    expect(await wrongCollection.json()).toEqual((await fixture.run(["archive-review", "history", archive.id,
      "--collection", "legacy-selections", "--disc-selection-id", "synthetic-selection"])).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("returns the same saved source, recorded evidence and errors as the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
    { startLba: 24, sectorCount: 2, classification: "skipped_untested" },
  ]);
  const access = fixture.openAccess();
  try {
    const get = (view: "show" | "history" | "damage", query: string, target = archive.id) =>
      readArchiveReviewRoute(new Request(`${base}/${target}?${query}`), { view, id: target }, () => access);
    const run = (verb: string, ...args: string[]) => fixture.run(["archive-review", verb, ...args]);
    const cases = [
      { view: "show", query: "", flags: [] },
      { view: "history", query: "limit=1", flags: ["--limit", "1"] },
      { view: "damage", query: `collection=source-ranges&historyId=${manifest.id}`,
        flags: ["--collection", "source-ranges", "--history-id", manifest.id] },
    ] as const;
    for (const { view, query, flags } of cases) {
      const response = await get(view, query);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual((await run(view, archive.id, ...flags)).result);
    }
    expect((await get("history", "limit=1&limit=2")).status).toBe(400);
    const malformed = await get("damage", "limit=101");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual((await run("damage", archive.id, "--limit", "101")).result);
    const missing = await get("show", "", "synthetic-missing-archive" as typeof archive.id);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual((await run("show", "synthetic-missing-archive")).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("uses trusted HTTP admission and the same transactional decision, replay and stale response", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { archive, manifest } = await seedCommittedArchiveEvidence(fixture, [
    { startLba: 24, sectorCount: 2, classification: "skipped_untested" },
  ], false, true);
  withEvidenceGuardsDisabled(fixture.databasePath, (db) => {
    db.prepare("UPDATE original_disc_archives SET catalog_review_outcome = 'needs_review', catalog_reviewed_at = NULL WHERE id = ?").run(archive.id);
    db.prepare("UPDATE archive_recoveries SET status = 'completed' WHERE original_disc_archive_id = ?").run(archive.id);
  });
  const access = fixture.openAccess();
  try {
    const path = `${base}/${archive.id}`;
    const post = (verb: "preview" | "commit", input: unknown, requestOrigin = origin) => archiveReviewDecisionRoute(
      new Request(`${path}/${verb === "commit" ? "decisions" : "preview"}`, {
        method: "POST", headers: { Origin: requestOrigin, Host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(input),
      }),
      archive.id, verb, () => access, () => origin,
    );
    const run = (verb: "preview" | "commit", input: unknown, flags: string[] = []) =>
      fixture.run(["archive-review", verb, archive.id, ...flags, "--json", JSON.stringify(input)]);
    async function review(action: string) {
      const response = await readArchiveReviewRoute(new Request(path), { view: "show", id: archive.id }, () => access);
      const { expected } = await response.json();
      const input = { action, expected };
      const preview = await post("preview", input);
      expect(preview.status).toBe(200);
      const body = await preview.json();
      expect(body).toEqual((await run("preview", input)).result);
      return { ...input, previewToken: body.previewToken, acknowledge: true };
    }
    const input = await review("archive_only");
    const mutationKey = "synthetic-http-archive-only";
    const blocked = await post("commit", { ...input, mutationKey }, "http://untrusted.example");
    expect(blocked.status).toBe(403);
    const commit = await post("commit", { ...input, mutationKey });
    expect(commit.status).toBe(200);
    const recorded = await commit.json();
    expect(recorded).toMatchObject({ review: { outcome: "archive_only" }, decision: { checkpoint: { revision: 1 } } });
    expect(recorded).toEqual((await run("commit", input, ["--key", mutationKey])).result);
    const reopen = await review("reopen");
    advanceCommittedArchiveEvidence(fixture, manifest);
    const stale = await post("commit", { ...reopen, mutationKey: "synthetic-http-stale" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual((await run("commit", reopen, ["--key", "synthetic-http-stale"])).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares proved paths, guarded binding previews and keyed receipts with the CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(fixture);
  try {
    movie.complete("complete", "synthetic-http-playback-catalog");
    const archive = await saveArchive();
    const path = `${base}/${archive.id}`;
    const show = await readArchiveReviewRoute(new Request(path), { view: "show", id: archive.id }, () => access);
    const { expected, binding } = await show.json();
    expect(binding.state).toBe("compatible");
    const [item] = binding.items;
    const post = (operation: "preview" | "commit", input: unknown) => archiveReviewDecisionRoute(
      new Request(`${path}/${operation === "commit" ? "decisions" : operation}`, {
        method: "POST", headers: { Origin: origin, Host: "operator.example", "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
      archive.id, operation, () => access, () => origin,
    );
    const command = (action: string, input: unknown, ...flags: string[]) =>
      fixture.run(["archive-review", action, archive.id, "--json", JSON.stringify(input), ...flags]);
    const input = { action: "bind_playback", expected, mappingId: item.mapping.mappingId, playback: item.playback };
    const badPath = { ...input, playback: { ...input.playback, effectiveAngle: 2 } };
    const blocked = await post("preview", badPath);
    expect(blocked.status).toBe(200);
    const blockedBody = await blocked.json();
    expect(blockedBody).toMatchObject({ previewToken: null, blockingReasons: [{ code: "PLAYBACK_PROPOSAL_UNPROVED" }] });
    expect(blockedBody).toEqual((await command("preview", badPath)).result);
    const preview = await post("preview", input);
    const body = await preview.json();
    expect(body).toEqual((await command("preview", input)).result);
    const mutationKey = "synthetic-http-playback";
    const plan = { ...input, previewToken: body.previewToken, acknowledge: true };
    const committed = await post("commit", { ...plan, mutationKey });
    expect(committed.status).toBe(200);
    const receipt = await committed.json();
    expect(receipt).toMatchObject({ decision: { id: expect.any(String), binding: { reviewed: true } } });
    expect(receipt).toEqual((await command("commit", plan, "--key", mutationKey)).result);
    const history = await readArchiveReviewRoute(new Request(`${path}/history?collection=bindings&historyId=${receipt.decision.id}`),
      { view: "history", id: archive.id }, () => access);
    expect(await history.json()).toEqual((await fixture.run(["archive-review", "history", archive.id, "--collection", "bindings",
      "--history-id", receipt.decision.id])).result);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("shares the exact Re-archive plan, acceptance guards and keyed receipts with the JSON CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, archive } = await seedReviewedMovieEncoding(fixture);
  try {
    const freshId = await saveFreshSource(fixture, access, archive.id);
    const post = (verb: "preview" | "commit", body: object, key?: string) => archiveReviewDecisionRoute(
      new Request(`${base}/${freshId}/${verb}`, {
        method: "POST", headers: { origin, host: "operator.example", "Content-Type": "application/json" },
        body: JSON.stringify(key ? { ...body, mutationKey: key } : body),
      }), freshId, verb, () => access, () => origin, () => fixture.mediaLibraryPath);
    const cli = (verb: string, input: object, key?: string) => fixture.run(["archive-review", verb, freshId,
      "--json", JSON.stringify(input), ...(key ? ["--key", key] : [])]);
    const { expected, items: [binding] } = access.archivePlayback.read(freshId);
    const scope = { sourceArchiveId: archive.id, expected: { fresh: expected, prior: access.archivePlayback.read(archive.id).expected } };
    const save = { ...scope, action: "save_rearchive_plan", bindings: [{ mappingId: binding!.mapping.mappingId, playback: binding!.playback }] };
    const planPreview = await post("preview", save);
    expect(planPreview.status).toBe(200);
    const planResult = await planPreview.json();
    expect((await cli("preview", save)).result).toEqual(planResult);
    const planCommit = { ...save, previewToken: planResult.previewToken, acknowledge: true };
    const saved = await cli("commit", planCommit, "synthetic-http-rearchive-plan");
    expect(saved.exitCode).toBe(0);
    expect(await (await post("commit", planCommit, "synthetic-http-rearchive-plan")).json()).toEqual(saved.result);

    const { plan } = saved.result as { plan: { revision: string } };
    const acceptance = { ...scope, action: "accept_rearchive", planRevision: plan.revision, replacementEncodes: [] };
    const stale = { ...acceptance, expected: { ...scope.expected, prior: { ...scope.expected.prior, sourceRevision: "a".repeat(64) } } };
    const rejected = await post("preview", stale);
    expect(rejected.status).toBe(409);
    const rejection = await rejected.json();
    expect(rejection).toMatchObject({ error: {
      code: "STALE_REARCHIVE_PLAN", current: scope, affectedIds: { originalDiscArchiveId: freshId, sourceArchiveId: archive.id },
      reasons: [expect.objectContaining({ code: "STALE_REARCHIVE_PLAN" })],
    } });
    expect((await cli("preview", stale)).result).toEqual(rejection);
    const reviewed = await post("preview", acceptance);
    expect(reviewed.status).toBe(200);
    const acceptanceResult = await reviewed.json();
    expect((await cli("preview", acceptance)).result).toEqual(acceptanceResult);
    const commit = { ...acceptance, previewToken: acceptanceResult.previewToken, acknowledge: true };
    const accepted = await post("commit", commit, "synthetic-http-accept-fresh");
    expect(accepted.status).toBe(200);
    expect((await cli("commit", commit, "synthetic-http-accept-fresh")).result).toEqual(await accepted.json());
    const show = await readArchiveReviewRoute(new Request(`${base}/${freshId}`), { view: "show", id: freshId }, () => access);
    expect((await fixture.run(["archive-review", "show", freshId])).result).toEqual(await show.json());
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("previews legacy source confirmation identically through HTTP and CLI and replays the HTTP batch through CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, archive, replacementFor } = await seedLegacySourceCorrection(fixture, 2);
  try {
    const run = (verb: string, input: object, key?: string) => fixture.run(["archive-review", verb, archive.id,
      "--json", JSON.stringify(input), ...(key ? ["--key", key] : [])]);
    const post = (operation: "preview" | "commit", body: object) => archiveReviewDecisionRoute(new Request(`${base}/${archive.id}/${operation}`, {
      method: "POST", headers: { origin, host: "operator.example", "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), archive.id, operation, () => access, () => origin, () => fixture.mediaLibraryPath);
    const show = await readArchiveReviewRoute(new Request(`${base}/${archive.id}`), { view: "show", id: archive.id }, () => access);
    const { expected } = await show.json();
    const plan = { action: "confirm_legacy_review", expected, replacementEncodes: [replacementFor(0)] };
    const preview = await post("preview", plan);
    expect(preview.status).toBe(200);
    const result = await preview.json();
    expect(result).toMatchObject({ previewToken: expect.any(String), effects: { replacementEncodes: [{
      bindingId: replacementFor(0).bindingId, playback: { titleNumber: 1 }, reservation: "transfer",
    }] } });
    expect((await run("preview", plan)).result).toEqual(result);

    const acknowledged = { ...plan, previewToken: result.previewToken, acknowledge: true };
    const changed = { ...acknowledged, replacementEncodes: [{ ...replacementFor(0), priority: 18 }] };
    const mutationKey = "synthetic-shared-archive-confirmation";
    const rejected = await post("commit", { ...changed, mutationKey });
    expect(rejected.status).toBe(409);
    expect((await run("commit", changed, mutationKey)).result).toEqual(await rejected.json());
    const committed = await post("commit", { ...acknowledged, mutationKey });
    expect(committed.status).toBe(200);
    const receipt = await committed.json();
    expect(receipt.replacementEncodeJobs).toHaveLength(1);
    expect((await run("commit", acknowledged, mutationKey)).result).toEqual(receipt);

    const current = await readArchiveReviewRoute(new Request(`${base}/${archive.id}`), { view: "show", id: archive.id }, () => access);
    const later = { action: "queue_replacements", expected: (await current.json()).expected, replacementEncodes: [replacementFor(1)] };
    const cliPreview = await run("preview", later);
    expect(cliPreview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const httpPreview = await post("preview", later);
    expect(httpPreview.status).toBe(200);
    expect(await httpPreview.json()).toEqual(cliPreview.result);
    const laterRequest = { ...later, previewToken: (cliPreview.result as { previewToken: string }).previewToken, acknowledge: true };
    const laterKey = "synthetic-shared-replacement-only";
    const cliCommit = await run("commit", laterRequest, laterKey);
    expect(cliCommit).toMatchObject({ exitCode: 0, result: { replacementEncodeJobs: [{ predecessorEncodeJobId: replacementFor(1).predecessorEncodeJobId }] } });
    const httpReplay = await post("commit", { ...laterRequest, mutationKey: laterKey });
    expect(httpReplay.status).toBe(200);
    expect(await httpReplay.json()).toEqual(cliCommit.result);
  } finally {
    access.close();
    fixture.dispose();
  }
});
