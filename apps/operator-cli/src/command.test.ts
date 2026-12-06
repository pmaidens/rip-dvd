import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { CatalogMetadataLookup } from "@rip-dvd/application";
import {
  ARCHIVE_JOB_LEASE_DURATION_MS,
  createCleanReadArchiveIntegrityEvidence,
  type DataAccess,
  encodeOutputFilesystemIdentity,
  type EncodeJobId,
} from "@rip-dvd/data-access";
import {
  beginSettledDiscInspectionForTest,
  createNormalDvdArchiveBoundaryEvidenceForTest,
} from "@rip-dvd/data-access/test-support";
import type { MediaItemId } from "@rip-dvd/data-access";

import {
  createApplicationOperations,
  encodeOutputArtifactIdentity,
  retainedEncodeOutputArtifactIdentity,
} from "@rip-dvd/application";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";

import { runCommand } from "./command.js";
import { createOperatorWorkflowFixture, seedCatalogReviewForReadFixture, seedCatalogReviewQueue } from "./operator-workflow.test-support.js";

const fixtures: ReturnType<typeof createOperatorWorkflowFixture>[] = [];

function fixture() {
  const created = createOperatorWorkflowFixture();
  fixtures.push(created);
  return created;
}

afterEach(() => {
  vi.useRealTimers();
  for (const current of fixtures.splice(0)) {
    current.dispose();
  }
});

it("dates recovered Worker Incident activity by the recovery event", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
  const current = fixture();
  const access = current.openAccess();
  const identity = {
    workerKind: "archive", reasonCode: "claim_recovery_failure",
    phase: "claim_recovery", retryability: "automatic", schemaVersion: 1,
    evidence: { recoveryArea: "expired_archive_job_claim" },
  } as const;
  const incident = access.workerIncidents.record(identity);
  vi.setSystemTime(new Date("2026-09-01T00:00:01.000Z"));
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-drive", isEnabled: true, isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-incident-disc",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.archiveRequests.create({ detectedDiscId: disc.id });
  vi.setSystemTime(new Date("2026-09-01T00:00:02.000Z"));
  access.workerIncidents.resolve(identity);
  access.close();

  expect((await current.run(["inspect", "activity", "--limit", "1"])).result).toMatchObject({
    items: [{ kind: "worker-incidents", id: incident.id, status: "recovered" }],
  });
});

it("reports database health as JSON through the public command runner", async () => {
  const result = await fixture().run(["health"]);

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.result).toEqual({
    status: "ok",
    sqliteVersion: expect.any(String),
    journalMode: "wal",
    busyTimeoutMs: 5_000,
  });
});

it("lists only pending Catalog Reviews in descending archive time", async () => {
  const current = fixture();
  const [oldest, newestPending, reviewed] = seedCatalogReviewQueue(current, 3);
  const access = current.openAccess();
  try {
    access.catalog.completeCatalogReview(reviewed!.id, reviewed!.updatedAt, "archive_only");
  } finally {
    access.close();
  }

  const listed = await current.run(["catalog-review", "list"]);
  expect(listed.exitCode).toBe(0);
  expect(listed.result).toMatchObject({
    schemaVersion: 1,
    items: [
      { id: newestPending!.id, discLabel: "SYNTHETIC_REVIEW_1", archivedAt: "2026-01-01T00:01:00.000Z" },
      { id: oldest!.id, discLabel: "SYNTHETIC_REVIEW_0", archivedAt: "2026-01-01T00:00:00.000Z" },
    ],
  });

  const invalid = await current.run(["catalog-review", "list", "--cursor", "invalid"]);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.result).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
});

it("inspects a persisted canonical Encode Output by artifact identity", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current);
  const outputPath = join(current.mediaLibraryPath, "previous-film.mkv");
  writeFileSync(outputPath, "synthetic encoded output");
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const mediaProbe = vi.fn(async (path: string) => {
    expect(path).toBe(outputPath);
    return {
      durationSeconds: 5_399.25,
      streams: [
        {
          index: 0,
          kind: "video" as const,
          codecName: "h264",
          language: null,
          title: null,
          default: true,
          forced: false,
        },
        {
          index: 1,
          kind: "audio" as const,
          codecName: "aac",
          language: "eng",
          title: "Main audio",
          default: true,
          forced: false,
        },
      ],
    };
  });

  const result = await current.run(
    ["encode-output", "inspect", artifactIdentity],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );

  expect((await current.run(["inspect", "encode-jobs", predecessor.id])).result)
    .toMatchObject({ item: { encodeOutputArtifactIdentity: artifactIdentity } });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.result).toMatchObject({
    schemaVersion: 1,
    artifact: {
      identity: artifactIdentity,
      type: "canonical_encode_output",
      state: "published",
      encodeJob: { id: predecessor.id, status: "completed" },
      validation: {
        result: "unknown",
        identity: null,
        evidence: null,
        evidenceAvailability: "not_recorded",
        appliesToObservedFile: null,
      },
      provenance: {
        encodeJobId: predecessor.id,
        discSelectionId: predecessor.discSelectionId,
        encodingProfileId: predecessor.encodingProfileId,
        sourceSnapshot: null,
        sourceSnapshotAvailability: "not_recorded",
      },
      file: {
        status: "available",
        identity: expect.any(String),
        sizeBytes: Buffer.byteLength("synthetic encoded output"),
        completeness: "unknown",
        identityContinuity: "not_recorded",
      },
      inspectability: {
        status: "inspected",
        reasonCode: null,
        reason: null,
      },
      media: {
        durationSeconds: 5_399.25,
        streams: [
          expect.objectContaining({ index: 0, kind: "video", codecName: "h264" }),
          expect.objectContaining({ index: 1, kind: "audio", language: "eng" }),
        ],
        playability: "not_assessed",
      },
      availableActions: [{
        name: "export",
        eligible: false,
        reason: "The Encode Output has no recorded file identity.",
      }],
    },
  });
  expect(JSON.stringify(result.result)).not.toContain(outputPath);
  expect(mediaProbe).toHaveBeenCalledOnce();
});

it("exports canonical Encode Output bytes to a path on the CLI host", async () => {
  const current = fixture();
  const contents = "synthetic canonical output bytes\n";
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: contents,
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const destination = join(current.operatorHostPath, "exported-output.mkv");

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(destination, "utf8")).toBe(contents);
  expect(result.result).toEqual({
    schemaVersion: 1,
    artifact: {
      identity: artifactIdentity,
      type: "canonical_encode_output",
      state: "published",
    },
    byteSize: Buffer.byteLength(contents),
    destination,
    sourceIdentity: predecessor.outputValidationFilesystemIdentity,
    provenance: {
      encodeJobId: predecessor.id,
      discSelectionId: predecessor.discSelectionId,
      originalDiscArchiveId: expect.any(String),
      encodingProfileId: predecessor.encodingProfileId,
      retainedOutputId: null,
      sourceSnapshot: null,
      sourceSnapshotAvailability: "not_recorded",
    },
  });
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(result.stdout).not.toContain(contents.trim());
});

it("rejects a changed canonical Encode Output with its current identity", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: "synthetic validated output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const sourcePath = join(current.mediaLibraryPath, "previous-film.mkv");
  const destination = join(current.operatorHostPath, "changed-output.mkv");
  writeFileSync(sourcePath, "synthetic changed output with different bytes");
  const currentIdentity = encodeOutputFilesystemIdentity(lstatSync(sourcePath));

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(2);
  expect(result.result).toEqual({
    error: {
      code: "OUTPUT_IDENTITY_CHANGED",
      message: "The Encode Output no longer matches its recorded file identity.",
      artifactIdentity,
      currentIdentity,
    },
  });
  expect(result.stderr).toBe(
    "The Encode Output no longer matches its recorded file identity.\n",
  );
  expect(existsSync(destination)).toBe(false);
});

it("rejects a missing canonical Encode Output with a stable JSON reason", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: "synthetic validated output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const destination = join(current.operatorHostPath, "missing-output.mkv");
  unlinkSync(join(current.mediaLibraryPath, "previous-film.mkv"));

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(2);
  expect(result.result).toEqual({
    error: {
      code: "OUTPUT_MISSING",
      message: "The recorded Encode Output file is missing.",
      artifactIdentity,
      currentIdentity: null,
    },
  });
  expect(existsSync(destination)).toBe(false);
});

it("does not follow an unsafe substitute for the canonical Encode Output", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: "synthetic validated output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const sourcePath = join(current.mediaLibraryPath, "previous-film.mkv");
  const substitutePath = join(current.mediaLibraryPath, "browser-rendition.mkv");
  const destination = join(current.operatorHostPath, "unsafe-output.mkv");
  writeFileSync(substitutePath, "synthetic derived rendition");
  unlinkSync(sourcePath);
  symlinkSync(substitutePath, sourcePath);
  const currentIdentity = encodeOutputFilesystemIdentity(lstatSync(sourcePath));

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(2);
  expect(result.result).toEqual({
    error: {
      code: "OUTPUT_NOT_REGULAR",
      message: "The recorded Encode Output is not a regular file.",
      artifactIdentity,
      currentIdentity,
    },
  });
  expect(existsSync(destination)).toBe(false);
});

it("does not overwrite an existing CLI-host destination", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: "synthetic validated output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const destination = join(current.operatorHostPath, "existing-output.mkv");
  writeFileSync(destination, "keep these existing bytes");

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(2);
  expect(result.result).toEqual({
    error: {
      code: "EXPORT_DESTINATION_EXISTS",
      message: "The Encode Output export destination already exists.",
      artifactIdentity,
      currentIdentity: predecessor.outputValidationFilesystemIdentity,
    },
  });
  expect(readFileSync(destination, "utf8")).toBe("keep these existing bytes");
});

it("rejects an Encode Output without recorded identity evidence", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current);
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const sourcePath = join(current.mediaLibraryPath, "previous-film.mkv");
  const destination = join(current.operatorHostPath, "historical-output.mkv");
  writeFileSync(sourcePath, "synthetic historical output");
  const currentIdentity = encodeOutputFilesystemIdentity(lstatSync(sourcePath));

  const result = await current.run([
    "encode-output",
    "export",
    artifactIdentity,
    "--destination",
    destination,
  ]);

  expect(result.exitCode).toBe(2);
  expect(result.result).toEqual({
    error: {
      code: "OUTPUT_IDENTITY_NOT_RECORDED",
      message: "The Encode Output has no recorded file identity.",
      artifactIdentity,
      currentIdentity,
    },
  });
  expect(existsSync(destination)).toBe(false);
});

it("removes the export when canonical artifact authority changes during copy", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current, {
    validatedOutputContents: "synthetic authority-bound output",
  });
  const artifactIdentity = encodeOutputArtifactIdentity(predecessor.id);
  const destination = join(current.operatorHostPath, "raced-output.mkv");
  const access = current.openAccess();
  let authorityReads = 0;
  const racingAccess: DataAccess = {
    ...access,
    readEncodeOutputInspectionSnapshot(read) {
      authorityReads += 1;
      return access.readEncodeOutputInspectionSnapshot((snapshot) =>
        read(authorityReads === 2
          ? {
              ...snapshot,
              encodeJobs: {
                ...snapshot.encodeJobs,
                find(id) {
                  const job = snapshot.encodeJobs.find(id);
                  return job === null ? null : { ...job, status: "queued" };
                },
              },
            }
          : snapshot)
      );
    },
  };

  const result = await current.run(
    [
      "encode-output",
      "export",
      artifactIdentity,
      "--destination",
      destination,
    ],
    undefined,
    undefined,
    { openAccess: () => racingAccess },
  );

  expect(result).toMatchObject({
    exitCode: 2,
    result: {
      error: {
        code: "OUTPUT_AUTHORITY_CHANGED",
        message:
          "Encode Output authority changed while the artifact was being exported.",
        artifactIdentity,
        currentIdentity: predecessor.outputValidationFilesystemIdentity,
      },
    },
  });
  expect(existsSync(destination)).toBe(false);
});

it("reports unknown inspectability without turning probe failure into command failure", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current);
  writeFileSync(
    join(current.mediaLibraryPath, "previous-film.mkv"),
    "synthetic encoded output",
  );
  const result = await current.run(
    [
      "encode-output",
      "inspect",
      encodeOutputArtifactIdentity(predecessor.id),
    ],
    undefined,
    undefined,
    {
      encodeOutputMediaProbe: async () => {
        throw new Error("synthetic media probe failure");
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(result.result).toMatchObject({ artifact: {
    validation: { result: "unknown", appliesToObservedFile: null },
    file: { status: "available", completeness: "unknown" },
    inspectability: {
      status: "unknown",
      reasonCode: "OUTPUT_PROBE_FAILED",
    },
    media: {
      durationSeconds: null,
      streams: null,
      playability: "not_assessed",
    },
  } });
});

it("reports a missing canonical output without running the media probe", async () => {
  const current = fixture();
  const { predecessor } = seedCatalogReviewForReadFixture(current);
  const mediaProbe = vi.fn(async () => {
    throw new Error("Media probe must not run for a missing file");
  });
  const result = await current.run(
    [
      "encode-output",
      "inspect",
      encodeOutputArtifactIdentity(predecessor.id),
    ],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );

  expect(result.exitCode).toBe(0);
  expect(result.result).toMatchObject({ artifact: {
    validation: { result: "unknown", appliesToObservedFile: null },
    file: {
      status: "missing",
      identity: null,
      completeness: "unknown",
    },
    inspectability: {
      status: "unknown",
      reasonCode: "OUTPUT_MISSING",
    },
    media: { durationSeconds: null, streams: null },
  } });
  expect(mediaProbe).not.toHaveBeenCalled();
});

it("addresses every retained Encode Output generation by its own artifact identity", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const outputPath = join(current.mediaLibraryPath, "previous-film.mkv");
  writeFileSync(outputPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath,
    }],
  ).replacementEncodeJobs[0]!;

  const publishReplacement = (
    workerId: string,
    replacementContents: string,
  ) => {
    const claim = access.encodeJobs.claimNext(workerId);
    if (claim === null) throw new Error("Expected replacement Encode Job claim");
    access.encodeJobs.recordReplacementOutputIdentity(
      claim,
      encodeOutputFilesystemIdentity(lstatSync(outputPath)),
    );
    const cleanup = access.encodeJobs.registerPartialCleanup(claim, {
      publicationPending: true,
    });
    const retainedPath = join(
      realpathSync(dirname(outputPath)),
      `${basename(outputPath)}.failed.${claim.claimToken}`,
    );
    const mutation = access.encodeJobs.beginPublicationMutation(
      claim,
      cleanup,
      retainedPath,
    );
    renameSync(outputPath, retainedPath);
    writeFileSync(outputPath, replacementContents);
    access.encodeJobs.completePublishedClaim(
      claim,
      mutation,
      () => true,
      {
        retainedOutputPath: retainedPath,
        retainedOutputIdentity: encodeOutputFilesystemIdentity(
          lstatSync(retainedPath),
        ),
        publishedOutputValidation: {
          result: "passed",
          filesystemIdentity: encodeOutputFilesystemIdentity(
            lstatSync(outputPath),
          ),
          completeness: "complete",
        },
      },
    );
    access.encodeJobs.completePartialCleanup(mutation);
  };

  publishReplacement(
    "synthetic-correction-worker",
    "synthetic replacement output",
  );
  const mediaProbe = vi.fn(async (_path: string) => ({
    durationSeconds: 900,
    streams: [],
  }));
  const requeued = access.encodeJobs.requeue(replacement.id);
  const queuedInspection = await current.run(
    ["encode-output", "inspect", encodeOutputArtifactIdentity(replacement.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );
  expect(queuedInspection.result).toMatchObject({ artifact: {
    encodeJob: { id: replacement.id, status: requeued.status },
    provenance: { encodeJobId: replacement.id },
  } });
  expect((await current.run([
    "inspect",
    "encode-jobs",
    replacement.id,
  ])).result).toMatchObject({ item: {
    encodeOutputArtifactIdentity: encodeOutputArtifactIdentity(replacement.id),
  } });
  expect((await current.run([
    "encode-output",
    "inspect",
    encodeOutputArtifactIdentity(predecessor.id),
  ])).result).toMatchObject({ error: { code: "ENCODE_OUTPUT_NOT_FOUND" } });
  publishReplacement(
    "synthetic-reencode-worker",
    "synthetic current output",
  );
  access.encodeJobs.requeue(replacement.id);
  publishReplacement(
    "synthetic-second-reencode-worker",
    "synthetic newest output",
  );
  const retained = access.encodeJobs.listRetainedOutputs([replacement.id]);
  expect(retained).toHaveLength(3);
  expect(retained.map(({ sourceEncodeJobId }) => sourceEncodeJobId)).toEqual([
    predecessor.id,
    replacement.id,
    replacement.id,
  ]);
  let ownerRequeued = false;
  const racingAccess: DataAccess = {
    ...access,
    readEncodeOutputInspectionSnapshot(read) {
      const snapshot = access.readEncodeOutputInspectionSnapshot(read);
      if (!ownerRequeued) {
        ownerRequeued = true;
        access.encodeJobs.requeue(replacement.id);
      }
      return snapshot;
    },
  };
  const retainedRaceInspection = await createApplicationOperations(
    racingAccess,
    {
      encodeOutputMediaProbe: async () => ({
        durationSeconds: 900,
        streams: [],
      }),
    },
  ).inspectEncodeOutput(
    retainedEncodeOutputArtifactIdentity(retained[1]!.id),
  );
  expect(retainedRaceInspection).toMatchObject({ artifact: {
    state: "retained",
    inspectability: { status: "inspected" },
    media: { durationSeconds: 900 },
  } });
  expect(access.encodeJobs.find(replacement.id)).toMatchObject({
    status: "queued",
  });
  access.close();
  mediaProbe.mockClear();

  const inspectedJob = await current.run([
    "inspect",
    "encode-jobs",
    replacement.id,
  ]);
  expect(inspectedJob.result).toMatchObject({
    item: {
      encodeOutputArtifacts: expect.arrayContaining([
        expect.objectContaining({ state: "published" }),
        expect.objectContaining({ state: "retained" }),
      ]),
      retainedOutputs: retained.map((output) => ({
        id: output.id,
        artifactIdentity: retainedEncodeOutputArtifactIdentity(output.id),
      })),
    },
  });
  const firstPage = await current.run([
    "inspect",
    "encode-jobs",
    replacement.id,
    "--limit",
    "1",
    "--offset",
    "0",
  ]);
  const secondPage = await current.run([
    "inspect",
    "encode-jobs",
    replacement.id,
    "--limit",
    "1",
    "--offset",
    "1",
  ]);
  expect(firstPage.result).toMatchObject({ item: {
    encodeOutputArtifactPage: { offset: 0, limit: 1, nextOffset: 1 },
    encodeOutputArtifacts: [
      { state: "published" },
      { identity: retainedEncodeOutputArtifactIdentity(retained[1]!.id) },
    ],
  } });
  expect(secondPage.result).toMatchObject({ item: {
    encodeOutputArtifactPage: { offset: 1, limit: 1, nextOffset: null },
    encodeOutputArtifacts: [
      { identity: retainedEncodeOutputArtifactIdentity(retained[2]!.id) },
    ],
  } });

  const first = await current.run(
    ["encode-output", "inspect", retainedEncodeOutputArtifactIdentity(retained[0]!.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );
  const second = await current.run(
    ["encode-output", "inspect", retainedEncodeOutputArtifactIdentity(retained[1]!.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );
  const third = await current.run(
    ["encode-output", "inspect", retainedEncodeOutputArtifactIdentity(retained[2]!.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );
  expect(first.result).toMatchObject({ artifact: {
    state: "retained",
    encodeJob: { id: predecessor.id },
    provenance: { retainedOutputId: retained[0]!.id },
    file: { identityContinuity: "verified" },
  } });
  expect(second.result).toMatchObject({ artifact: {
    state: "retained",
    encodeJob: { id: replacement.id },
    provenance: { retainedOutputId: retained[1]!.id },
    validation: {
      result: "passed",
      evidenceAvailability: "recorded",
      appliesToObservedFile: true,
    },
    file: { identityContinuity: "verified", completeness: "complete" },
  } });
  expect(third.result).toMatchObject({ artifact: {
    state: "retained",
    encodeJob: { id: replacement.id },
    provenance: { retainedOutputId: retained[2]!.id },
    validation: {
      result: "passed",
      evidenceAvailability: "recorded",
      appliesToObservedFile: true,
    },
    file: { identityContinuity: "verified", completeness: "complete" },
  } });
  expect(mediaProbe.mock.calls.map(([path]) => path)).toEqual(
    retained.map(({ retainedOutputPath }) => retainedOutputPath),
  );
});

it("keeps a completed predecessor addressable when its correction publishes elsewhere", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const predecessorPath = join(current.mediaLibraryPath, "previous-film.mkv");
  const replacementPath = join(current.mediaLibraryPath, "corrected-film.mkv");
  writeFileSync(predecessorPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath: replacementPath,
    }],
  ).replacementEncodeJobs[0]!;
  const claim = access.encodeJobs.claimNext("synthetic-new-path-publisher");
  if (claim?.id !== replacement.id) {
    throw new Error("Expected changed-path replacement Encode Job claim");
  }
  writeFileSync(replacementPath, "synthetic replacement output");
  const cleanup = access.encodeJobs.registerPartialCleanup(claim, {
    publicationPending: true,
  });
  const mutation = access.encodeJobs.beginPublicationMutation(
    claim,
    cleanup,
  );
  access.encodeJobs.completePublishedClaim(claim, mutation, () => true);
  access.encodeJobs.completePartialCleanup(mutation);
  access.encodeJobs.requeue(replacement.id);
  const reencodeClaim = access.encodeJobs.claimNext(
    "synthetic-new-path-reencoder",
  );
  if (reencodeClaim?.id !== replacement.id) {
    throw new Error("Expected changed-path re-encode claim");
  }
  access.encodeJobs.recordReplacementOutputIdentity(
    reencodeClaim,
    encodeOutputFilesystemIdentity(lstatSync(replacementPath)),
  );
  const reencodeCleanup = access.encodeJobs.registerPartialCleanup(
    reencodeClaim,
    { publicationPending: true },
  );
  const retainedReplacementPath = join(
    realpathSync(dirname(replacementPath)),
    `${basename(replacementPath)}.failed.${reencodeClaim.claimToken}`,
  );
  const reencodeMutation = access.encodeJobs.beginPublicationMutation(
    reencodeClaim,
    reencodeCleanup,
    retainedReplacementPath,
  );
  renameSync(replacementPath, retainedReplacementPath);
  writeFileSync(replacementPath, "synthetic re-encoded replacement output");
  access.encodeJobs.completePublishedClaim(
    reencodeClaim,
    reencodeMutation,
    () => true,
    {
      retainedOutputPath: retainedReplacementPath,
      retainedOutputIdentity: encodeOutputFilesystemIdentity(
        lstatSync(retainedReplacementPath),
      ),
    },
  );
  access.encodeJobs.completePartialCleanup(reencodeMutation);
  const retainedReplacement = access.encodeJobs.listRetainedOutputs([
    replacement.id,
  ]);
  expect(retainedReplacement).toHaveLength(1);
  expect(retainedReplacement[0]).toMatchObject({
    sourceEncodeJobId: replacement.id,
    replacementEncodeJobId: replacement.id,
  });
  access.close();

  const mediaProbe = vi.fn(async () => ({
    durationSeconds: 600,
    streams: [],
  }));
  const predecessorInspection = await current.run(
    ["encode-output", "inspect", encodeOutputArtifactIdentity(predecessor.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );
  const replacementInspection = await current.run(
    ["encode-output", "inspect", encodeOutputArtifactIdentity(replacement.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );

  expect(predecessorInspection.result).toMatchObject({ artifact: {
    identity: encodeOutputArtifactIdentity(predecessor.id),
    inspectability: { status: "inspected" },
  } });
  expect(replacementInspection.result).toMatchObject({ artifact: {
    identity: encodeOutputArtifactIdentity(replacement.id),
    inspectability: { status: "inspected" },
  } });
  expect(mediaProbe).toHaveBeenCalledWith(predecessorPath);
  expect(mediaProbe).toHaveBeenCalledWith(replacementPath);
});

it("withholds a same-path predecessor after successor authority is revoked", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const outputPath = join(current.mediaLibraryPath, "previous-film.mkv");
  writeFileSync(outputPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath,
    }],
  ).replacementEncodeJobs[0]!;
  const claim = access.encodeJobs.claimNext("synthetic-revoked-authority");
  if (claim?.id !== replacement.id) {
    throw new Error("Expected same-path replacement claim");
  }
  access.encodeJobs.recordReplacementOutputIdentity(
    claim,
    encodeOutputFilesystemIdentity(lstatSync(outputPath)),
  );
  access.encodeJobs.fail(claim, "synthetic failure");
  access.close();
  const mediaProbe = vi.fn(async () => ({ durationSeconds: 600, streams: [] }));

  const inspection = await current.run(
    ["encode-output", "inspect", encodeOutputArtifactIdentity(predecessor.id)],
    undefined,
    undefined,
    { encodeOutputMediaProbe: mediaProbe },
  );

  expect(inspection.result).toMatchObject({ artifact: {
    inspectability: {
      status: "unknown",
      reasonCode: "OUTPUT_AUTHORITY_CHANGED",
    },
    validation: { result: "unknown" },
  } });
  expect(mediaProbe).not.toHaveBeenCalled();
  expect((await current.run(["inspect", "encode-jobs", predecessor.id])).result)
    .toMatchObject({ item: { encodeOutputArtifacts: [] } });
});

it("ignores unrelated changed-path successor activity during inspection", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const predecessorPath = join(current.mediaLibraryPath, "previous-film.mkv");
  const replacementPath = join(current.mediaLibraryPath, "corrected-film.mkv");
  writeFileSync(predecessorPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath: replacementPath,
    }],
  ).replacementEncodeJobs[0]!;
  let successorChanged = false;
  const racingAccess: DataAccess = {
    ...access,
    readEncodeOutputInspectionSnapshot(read) {
      const snapshot = access.readEncodeOutputInspectionSnapshot(read);
      if (!successorChanged) {
        successorChanged = true;
        const claim = access.encodeJobs.claimNext("synthetic-unrelated-race");
        if (claim?.id !== replacement.id) {
          throw new Error("Expected changed-path replacement claim");
        }
        access.encodeJobs.fail(claim, "synthetic unrelated failure");
      }
      return snapshot;
    },
  };
  const mediaProbe = vi.fn(async () => ({ durationSeconds: 600, streams: [] }));

  const inspection = await createApplicationOperations(racingAccess, {
    encodeOutputMediaProbe: mediaProbe,
  }).inspectEncodeOutput(encodeOutputArtifactIdentity(predecessor.id));

  expect(inspection).toMatchObject({ artifact: {
    inspectability: { status: "inspected" },
    media: { durationSeconds: 600 },
  } });
  expect(mediaProbe).toHaveBeenCalledWith(predecessorPath);
  access.close();
});

it("withholds inspection when publication authority changes before file probing", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const outputPath = join(current.mediaLibraryPath, "previous-film.mkv");
  writeFileSync(outputPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath,
    }],
  ).replacementEncodeJobs[0]!;
  let publicationCompleted = false;
  const racingAccess: DataAccess = {
    ...access,
    readEncodeOutputInspectionSnapshot(read) {
      const snapshot = access.readEncodeOutputInspectionSnapshot(read);
      if (!publicationCompleted) {
        publicationCompleted = true;
        const claim = access.encodeJobs.claimNext("synthetic-racing-publisher");
        if (claim?.id !== replacement.id) {
          throw new Error("Expected racing replacement Encode Job claim");
        }
        access.encodeJobs.recordReplacementOutputIdentity(
          claim,
          encodeOutputFilesystemIdentity(lstatSync(outputPath)),
        );
        const cleanup = access.encodeJobs.registerPartialCleanup(claim, {
          publicationPending: true,
        });
        const retainedPath = join(
          realpathSync(dirname(outputPath)),
          `${basename(outputPath)}.failed.${claim.claimToken}`,
        );
        const mutation = access.encodeJobs.beginPublicationMutation(
          claim,
          cleanup,
          retainedPath,
        );
        renameSync(outputPath, retainedPath);
        writeFileSync(outputPath, "synthetic successor output");
        access.encodeJobs.completePublishedClaim(
          claim,
          mutation,
          () => true,
          {
            retainedOutputPath: retainedPath,
            retainedOutputIdentity: encodeOutputFilesystemIdentity(
              lstatSync(retainedPath),
            ),
          },
        );
        access.encodeJobs.completePartialCleanup(mutation);
      }
      return snapshot;
    },
  };
  const mediaProbe = vi.fn(async () => ({
    durationSeconds: 600,
    streams: [],
  }));

  const inspection = await createApplicationOperations(racingAccess, {
    encodeOutputMediaProbe: mediaProbe,
  }).inspectEncodeOutput(encodeOutputArtifactIdentity(predecessor.id));

  expect(inspection).toMatchObject({ artifact: {
    validation: { result: "unknown" },
    inspectability: {
      status: "unknown",
      reasonCode: "OUTPUT_AUTHORITY_CHANGED",
    },
    media: { durationSeconds: null, streams: null },
  } });
  expect(mediaProbe).toHaveBeenCalledWith(outputPath);
  access.close();
});

it("reports an authority change when publication removes the file before stat", async () => {
  const current = fixture();
  const { archive, predecessor } = seedCatalogReviewForReadFixture(current);
  const outputPath = join(current.mediaLibraryPath, "previous-film.mkv");
  writeFileSync(outputPath, "synthetic predecessor output");
  const access = current.openAccess();
  const replacement = access.catalog.completeCatalogReviewWithReplacements(
    archive.id,
    access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
    [{
      predecessorEncodeJobId: predecessor.id,
      encodingProfileId: predecessor.encodingProfileId,
      outputPath,
    }],
  ).replacementEncodeJobs[0]!;
  let publicationStarted = false;
  const racingAccess: DataAccess = {
    ...access,
    readEncodeOutputInspectionSnapshot(read) {
      const snapshot = access.readEncodeOutputInspectionSnapshot(read);
      if (!publicationStarted) {
        publicationStarted = true;
        const claim = access.encodeJobs.claimNext("synthetic-stat-race");
        if (claim?.id !== replacement.id) {
          throw new Error("Expected stat-racing replacement Encode Job claim");
        }
        access.encodeJobs.recordReplacementOutputIdentity(
          claim,
          encodeOutputFilesystemIdentity(lstatSync(outputPath)),
        );
        const cleanup = access.encodeJobs.registerPartialCleanup(claim, {
          publicationPending: true,
        });
        const retainedPath = join(
          realpathSync(dirname(outputPath)),
          `${basename(outputPath)}.failed.${claim.claimToken}`,
        );
        access.encodeJobs.beginPublicationMutation(claim, cleanup, retainedPath);
        renameSync(outputPath, retainedPath);
      }
      return snapshot;
    },
  };
  const mediaProbe = vi.fn(async (_path: string) => ({
    durationSeconds: 600,
    streams: [],
  }));

  const inspection = await createApplicationOperations(racingAccess, {
    encodeOutputMediaProbe: mediaProbe,
  }).inspectEncodeOutput(encodeOutputArtifactIdentity(predecessor.id));

  expect(inspection).toMatchObject({ artifact: {
    validation: { result: "unknown" },
    inspectability: {
      status: "unknown",
      reasonCode: "OUTPUT_AUTHORITY_CHANGED",
    },
    file: { status: "unknown" },
  } });
  expect(mediaProbe).not.toHaveBeenCalled();
  access.close();
});

it("submits filesystem verification with replay, status, and bounded waiting", async () => {
  const current = fixture();
  const { archive } = seedCatalogReviewForReadFixture(current);
  const args = [
    "submit-filesystem-verification", "--key", "synthetic-verification-key",
    "--target", "original_disc_archive", "--id", archive.id,
  ];
  expect((await current.run(args.slice(0, 1))).result).toMatchObject({
    error: { code: "INVALID_MUTATION_KEY" },
  });
  expect((await current.run([
    "submit-archive-audit", "--key", "synthetic-invalid-bound", "--limit", "1001",
  ])).result).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
  const submitted = await current.run(args);
  expect(submitted.exitCode).toBe(0);
  expect(submitted.result).toMatchObject({ verificationRun: {
    target: "original_disc_archive", targetId: archive.id, status: "queued",
  } });
  expect((await current.run(args)).result).toEqual(submitted.result);
  const id = (submitted.result as { verificationRun: { id: string } }).verificationRun.id;
  expect((await current.run(["inspect", "filesystem-verifications", id])).result)
    .toMatchObject({ item: { id, status: "queued" } });
  const timedOut = await current.run([
    "wait", "filesystem-verifications", id, "--timeout-ms", "0",
  ]);
  expect(timedOut.exitCode).toBe(3);
  expect(timedOut.result).toMatchObject({ outcome: "timeout", current: { id, status: "queued" } });

  const worker = current.openAccess();
  const workerModulePath: string = fileURLToPath(
    new URL("../../archive-worker/src/filesystem-verification-worker.ts", import.meta.url),
  );
  const verificationWorker = await import(workerModulePath) as {
    pollFilesystemVerification(access: typeof worker): Promise<boolean>;
  };
  expect(await verificationWorker.pollFilesystemVerification(worker)).toBe(true);
  worker.close();
  const settled = await current.run([
    "wait", "filesystem-verifications", id, "--timeout-ms", "0",
  ]);
  expect(settled.exitCode).toBe(0);
  expect(settled.result).toMatchObject({
    outcome: "settled", current: { id, status: "completed", resultStatus: "missing" },
  });
  expect((await current.run(args)).result).toEqual(submitted.result);
  expect((await current.run([
    "submit-filesystem-verification", "--key", "synthetic-verification-key",
    "--target", "encode_job_output", "--id", archive.id,
  ])).result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

  const failedSubmission = await current.run([
    "submit-filesystem-verification", "--key", "synthetic-verification-failure",
    "--target", "original_disc_archive", "--id", archive.id,
  ]);
  const failedId = (failedSubmission.result as { verificationRun: { id: string } }).verificationRun.id;
  const failureWorker = current.openAccess();
  vi.spyOn(failureWorker.filesystemVerification, "execute")
    .mockRejectedValueOnce(new Error("synthetic verification failure"));
  expect(await verificationWorker.pollFilesystemVerification(failureWorker)).toBe(true);
  failureWorker.close();
  expect((await current.run([
    "wait", "filesystem-verifications", failedId, "--timeout-ms", "0",
  ])).result).toMatchObject({
    outcome: "settled", current: { status: "failed", failureCode: "VERIFICATION_UNAVAILABLE" },
  });
});

it("submits a bounded archive audit and observes its retained findings after reconnecting", async () => {
  const current = fixture();
  const { archive } = seedCatalogReviewForReadFixture(current);
  const args = [
    "submit-archive-audit", "--key", "synthetic-archive-audit-key",
    "--limit", "1", "--concurrency", "1",
    "--file-timeout-ms", "4000", "--runtime-timeout-ms", "9000",
  ];

  expect((await current.run(args.slice(0, 1))).result).toMatchObject({
    error: { code: "INVALID_MUTATION_KEY" },
  });
  const submitted = await current.run(args);
  expect(submitted.exitCode).toBe(0);
  expect(submitted.result).toMatchObject({ archiveAuditRun: {
    status: "queued",
    progress: { phase: "queued", recordsProcessed: 0, recordCount: null },
    bounds: {
      recordLimit: 1, concurrency: 1, fileTimeoutMs: 4_000, runtimeTimeoutMs: 9_000,
    },
  } });
  expect((await current.run(args)).result).toEqual(submitted.result);

  const id = (submitted.result as { archiveAuditRun: { id: string } }).archiveAuditRun.id;
  expect((await current.run(["inspect", "archive-audits", id])).result)
    .toMatchObject({ item: { id, status: "queued", findings: [] } });
  expect((await current.run([
    "wait", "archive-audits", id, "--timeout-ms", "0",
  ])).exitCode).toBe(3);

  const workerAccess = current.openAccess();
  const workerModulePath: string = fileURLToPath(
    new URL("../../archive-worker/src/archive-audit-worker.ts", import.meta.url),
  );
  const archiveAuditWorker = await import(workerModulePath) as {
    pollArchiveAudit(input: {
      access: typeof workerAccess;
      databasePath: string;
      originalsLibraryPath: string;
      dependencies: {
        readRecords(path: string, limit: number, signal: AbortSignal): Promise<unknown>;
        createFileInspector(timeoutMs: number): unknown;
      };
    }): Promise<boolean>;
  };
  const recordsModulePath: string = fileURLToPath(
    new URL("../../../packages/data-access/src/archive-audit-records.ts", import.meta.url),
  );
  const records = await import(recordsModulePath) as {
    readArchiveAuditRecords(path: string, limit: number): unknown;
  };
  expect(await archiveAuditWorker.pollArchiveAudit({
    access: workerAccess,
    databasePath: current.databasePath,
    originalsLibraryPath: current.originalsLibraryPath,
    dependencies: {
      readRecords: async (path, limit) => records.readArchiveAuditRecords(path, limit),
      createFileInspector: () => ({
        inspect: async () => ({ actualSizeBytes: null, geometry: null, outcome: "missing_file" }),
      }),
    },
  })).toBe(true);
  expect(workerAccess.filesystemVerification.list({ limit: 10 })).toEqual([]);
  workerAccess.close();

  const settled = await current.run([
    "wait", "archive-audits", id, "--timeout-ms", "0",
  ]);
  expect(settled.exitCode).toBe(0);
  expect(settled.result).toMatchObject({
    outcome: "settled",
    current: {
      id,
      status: "completed",
      resultStatus: "complete",
      truncated: false,
      findings: [{
        archiveId: archive.id,
        classification: "missing_file",
        diagnosticDetails: expect.arrayContaining([
          { kind: "original-disc-archives", id: archive.id },
        ]),
        availableActions: [{
          name: "submit-filesystem-verification",
          eligible: true,
          requiredInputs: ["mutationKey"],
          arguments: { target: "original_disc_archive", id: archive.id },
        }],
      }],
    },
  });
  expect((await current.run(args)).result).toEqual(submitted.result);
  expect((await current.run([
    ...args.slice(0, 3), "--limit", "2", "--concurrency", "1",
    "--file-timeout-ms", "4000", "--runtime-timeout-ms", "9000",
  ])).result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

  const partialSubmission = await current.run([
    "submit-archive-audit", "--key", "synthetic-partial-archive-audit-key",
    "--limit", "2", "--concurrency", "1",
    "--file-timeout-ms", "4000", "--runtime-timeout-ms", "25",
  ]);
  const partialId = (partialSubmission.result as {
    archiveAuditRun: { id: string };
  }).archiveAuditRun.id;
  const page = records.readArchiveAuditRecords(current.databasePath, 1) as {
    records: Array<Record<string, unknown>>;
  };
  const firstRecord = page.records[0]!;
  const partialWorkerAccess = current.openAccess();
  let partialInspection = 0;
  expect(await archiveAuditWorker.pollArchiveAudit({
    access: partialWorkerAccess,
    databasePath: current.databasePath,
    originalsLibraryPath: current.originalsLibraryPath,
    dependencies: {
      readRecords: async () => ({
        records: [firstRecord, {
          ...firstRecord,
          archiveId: "archive-synthetic-pending",
          detectedDiscId: "disc-synthetic-pending",
          discInspectionId: "inspection-synthetic-pending",
          mediaGeneration: "generation-synthetic-pending",
        }],
        truncated: true,
      }),
      createFileInspector: () => ({
        inspect(_path: string, _root: string, signal: AbortSignal) {
          partialInspection += 1;
          if (partialInspection === 1) {
            return Promise.resolve({
              actualSizeBytes: null, geometry: null, outcome: "missing_file",
            });
          }
          return new Promise((_, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(signal.reason),
              { once: true },
            );
          });
        },
      }),
    },
  })).toBe(true);
  partialWorkerAccess.close();

  expect((await current.run([
    "wait", "archive-audits", partialId, "--timeout-ms", "0",
  ])).result).toMatchObject({
    outcome: "settled",
    current: {
      id: partialId,
      status: "completed",
      resultStatus: "incomplete",
      incompleteReason: "runtime_timeout",
      truncated: true,
      progress: { phase: "completed", recordCount: 2, recordsProcessed: 1 },
      findings: [{
        archiveId: archive.id,
        classification: "missing_file",
        diagnosticDetails: expect.arrayContaining([
          { kind: "original-disc-archives", id: archive.id },
        ]),
        availableActions: [expect.objectContaining({
          name: "submit-filesystem-verification",
          effect: "read_only_inspection",
        })],
      }],
    },
  });
  expect((await current.run(["inspect", "archive-audits", partialId])).result)
    .toMatchObject({ item: {
      id: partialId,
      resultStatus: "incomplete",
      incompleteReason: "runtime_timeout",
      progress: { recordCount: 2, recordsProcessed: 1 },
      findings: [{ archiveId: archive.id, classification: "missing_file" }],
    } });
});

it("reports deployment readiness from persisted Optical Drive and Disc Inspection state", async () => {
  const current = fixture();
  const seed = current.openAccess();
  const drive = seed.catalog.upsertOpticalDrive({
    devicePath: "/dev/sr0",
    serialNumber: "SYNTHETIC-DRIVE",
    isEnabled: true,
    isPresent: true,
  });
  const inspection = seed.discInspections.beginOrResume({
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-generation",
    mediaCapacityBytes: 2_048,
  }).inspection;
  seed.close();
  const result = await current.run(["readiness"]);

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.result).toEqual({
    schemaVersion: 1,
    dvdRecoveryStorage: {
      available: false,
      blockingReasons: [{
        code: "STORAGE_UNSUPPORTED",
        message:
          "The Originals Library storage has not been examined for DVD Archive Recovery.",
      }],
      preflight: {
        contractVersion: "dvd-recovery-storage-preflight-v1",
        status: "unsupported",
        reasonCode: "STORAGE_UNSUPPORTED",
        reason:
          "The Originals Library storage has not been examined for DVD Archive Recovery.",
        facts: null,
        checkedAt: null,
      },
    },
    activeWork: [{ kind: "disc_inspection", id: inspection.id, status: "running" }],
    opticalDrives: [{
      id: drive.id,
      devicePath: "/dev/sr0",
      serialNumber: "SYNTHETIC-DRIVE",
      isEnabled: true,
      isPresent: true,
    }],
  });
});

it("inspects a Catalog Review and exposes metadata candidates through read-only commands", async () => {
  const current = fixture();
  const { archive, previousSelection, correctedSelection, predecessor } =
    seedCatalogReviewForReadFixture(current);
  const before = current.openAccess();
  const revision = before.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt.toISOString();
  const selectionsBefore = before.catalog.listDiscSelections({ originalDiscArchiveId: archive.id });
  before.close();

  const detail = await current.run(["catalog-review", "show", archive.id]);
  expect(detail.exitCode).toBe(0);
  expect(detail.result).toMatchObject({
    catalogRevision: revision,
    archive: { id: archive.id, detectedDiscId: archive.detectedDiscId, discLabel: "EXAMPLE_FILM_2020" },
    reviewActionAvailability: {
      completeWithSelections: { state: "available", reason: null },
      completeArchiveOnly: {
        state: "blocked",
        reason: "Archive-only Review cannot contain Disc Selections",
      },
    },
    rawScan: { titles: [{ number: 1, durationSeconds: 5_400 }] },
    correctionHistory: [{
      supersededDiscSelection: { id: previousSelection.id, sourceIdentity: { kind: "main_feature" } },
      replacementDiscSelection: { id: correctedSelection.id, sourceIdentity: { kind: "main_feature" } },
      reason: "Correct the synthetic mapping.",
    }],
    correctionEncodeHistory: [{
      replacementDiscSelectionId: correctedSelection.id,
      predecessorEncodeJob: { id: predecessor.id, status: "completed" },
    }],
    discSelections: [{
      id: correctedSelection.id,
      sourceIdentity: { kind: "main_feature" },
      actionAvailability: {
        state: "correction_lineage",
        availableActions: ["correct", "remove"],
        reason: expect.stringContaining("immutable correction lineage"),
      },
    }],
  });

  const lookup: CatalogMetadataLookup = {
    search: async () => [{ id: 42, kind: "movie", title: "Example Film", year: 2020, titleVariant: "Example Original Title" }],
    getTvDetails: async () => ({ seasons: [] }),
    getTvSeason: async () => { throw new Error("Unexpected season request"); },
  };
  const suggestion = await current.run(["catalog-review", "suggest", archive.id], lookup);
  expect(suggestion.exitCode).toBe(0);
  expect(suggestion.result).toMatchObject({
    status: "ready",
    candidates: [{ id: 42, kind: "movie", title: "Example Film", year: 2020 }],
    proposal: { kind: "movie", tmdbId: 42 },
  });
  expect(suggestion.result).toHaveProperty("candidates.0", { id: 42, kind: "movie", title: "Example Film", year: 2020 });
  const selected = await current.run(
    ["catalog-review", "suggest", archive.id, "--tmdb-id", "42", "--media-type", "movie"],
    lookup,
  );
  expect(selected.result).toMatchObject({ status: "ready", proposal: { tmdbId: 42 } });

  const after = current.openAccess();
  expect(after.catalog.listDiscSelections({ originalDiscArchiveId: archive.id })).toEqual(selectionsBefore);
  expect(after.catalog.findMediaItemByTmdbIdentity({ mediaType: "movie", tmdbId: 42 })).toBeNull();
  after.close();

  const invalidOffset = await current.run(["catalog-review", "show", archive.id, "--selection-offset", "-1"]);
  expect(invalidOffset.exitCode).toBe(2);
  expect(invalidOffset.result).toEqual({
    error: { code: "INVALID_ARGUMENTS", message: "Invalid Catalog Review offset." },
  });
  const missing = await current.run(["catalog-review", "show", "missing-archive"]);
  expect(missing.exitCode).toBe(2);
  expect(missing.result).toEqual({
    error: { code: "REVIEW_NOT_FOUND", message: "Original Disc Archive not found." },
  });

  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const processResult = spawnSync(process.execPath, [entry, "catalog-review", "show", archive.id], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      RIP_DVD_DATABASE_PATH: current.databasePath,
      RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
      RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
    },
  });
  expect(processResult.status).toBe(0);
  expect(processResult.stderr).toBe("");
  expect(JSON.parse(processResult.stdout)).toEqual(detail.result);

  const finalize = current.openAccess();
  finalize.catalog.completeCatalogReview(
    archive.id,
    finalize.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
    "reviewed_with_selections",
  );
  finalize.close();
  const completed = await current.run(["catalog-review", "show", archive.id]);
  expect(completed.result).toMatchObject({
    reviewOutcome: "reviewed_with_selections",
    reviewActionAvailability: {
      completeWithSelections: { state: "blocked", reason: "Catalog review is already complete" },
      completeArchiveOnly: { state: "blocked", reason: "Archive-only Review cannot contain Disc Selections" },
    },
  });
});

it("maintains Media Items through keyed flags, structured input, previews, and replay", async () => {
  const current = fixture();
  expect((await current.run([
    "media-item", "create", "--kind", "movie", "--title", "Missing key",
  ])).result).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
  expect((await current.run([
    "media-item", "create", "--key", "media-invalid-001", "--json",
    JSON.stringify({ kind: "episode", title: "Orphan", episodeNumber: 1, parentId: "missing-season" }),
  ])).result).toMatchObject({ error: { code: "MEDIA_ITEM_NOT_FOUND" } });
  const beforeCreate = current.openAccess();
  expect(beforeCreate.catalog.listMediaItems()).toEqual([]);
  beforeCreate.close();
  const create = await current.run([
    "media-item", "create", "--key", "media-create-001",
    "--kind", "tv_show", "--title", "Example Show",
    "--tmdb-id", "42", "--tmdb-type", "tv_show",
  ]);
  expect(create.exitCode).toBe(0);
  const show = (create.result as { mediaItem: { id: string } }).mediaItem;
  expect((await current.run(["media-item", "show", show.id])).result).toMatchObject({
    mediaItem: { id: show.id, title: "Example Show" },
    tmdbIdentity: { mediaType: "tv_show", tmdbId: 42 },
  });
  const replay = await current.run([
    "media-item", "create", "--key", "media-create-001",
    "--kind", "tv_show", "--title", "Example Show",
    "--tmdb-id", "42", "--tmdb-type", "tv_show",
  ]);
  expect(replay.result).toEqual(create.result);
  const collision = await current.run([
    "media-item", "create", "--key", "media-create-001",
    "--kind", "tv_show", "--title", "Another Show",
  ]);
  expect(collision.result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

  const season = await current.run([
    "media-item", "create", "--key", "media-create-002", "--json",
    JSON.stringify({ kind: "season", title: "Season One", seasonNumber: 1, parentId: show.id }),
  ]);
  expect(season.exitCode).toBe(0);
  const seasonId = (season.result as { mediaItem: { id: string } }).mediaItem.id;
  const file = join(dirname(current.databasePath), "episode.json");
  writeFileSync(file, JSON.stringify({
    kind: "episode", title: "Pilot", episodeNumber: 1, parentId: seasonId,
  }));
  const episode = await current.run([
    "media-item", "create", "--key", "media-create-003", "--file", file,
  ]);
  expect(episode.exitCode).toBe(0);
  const episodeId = (episode.result as { mediaItem: { id: string } }).mediaItem.id;
  const duplicate = await current.run([
    "media-item", "create", "--key", "media-duplicate-episode",
    "--kind", "episode", "--parent-id", seasonId, "--episode-number", "1", "--title", "Conflicting pilot",
  ]);
  expect(duplicate).toMatchObject({
    exitCode: 2, result: { error: { code: "TV_NUMBER_CONFLICT" } },
  });
  const wrongParent = await current.run([
    "media-item", "create", "--key", "media-show-is-not-a-season",
    "--kind", "episode", "--parent-id", show.id, "--episode-number", "2", "--title", "Unplaced Episode",
  ]);
  expect(wrongParent).toMatchObject({
    exitCode: 2, result: { error: { code: "TV_HIERARCHY_INVALID" } },
  });
  const search = await current.run(["media-item", "search", "--query", "Pilot"]);
  expect(search.result).toMatchObject({
    results: [{ mediaItem: { id: episodeId }, ancestors: [{ id: show.id }, { id: seasonId }] }],
  });
  const ordinary = await current.run(["media-item", "update", episodeId,
    "--key", "media-ordinary-update", "--title", "Pilot Draft"]);
  expect(ordinary.result).toMatchObject({ mediaItem: { title: "Pilot Draft" } });
  const preview = await current.run(["media-item", "preview", "update", episodeId,
    "--title", "Revised Pilot"]);
  expect(preview.result).toMatchObject({ action: "update", maintenance: { childCount: 0 },
    proposedMediaItem: { title: "Revised Pilot" }, requiresAcknowledgement: false });
  const revision = (preview.result as { revision: string }).revision;
  const changed = await current.run([
    "media-item", "update", episodeId, "--key", "media-update-001",
    "--acknowledge", revision, "--json", "-",
  ], undefined, JSON.stringify({ title: "Revised Pilot" }));
  expect(changed.result).toMatchObject({ mediaItem: { title: "Revised Pilot" } });
  expect((await current.run([
    "media-item", "update", episodeId, "--key", "media-update-001",
    "--acknowledge", revision, "--title", "Revised Pilot",
  ])).result).toEqual(changed.result);
  const stale = await current.run([
    "media-item", "update", episodeId, "--key", "media-update-002",
    "--acknowledge", revision, "--title", "Revised Pilot",
  ]);
  expect(stale.result).toMatchObject({ error: { code: "STALE_MEDIA_ITEM_REVISION" } });
  const after = current.openAccess();
  expect(after.catalog.listMediaItems({ ids: [episodeId as MediaItemId] })[0]?.title).toBe("Revised Pilot");
  expect(after.catalog.findMediaItemByTmdbIdentity({ mediaType: "tv_show", tmdbId: 42 })?.id).toBe(show.id);
  after.close();

  const showDeletePreview = await current.run(["media-item", "preview", "delete", show.id]);
  const blocked = await current.run([
    "media-item", "delete", show.id, "--key", "media-delete-001",
    "--acknowledge", (showDeletePreview.result as { revision: string }).revision,
  ]);
  expect(blocked.result).toMatchObject({ error: { code: "MEDIA_ITEM_ACTION_REJECTED" } });
  const episodeDeletePreview = await current.run(["media-item", "preview", "delete", episodeId]);
  const episodeRevision = (episodeDeletePreview.result as { revision: string }).revision;
  const deleted = await current.run([
    "media-item", "delete", episodeId, "--key", "media-delete-002",
    "--acknowledge", episodeRevision,
  ]);
  expect(deleted.result).toMatchObject({ mediaItem: { id: episodeId } });
  expect((await current.run([
    "media-item", "delete", episodeId, "--key", "media-delete-002",
    "--acknowledge", episodeRevision,
  ])).result).toEqual(deleted.result);
});

it("accepts Media Item JSON from stdin and files in the server-local executable", () => {
  const current = fixture();
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const environment = {
    ...process.env,
    NODE_NO_WARNINGS: "1",
    RIP_DVD_DATABASE_PATH: current.databasePath,
    RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
    RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
  };
  const piped = spawnSync(process.execPath, [
    entry, "media-item", "create", "--key", "media-process-001", "--json", "-",
  ], {
    encoding: "utf8",
    env: environment,
    input: JSON.stringify({ kind: "movie", title: "Piped Example" }),
  });
  expect(piped.status).toBe(0);
  expect(piped.stderr).toBe("");
  expect(JSON.parse(piped.stdout)).toMatchObject({ mediaItem: { title: "Piped Example" } });
  const file = join(dirname(current.databasePath), "media-item.json");
  writeFileSync(file, JSON.stringify({ kind: "movie", title: "File Example" }));
  const fromFile = spawnSync(process.execPath, [
    entry, "media-item", "create", "--key", "media-process-002", "--file", file,
  ], { encoding: "utf8", env: environment });
  expect(fromFile.status).toBe(0);
  expect(fromFile.stderr).toBe("");
  expect(JSON.parse(fromFile.stdout)).toMatchObject({ mediaItem: { title: "File Example" } });
  const rejected = spawnSync(process.execPath, [
    entry, "media-item", "create", "--kind", "movie", "--title", "Unkeyed Example",
  ], { encoding: "utf8", env: environment });
  expect(rejected.status).toBe(2);
  expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
}, 20_000);

it("manages Encode Jobs through keyed commands and retains replay and later history", async () => {
  const current = fixture();
  const { archive, correctedSelection } = seedCatalogReviewForReadFixture(current);
  const setup = current.openAccess();
  setup.catalog.completeCatalogReview(
    archive.id,
    setup.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
    "reviewed_with_selections",
  );
  const profile = setup.encodingProfiles.list({ mediaDomain: "dvd_video", activeOnly: true })[0]!;
  const secondProfile = setup.encodingProfiles.create({
    key: "synthetic-second-encode",
    displayName: "Second synthetic encode",
    mediaDomain: "dvd_video",
    settings: { preset: "Fast 480p30", container: "mkv" },
  });
  setup.close();

  const queue = await current.run(["encode-queue", "--encoding-profile-id", profile.id]);
  expect(queue.exitCode).toBe(0);
  expect(queue.result).toMatchObject({
    selections: expect.arrayContaining([expect.objectContaining({
      id: correctedSelection.id,
      queueAction: {
        name: "enqueue",
        eligible: true,
        requiredInputs: [
          "mutationKey", "discSelectionId", "encodingProfileId", "outputPath",
        ],
        reason: null,
        blockingReasons: [],
      },
    })]),
  });
  const resolved = await current.run([
    "encode-resolve", "--encoding-profile-id", profile.id,
    "--disc-selection-id", correctedSelection.id,
  ]);
  expect(resolved.result).toEqual({
    resolvedDiscSelections: [{ discSelectionId: correctedSelection.id, logicalJob: null }],
  });

  const outputPath = (queue.result as {
    selections: { id: string; suggestedOutputPath: string }[];
  }).selections.find(({ id }) => id === correctedSelection.id)!.suggestedOutputPath;
  const enqueueArgs = [
    "encode-enqueue", "--key", "synthetic-encode-key-1",
    "--disc-selection-id", correctedSelection.id,
    "--encoding-profile-id", profile.id,
    "--output-path", outputPath,
  ];
  const queued = await current.run(enqueueArgs);
  expect(queued.exitCode).toBe(0);
  expect(queued.result).toMatchObject({
    job: { id: expect.any(String), status: "queued", outputPath },
    work: { kind: "encode-jobs", id: expect.any(String) },
  });
  const jobId = (queued.result as { job: { id: string } }).job.id;
  expect((await current.run(["encode-queue", "--encoding-profile-id", secondProfile.id])).result)
    .toMatchObject({ selections: expect.arrayContaining([expect.objectContaining({
      id: correctedSelection.id,
      queueAction: {
        name: "enqueue", eligible: false,
        requiredInputs: [
          "mutationKey", "discSelectionId", "encodingProfileId", "outputPath",
        ],
        reason: "Suggested output path is reserved; choose another path.",
        blockingReasons: [{
          code: "INVALID_TRANSITION",
          message: "Suggested output path is reserved; choose another path.",
        }],
        alternate: {
          name: "enqueue-with-output-path",
          eligible: true,
          requiredInputs: [
            "mutationKey", "discSelectionId", "encodingProfileId", "outputPath",
          ],
          reason: "Choose an unreserved output path inside the media library.",
          blockingReasons: [],
        },
      },
    })]) });
  expect((await current.run(enqueueArgs)).result).toEqual(queued.result);
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const restarted = spawnSync(process.execPath, [entry, ...enqueueArgs], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      RIP_DVD_DATABASE_PATH: current.databasePath,
      RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
      RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
    },
  });
  expect(restarted.status).toBe(0);
  expect(JSON.parse(restarted.stdout)).toEqual(queued.result);
  expect((await current.run([...enqueueArgs.slice(0, -1), `${current.mediaLibraryPath}/changed.mkv`])).result)
    .toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
  expect((await current.run(enqueueArgs.filter((value, index) => index !== 1 && index !== 2))).result)
    .toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });

  const cancelled = await current.run([
    "encode-cancel", "--key", "synthetic-cancel-key-1", "--encode-job-id", jobId,
  ]);
  expect(cancelled.result).toMatchObject({ job: { id: jobId, status: "cancelled" } });
  expect((await current.run(enqueueArgs)).result).toEqual(queued.result);
  expect((await current.run([
    "encode-cancel", "--key", "synthetic-cancel-key-1", "--encode-job-id", jobId,
  ])).result).toEqual(cancelled.result);

  const competing = await current.run([
    "encode-enqueue", "--key", "synthetic-encode-key-2",
    "--disc-selection-id", correctedSelection.id,
    "--encoding-profile-id", secondProfile.id,
    "--output-path", outputPath,
  ]);
  expect(competing.exitCode).toBe(0);
  const alternateAction = {
    name: "requeue-with-output-path",
    eligible: true,
    requiredInputs: ["mutationKey", "encodeJobId", "outputPath"],
    blockingReasons: [],
  };
  expect((await current.run(["encode-queue", "--encoding-profile-id", profile.id])).result)
    .toMatchObject({ selections: expect.arrayContaining([expect.objectContaining({
      id: correctedSelection.id,
      queueAction: expect.objectContaining({
        name: "requeue", eligible: false,
        alternate: expect.objectContaining(alternateAction),
      }),
    })]) });
  expect((await current.run(["inspect", "encode-jobs", jobId])).result)
    .toMatchObject({ item: { availableActions: expect.arrayContaining([
      expect.objectContaining({
        name: "requeue", eligible: false,
        alternate: expect.objectContaining(alternateAction),
      }),
    ]) } });
  const blocked = await current.run([
    "encode-requeue", "--key", "synthetic-requeue-key-1", "--encode-job-id", jobId,
  ]);
  expect(blocked.result).toMatchObject({ error: { code: "ENCODE_JOB_REJECTED" } });
  const replacementPath = `${current.mediaLibraryPath}/synthetic-retry.mkv`;
  const requeueArgs = [
    "encode-requeue", "--key", "synthetic-requeue-key-1", "--encode-job-id", jobId,
    "--output-path", replacementPath,
  ];
  const requeued = await current.run(requeueArgs);
  expect(requeued.result).toMatchObject({ job: { id: jobId, status: "queued", outputPath: replacementPath } });
  expect((await current.run(requeueArgs)).result).toEqual(requeued.result);
  expect((await current.run(["inspect", "encode-jobs", jobId])).result).toMatchObject({
    item: { id: jobId, status: "queued" },
  });

  const finish = current.openAccess();
  const claimed = finish.encodeJobs.claimNext("synthetic-encode-worker");
  expect(claimed?.id).toBe(jobId);
  finish.encodeJobs.complete(claimed!);
  finish.close();
  expect((await current.run(requeueArgs)).result).toEqual(requeued.result);
  expect((await current.run(["wait", "encode-jobs", jobId, "--timeout-ms", "0"])).result)
    .toMatchObject({ outcome: "settled", current: { id: jobId, status: "completed" } });
  expect((await current.run(["inspect", "encode-jobs", jobId])).result).toMatchObject({
    item: {
      availableActions: expect.arrayContaining([expect.objectContaining({
        name: "requeue",
        eligible: true,
        requiredInputs: [
          "mutationKey", "encodeJobId", "expectedRevision",
          "acknowledgeReplacement",
        ],
        blockingReasons: [],
        preview: {
          name: "preview-requeue",
          requiredInputs: ["encodeJobId"],
          provides: ["expectedRevision"],
        },
      })]),
    },
  });
  const stalePreview = await current.run([
    "encode-requeue-preview", "--encode-job-id", jobId,
  ]);
  expect(stalePreview.result).toMatchObject({
    encodeJobId: jobId,
    status: "completed",
    revision: expect.any(String),
    replacesOutput: true,
    acknowledgementRequired: true,
  });
  expect((await current.run([
    "encode-requeue", "--key", "synthetic-completed-missing-ack",
    "--encode-job-id", jobId,
  ])).result).toMatchObject({ error: { code: "ENCODE_JOB_REJECTED" } });
  const refresh = current.openAccess();
  refresh.encodeJobs.requeue(jobId as EncodeJobId);
  const refreshedClaim = refresh.encodeJobs.claimNext("synthetic-preview-refresh-worker");
  expect(refreshedClaim?.id).toBe(jobId);
  refresh.encodeJobs.complete(refreshedClaim!);
  refresh.close();
  expect((await current.run([
    "encode-requeue", "--key", "synthetic-completed-stale-key",
    "--encode-job-id", jobId,
    "--revision", (stalePreview.result as { revision: string }).revision,
    "--acknowledge",
  ])).result).toMatchObject({ error: { code: "STALE_ENCODE_PREVIEW" } });
  const currentPreview = await current.run([
    "encode-requeue-preview", "--encode-job-id", jobId,
  ]);
  const currentRevision = (currentPreview.result as { revision: string }).revision;
  expect((await current.run([
    "encode-requeue", "--key", "synthetic-completed-path-key",
    "--encode-job-id", jobId,
    "--output-path", `${current.mediaLibraryPath}/unsupported-change.mkv`,
    "--revision", currentRevision,
    "--acknowledge",
  ])).result).toMatchObject({ error: { code: "ENCODE_JOB_REJECTED" } });
  expect((await current.run(["inspect", "encode-jobs", jobId])).result)
    .toMatchObject({ item: { status: "completed" } });
  expect((await current.run(["encode-queue", "--history-group", "re_encode", "--encoding-profile-id", profile.id])).result)
    .toMatchObject({ selections: expect.arrayContaining([expect.objectContaining({
      id: correctedSelection.id,
      queueAction: {
        name: "requeue",
        eligible: true,
        reason: null,
        requiredInputs: [
          "mutationKey", "encodeJobId", "expectedRevision",
          "acknowledgeReplacement",
        ],
        blockingReasons: [],
        preview: {
          name: "preview-requeue",
          requiredInputs: ["encodeJobId"],
          provides: ["expectedRevision"],
        },
      },
    })]) });

  const competingId = (competing.result as { job: { id: string } }).job.id;
  const running = current.openAccess();
  const runningClaim = running.encodeJobs.claimNext("synthetic-cancellation-worker");
  expect(runningClaim?.id).toBe(competingId);
  running.close();
  const cancelArgs = [
    "encode-cancel", "--key", "synthetic-running-cancel-key",
    "--encode-job-id", competingId,
  ];
  const request = await current.run(cancelArgs);
  expect(request.result).toMatchObject({ job: { id: competingId, status: "cancellation_requested" } });
  expect((await current.run(["wait", "encode-jobs", competingId, "--timeout-ms", "0"])).result)
    .toMatchObject({ outcome: "timeout", current: { status: "cancellation_requested" } });
  const settle = current.openAccess();
  settle.encodeJobs.completeCancellation(runningClaim!);
  settle.close();
  expect((await current.run(cancelArgs)).result).toEqual(request.result);
  expect((await current.run(["wait", "encode-jobs", competingId, "--timeout-ms", "0"])).result)
    .toMatchObject({ outcome: "settled", current: { status: "cancelled" } });
  const replacementArgs = [
    "encode-requeue", "--key", "synthetic-completed-requeue-key",
    "--encode-job-id", jobId, "--revision", currentRevision, "--acknowledge",
  ];
  const replacement = await current.run(replacementArgs);
  expect(replacement.result).toMatchObject({
    job: { id: jobId, status: "queued", outputPath: replacementPath },
  });
  expect((await current.run(replacementArgs)).result).toEqual(replacement.result);
});

it("returns one durable Encode Job to concurrent processes using the same key", async () => {
  const current = fixture();
  const { archive, correctedSelection } = seedCatalogReviewForReadFixture(current);
  const setup = current.openAccess();
  setup.catalog.completeCatalogReview(
    archive.id,
    setup.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
    "reviewed_with_selections",
  );
  const profile = setup.encodingProfiles.list({ mediaDomain: "dvd_video", activeOnly: true })[0]!;
  setup.close();
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const args = [
    entry, "encode-enqueue", "--key", "synthetic-concurrent-encode-key",
    "--disc-selection-id", correctedSelection.id,
    "--encoding-profile-id", profile.id,
    "--output-path", `${current.mediaLibraryPath}/concurrent.mkv`,
  ];
  const invoke = () => new Promise<{ status: number | null; result: unknown }>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        RIP_DVD_DATABASE_PATH: current.databasePath,
        RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
        RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
      },
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (status) => {
      try { resolve({ status, result: JSON.parse(output) as unknown }); }
      catch (error) { reject(error); }
    });
  });
  const [first, second] = await Promise.all([invoke(), invoke()]);
  expect(first.status).toBe(0);
  expect(second.status).toBe(0);
  expect(second.result).toEqual(first.result);
  const check = current.openAccess();
  expect(check.encodeJobs.listForDiscSelection(correctedSelection.id)).toHaveLength(1);
  check.close();
});

it("discovers commands and rejects unsupported invocations without opening SQLite", async () => {
  const stdout: string[] = [];
  const io = {
    openAccess: () => { throw new Error("should not open SQLite"); },
    stdout: (text: string) => stdout.push(text),
    stderr: () => {},
  };

  expect(await runCommand([], io)).toBe(0);
  expect(JSON.parse(stdout.pop()!)).toMatchObject({
    schemaVersion: 1,
    usage: "rip-dvd <command>",
    commands: expect.arrayContaining([
      expect.objectContaining({ name: "health", inputs: { arguments: [], options: [] } }),
      expect.objectContaining({ name: "readiness", example: "rip-dvd readiness" }),
    ]),
  });
  expect(await runCommand(["commands"], io)).toBe(0);
  expect(JSON.parse(stdout.pop()!)).toEqual({
    schemaVersion: 1,
    commands: [
      "encode-readiness",
      "damage-preview",
      "disc-intake",
      "archive-review",
      "legacy-catalog-migration",
      "disc-catalog",
      "disc-identification",
      "artwork",
      "artwork-language",
      "optical-drive-order",
      "archiving-settings",
      "notifications",
      "generate-key",
      "submit-archive-request",
      "request-rearchive",
      "cancel-archive-request",
      "retry-archive-request",
      "retry-disc-inspection",
      "filesystem-verification-inventory",
      "submit-filesystem-verification",
      "submit-archive-audit",
      "archive-evidence",
      "archive-recovery",
      "encode-output",
      "encode-queue",
      "encode-resolve",
      "encode-enqueue",
      "encode-requeue-preview",
      "encode-requeue",
      "encode-cancel",
      "catalog-review",
      "disc-selection",
      "list-encoding-profiles",
      "create-encoding-profile",
      "version-encoding-profile",
      "preview-encoding-profile-state",
      "activate-encoding-profile",
      "deactivate-encoding-profile",
      "media-item",
      "health",
      "readiness",
      "inspect",
      "wait",
      "commands",
      "help",
    ],
  });
  expect(await runCommand(["health", "--help"], io)).toBe(0);
  expect(JSON.parse(stdout.pop()!)).toMatchObject({
    command: { name: "health", usage: "rip-dvd health" },
  });
  expect(await runCommand(["disc-selection", "--help"], io)).toBe(0);
  expect(JSON.parse(stdout.pop()!)).toMatchObject({
    command: {
      name: "disc-selection",
      inputs: {
        options: expect.arrayContaining([
          "dvd-recovery-evidence-v1 create and update/repair/correction previews: --revision <catalog-revision>",
        ]),
      },
      example: expect.stringContaining(
        "--revision <catalog-revision> --media-item-id <id> --source-kind dvd_title",
      ),
    },
  });
  expect(await runCommand(["health", "--unexpected"], io)).toBe(2);
  expect(JSON.parse(stdout.pop()!)).toEqual({
    error: { code: "INVALID_ARGUMENTS", message: "health takes no arguments." },
  });
  expect(await runCommand(["retired-command"], io)).toBe(2);
  expect(JSON.parse(stdout.pop()!)).toEqual({
    error: { code: "UNKNOWN_COMMAND", message: "Unknown command." },
  });

  for (const command of ["interactive", "rip", "scan", "title", "extras", "queue", "encode", "join"]) {
    expect(await runCommand([command], io)).toBe(2);
    expect(JSON.parse(stdout.pop()!)).toMatchObject({
      error: {
        code: "LEGACY_COMMAND_RETIRED",
        message: expect.stringContaining(`Legacy command '${command}' is retired.`),
      },
    });
  }
});

it("returns a stable failure without exposing database errors", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCommand(["health"], {
    openAccess: () => { throw new Error("private path and SQLite detail"); },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });

  expect(exitCode).toBe(1);
  expect(JSON.parse(stdout[0])).toEqual({
    error: {
      code: "HEALTH_UNAVAILABLE",
      message: "Application health is unavailable.",
    },
  });
  expect(stdout[0]).not.toContain("private path");
  expect(stderr).toEqual(["Application health is unavailable.\n"]);
});

it("inspects full attempts and keeps request intent separate from job attempts", async () => {
  const current = fixture();
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/sr0", isEnabled: true, isPresent: true,
  });
  const started = access.discInspections.beginOrResume({
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-generation",
    mediaCapacityBytes: 2_048,
  });
  access.discInspections.record(started.claim!, {
    type: "fail", reasonCode: "metadata_read_failed", diagnostic: "synthetic read failure",
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: "synthetic-fingerprint",
    volumeLabel: "SYNTHETIC_DISC",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  const request = access.archiveRequests.create({ detectedDiscId: disc.id });
  access.close();

  const inspection = await current.run(["inspect", "disc-inspections", started.inspection.id]);
  expect(inspection.exitCode).toBe(0);
  expect(inspection.result).toMatchObject({
    schemaVersion: 1,
    kind: "disc-inspections",
    item: {
      id: started.inspection.id,
      mediaGeneration: "synthetic-generation",
      mediaCapacityBytes: 2_048,
      attempts: [expect.objectContaining({
        attemptNumber: 1, outcome: "failed", reasonCode: "metadata_read_failed",
      })],
      availableActions: [expect.objectContaining({ name: "retry", eligible: true })],
    },
  });
  expect(JSON.stringify(inspection.result)).not.toContain("claimToken");

  const requestDetail = await current.run(["inspect", "archive-requests", request.id]);
  expect(requestDetail.result).toMatchObject({
    item: { id: request.id, status: "pending", archiveJobs: [] },
  });
  expect((await current.run(["inspect", "detected-discs", disc.id])).result).toMatchObject({
    item: {
      id: disc.id,
      archiveRequests: [expect.objectContaining({ id: request.id })],
      currentArchiveRequest: { id: request.id, status: "pending" },
      availableActions: [expect.objectContaining({ name: "request-archive", eligible: false })],
    },
  });
  const timedOut = await current.run([
    "wait", "archive-requests", request.id, "--timeout-ms", "0",
  ]);
  expect(timedOut.exitCode).toBe(3);
  expect(timedOut.stderr).toBe("");
  expect(timedOut.result).toMatchObject({
    outcome: "timeout", current: { id: request.id, status: "pending", archiveJobs: [] },
  });
  expect((await current.run(["inspect", "archive-requests", request.id])).result)
    .toMatchObject({ item: { status: "pending" } });

  const settled = await current.run([
    "wait", "disc-inspections", started.inspection.id, "--timeout-ms", "0",
  ]);
  expect(settled.exitCode).toBe(0);
  expect(settled.result).toMatchObject({ outcome: "settled", current: { status: "failed" } });

  const retryAccess = current.openAccess();
  retryAccess.discInspections.requestRetry(started.inspection.id);
  retryAccess.close();
  const retryPending = await current.run([
    "wait", "disc-inspections", started.inspection.id, "--timeout-ms", "0",
  ]);
  expect(retryPending.exitCode).toBe(3);
  expect(retryPending.result).toMatchObject({ outcome: "timeout", current: {
    status: "failed", manualRetryRequestedAt: expect.any(String),
  } });
});

it("reports encode action eligibility and correction evidence through the public command", async () => {
  const current = fixture();
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-drive", isEnabled: true, isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-encode-disc",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.archiveRequests.create({ detectedDiscId: disc.id });
  const started = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id, mediaGeneration: "synthetic-encode-generation",
    mediaCapacityBytes: 2_048,
  });
  access.discInspections.record(started.claim, {
    type: "metadata", volumeLabel: "SYNTHETIC_DISC", titleCount: 0, chapterCount: 0,
    audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2_048,
  });
  const inspection = access.discInspections.record(started.claim, {
    type: "complete", detectedDiscId: disc.id,
  });
  started.restoreSystemTime();
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-worker")!;
  const completed = access.archiveJobs.publish(claim, {
    archivePath: "/synthetic/original.iso", sizeBytes: 2_048,
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
    integrityEvidence: createCleanReadArchiveIntegrityEvidence("dvd-recovery-v1"),
  });
  const archive = access.catalog.listOriginalDiscArchives({ ids: [completed.originalDiscArchiveId!] })[0]!;
  const item = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Movie" });
  const selection = access.catalog.createDiscSelection({
    originalDiscArchiveId: archive.id, mediaItemId: item.id,
    sourceIdentity: { kind: "main_feature" },
  });
  const revisedArchive = access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!;
  access.catalog.completeCatalogReview(archive.id, revisedArchive.updatedAt, "reviewed_with_selections");
  const profile = access.encodingProfiles.create({
    key: "synthetic-encode", displayName: "Synthetic encode", mediaDomain: "dvd_video",
    settings: { preset: "Fast 480p30" },
  });
  const job = access.encodeJobs.enqueue({
    discSelectionId: selection.id, encodingProfileId: profile.id,
    outputPath: "/synthetic/output.mkv",
  });
  access.close();

  const result = await current.run(["inspect", "encode-jobs", job.id]);
  expect(result.exitCode).toBe(0);
  expect(result.result).toMatchObject({ item: {
    id: job.id,
    history: [expect.objectContaining({ id: job.id })],
    correctionLinks: [expect.objectContaining({ id: job.id })],
    retainedOutputs: [],
    availableActions: expect.arrayContaining([
      expect.objectContaining({ name: "requeue", eligible: false }),
      expect.objectContaining({
        name: "verify-output",
        eligible: true,
        requiredInputs: ["mutationKey", "encodeJobId"],
      }),
    ]),
  } });
  const serializedResult = JSON.stringify(result.result);
  expect(serializedResult).not.toContain("/synthetic/output.mkv");
  expect(serializedResult).not.toContain("outputValidationFilesystemIdentity");

  const writer = current.openAccess();
  const claimed = writer.encodeJobs.claimNext("synthetic-encode-worker")!;
  const cleanup = writer.encodeJobs.registerPartialCleanup(claimed);
  writer.encodeJobs.fail(claimed, "Synthetic encode failure");
  writer.close();
  expect((await current.run(["inspect", "encode-jobs", job.id])).result).toMatchObject({ item: {
    status: "failed",
    availableActions: expect.arrayContaining([
      expect.objectContaining({
        name: "requeue", eligible: false,
        reason: "Encode Job has pending output cleanup.",
      }),
    ]),
  } });
  const cleanupWriter = current.openAccess();
  cleanupWriter.encodeJobs.completePartialCleanup(cleanup);
  cleanupWriter.close();
  expect((await current.run(["inspect", "encode-jobs", job.id])).result).toMatchObject({ item: {
    status: "failed",
    availableActions: expect.arrayContaining([
      expect.objectContaining({ name: "requeue", eligible: true, reason: null }),
    ]),
  } });
});

it("observes a later transition during a bounded wait", async () => {
  const current = fixture();
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/sr0", isEnabled: true, isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-wait-disc",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  const request = access.archiveRequests.create({ detectedDiscId: disc.id });
  access.close();
  const transition = setTimeout(() => {
    const writer = current.openAccess();
    try {
      writer.archiveRequests.cancel(request.id);
    } finally {
      writer.close();
    }
  }, 20);
  try {
    const result = await current.run([
      "wait", "archive-requests", request.id,
      "--timeout-ms", "500", "--poll-ms", "100",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.result).toMatchObject({
      outcome: "settled", current: { status: "cancelled" },
    });
    expect((await current.run(["inspect", "detected-discs", disc.id])).result).toMatchObject({
      item: {
        currentArchiveRequest: { id: request.id, status: "cancelled" },
        availableActions: [expect.objectContaining({ name: "request-archive", eligible: true })],
      },
    });
  } finally {
    clearTimeout(transition);
  }
});

it("validates inspection and wait arguments before opening the database", async () => {
  const current = fixture();
  expect((await current.run(["inspect", "disc-inspections", "--limit", "101"])).result)
    .toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
  expect((await current.run(["inspect", "disc-inspections", "missing-id"])).result)
    .toMatchObject({ error: { code: "NOT_FOUND" } });
  expect((await current.run([
    "wait", "archive-jobs", "missing-id", "--timeout-ms", "0",
  ])).result).toMatchObject({ error: { code: "NOT_FOUND" } });
  expect((await current.run([
    "wait", "archive-jobs", "missing-id", "--timeout-ms", "3600001",
  ])).result).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
});

it("runs as a separate process without the web service", () => {
  const paths = fixture();
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const environment = {
    ...process.env,
    NODE_NO_WARNINGS: "1",
    RIP_DVD_DATABASE_PATH: paths.databasePath,
    RIP_DVD_MEDIA_LIBRARY_PATH: paths.mediaLibraryPath,
    RIP_DVD_ORIGINALS_LIBRARY_PATH: paths.originalsLibraryPath,
  };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    env: environment,
  });

  const health = invoke("health");
  expect(health.status).toBe(0);
  expect(health.stderr).toBe("");
  expect(health.stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(health.stdout)).toMatchObject({ status: "ok", journalMode: "wal" });

  const readiness = invoke("readiness");
  expect(readiness.status).toBe(0);
  expect(readiness.stderr).toBe("");
  expect(JSON.parse(readiness.stdout)).toEqual({
    schemaVersion: 1,
    dvdRecoveryStorage: {
      available: false,
      blockingReasons: [{
        code: "STORAGE_UNSUPPORTED",
        message:
          "The Originals Library storage has not been examined for DVD Archive Recovery.",
      }],
      preflight: {
        contractVersion: "dvd-recovery-storage-preflight-v1",
        status: "unsupported",
        reasonCode: "STORAGE_UNSUPPORTED",
        reason:
          "The Originals Library storage has not been examined for DVD Archive Recovery.",
        facts: null,
        checkedAt: null,
      },
    },
    activeWork: [],
    opticalDrives: [],
  });

  const inspection = invoke("inspect", "activity");
  expect(inspection.status).toBe(0);
  expect(JSON.parse(inspection.stdout)).toEqual({
    schemaVersion: 1, kind: "activity", items: [],
  });

  const missingWait = invoke("wait", "archive-requests", "synthetic-missing-id", "--timeout-ms", "0");
  expect(missingWait.status).toBe(2);
  expect(JSON.parse(missingWait.stdout)).toEqual({
    error: { code: "NOT_FOUND", message: "Operational record was not found." },
  });

  const profile = invoke(
    "create-encoding-profile", "--key", "synthetic-process-profile-key-001",
    "--profile-key", "process-example", "--display-name", "Process example",
    "--preset", "Fast 480p30",
  );
  expect(profile.status).toBe(0);
  expect(profile.stderr).toBe("");
  const listedProfiles = invoke("list-encoding-profiles");
  expect(listedProfiles.status).toBe(0);
  expect(JSON.parse(listedProfiles.stdout)).toMatchObject({
    profiles: [expect.objectContaining({ key: "process-example", isActive: true })],
  });

  const invalid = invoke("health", "--invalid");
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).toBe("health takes no arguments.\n");
  expect(JSON.parse(invalid.stdout)).toEqual({
    error: { code: "INVALID_ARGUMENTS", message: "health takes no arguments." },
  });

  const missingKey = invoke("submit-archive-audit");
  expect(missingKey.status).toBe(2);
  expect(JSON.parse(missingKey.stdout)).toMatchObject({
    error: { code: "INVALID_MUTATION_KEY" },
  });

  const malformedInput = invoke(
    "media-item", "create", "--key", "synthetic-process-malformed-input-key", "--json", "{",
  );
  expect(malformedInput.status).toBe(2);
  expect(JSON.parse(malformedInput.stdout)).toMatchObject({
    error: { code: "INVALID_ARGUMENTS" },
  });

  const audit = invoke(
    "submit-archive-audit", "--key", "synthetic-process-archive-audit-key",
    "--limit", "1",
  );
  expect(audit.status).toBe(0);
  const auditResult = JSON.parse(audit.stdout) as { archiveAuditRun: { id: string } };
  const auditStatus = invoke(
    "inspect", "archive-audits", auditResult.archiveAuditRun.id,
  );
  expect(auditStatus.status).toBe(0);
  expect(JSON.parse(auditStatus.stdout)).toMatchObject({
    item: { id: auditResult.archiveAuditRun.id, status: "queued" },
  });

  const noConfig = spawnSync(process.execPath, [entry, "health"], {
    encoding: "utf8",
    env: {
      NODE_NO_WARNINGS: "1",
    },
  });
  expect(noConfig.status).toBe(1);
  expect(noConfig.stderr).toBe("Application configuration is missing or invalid.\n");
  expect(JSON.parse(noConfig.stdout)).toEqual({
    error: {
      code: "CONFIGURATION_ERROR",
      message: "Application configuration is missing or invalid.",
    },
  });
}, 20_000);

function addScannedDisc(current: ReturnType<typeof createOperatorWorkflowFixture>, fingerprint: string) {
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/sr0",
    isEnabled: true,
    isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint,
    volumeLabel: "SYNTHETIC_DISC",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.close();
  return disc.id;
}

function seedEncodeJobForProfile(
  current: ReturnType<typeof createOperatorWorkflowFixture>,
  profileId: string,
) {
  const access = createLegacySidecarDataAccess({
    databasePath: current.databasePath,
    mediaLibraryPath: current.mediaLibraryPath,
    originalsLibraryPath: current.originalsLibraryPath,
  });
  try {
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/synthetic-profile-disc", isPresent: true,
    });
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: "synthetic-profile-history-disc",
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: join(current.originalsLibraryPath, "synthetic-history.iso"),
      fingerprint: "synthetic-profile-history-disc",
    });
    const item = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic history" });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "main_feature" },
    });
    access.catalog.completeCatalogReview(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
      "reviewed_with_selections",
    );
    const profile = access.encodingProfiles.list({ mediaDomain: "dvd_video" })
      .find((candidate) => candidate.id === profileId);
    if (!profile) throw new Error("Expected synthetic Encoding Profile");
    return access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: join(current.mediaLibraryPath, "synthetic-history.mkv"),
    }).id;
  } finally {
    access.close();
  }
}

it("generates a key without submitting work and rejects a missing key before opening SQLite", async () => {
  const current = fixture();
  const generated = await current.run(["generate-key"]);
  expect(generated.exitCode).toBe(0);
  expect(generated.result).toEqual({
    mutationKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  const reader = current.openAccess();
  expect(reader.archiveRequests.list()).toEqual([]);
  reader.close();

  let opened = false;
  const stdout: string[] = [];
  const exitCode = await runCommand(["submit-archive-request", "--detected-disc-id", "disc-id"], {
    openAccess: () => { opened = true; throw new Error("unexpected open"); },
    stdout: (text) => stdout.push(text),
    stderr: () => {},
  });
  expect(exitCode).toBe(2);
  expect(opened).toBe(false);
  expect(JSON.parse(stdout.join(""))).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
});

it.each(["reopen", "save-tv"])("rejects %s without a mutation key before reading input or opening SQLite", async (action) => {
  const stdout: string[] = [];
  const openAccess = vi.fn(() => { throw new Error("unexpected open"); });
  const exitCode = await runCommand(["disc-catalog", action, "synthetic-record", "--file", "/synthetic-missing-input.json"], {
    openAccess, stdout: (text) => stdout.push(text), stderr: () => {},
  });
  expect(exitCode).toBe(2);
  expect(openAccess).not.toHaveBeenCalled();
  expect(JSON.parse(stdout.join(""))).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
});

it("rejects missing Encoding Profile mutation keys before opening SQLite", async () => {
  for (const args of [
    ["create-encoding-profile", "--profile-key", "synthetic", "--display-name", "Synthetic", "--preset", "Fast 480p30"],
    ["version-encoding-profile", "--source-profile-id", "synthetic-id", "--preset", "Fast 480p30"],
    ["activate-encoding-profile", "--id", "synthetic-id", "--revision", "synthetic-revision", "--acknowledge"],
    ["deactivate-encoding-profile", "--id", "synthetic-id", "--revision", "synthetic-revision", "--acknowledge"],
  ]) {
    let opened = false;
    const stdout: string[] = [];
    const exitCode = await runCommand(args, {
      openAccess: () => { opened = true; throw new Error("unexpected open"); },
      stdout: (text) => stdout.push(text),
      stderr: () => {},
    });
    expect(exitCode).toBe(2);
    expect(opened).toBe(false);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ error: { code: "INVALID_MUTATION_KEY" } });
  }
});

it("replays the original Archive Request outcome after a lost response and restart", async () => {
  const current = fixture();
  const detectedDiscId = addScannedDisc(current, "synthetic-replay-disc");
  const mutationKey = "00000000-0000-4000-8000-000000000101";
  const access = current.openAccess();
  const committed = createApplicationOperations(access).submitArchiveRequest({
    mutationKey,
    detectedDiscId,
  });
  access.archiveRequests.cancel(committed.archiveRequest.id);
  access.close();

  const replay = await current.run([
    "submit-archive-request", "--key", mutationKey,
    "--detected-disc-id", detectedDiscId,
  ]);
  expect(replay.exitCode).toBe(0);
  expect(replay.result).toEqual(committed);
  const reader = current.openAccess();
  expect(reader.archiveRequests.list()).toHaveLength(1);
  expect(reader.archiveRequests.list()[0]?.status).toBe("cancelled");
  expect(reader.archiveJobs.list()).toEqual([]);
  reader.close();
});

it("requests Re-archiving with an explicit source and reports why it is waiting", async () => {
  const current = fixture();
  const detectedDiscId = addScannedDisc(current, "synthetic-rearchive-source");
  const access = createLegacySidecarDataAccess({
    databasePath: current.databasePath,
    mediaLibraryPath: current.mediaLibraryPath,
    originalsLibraryPath: current.originalsLibraryPath,
  });
  access.catalog.updateDetectedDiscStatus(detectedDiscId, "approved");
  const source = access.catalog.createOriginalDiscArchive({
    detectedDiscId,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: join(current.originalsLibraryPath, "synthetic-rearchive-source.iso"),
    fingerprint: "synthetic-rearchive-source",
  });
  access.close();
  const args = [
    "request-rearchive",
    "--key",
    "00000000-0000-4000-8000-000000000347",
    "--source-archive-id",
    source.id,
  ];

  const submitted = await current.run(args);
  expect(submitted.exitCode).toBe(0);
  expect(submitted.result).toMatchObject({
    archiveRequest: {
      rearchiveSourceArchiveId: source.id,
      status: "pending",
      waiting: { code: "matching_disc_required" },
    },
  });
  expect((await current.run(args)).result).toEqual(submitted.result);
  const requestId = (submitted.result as {
    archiveRequest: { id: string };
  }).archiveRequest.id;
  expect((await current.run([
    "inspect",
    "archive-requests",
    requestId,
  ])).result).toMatchObject({
    item: {
      rearchiveSourceArchiveId: source.id,
      waiting: { code: "matching_disc_required" },
    },
  });
  expect((await current.run([
    "inspect",
    "original-disc-archives",
    source.id,
  ])).result).toMatchObject({
    item: {
      availableActions: expect.arrayContaining([
        expect.objectContaining({ name: "request-rearchive", eligible: true }),
      ]),
    },
  });
});

it("inspects retained archive lineage, historical references, and storage observations", async () => {
  const current = fixture();
  const access = createLegacySidecarDataAccess({
    databasePath: current.databasePath,
    mediaLibraryPath: current.mediaLibraryPath,
    originalsLibraryPath: current.originalsLibraryPath,
  });
  const contentId = `dvdmeta-sha256:${"3".repeat(64)}`;
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-retained-archive",
    isEnabled: true,
    isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "dvd",
    fingerprint: contentId,
    volumeLabel: "MATCHING_LABEL",
    scanData: {
      schemaVersion: 2,
      contentId,
      titles: [{
        number: 1,
        durationSeconds: 5_400,
        chapters: 12,
        audioStreams: [],
        subtitles: [],
      }],
    },
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const sourceArchive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: join(current.originalsLibraryPath, "retained-source.iso"),
    fingerprint: contentId,
    sizeBytes: 2_048,
  });
  const previousItem = access.catalog.createMediaItem({
    kind: "movie",
    title: "Previous synthetic mapping",
  });
  const currentItem = access.catalog.createMediaItem({
    kind: "movie",
    title: "Current synthetic mapping",
  });
  const historicalSelection = access.catalog.createDiscSelection({
    originalDiscArchiveId: sourceArchive.id,
    mediaItemId: previousItem.id,
    sourceIdentity: { kind: "main_feature" },
  });
  access.catalog.completeCatalogReview(
    sourceArchive.id,
    access.catalog.listOriginalDiscArchives({ ids: [sourceArchive.id] })[0]!
      .updatedAt,
    "reviewed_with_selections",
  );
  const profile = access.encodingProfiles.create({
    key: "retained-archive-reference",
    displayName: "Retained archive reference",
    mediaDomain: "dvd_video",
    settings: { preset: "Fast 480p30" },
  });
  const historicalJob = access.encodeJobs.enqueue({
    discSelectionId: historicalSelection.id,
    encodingProfileId: profile.id,
    outputPath: join(current.mediaLibraryPath, "historical-reference.mkv"),
  });
  const historicalClaim = access.encodeJobs.claimNext("synthetic-reference-worker");
  if (!historicalClaim) throw new Error("Expected historical Encode Job claim");
  access.encodeJobs.complete(historicalClaim);
  const currentSelection = access.catalog.correctDiscSelection(
    historicalSelection.id,
    {
      originalDiscArchiveId: sourceArchive.id,
      catalogRevision: access.catalog.listOriginalDiscArchives({
        ids: [sourceArchive.id],
      })[0]!.updatedAt,
      mediaItemId: currentItem.id,
      sourceIdentity: { kind: "main_feature" },
      reason: "Synthetic correction preserves the earlier reference.",
    },
  ).discSelection;

  access.filesystemVerification.submit({
    mutationKey: "00000000-0000-4000-8000-000000000351",
    target: "original_disc_archive",
    targetId: sourceArchive.id,
  });
  const verificationClaim = access.filesystemVerification.claimNext();
  if (!verificationClaim) throw new Error("Expected filesystem verification claim");
  await access.filesystemVerification.execute(verificationClaim);

  const rearchiveRequest = access.archiveRequests.submitRearchive({
    mutationKey: "00000000-0000-4000-8000-000000000352",
    sourceArchiveId: sourceArchive.id,
  });
  const started = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-retained-generation",
    mediaCapacityBytes: 2_048,
  });
  access.discInspections.record(started.claim, {
    type: "metadata",
    volumeLabel: "MATCHING_LABEL",
    titleCount: 1,
    chapterCount: 12,
    audioStreamCount: 0,
    subtitleStreamCount: 0,
    totalBytes: 2_048,
  });
  const inspection = access.discInspections.record(started.claim, {
    type: "complete",
    detectedDiscId: disc.id,
  });
  started.restoreSystemTime();
  const archiveClaim = access.archiveJobs.startForInspection(
    inspection.id,
    "synthetic-retained-worker",
  );
  if (!archiveClaim) throw new Error("Expected Re-archive Archive Job claim");
  const completed = access.archiveJobs.publish(archiveClaim, {
    archivePath: join(current.originalsLibraryPath, "retained-fresh.iso"),
    sizeBytes: 2_048,
    boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(2_048),
    integrityEvidence: createCleanReadArchiveIntegrityEvidence("dvd-recovery-v1"),
  });
  const freshArchive = access.catalog.listOriginalDiscArchives({
    ids: [completed.originalDiscArchiveId!],
  })[0]!;

  const otherDrive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-same-label",
    isPresent: true,
  });
  const otherDisc = access.catalog.registerDetectedDisc({
    opticalDriveId: otherDrive.id,
    discKind: "dvd",
    fingerprint: "synthetic-distinct-disc",
    volumeLabel: "MATCHING_LABEL",
  });
  access.catalog.updateDetectedDiscStatus(otherDisc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(otherDisc.id, "approved");
  const unrelatedArchive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: otherDisc.id,
    discKind: "dvd",
    archiveFormat: "iso",
    archivePath: join(current.originalsLibraryPath, "same-label-unrelated.iso"),
    fingerprint: otherDisc.fingerprint,
  });
  access.close();

  const sourceInspection = await current.run([
    "inspect",
    "original-disc-archives",
    sourceArchive.id,
  ]);
  expect(sourceInspection.exitCode).toBe(0);
  expect(sourceInspection.result).toMatchObject({
    item: {
      id: sourceArchive.id,
      storage: {
        recordedSizeBytes: 2_048,
        verification: {
          status: "missing",
          message: expect.any(String),
          observedAt: expect.any(String),
        },
      },
      lineage: {
        previousArchive: null,
        newArchives: [{
          id: freshArchive.id,
          rearchiveSourceArchiveId: sourceArchive.id,
          storage: {
            recordedSizeBytes: 2_048,
            verification: { status: "unknown", observedAt: null },
          },
        }],
        rearchiveRequests: [expect.objectContaining({
          id: rearchiveRequest.id,
          rearchiveSourceArchiveId: sourceArchive.id,
        })],
      },
      references: {
        discSelections: expect.arrayContaining([
          expect.objectContaining({
            id: historicalSelection.id,
            catalogStatus: "historical",
          }),
          expect.objectContaining({
            id: currentSelection.id,
            catalogStatus: "active",
          }),
        ]),
        encodeJobs: [expect.objectContaining({
          id: historicalJob.id,
          discSelectionId: historicalSelection.id,
          status: "completed",
        })],
      },
    },
  });
  expect((sourceInspection.result as { item: object }).item)
    .not.toHaveProperty("archiveRecovery");
  expect(JSON.stringify(sourceInspection.result)).not.toContain(
    unrelatedArchive.id,
  );

  expect((await current.run([
    "inspect",
    "original-disc-archives",
    freshArchive.id,
  ])).result).toMatchObject({
    item: {
      id: freshArchive.id,
      lineage: {
        previousArchive: { id: sourceArchive.id },
        newArchives: [],
      },
    },
  });
});

it("marks fresh re-archive unavailable for unsupported disc kinds", async () => {
  const current = fixture();
  const access = createLegacySidecarDataAccess({
    databasePath: current.databasePath,
    mediaLibraryPath: current.mediaLibraryPath,
    originalsLibraryPath: current.originalsLibraryPath,
  });
  const drive = access.catalog.upsertOpticalDrive({
    devicePath: "/dev/synthetic-blu-ray",
    isPresent: true,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id,
    discKind: "blu_ray",
    fingerprint: "synthetic-blu-ray-source",
  });
  access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
  access.catalog.updateDetectedDiscStatus(disc.id, "approved");
  const archive = access.catalog.createOriginalDiscArchive({
    detectedDiscId: disc.id,
    discKind: "blu_ray",
    archiveFormat: "iso",
    archivePath: join(
      current.originalsLibraryPath,
      "synthetic-blu-ray-source.iso",
    ),
    fingerprint: disc.fingerprint,
  });
  access.close();

  const inspected = await current.run([
    "inspect",
    "original-disc-archives",
    archive.id,
  ]);
  expect(inspected.result).toMatchObject({
    item: {
      availableActions: expect.arrayContaining([
        expect.objectContaining({
          name: "request-rearchive",
          eligible: false,
          reason:
            "Fresh re-archive requests are supported only for DVD archives",
        }),
      ]),
    },
  });
});

it("cancels waiting work immediately and replays the original outcome", async () => {
  const current = fixture();
  const detectedDiscId = addScannedDisc(current, "synthetic-cancel-disc");
  const access = current.openAccess();
  const request = access.archiveRequests.create({ detectedDiscId });
  access.close();
  const key = "00000000-0000-4000-8000-000000000201";
  const args = ["cancel-archive-request", "--key", key, "--archive-request-id", request.id];

  const cancelled = await current.run(args);
  expect(cancelled.exitCode).toBe(0);
  expect(cancelled.result).toEqual({ archiveRequest: { id: request.id, status: "cancelled" } });
  expect((await current.run(["inspect", "archive-requests", request.id])).result)
    .toMatchObject({ item: { status: "cancelled", archiveJobs: [] } });
  expect((await current.run(args)).result).toEqual(cancelled.result);

  const blocked = await current.run([
    "cancel-archive-request", "--key", "00000000-0000-4000-8000-000000000202",
    "--archive-request-id", request.id,
  ]);
  expect(blocked.result).toMatchObject({ error: {
    code: "ACTION_BLOCKED",
    blockingReasons: [{ code: "INVALID_TRANSITION" }],
  } });
  const conflict = await current.run([
    "retry-archive-request", "--key", key, "--archive-request-id", request.id,
  ]);
  expect(conflict.result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
});

it("retries unsuccessful Archive Requests and failed Disc Inspections while retaining attempts", async () => {
  const current = fixture();
  const detectedDiscId = addScannedDisc(current, "synthetic-retry-disc");
  const access = current.openAccess();
  const drive = access.catalog.listOpticalDrives()[0]!;
  const request = access.archiveRequests.create({ detectedDiscId });
  const started = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-retry-generation",
    mediaCapacityBytes: 2_048,
  });
  access.discInspections.record(started.claim, {
    type: "metadata", volumeLabel: "SYNTHETIC_DISC", titleCount: 0, chapterCount: 0,
    audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 2_048,
  });
  const completedInspection = access.discInspections.record(started.claim, {
    type: "complete", detectedDiscId,
  });
  started.restoreSystemTime();
  const firstClaim = access.archiveJobs.startForInspection(completedInspection.id, "synthetic-worker")!;
  access.archiveJobs.fail(firstClaim, "Synthetic read failure");
  access.close();

  const key = "00000000-0000-4000-8000-000000000203";
  const args = ["retry-archive-request", "--key", key, "--archive-request-id", request.id];
  const retried = await current.run(args);
  expect(retried.result).toEqual({ archiveRequest: { id: request.id, status: "pending" } });
  expect((await current.run(["inspect", "archive-requests", request.id])).result).toMatchObject({
    item: { status: "pending", archiveJobs: [{ id: firstClaim.id, status: "failed", attemptOrdinal: 1 }] },
  });
  const resumedAccess = current.openAccess();
  const secondClaim = resumedAccess.archiveJobs.startForInspection(completedInspection.id, "synthetic-worker")!;
  vi.useFakeTimers({ toFake: ["Date"] });
  const stepMs = ARCHIVE_JOB_LEASE_DURATION_MS / 2;
  for (let elapsed = 0; elapsed < 13 * 60 * 60_000; elapsed += stepMs) {
    vi.setSystemTime(Date.now() + stepMs);
    resumedAccess.archiveJobs.renewClaim(secondClaim);
  }
  resumedAccess.close();
  expect((await current.run(["inspect", "archive-requests", request.id])).result)
    .toMatchObject({ item: { status: "running", archiveJobs: [
      { id: firstClaim.id, status: "failed" }, { id: secondClaim.id, status: "running" },
    ] } });
  expect(secondClaim.archiveRequestId).toBe(request.id);
  expect(secondClaim.attemptOrdinal).toBe(2);
  expect((await current.run(args)).result).toEqual(retried.result);

  const cancel = await current.run([
    "cancel-archive-request", "--key", "00000000-0000-4000-8000-000000000204",
    "--archive-request-id", request.id,
  ]);
  expect(cancel.result).toEqual({
    archiveRequest: { id: request.id, status: "cancellation_requested" },
  });
  const cancellationAccess = current.openAccess();
  expect(cancellationAccess.archiveJobs.find(secondClaim.id)?.status).toBe("running");
  cancellationAccess.archiveJobs.abort(secondClaim, "Synthetic operator cancellation");
  cancellationAccess.close();
  expect((await current.run(["inspect", "archive-requests", request.id])).result)
    .toMatchObject({ item: { status: "cancelled", archiveJobs: [
      { id: firstClaim.id, status: "failed" }, { id: secondClaim.id, status: "aborted" },
    ] } });
  vi.useRealTimers();

  const failedAccess = current.openAccess();
  const failedStart = beginSettledDiscInspectionForTest(failedAccess, {
    opticalDriveId: drive.id,
    mediaGeneration: "synthetic-failed-generation",
    mediaCapacityBytes: 2_048,
  });
  const failed = failedAccess.discInspections.record(failedStart.claim, {
    type: "fail", reasonCode: "invalid_metadata",
  });
  failedStart.restoreSystemTime();
  failedAccess.close();
  const inspectionKey = "00000000-0000-4000-8000-000000000205";
  const inspectionArgs = ["retry-disc-inspection", "--key", inspectionKey,
    "--disc-inspection-id", failed.id];
  const inspectionRetry = await current.run(inspectionArgs);
  expect(inspectionRetry.result).toMatchObject({ inspection: { id: failed.id, status: "failed" } });
  expect((await current.run(["inspect", "disc-inspections", failed.id])).result)
    .toMatchObject({ item: {
      manualRetryRequestedAt: expect.any(String),
      availableActions: [expect.objectContaining({ eligible: false,
        blockingReasons: [{ code: "INVALID_TRANSITION", message: "Retry already requested." }] })],
    } });
  expect((await current.run(inspectionArgs)).result).toEqual(inspectionRetry.result);
});

it("keeps invocation keys separate from same-name Detected Discs and eligibility", async () => {
  const current = fixture();
  const firstId = addScannedDisc(current, "synthetic-disc-one");
  const secondId = addScannedDisc(current, "synthetic-disc-two");
  const key = "00000000-0000-4000-8000-000000000102";
  const first = await current.run([
    "submit-archive-request", "--key", key, "--detected-disc-id", firstId,
  ]);
  const changedTarget = await current.run([
    "submit-archive-request", "--key", key, "--detected-disc-id", secondId,
  ]);
  const second = await current.run([
    "submit-archive-request", "--key", "00000000-0000-4000-8000-000000000103",
    "--detected-disc-id", secondId,
  ]);
  expect(first.exitCode).toBe(0);
  expect(changedTarget.result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
  expect(second.exitCode).toBe(0);
  expect(second.result).not.toEqual(first.result);
  const reader = current.openAccess();
  expect(reader.archiveRequests.list()).toHaveLength(2);
  reader.close();
});

it("serializes concurrent submissions from separate processes", async () => {
  const current = fixture();
  const detectedDiscId = addScannedDisc(current, "synthetic-concurrent-disc");
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const environment = {
    ...process.env,
    NODE_NO_WARNINGS: "1",
    RIP_DVD_DATABASE_PATH: current.databasePath,
    RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
    RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
  };
  const invoke = () => new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const child = spawn(process.execPath, [entry, "submit-archive-request", "--key",
      "00000000-0000-4000-8000-000000000104", "--detected-disc-id", detectedDiscId], {
      env: environment,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("close", (status) => resolve({ status, stdout }));
  });
  const [first, second] = await Promise.all([invoke(), invoke()]);
  expect(first.status).toBe(0);
  expect(second.status).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual(JSON.parse(second.stdout));
  const reader = current.openAccess();
  expect(reader.archiveRequests.list()).toHaveLength(1);
  expect(reader.archiveJobs.list()).toEqual([]);
  reader.close();
});

it("manages Encoding Profile versions with durable replay and revision-bound state changes", async () => {
  const current = fixture();
  const createKey = "00000000-0000-4000-8000-000000000201";
  const createArgs = [
    "create-encoding-profile", "--key", createKey,
    "--profile-key", "synthetic-dvd", "--display-name", "Synthetic DVD",
    "--preset", "Fast 480p30",
  ];
  const created = await current.run(createArgs);
  expect(created.exitCode).toBe(0);
  const first = (created.result as { profile: { id: string } }).profile;
  const historicalJobId = seedEncodeJobForProfile(current, first.id);
  expect((await current.run(["list-encoding-profiles"])).result).toMatchObject({
    schemaVersion: 1,
    profiles: [expect.objectContaining({
      id: first.id, version: 1, isActive: true,
      eligibility: expect.objectContaining({ newEncodeJobs: true, blockingReasons: [] }),
    })],
  });
  const changedInput = await current.run([...createArgs.slice(0, -1), "HQ 480p30 Surround"]);
  expect(changedInput.result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });
  expect((await current.run([
    "version-encoding-profile", "--key", createKey,
    "--source-profile-id", first.id, "--preset", "HQ 480p30 Surround",
  ])).result).toMatchObject({ error: { code: "MUTATION_KEY_CONFLICT" } });

  const versionArgs = [
    "version-encoding-profile", "--key", "00000000-0000-4000-8000-000000000202",
    "--source-profile-id", first.id, "--preset", "HQ 480p30 Surround",
  ];
  const versioned = await current.run(versionArgs);
  expect(versioned.exitCode).toBe(0);
  const second = (versioned.result as { profile: { id: string } }).profile;
  expect((await current.run(versionArgs)).result).toEqual(versioned.result);
  const oldPreview = (await current.run([
    "preview-encoding-profile-state", "--id", first.id, "--active", "true",
  ])).result as { revision: string };
  const preview = (await current.run([
    "preview-encoding-profile-state", "--id", second.id, "--active", "true",
  ])).result as { revision: string; replacesActiveVersion: boolean };
  expect(preview.replacesActiveVersion).toBe(true);
  const activateArgs = [
    "activate-encoding-profile", "--key", "00000000-0000-4000-8000-000000000203",
    "--id", second.id, "--revision", preview.revision, "--acknowledge",
  ];
  expect((await current.run(activateArgs.slice(0, -1))).result).toMatchObject({
    error: { code: "INVALID_ENCODING_PROFILE" },
  });
  const activated = await current.run(activateArgs);
  expect(activated.exitCode).toBe(0);
  expect((await current.run([
    "activate-encoding-profile", "--key", "00000000-0000-4000-8000-000000000204",
    "--id", first.id, "--revision", oldPreview.revision, "--acknowledge",
  ])).result).toMatchObject({ error: { code: "STALE_PROFILE_PREVIEW" } });
  const activeList = (await current.run(["list-encoding-profiles"])).result as {
    profiles: Array<{ id: string; isActive: boolean; settings: { preset: string } }>;
  };
  expect(activeList.profiles).toEqual([
    expect.objectContaining({ id: first.id, isActive: false, settings: { preset: "Fast 480p30", container: "mkv" } }),
    expect.objectContaining({ id: second.id, isActive: true, settings: { preset: "HQ 480p30 Surround", container: "mkv" } }),
  ]);
  const deactivatePreview = (await current.run([
    "preview-encoding-profile-state", "--id", second.id, "--active", "false",
  ])).result as { revision: string };
  expect((await current.run([
    "deactivate-encoding-profile", "--key", "00000000-0000-4000-8000-000000000205",
    "--id", second.id, "--revision", deactivatePreview.revision, "--acknowledge",
  ])).exitCode).toBe(0);
  expect((await current.run(activateArgs)).result).toEqual(activated.result);
  expect((await current.run(["list-encoding-profiles"])).result).toMatchObject({
    profiles: [
      expect.objectContaining({ id: first.id, isActive: false }),
      expect.objectContaining({ id: second.id, isActive: false }),
    ],
  });
  const history = current.openAccess();
  expect(history.encodeJobs.list().find((job) => job.id === historicalJobId)?.encodingProfileId)
    .toBe(first.id);
  expect(history.encodingProfiles.list({ mediaDomain: "dvd_video" })[0]?.settings)
    .toEqual({ preset: "Fast 480p30", container: "mkv" });
  history.close();
});

it("validates Encoding Profile inputs before mutation and keeps media domains separate", async () => {
  const current = fixture();
  const key = "00000000-0000-4000-8000-000000000206";
  expect((await current.run([
    "create-encoding-profile", "--key", key,
    "--profile-key", "synthetic", "--display-name", "Synthetic",
    "--preset", "Unsupported preset",
  ])).result).toMatchObject({ error: { code: "INVALID_ENCODING_PROFILE" } });
  const access = current.openAccess();
  const audio = access.encodingProfiles.create({
    key: "synthetic-audio", displayName: "Synthetic audio", mediaDomain: "audio",
    settings: { codec: "flac" },
  });
  access.close();
  expect((await current.run([
    "version-encoding-profile", "--key", key,
    "--source-profile-id", audio.id, "--preset", "Fast 480p30",
  ])).result).toMatchObject({ error: { code: "ENCODING_PROFILE_REJECTED" } });
  expect((await current.run(["list-encoding-profiles"])).result).toEqual({ schemaVersion: 1, profiles: [] });
});

it("serializes concurrent same-key Encoding Profile creation across CLI processes", async () => {
  const current = fixture();
  const entry = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
  const environment = {
    ...process.env,
    NODE_NO_WARNINGS: "1",
    RIP_DVD_DATABASE_PATH: current.databasePath,
    RIP_DVD_MEDIA_LIBRARY_PATH: current.mediaLibraryPath,
    RIP_DVD_ORIGINALS_LIBRARY_PATH: current.originalsLibraryPath,
  };
  const invoke = () => new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const child = spawn(process.execPath, [entry,
      "create-encoding-profile", "--key", "synthetic-concurrent-profile-key-001",
      "--profile-key", "concurrent-synthetic", "--display-name", "Concurrent synthetic",
      "--preset", "Fast 480p30",
    ], { env: environment });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("close", (status) => resolve({ status, stdout }));
  });
  const [first, second] = await Promise.all([invoke(), invoke()]);
  expect(first.status).toBe(0);
  expect(second.status).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual(JSON.parse(second.stdout));
  expect((await current.run(["list-encoding-profiles"])).result).toMatchObject({
    profiles: [expect.objectContaining({ key: "concurrent-synthetic" })],
  });
});

it.each([
  "scsi_capacity_exceeds_cached_size",
  "cached_size_exceeds_scsi_capacity",
] as const)("keeps the informational %s notice after normal scan completion", async (notice) => {
  const current = fixture();
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/sr0", isEnabled: true, isPresent: true });
  const started = beginSettledDiscInspectionForTest(access, {
    opticalDriveId: drive.id, mediaGeneration: "synthetic-notice-generation", mediaCapacityBytes: 8192,
  });
  access.discInspections.record(started.claim, { type: "read_path_notice", notice });
  access.discInspections.record(started.claim, {
    type: "metadata", volumeLabel: "SYNTHETIC_NOTICE", titleCount: 1,
    chapterCount: 1, audioStreamCount: 0, subtitleStreamCount: 0, totalBytes: 8192,
  });
  const disc = access.catalog.registerDetectedDisc({
    opticalDriveId: drive.id, discKind: "dvd", fingerprint: "synthetic-notice-fingerprint", sizeBytes: 8192,
  });
  access.discInspections.record(started.claim, { type: "complete", detectedDiscId: disc.id });
  access.close();
  const inspected = await current.run(["inspect", "disc-inspections", started.inspection.id]);
  expect(inspected.exitCode).toBe(0);
  expect(inspected.result).toMatchObject({ item: {
    readPathNotice: notice, status: "completed", reasonCode: null, mediaCapacityBytes: 8192,
    attempts: [expect.objectContaining({ outcome: "completed" })],
  } });
  const waited = await current.run(["wait", "disc-inspections", started.inspection.id, "--timeout-ms", "0"]);
  expect(waited.exitCode).toBe(0);
  expect(JSON.stringify(waited.result)).toContain(notice);
});

it("clears an informational read path notice when settling evidence changes and rejects the old claim", async () => {
  const current = fixture();
  const access = current.openAccess();
  const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/sr0", isEnabled: true, isPresent: true });
  const started = access.discInspections.beginOrResume({
    opticalDriveId: drive.id, mediaGeneration: "synthetic-first-generation", mediaCapacityBytes: 8192,
  });
  access.discInspections.record(started.claim!, { type: "read_path_notice", notice: "scsi_capacity_exceeds_cached_size" });
  access.discInspections.recordSettlingObservation(started.claim!, {
    mediaGeneration: "synthetic-next-generation", mediaCapacityBytes: 8192,
  });
  expect(() => access.discInspections.record(started.claim!, {
    type: "read_path_notice", notice: "cached_size_exceeds_scsi_capacity",
  })).toThrow();
  access.close();
  const inspected = await current.run(["inspect", "disc-inspections", started.inspection.id]);
  expect(inspected.exitCode).toBe(0);
  expect(inspected.result).toMatchObject({ item: {
    status: "running", phase: "settling", readPathNotice: null, mediaGeneration: "synthetic-next-generation",
  } });
});
