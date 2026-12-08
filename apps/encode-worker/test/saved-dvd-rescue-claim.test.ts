import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { encodeOutputArtifactIdentity, type EncodeOutputKeepPreflight, type EncodeQueueBindingResolution } from "@rip-dvd/application";
import type { EncodeJobId } from "@rip-dvd/data-access";
import { expect, it, vi } from "vitest";

import { syntheticOutputValidation } from "../../operator-cli/src/encode-output-provenance.test-support.js";
import { createOperatorWorkflowFixture } from "../../operator-cli/src/operator-workflow.test-support.js";
import {
  completeSyntheticSavedRescueCatalog, seedSavedDvdRescue, writeSyntheticSavedRescueInspector,
} from "../../operator-cli/src/saved-dvd-rescue.test-support.js";
import { EncodeOutputValidationError } from "../src/encode-output-validator.js";
import { pollEncodeWorker, type HandBrakeRunRequest } from "../src/encode-worker.js";

it.each(["passes validation after withdrawal", "fails validation", "changes after withdrawal during the subtitle scan", "uses an unaffected chapter"] as const)(
  "retains saved rescue claim provenance when the encode %s", async (scenario) => {
    const cli = createOperatorWorkflowFixture();
    const access = cli.openAccess();
    try {
      const { id, archivePath, bytes, evidence, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
      const unaffected = scenario === "uses an unaffected chapter";
      const completed = completeSyntheticSavedRescueCatalog(access, movie, unaffected);
      const clean = { complete: true, ranges: [{ startLba: 0, sectorCount: 1 }] };
      const missing = { complete: true, ranges: [{ startLba: 1, sectorCount: 1 }] };
      writeSyntheticSavedRescueInspector(cli.operatorHostPath, unaffected ? {
        sourceMaps: [{ navigation: clean, chapters: [clean, missing] }],
      } : undefined);
      vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
      const review = async (input: unknown, key: string) => {
        const preview = await cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(input));
        expect(preview).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
        const { previewToken } = preview.result as { previewToken: string };
        const commit = await cli.run(["archive-review", "commit", id, "--stdin", "--key", key], undefined,
          JSON.stringify({ ...input as object, previewToken, acknowledge: true }));
        expect(commit.exitCode).toBe(0);
        return commit.result;
      };
      await review({ action: "record_saved_rescue", evidence }, "synthetic-worker-rescue");
      const binding = access.archivePlayback.read(id).items.find(({ playback }) => playback?.titleNumber === 1)!;
      const decision = unaffected ? null : (await review({ action: "accept_saved_rescue_title_damage", mappingId: binding.mapping.mappingId,
        operator: "Synthetic Operator" }, "synthetic-worker-accept") as { decision: { id: string } }).decision;
      const profile = access.encodingProfiles.create({ key: "synthetic-rescue-worker", displayName: "Synthetic DVD",
        mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
      const pair = ["--binding-id", binding.id, "--completed-revision-id", completed.id, "--encoding-profile-id", profile.id];
      const resolved = await cli.run(["encode-resolve", ...pair]);
      const { resolvedBindings: [source] } = resolved.result as { resolvedBindings: [EncodeQueueBindingResolution] };
      const enqueue = await cli.run(["encode-enqueue", ...pair, "--key", "synthetic-worker-encode",
        "--output-path", join(cli.mediaLibraryPath, "synthetic-worker.mkv"),
        "--source-decision", JSON.stringify(source.current!.expectedSourceDecision)]);
      expect(enqueue.exitCode).toBe(0);
      const { job: { id: jobId } } = enqueue.result as { job: { id: EncodeJobId } };
      const assertDescriptor = (path: string, descriptor: number | undefined) => {
        expect(descriptor).toEqual(expect.any(Number));
        const read = "const fs = require('fs'); const fd = fs.openSync(process.argv[1], 'r');" +
          "const bytes = Buffer.alloc(Number(process.argv[2])); const count = fs.readSync(fd, bytes, 0, bytes.length, 0);" +
          "process.stdout.write(bytes.subarray(0, count));";
        const child = spawnSync(process.execPath, ["-e", read, path, String(bytes.length)],
          { stdio: ["ignore", "pipe", "pipe", descriptor!] });
        expect(child.status).toBe(0);
        expect(child.stdout).toEqual(bytes);
      };
      const runner = { run: vi.fn(async (request: HandBrakeRunRequest) => {
        expect(request.arguments_).toEqual(expect.arrayContaining(["--no-dvdnav", "--title", "--angle", "--chapters",
          unaffected ? "1-1" : "1-2"]));
        assertDescriptor(request.arguments_[request.arguments_.indexOf("-i") + 1]!, request.sourceOwnershipDescriptor);
        request.onStderr?.("[00:00:00] Starting Task: Encoding Pass\n[00:00:00] job configuration:\n");
        writeFileSync(request.outputPath, "synthetic complete Encode Output", { flag: "wx" });
      }) };
      const prepareAndValidate = vi.fn(async (_path, _signal, expectations) => {
        expect(expectations?.expectedDurationSeconds).toBe(unaffected ? undefined : 2500);
        if (scenario === "fails validation") {
          throw new EncodeOutputValidationError("Synthetic short Encode Output",
            { kind: "duration", expectedSeconds: 2500, observedSeconds: 10 });
        }
        return { ...syntheticOutputValidation, duration: { expectedSeconds: 2500, minimumRatio: 0.98, observedSeconds: 2500 } };
      });
      const withdrawDuringScan = decision !== null && scenario !== "fails validation";
      await pollEncodeWorker({ ...cli, access, concurrency: 1, log: () => {}, runner, signal: new AbortController().signal,
        subtitleScanner: { scan: async (path, title, _signal, descriptor, previewMode) => {
          expect(title).toBe(1);
          assertDescriptor(path, descriptor);
          expect(previewMode).toBe(unaffected ? "encode_default" : undefined);
          if (withdrawDuringScan) {
            await review({ action: "withdraw_saved_rescue_title_damage", acceptedDecisionId: decision.id,
              operator: "Synthetic Withdrawing Operator" }, "synthetic-worker-withdraw");
          }
          if (scenario === "changes after withdrawal during the subtitle scan") writeFileSync(archivePath, Buffer.alloc(bytes.length, 7));
          return [];
        } },
        outputValidator: { prepareAndValidate },
      });
      if (withdrawDuringScan) {
        expect(await cli.run(["archive-review", "history", id, "--collection", "committed-outcomes", "--history-id", "synthetic-worker-withdraw"]))
          .toMatchObject({ exitCode: 0, result: { items: [{ outcome: { decision: {
            decision: "withdrawn", acceptedDecisionId: decision.id, affectedWork: [{ id: jobId, status: "running" }],
          } } }] } });
      }
      if (scenario === "changes after withdrawal during the subtitle scan") {
        expect(readFileSync(archivePath)).toEqual(Buffer.alloc(bytes.length, 7));
        expect(runner.run).not.toHaveBeenCalled();
        expect(prepareAndValidate).not.toHaveBeenCalled();
      } else {
        expect(runner.run).toHaveBeenCalledOnce();
        expect(prepareAndValidate, JSON.stringify(access.encodeJobs.listFailureReports([jobId]))).toHaveBeenCalledOnce();
      }
      const listed = await cli.run(["inspect", "encode-jobs", jobId]);
      const passed = unaffected || scenario === "passes validation after withdrawal";
      expect(listed).toMatchObject({ exitCode: 0, result: { item: { status: passed ? "completed" : "failed" } } });
      if (scenario === "changes after withdrawal during the subtitle scan") {
        expect(listed.result).toMatchObject({ item: {
          failureReports: [expect.objectContaining({ diagnostic: "The saved rescue ISO no longer matches the verified source." })],
        } });
        return;
      }
      const identity = passed ? encodeOutputArtifactIdentity(jobId) :
        (listed.result as { item: { encodeOutputArtifacts: [{ identity: string }] } }).item.encodeOutputArtifacts[0].identity;
      expect(await cli.run(["encode-output", "inspect", identity], undefined, undefined, {
        encodeOutputMediaProbe: async () => ({ durationSeconds: 10, streams: [] }),
      })).toMatchObject({ exitCode: 0, result: { artifact: {
        validation: { result: passed ? "passed" : "failed" },
        provenance: { sourceSnapshot: { source: { acceptance: decision } } },
      } } });
      if (scenario === "fails validation") {
        const options = { encodeOutputMediaProbe: async () => ({ durationSeconds: 10, streams: [] }) };
        const preview = await cli.run(["encode-output", "keep-preflight", identity], undefined, undefined, options);
        expect(preview).toMatchObject({ exitCode: 0, result: { eligible: true } });
        const { current, previewToken } = preview.result as EncodeOutputKeepPreflight;
        expect(await cli.run(["encode-output", "keep", identity, "--key", "synthetic-keep-rescue", "--json", JSON.stringify({
          validationIdentity: current.validationIdentity, previewToken, acknowledged: true,
        })], undefined, undefined, options)).toMatchObject({ exitCode: 0, result: {
          kept: { artifactIdentity: identity },
        } });
        expect(access.encodeJobs.find(jobId)?.status).toBe("failed");
      }
    } finally {
      vi.unstubAllEnvs();
      access.close();
      cli.dispose();
    }
  }, 30_000,
);
