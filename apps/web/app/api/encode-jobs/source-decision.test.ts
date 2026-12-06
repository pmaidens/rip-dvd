import { truncateSync } from "node:fs";
import { join } from "node:path";

import type { EncodeQueueBindingResolution } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { correctMoviePlayback, seedBoundCheckpointEncoding, seedReviewedMovieEncoding } from "../../../../operator-cli/src/archive-playback.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
import { readDashboardSnapshot } from "../../../lib/dashboard";
import { createOperationsResponse } from "../operations/route";
import { createEncodeJobsRoute } from "./route";

const origin = "http://localhost";

function mutation(method: "POST" | "PATCH", body: unknown) {
  return new Request(`${origin}/api/encode-jobs`, {
    method, headers: { "Content-Type": "application/json", Origin: origin, Host: "localhost" }, body: JSON.stringify(body),
  });
}

it("matches public CLI and HTTP rejections for the exact playback source decision", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile } = await seedBoundCheckpointEncoding(fixture);
  const config = () => ({ ...fixture, webTrustedOrigin: origin });
  try {
    const resolve = await fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs]);
    const { resolvedBindings: [resolution] } = resolve.result as { resolvedBindings: EncodeQueueBindingResolution[] };
    const decision = resolution!.current!.expectedSourceDecision!;
    expect(decision).toMatchObject({ checkpoint: { revision: 1 }, selectionIdentity: pair.bindingId });
    for (const expectedSourceDecision of [undefined, { ...decision, assessmentIdentity: "synthetic-outdated" }, decision]) {
      const outputPath = join(fixture.mediaLibraryPath, "synthetic-checkpoint-parity.mkv");
      const mutationKey = "synthetic-checkpoint-parity";
      const response = await createEncodeJobsRoute(mutation("POST", {
        ...pair, encodingProfileId: profile.id, mutationKey, outputPath, expectedSourceDecision,
      }), () => access, config);
      const cli = await fixture.run(["encode-enqueue", "--key", mutationKey, ...pairArgs,
        "--encoding-profile-id", profile.id, "--output-path", outputPath,
        ...(expectedSourceDecision === undefined ? [] : ["--source-decision", JSON.stringify(expectedSourceDecision)]),
      ]);
      expect(response.status).toBe(409);
      expect(cli.exitCode).toBe(2);
      expect(await response.json()).toEqual(cli.result);
    }
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("matches requeue preview and stale correction rejection across both adapters", async () => {
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedReviewedMovieEncoding(fixture);
  const { access, pair, pairArgs, profile, selection } = seeded;
  const config = () => ({ ...fixture, webTrustedOrigin: origin });
  try {
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(fixture.mediaLibraryPath, "synthetic-old-job.mkv") });
    access.encodeJobs.requestCancellation(job.id);
    const preview = await createEncodeJobsRoute(mutation("PATCH", {
      action: "preview_requeue", encodeJobId: job.id,
    }), () => access, config);
    const cliPreview = await fixture.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(await preview.json()).toEqual({ preview: cliPreview.result });
    expect(cliPreview.result).toMatchObject({ ...pair, available: true });

    await correctMoviePlayback(fixture, seeded);
    const mutationKey = "synthetic-stale-requeue";
    const rejected = await createEncodeJobsRoute(mutation("PATCH", {
      ...pair, action: "requeue", encodeJobId: job.id, mutationKey,
    }), () => access, config);
    const cli = await fixture.run(["encode-requeue", "--key", mutationKey, "--encode-job-id", job.id, ...pairArgs]);
    expect(rejected.status).toBe(409);
    expect(cli.exitCode).toBe(2);
    expect(await rejected.json()).toEqual(cli.result);
    expect(cli.result).toMatchObject({ error: { code: "STALE_ENCODE_BINDING", affectedIds: { ...pair, encodeJobId: job.id } } });
    expect(access.encodeJobs.find(job.id)).toMatchObject({ status: "cancelled" });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects an obsolete replacement preview after another retry changes the job", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile, selection } = await seedReviewedMovieEncoding(fixture);
  const config = () => ({ ...fixture, webTrustedOrigin: origin });
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(fixture.mediaLibraryPath, "synthetic-replacement.mkv") });
    const first = access.encodeJobs.claimNext("synthetic-first-encode")!;
    access.encodeJobs.complete(first);
    const cliPreview = await fixture.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(cliPreview.exitCode).toBe(0);
    expect(cliPreview.result).toMatchObject({ acknowledgementRequired: true });
    const { revision } = cliPreview.result as { revision: string };
    const requeueArgs = ["encode-requeue", "--encode-job-id", job.id, ...pairArgs];
    const replacementArgs = [...requeueArgs, "--revision", revision, "--acknowledge"];
    const requeue = (mutationKey: string, fields: Record<string, unknown>) =>
      createEncodeJobsRoute(mutation("PATCH", {
        ...pair, action: "requeue", encodeJobId: job.id, mutationKey, ...fields,
      }), () => access, config);

    const retryKey = "synthetic-newer-replacement";
    expect((await fixture.run([...replacementArgs, "--key", retryKey])).exitCode).toBe(0);
    async function expectStalePreview(status: "queued" | "failed", priorRevision = revision) {
      const current = access.encodeJobs.find(job.id)!;
      expect(current.status).toBe(status);
      expect(current.updatedAt).toEqual(job.updatedAt);
      const { result: currentPreview } = await fixture.run(["encode-requeue-preview", "--encode-job-id", job.id]);
      const currentRevision = (currentPreview as { revision: string }).revision;
      expect(currentRevision).not.toBe(priorRevision);
      const mutationKey = `synthetic-previous-preview-${status}-${priorRevision.slice(0, 8)}`;
      const http = await requeue(mutationKey, { expectedRevision: priorRevision, acknowledgeReplacement: true });
      const cli = await fixture.run([...requeueArgs, "--revision", priorRevision, "--acknowledge", "--key", mutationKey]);
      expect(http.status).toBe(409);
      expect(cli.exitCode).toBe(2);
      expect(await http.json()).toEqual(cli.result);
      expect(cli.result).toMatchObject({ error: {
        code: "STALE_ENCODE_PREVIEW",
        affectedIds: { ...pair, encodeJobId: job.id },
        current: { status, revision: currentRevision },
      } });
      expect(access.encodeJobs.find(job.id)).toEqual(current);
      return currentRevision;
    }
    await expectStalePreview("queued");

    const replacement = access.encodeJobs.claimNext("synthetic-failing-replacement")!;
    access.encodeJobs.fail(replacement, "Synthetic replacement failure");
    const failed = access.encodeJobs.find(job.id)!;
    expect(failed.replaceExistingOutput).toBe(false);
    const failedRevision = await expectStalePreview("failed");
    for (const fields of [{ expectedRevision: 42 }, { acknowledgeReplacement: "false" }]) {
      for (const key of ["synthetic-malformed-preview", retryKey]) {
        const http = await requeue(key, fields);
        expect(http.status).toBe(400);
        expect(await http.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
      }
    }
    expect(access.encodeJobs.find(job.id)).toEqual(failed);

    expect((await fixture.run([...requeueArgs, "--key", "synthetic-retry-failed-encode"])).exitCode).toBe(0);
    access.encodeJobs.fail(access.encodeJobs.claimNext("synthetic-failing-encode")!, "Synthetic retry failure");
    await expectStalePreview("failed", failedRevision);
  } finally {
    vi.useRealTimers();
    access.close();
    fixture.dispose();
  }
});

it("rejects replacing a stored output outside the current media library", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile, selection } = await seedReviewedMovieEncoding(fixture);
  const config = () => ({ ...fixture, webTrustedOrigin: origin });
  try {
    const job = access.encodeJobs.enqueue({ discSelectionId: selection.id, encodingProfileId: profile.id,
      outputPath: join(fixture.originalsLibraryPath, "synthetic-former-library.mkv") });
    access.encodeJobs.complete(access.encodeJobs.claimNext("synthetic-former-library-encode")!);
    const completed = access.encodeJobs.find(job.id)!;
    const blocker = expect.objectContaining({ code: "ENCODE_OUTPUT_PATH_UNAVAILABLE" });
    const read = (parameters: Record<string, string>) => createEncodeJobsRoute(
      new Request(`${origin}/api/encode-jobs?${new URLSearchParams(parameters)}`), () => access, config);
    const queue = await fixture.run(["encode-queue", "--encoding-profile-id", profile.id, "--history-group", "re_encode"]);
    expect(await (await read({ encodingProfileId: profile.id, historyGroup: "re_encode" })).json()).toEqual(queue.result);
    expect(queue.result).toMatchObject({ selections: [{ ...pair, logicalJob: { id: job.id, queueAvailable: false },
      queueAction: { eligible: false, blockingReasons: [blocker] } }] });
    const resolve = await fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs]);
    expect(await (await read({ encodingProfileId: profile.id, resolveBindingId: pair.bindingId,
      resolveCompletedRevisionId: pair.completedRevisionId })).json()).toEqual(resolve.result);
    expect(resolve.result).toMatchObject({ resolvedBindings: [{ ...pair, logicalJob: { id: job.id, queueAvailable: false },
      blockingReasons: [blocker] }] });
    const detail = await fixture.run(["inspect", "encode-jobs", job.id]);
    const httpDetail = await createOperationsResponse(access,
      new Request(`${origin}/api/operations?kind=encode-jobs&id=${job.id}`), fixture.originalsLibraryPath, fixture.mediaLibraryPath);
    const requeueAction = expect.objectContaining({ name: "requeue", eligible: false, blockingReasons: [blocker] });
    expect(detail.result).toMatchObject({ item: { id: job.id, availableActions: expect.arrayContaining([requeueAction]) } });
    expect(await httpDetail.json()).toMatchObject({ item: { id: job.id, availableActions: expect.arrayContaining([requeueAction]) } });
    expect(readDashboardSnapshot(access, { mediaLibraryPath: fixture.mediaLibraryPath }).encodeJobs)
      .toMatchObject({ status: "loaded", items: [{ id: job.id, requeueable: false }] });
    const httpPreview = await createEncodeJobsRoute(mutation("PATCH", { action: "preview_requeue", encodeJobId: job.id }),
      () => access, config);
    const preview = await fixture.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(httpPreview.status).toBe(200);
    expect(await httpPreview.json()).toEqual({ preview: preview.result });
    expect(preview.result).toMatchObject({ available: false, acknowledgementRequired: true,
      blockingReasons: [blocker] });
    const { revision } = preview.result as { revision: string };
    const mutationKey = "synthetic-former-library-requeue";
    const http = await createEncodeJobsRoute(mutation("PATCH", { ...pair, action: "requeue", encodeJobId: job.id,
      mutationKey, expectedRevision: revision, acknowledgeReplacement: true }), () => access, config);
    const cli = await fixture.run(["encode-requeue", "--encode-job-id", job.id, ...pairArgs, "--key", mutationKey,
      "--revision", revision, "--acknowledge"]);
    expect(http.status).toBe(409);
    expect(await http.json()).toEqual(cli.result);
    expect(cli).toMatchObject({ exitCode: 2, result: { error: {
      code: "ENCODE_OUTPUT_PATH_UNAVAILABLE", affectedIds: { ...pair, encodeJobId: job.id },
    } } });
    expect(access.encodeJobs.find(job.id)).toEqual(completed);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("replays explicit output paths after the configured media library changes", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile } = await seedReviewedMovieEncoding(fixture);
  const config = (mediaLibraryPath: string) => () => ({ ...fixture, webTrustedOrigin: origin, mediaLibraryPath });
  try {
    const mediaLibraryPath = fixture.mediaLibraryPath;
    const newLibraryPath = join(fixture.originalsLibraryPath, "synthetic-new-movies");
    const enqueue = { ...pair, mutationKey: "synthetic-former-library-enqueue", encodingProfileId: profile.id,
      outputPath: join(mediaLibraryPath, "synthetic-former-target.mkv") };
    const enqueueArgs = ["encode-enqueue", ...pairArgs, "--key", enqueue.mutationKey,
      "--encoding-profile-id", profile.id, "--output-path", enqueue.outputPath];
    const first = await fixture.run(enqueueArgs);
    expect(first.exitCode).toBe(0);
    const { job } = first.result as { job: { id: string; discSelectionId: string } };
    const cancel = () => fixture.run(["encode-cancel", "--encode-job-id", job.id, "--key", "synthetic-former-target-cancel"]);
    expect((await cancel()).exitCode).toBe(0);

    const requeue = { ...pair, action: "requeue", encodeJobId: job.id, mutationKey: "synthetic-former-library-retry",
      outputPath: join(mediaLibraryPath, "synthetic-former-retry.mkv") };
    const requeueArgs = ["encode-requeue", ...pairArgs, "--key", requeue.mutationKey,
      "--encode-job-id", job.id, "--output-path", requeue.outputPath];
    const queued = await createEncodeJobsRoute(mutation("PATCH", requeue), () => access, config(mediaLibraryPath));
    expect(queued.status).toBe(200);

    const cliConfig = { mediaLibraryPath: () => newLibraryPath };
    expect(await fixture.run(enqueueArgs, undefined, undefined, cliConfig)).toEqual(first);
    const webEnqueue = await createEncodeJobsRoute(mutation("POST", enqueue), () => access, config(newLibraryPath));
    expect(webEnqueue.status).toBe(200);
    expect(await webEnqueue.json()).toMatchObject({ job });
    const cliRetry = await fixture.run(requeueArgs, undefined, undefined, cliConfig);
    expect(cliRetry.exitCode).toBe(0);
    const webRetry = await createEncodeJobsRoute(mutation("PATCH", requeue), () => access, config(newLibraryPath));
    expect(webRetry.status).toBe(200);
    const receipt = await queued.json();
    expect(await webRetry.json()).toEqual(receipt);
    expect(cliRetry.result).toMatchObject(receipt);

    const neverAdmitted = await createEncodeJobsRoute(mutation("POST", {
      ...enqueue, mutationKey: "synthetic-fresh-former-library-enqueue",
    }), () => access, config(newLibraryPath));
    expect(neverAdmitted.status).toBe(400);
    expect(await neverAdmitted.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });

    expect((await fixture.run(["encode-cancel", "--encode-job-id", job.id, "--key", "synthetic-cancel-before-relocation"])).exitCode).toBe(0);
    const queue = await fixture.run(["encode-queue", "--encoding-profile-id", profile.id], undefined, undefined, cliConfig);
    expect(queue.result).toMatchObject({ selections: [{ queueAction: { eligible: false,
      alternate: { name: "requeue-with-output-path", eligible: true } } }] });
    const relocated = await createEncodeJobsRoute(mutation("PATCH", {
      ...requeue, mutationKey: "synthetic-valid-relocation", outputPath: join(newLibraryPath, "synthetic-retry.mkv"),
    }), () => access, config(newLibraryPath));
    expect(relocated.status).toBe(200);
    expect(await relocated.json()).toMatchObject({ job: { id: job.id, status: "queued",
      outputPath: join(newLibraryPath, "synthetic-retry.mkv") } });
    expect(access.encodeJobs.list()).toHaveLength(1);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports an existing inactive profile as unavailable in paired resolution", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile } = await seedReviewedMovieEncoding(fixture);
  try {
    access.encodingProfiles.setActive({ id: profile.id, mediaDomain: "dvd_video", isActive: false });
    const parameters = new URLSearchParams({ encodingProfileId: profile.id,
      resolveBindingId: pair.bindingId, resolveCompletedRevisionId: pair.completedRevisionId });
    const http = await createEncodeJobsRoute(new Request(`${origin}/api/encode-jobs?${parameters}`),
      () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
    const cli = await fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs]);
    expect(http.status).toBe(409);
    expect(await http.json()).toEqual(cli.result);
    expect(cli).toMatchObject({ exitCode: 2, result: { error: { code: "ENCODING_PROFILE_UNAVAILABLE" } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports a damaged durable checkpoint in fresh binding resolution through HTTP and CLI", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, archive, pair, pairArgs, profile } = await seedBoundCheckpointEncoding(fixture);
  try {
    const url = new URL(`${origin}/api/encode-jobs`);
    url.searchParams.set("encodingProfileId", profile.id);
    url.searchParams.set("resolveBindingId", pair.bindingId);
    url.searchParams.set("resolveCompletedRevisionId", pair.completedRevisionId);
    const resolve = () => fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs]);
    const initial = await resolve();
    expect(initial.exitCode).toBe(0);
    const checkpointFault = expect.objectContaining({
      code: "CONSISTENCY_FAULT",
      message: "The current archive checkpoint could not be confirmed for Encoding.",
    });
    expect(initial.result).not.toMatchObject({
      resolvedBindings: [{ blockingReasons: expect.arrayContaining([checkpointFault]) }],
    });

    truncateSync(archive.archivePath, 2048);
    const cli = await resolve();
    const http = await createEncodeJobsRoute(new Request(url), () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
    expect(http.status).toBe(200);
    expect(await http.json()).toEqual(cli.result);
    expect(cli.result).toMatchObject({
      resolvedBindings: [{ ...pair, logicalJob: null, current: { sourceReady: false },
        blockingReasons: expect.arrayContaining([checkpointFault]) }],
    });
    expect((await fixture.run(["encode-readiness", archive.id])).result).toMatchObject({
      catalog: { bindings: [{ current: { ...pair, sourceReady: false, expectedSourceDecision: { selectionIdentity: pair.bindingId } },
        blockingReasons: expect.arrayContaining([checkpointFault]) }] },
    });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("rejects a paired HTTP write carrying a conflicting legacy selection target", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile } = await seedReviewedMovieEncoding(fixture);
  try {
    const discSelectionId = "synthetic-other-selection";
    const mutationKey = "synthetic-conflicting-target";
    const outputPath = join(fixture.mediaLibraryPath, "synthetic-conflicting-target.mkv");
    const response = await createEncodeJobsRoute(mutation("POST", {
      ...pair, discSelectionId, mutationKey, outputPath, encodingProfileId: profile.id,
    }), () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
    const cli = await fixture.run(["encode-enqueue", "--key", mutationKey, ...pairArgs, "--disc-selection-id", discSelectionId,
      "--encoding-profile-id", profile.id, "--output-path", outputPath]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
    expect(cli).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("reports malformed paired resolution profile inputs as structured errors", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs, profile } = await seedReviewedMovieEncoding(fixture);
  try {
    const url = new URL(`${origin}/api/encode-jobs`);
    url.searchParams.set("resolveBindingId", pair.bindingId);
    url.searchParams.set("resolveCompletedRevisionId", pair.completedRevisionId);
    for (const profileIds of [[], [" "], [profile.id, profile.id]]) {
      url.searchParams.delete("encodingProfileId");
      for (const id of profileIds) url.searchParams.append("encodingProfileId", id);
      const response = await createEncodeJobsRoute(new Request(url), () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
      const cli = await fixture.run(["encode-resolve", ...pairArgs, ...profileIds.flatMap((id) => ["--encoding-profile-id", id])]);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
      expect(cli).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    }
    url.searchParams.set("encodingProfileId", profile.id);
    url.searchParams.set("selectionOffset", "x");
    const response = await createEncodeJobsRoute(new Request(url), () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
    const cli = await fixture.run(["encode-resolve", ...pairArgs, "--encoding-profile-id", profile.id, "--selection-offset", "x"]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
    expect(cli).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
  } finally {
    access.close();
    fixture.dispose();
  }
});

it("matches structured failures for missing or malformed requeue job IDs", async () => {
  const fixture = createOperatorWorkflowFixture();
  const { access, pair, pairArgs } = await seedReviewedMovieEncoding(fixture);
  try {
    for (const encodeJobId of [undefined, " ", "x".repeat(257)]) {
      const idArgs = encodeJobId === undefined ? [] : ["--encode-job-id", encodeJobId];
      const mutationKey = "synthetic-invalid-job-id";
      for (const [action, writeFields, cliArgs] of [
        ["preview_requeue", {}, ["encode-requeue-preview", ...idArgs]],
        ["requeue", { ...pair, mutationKey }, ["encode-requeue", ...idArgs, ...pairArgs, "--key", mutationKey]],
      ] as const) {
        const response = await createEncodeJobsRoute(mutation("PATCH", { action, encodeJobId, ...writeFields }),
          () => access, () => ({ ...fixture, webTrustedOrigin: origin }));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
        expect(await fixture.run([...cliArgs])).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
      }
    }
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});
