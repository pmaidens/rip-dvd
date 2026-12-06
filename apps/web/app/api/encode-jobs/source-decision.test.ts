import { join } from "node:path";

import type { EncodeQueueBindingResolution } from "@rip-dvd/application";
import { expect, it } from "vitest";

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
    expect(cli.result).toMatchObject({ error: { code: "STALE_ENCODE_BINDING" } });
    expect(access.encodeJobs.find(job.id)).toMatchObject({ status: "cancelled" });
  } finally {
    access.close();
    fixture.dispose();
  }
});
