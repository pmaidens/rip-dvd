import { truncateSync } from "node:fs";
import { join } from "node:path";

import type { EncodeQueueBindingResolution } from "@rip-dvd/application";
import { expect, it, vi } from "vitest";

import { correctMoviePlayback, seedBoundCheckpointEncoding, seedReviewedMovieEncoding } from "../../../../operator-cli/src/archive-playback.test-support";
import { createOperatorWorkflowFixture } from "../../../../operator-cli/src/operator-workflow.test-support";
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
    const httpPreview = await createEncodeJobsRoute(mutation("PATCH", { action: "preview_requeue", encodeJobId: job.id }),
      () => access, config);
    const preview = await fixture.run(["encode-requeue-preview", "--encode-job-id", job.id]);
    expect(httpPreview.status).toBe(200);
    expect(await httpPreview.json()).toEqual({ preview: preview.result });
    expect(preview.result).toMatchObject({ available: false, acknowledgementRequired: true,
      blockingReasons: [expect.objectContaining({ code: "ENCODE_OUTPUT_PATH_UNAVAILABLE" })] });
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
