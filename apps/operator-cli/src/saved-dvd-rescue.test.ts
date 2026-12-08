import { renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { expect, it, vi } from "vitest";

import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { seedSavedDvdRescue } from "./saved-dvd-rescue.test-support.js";

it("records a retained rescue before Cataloging and invalidates its evidence when the saved bytes change", async () => {
  const cli = createOperatorWorkflowFixture();
  const access = cli.openAccess();
  try {
    const { id, evidence, archivePath, bytes, movie } = seedSavedDvdRescue(access, cli.originalsLibraryPath);
    const sha256 = evidence.sourceSha256;
    const input = { action: "record_saved_rescue", evidence };
    const preview = (payload: unknown) => cli.run(["archive-review", "preview", id, "--stdin"], undefined, JSON.stringify(payload));
    const commit = (payload: unknown, key = "synthetic-import") =>
      cli.run(["archive-review", "commit", id, "--key", key, "--stdin"], undefined, JSON.stringify(payload));
    const show = () => cli.run(["archive-review", "show", id]);

    const malformed = structuredClone(input);
    malformed.evidence.rescueMap.recoveryProtocol.badSectorBitmapHex = "82";
    expect(await preview(malformed)).toMatchObject({ exitCode: 2, result: { error: { code: "INVALID_ARGUMENTS" } } });
    const mismatch = structuredClone(input);
    mismatch.evidence.archiveJobId = "different-job" as typeof evidence.archiveJobId;
    expect(await preview(mismatch)).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_PROVENANCE_MISMATCH" } } });

    const review = await preview(input);
    expect(review).toMatchObject({ exitCode: 0, result: { previewToken: expect.any(String) } });
    const confirmed = { ...input, previewToken: (review.result as { previewToken: string }).previewToken, acknowledge: true };
    const differentBytes = { ...input, evidence: { ...evidence, sourceSha256: "a".repeat(64) } };
    const different = await preview(differentBytes);
    expect(await commit({ ...differentBytes, previewToken: (different.result as { previewToken: string }).previewToken,
      acknowledge: true }, "synthetic-wrong-iso")).toMatchObject({ exitCode: 2, result: { error: { code: "RESCUE_SOURCE_MISMATCH" } } });

    // The native inspector is qualified against authored DVD media in the Docker gate.
    // Exercise the CLI and database with both outcomes from its process protocol.
    writeFileSync(join(cli.operatorHostPath, "rip-dvd-preview-title"), '#!/bin/sh\ncat <<\'INSPECTION\'\n'
      + 'SAVED_DVD_RESCUE_TITLES 2\n'
      + 'SAVED_DVD_RESCUE_PATH {"titleNumber":1,"chapterEnd":2,"durationSeconds":2500,"audioStreamIds":[],"subtitleStreamIds":[],"navigation":{"videoTitleSetNumber":1,"titleSetTitleNumber":1,"programChainNumber":1}}\n'
      + 'SAVED_DVD_RESCUE_PATH {"titleNumber":2,"reason":"RESCUE_ANGLE_UNSUPPORTED"}\nINSPECTION\n', { mode: 0o700 });
    vi.stubEnv("PATH", [cli.operatorHostPath, process.env.PATH].join(delimiter));
    const saved = await commit(confirmed);
    expect(saved).toMatchObject({ exitCode: 0, result: { rescue: {
      source: { sha256, sizeBytes: bytes.length }, unrecoveredSource: { badSectorCount: 1, badAreaCount: 1 },
      playbackObservation: { sampleDecode: "succeeded" },
      inspection: { paths: [
        { state: "proved", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2, damageImpact: "unknown" },
        { state: "unresolved", titleNumber: 2, reason: { code: "RESCUE_ANGLE_UNSUPPORTED" } },
      ] },
    } } });
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      archive: { integrity: "unknown" }, rescue: { state: "verified" },
      cataloging: { completedRevisionId: null }, encodingReadiness: { sourceReady: false },
    } });

    const draft = access.discCatalog.read(movie.id);
    const [feature, extra] = draft.layout!.titles;
    const completed = access.discCatalog.save({
      discRecordId: movie.id, expected: draft.expected, mutationKey: "synthetic-rescue-catalog",
      kind: "movie", intent: "complete", subject: { mediaItemId: movie.movie.id },
      edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: { kind: "whole_title", layoutTitleId: extra!.layoutTitleId },
          target: { createExtra: { title: "Synthetic Extra" } } },
      ],
    }).completed!;
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      rescue: { state: "verified", completedRevisionId: completed.id,
        mappings: [
          { state: "compatible", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 2, damageImpact: "unknown" },
          { state: "unresolved", reason: { code: "RESCUE_ANGLE_UNSUPPORTED" } },
        ] },
      encodingReadiness: { sourceReady: false },
    } });
    const replacement = `${archivePath}.synthetic-replacement`;
    writeFileSync(replacement, Buffer.alloc(bytes.length, 1));
    renameSync(replacement, archivePath);
    expect(await show()).toMatchObject({ exitCode: 0, result: {
      rescue: { state: "stale", reason: { code: "RESCUE_SOURCE_CHANGED" }, mappings: [] },
    } });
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
