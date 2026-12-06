import { join } from "node:path";

import type { EncodeQueueBindingResolution } from "@rip-dvd/application";
import { createArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { expect, it } from "vitest";

import { advanceCommittedArchiveEvidence } from "./archive-evidence.test-support.js";
import { seedBoundCheckpointEncoding } from "./archive-playback.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("checks the exact checkpoint, damage assessment and playback decision before the format gate", async () => {
  const fixture = createOperatorWorkflowFixture();
  const seeded = await seedBoundCheckpointEncoding(fixture);
  const { access, archive, manifest, original, profile, pair, pairArgs } = seeded;
  try {
    const read = async () => {
      const response = await fixture.run(["encode-resolve", "--encoding-profile-id", profile.id, ...pairArgs]);
      expect(response.exitCode).toBe(0);
      return (response.result as { resolvedBindings: EncodeQueueBindingResolution[] }).resolvedBindings[0]!;
    };
    const initial = await read();
    const decision = initial.current!.expectedSourceDecision!;
    expect(decision).toMatchObject({
      checkpoint: { revision: 1, manifestId: manifest.id }, selectionIdentity: pair.bindingId,
      titleIdentityObservationId: original.id, assessmentIdentity: expect.any(String),
    });

    const enqueue = (key: string, expected?: unknown) => fixture.run([
      "encode-enqueue", "--key", key, ...pairArgs, "--encoding-profile-id", profile.id,
      "--output-path", join(fixture.mediaLibraryPath, "synthetic-checkpoint.mkv"),
      ...(expected === undefined ? [] : ["--source-decision", JSON.stringify(expected)]),
    ]);
    for (const expected of [undefined, { ...decision, assessmentIdentity: "synthetic-old-assessment" }]) {
      expect(await enqueue("synthetic-stale-decision", expected)).toMatchObject({
        exitCode: 2, result: { error: { code: "STALE_ENCODE_SOURCE_DECISION", current: { expectedSourceDecision: decision },
          blockingReasons: expect.arrayContaining([expect.objectContaining({ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE" })]) } },
      });
    }

    await seeded.recordDamage(original);
    expect((await read()).current?.expectedSourceDecision).toEqual(decision);
    expect(await enqueue("synthetic-current-decision", decision)).toMatchObject({
      exitCode: 2, result: { error: { blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "DVD_RECOVERY_EVIDENCE_ENCODING_UNAVAILABLE" }),
      ]) } },
    });

    const ownership = createArchiveImageOwnership({ authorityRootPath: fixture.originalsLibraryPath });
    await ownership.withWriter({
      archiveId: archive.id, imagePath: archive.archivePath, originalsLibraryPath: fixture.originalsLibraryPath,
      signal: new AbortController().signal, async task() {
        expect(await enqueue("synthetic-writer-decision", decision)).toMatchObject({
          exitCode: 2, result: { error: { blockingReasons: expect.arrayContaining([
            expect.objectContaining({ code: "WRITER_NOT_QUIESCENT" }),
          ]) } },
        });
      },
    });
    advanceCommittedArchiveEvidence(fixture, manifest, {
      outcome: "recovered", projectCheckpoint: access.dvdRecovery.reconcileCheckpoint, publishFilesystemCheckpoint: true,
    });
    const stale = await read();
    expect(stale).toMatchObject({
      ...pair, current: { originalDiscArchiveId: archive.id, completedRevisionId: pair.completedRevisionId, sourceReady: false },
      blockingReasons: expect.arrayContaining([
        expect.objectContaining({ code: "STALE_ENCODE_BINDING" }),
        expect.objectContaining({ code: "TITLE_IDENTITY_UNAVAILABLE" }),
      ]),
    });
    expect(await enqueue("synthetic-old-checkpoint", decision)).toMatchObject({
      exitCode: 2, result: { error: { code: "STALE_ENCODE_BINDING" } },
    });
    expect(access.encodeJobs.list()).toEqual([]);
  } finally {
    access.close();
    fixture.dispose();
  }
});
