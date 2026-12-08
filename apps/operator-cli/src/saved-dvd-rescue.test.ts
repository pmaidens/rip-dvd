import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { expect, it, vi } from "vitest";

import { withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";
import { nativeRescueFixtures, rescueSidecarInput, seedSavedDvdRescue } from "./saved-dvd-rescue.test-support.js";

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
    writeFileSync(join(cli.operatorHostPath, "rip-dvd-preview-title"), '#!/bin/sh\ncat <<\'INSPECTION\'\n'
      + 'SAVED_DVD_RESCUE_TITLES 2\n'
      + 'SAVED_DVD_RESCUE_PATH {"titleNumber":1,"chapterEnd":2,"durationSeconds":2500,"audioStreamIds":[],"subtitleStreamIds":[],"navigation":{"videoTitleSetNumber":1,"titleSetTitleNumber":1,"programChainNumber":1}}\n'
      + 'SAVED_DVD_RESCUE_PATH {"titleNumber":2,"reason":"RESCUE_ANGLE_UNSUPPORTED"}\nINSPECTION\n', { mode: 0o700 });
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
    const next = { ...input, evidence: { ...input.evidence,
      playbackObservation: { ...evidence.playbackObservation, sampleDecode: "failed" } } };
    const nextPreview = (await preview(next)).result as { previewToken: string };
    expect(await commit({ ...next, previewToken: nextPreview.previewToken, acknowledge: true }, "synthetic-rescue-next"))
      .toMatchObject({ exitCode: 0 });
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
        ? { state: "proved", titleNumber: 1, effectiveAngle: 1, chapterStart: 1, chapterEnd: 1, damageImpact: "unknown" }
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
