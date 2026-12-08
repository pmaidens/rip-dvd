import { delimiter, join } from "node:path";

import { claimNextEncodeJob, type EncodeQueueBindingResolution } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { encodeContender } from "./encode-concurrency.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import {
  completeSyntheticSavedRescueCatalog, seedSavedDvdRescue, writeSyntheticSavedRescueInspector,
} from "./saved-dvd-rescue.test-support.js";

it.each(["withdraw-first", "claim-first"])("serializes saved rescue withdrawal and claim (%s)", async (order) => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  let claim: ReturnType<typeof encodeContender> | undefined;
  let withdrawal: ReturnType<typeof encodeContender> | undefined;
  try {
    const { id, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const completed = completeSyntheticSavedRescueCatalog(access, movie);
    const unmapped = { complete: false, ranges: [] };
    const clean = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
    writeSyntheticSavedRescueInspector(cli.operatorHostPath, { secondProved: true, sourceMaps: [
      { navigation: unmapped, chapters: [unmapped, unmapped] },
      { navigation: clean, chapters: [clean, clean] },
    ] });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const preview = (input: object) => cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
    const commit = (input: object, key: string) =>
      cli.run(["archive-review", "commit", id, "--key", key, "--stdin"], undefined, JSON.stringify(input));
    const confirm = async (input: object, key: string) => {
      const review = await preview(input);
      expect(review).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
      const { previewToken } = review.result as { previewToken: string };
      const recorded = await commit({ ...input, previewToken, acknowledge: true }, key);
      expect(recorded.exitCode).toBe(0);
      return recorded.result;
    };
    await confirm({ action: "record_saved_rescue", evidence }, "synthetic-withdrawal-rescue");
    const [first, second] = access.archivePlayback.read(id).items;
    const operator = "Synthetic Operator";
    const accept = (mappingId: string) => ({ action: "accept_saved_rescue_title_damage", mappingId, operator });
    const originalAcceptance = await preview(accept(first!.mapping.mappingId));
    const earlier = await confirm(accept(first!.mapping.mappingId), "synthetic-withdrawal-earlier") as { decision: { id: string } };
    const { decision } = await confirm(accept(first!.mapping.mappingId), "synthetic-withdrawal-first") as { decision: { id: string } };
    const profile = access.encodingProfiles.create({ key: "synthetic-withdrawal", displayName: "Synthetic DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const otherProfile = access.encodingProfiles.create({ key: "synthetic-withdrawal-alternate", displayName: "Synthetic Alternate DVD",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const bindingArgs = (bindingId: string, profileId = profile.id) =>
      ["--binding-id", bindingId, "--completed-revision-id", completed.id, "--encoding-profile-id", profileId];
    const enqueue = async (bindingId: string, label: string, priority: number, profileId = profile.id) => {
      const args = bindingArgs(bindingId, profileId);
      const resolved = await cli.run(["encode-resolve", ...args]);
      const { resolvedBindings: [source] } = resolved.result as { resolvedBindings: [EncodeQueueBindingResolution] };
      expect(source.blockingReasons).toEqual([]);
      const run = await cli.run(["encode-enqueue", ...args, "--key", `synthetic-withdrawal-${label}`,
        "--output-path", join(cli.mediaLibraryPath, `${label}.mkv`), "--priority", String(priority),
        "--source-decision", JSON.stringify(source.current!.expectedSourceDecision)]);
      expect(run.exitCode).toBe(0);
      return (run.result as { job: { id: string } }).job.id;
    };
    const affected = await enqueue(first!.id, "affected", 10);
    const affectedAlternate = await enqueue(first!.id, "affected-alternate", 5, otherProfile.id);
    const independent = await enqueue(second!.id, "independent", 0);
    const request = { action: "withdraw_saved_rescue_title_damage", acceptedDecisionId: decision.id, operator };
    const reviewed = await preview(request);
    const affectedWork = (status: "running" | "queued") => expect.arrayContaining([
      expect.objectContaining({ id: affected, status }),
      expect.objectContaining({ id: affectedAlternate, status: "queued" }),
    ]);
    expect(reviewed).toMatchObject({ exitCode: 0, result: {
      previewToken: expect.any(String), acceptedDecision: decision, affectedWork: affectedWork("queued"),
    } });
    const { previewToken } = reviewed.result as { previewToken: string };
    const input = { ...request, previewToken, acknowledge: true };

    const barrier = new SharedArrayBuffer(4);
    const contend = (details: object) => encodeContender(new URL("../test/encode-claim-concurrency-worker.mjs", import.meta.url), {
      databasePath: cli.databasePath, mediaLibraryPath: cli.mediaLibraryPath, originalsLibraryPath: cli.originalsLibraryPath,
      order, barrier, targetJobId: affected, ...details,
    });
    claim = contend({ role: "claim" });
    await claim.event("held");
    withdrawal = contend({ role: "withdraw-saved-rescue", input: { id, key: "synthetic-withdraw", body: input } });
    await withdrawal.event("attempt");
    if (order === "withdraw-first") expect(await withdrawal.result).toMatchObject({ outcome: "withdrawn" });
    const gate = new Int32Array(barrier);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const expectClaim = order === "withdraw-first" ? independent : affected;
    expect(await claim.result).toMatchObject({ outcome: "running", jobId: expectClaim });
    let finalInput = input;
    if (order === "claim-first") {
      expect(await withdrawal.result).toMatchObject({ outcome: "rejected", code: "STALE_ARCHIVE_REVIEW" });
      const refreshed = await preview(request);
      expect(refreshed).toMatchObject({ exitCode: 0, result: { affectedWork: affectedWork("running") } });
      finalInput = { ...input, previewToken: (refreshed.result as { previewToken: string }).previewToken };
    }
    const recorded = await commit(finalInput, "synthetic-withdraw");
    expect(recorded).toMatchObject({ exitCode: 0, result: {
      decision: { decision: "withdrawn", acceptedDecisionId: decision.id,
        affectedWork: affectedWork(order === "withdraw-first" ? "queued" : "running") },
    } });
    expect(await commit(finalInput, "synthetic-withdraw")).toEqual(recorded);
    expect(await commit({ ...finalInput, operator: "Different Synthetic Operator" }, "synthetic-withdraw"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "MUTATION_KEY_CONFLICT" } } });
    const { decision: receipt } = recorded.result as { decision: { id: string; affectedWork: unknown[] } };
    expect(receipt.affectedWork).toHaveLength(2);
    expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", receipt.id]))
      .toMatchObject({ exitCode: 0, result: { items: [{ outcome: recorded.result }] } });
    for (const accepted of [earlier.decision, decision]) {
      expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", accepted.id]))
        .toMatchObject({ exitCode: 0, result: { items: [{ outcome: { decision: accepted } }] } });
    }
    expect(await preview(request)).toMatchObject({ exitCode: 0, result: { previewToken: null, blockingReasons: [{ code: "ACCEPTANCE_CHANGED" }] } });
    const oldToken = (originalAcceptance.result as { previewToken: string }).previewToken;
    expect(await commit({ ...accept(first!.mapping.mappingId), previewToken: oldToken, acknowledge: true }, "synthetic-stale-acceptance"))
      .toMatchObject({ exitCode: 2, result: { error: { code: "STALE_ARCHIVE_REVIEW" } } });
    const inspected = await cli.run(["inspect", "encode-jobs", affected]);
    if (order === "claim-first") {
      expect(inspected).toMatchObject({ exitCode: 0, result: { item: {
        status: "running", claimSnapshots: [{ source: { acceptance: decision } }],
      } } });
      expect(await claimNextEncodeJob(access, "synthetic-worker", cli.originalsLibraryPath)).toMatchObject({ id: independent });
    } else {
      expect(inspected).toMatchObject({ exitCode: 0, result: { item: {
        status: "queued", claimBlockingReason: { code: "TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN" }, claimSnapshots: [],
      } } });
    }
    expect(await cli.run(["inspect", "encode-jobs", independent])).toMatchObject({ exitCode: 0, result: { item: {
      status: "running", claimSnapshots: [{ source: { acceptance: null, resolvedSource: { titleNumber: 2 },
        damage: { mappingComplete: true, knownUnrecoveredSourceSectorCount: 0 } } }],
    } } });
    expect(await cli.run(["encode-resolve", ...bindingArgs(first!.id)])).toMatchObject({ exitCode: 0, result: {
      resolvedBindings: [{ blockingReasons: [expect.objectContaining({ code: "TITLE_DAMAGE_REVIEW_REQUIRED" })] }],
    } });
    await confirm(accept(first!.mapping.mappingId), "synthetic-accept-after-withdrawal");
    expect(await cli.run(["inspect", "encode-jobs", affectedAlternate])).toMatchObject({ exitCode: 0, result: { item: {
      status: "queued", claimBlockingReason: { code: "TITLE_DAMAGE_ACCEPTANCE_WITHDRAWN" }, claimSnapshots: [],
    } } });
    expect(await claimNextEncodeJob(access, "synthetic-worker", cli.originalsLibraryPath)).toBeNull();
  } finally {
    await claim?.terminate();
    await withdrawal?.terminate();
    vi.unstubAllEnvs();
    access.close();
    cli.dispose();
  }
}, 30_000);
