import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";

import type { DataAccess } from "@rip-dvd/data-access";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "../../encode-worker/src/encode-output-validator.js",
  async (importOriginal) => {
    const actual = await importOriginal<
      typeof import("../../encode-worker/src/encode-output-validator.js")
    >();
    return {
      ...actual,
      nodeEncodeOutputValidator: {
        prepareAndValidate: vi.fn(async () => {}),
      },
    };
  },
);

vi.mock("../../encode-worker/src/dvd-subtitle-scanner.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../encode-worker/src/dvd-subtitle-scanner.js")>(),
  nodeDvdSubtitleScanner: { scan: vi.fn(async () => []) },
}));

import type { OpticalDriveHardware } from "../../archive-worker/src/archive-worker.js";
import {
  createDamagedDvdRecoveryResult,
} from "../../archive-worker/src/dvd-recovery-contracts.js";
import {
  dvdRescueWorkspacePaths,
} from "../../archive-worker/src/dvd-rescue-workspace.js";
import {
  createNodeHandBrakeRunner,
  HandBrakeTimeoutError,
  pollEncodeWorker,
  type HandBrakeRunner,
} from "../../encode-worker/src/encode-worker.js";
import { EncodeOutputValidationError } from "../../encode-worker/src/encode-output-validator.js";
import {
  pollArchiveWorkerForTest as pollArchiveWorker,
} from "../test/archive-job-fixture";
import { readArchiveReviewRoute } from "../app/api/archive-reviews/http";
import { createDashboardResponse } from "../app/api/dashboard/route";
import type {
  DashboardEncodeJob,
  DashboardSnapshot,
} from "../lib/dashboard";
import { investigationReport } from "../lib/investigation";
import { DashboardView } from "./operations-dashboard";
import { InvestigationPanel } from "./investigation-panel";

const trustedOrigin = "http://localhost:3000";
const temporaryDirectories: string[] = [];
const openAccess: DataAccess[] = [];

afterEach(() => {
  for (const access of openAccess.splice(0)) {
    access.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

async function readDashboard(access: DataAccess): Promise<{
  html: string;
  snapshot: DashboardSnapshot;
}> {
  const snapshot = (await createDashboardResponse(access).json()) as DashboardSnapshot;
  return {
    html: renderToStaticMarkup(<DashboardView state={snapshot} />),
    snapshot,
  };
}

function encodeJobById(
  snapshot: DashboardSnapshot,
  id: string,
): DashboardEncodeJob | undefined {
  return snapshot.encodeJobs.status === "loaded"
    ? snapshot.encodeJobs.items.find((job) => job.id === id)
    : undefined;
}

describe("end-to-end operations dashboard workflow", () => {
  it("retains path-free Encode command investigations across retry and completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "rip-dvd-encode-investigation-"));
    temporaryDirectories.push(root);
    const originalsLibraryPath = join(root, "originals");
    const mediaLibraryPath = join(root, "media");
    mkdirSync(originalsLibraryPath);
    mkdirSync(mediaLibraryPath);
    const sourcePath = join(originalsLibraryPath, "Investigation.iso");
    writeFileSync(sourcePath, "investigation source");
    const access = createLegacySidecarDataAccess({
      databasePath: join(root, "rip-dvd.sqlite"),
      mediaLibraryPath,
      originalsLibraryPath,
    });
    openAccess.push(access);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/encode-investigation",
      isPresent: true,
    });
    const contentId = `sha256:${"9".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: 2,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 3_600,
          chapters: 12,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: sourcePath,
      fingerprint: contentId,
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Encode Investigation",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    access.catalog.completeCatalogReview(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
    );
    const profile = access.encodingProfiles.create({
      key: "encode-investigation",
      displayName: "Encode investigation",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath: join(mediaLibraryPath, "Encode Investigation.mkv"),
    });
    const sensitiveDiagnostic =
      `${sourcePath} --preset SECRET claim-token=<unsafe>`;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const runner = createNodeHandBrakeRunner({
      spawnProcess: vi.fn(() => {
        queueMicrotask(() => {
          child.stderr.emit("data", Buffer.from(sensitiveDiagnostic));
          child.emit("close", 17, null);
        });
        return child;
      }),
    });

    await pollEncodeWorker({
      access,
      concurrency: 1,
      log: vi.fn(),
      mediaLibraryPath,
      originalsLibraryPath,
      runner,
      signal: new AbortController().signal,
    });

    expect(access.encodeJobs.listFailureReports([job.id])).toEqual([
      expect.objectContaining({
        reasonCode: "command_failed",
        phase: "encoding",
        diagnostic: sensitiveDiagnostic,
        evidence: { kind: "exit_status", exitStatus: 17 },
      }),
    ]);
    const failedDashboard = await readDashboard(access);
    const failedJob = encodeJobById(failedDashboard.snapshot, job.id)!;
    expect(failedJob.requeueable).toBe(false);
    const firstInvestigation = failedJob.investigations?.[0];
    expect(firstInvestigation).toMatchObject({
      reasonCode: "encode.command_failed",
      failedPhase: "Encoding",
      retryability: "not_appropriate",
      retryabilityDetail: "Playback binding requires a completed Disc Catalog.",
      explanation: "HandBrake exited without completing the Encode Job.",
      technicalEvidence: [{ label: "Exit status", value: "17" }],
    });
    expect(failedDashboard.html).toContain("Investigate");
    expect(JSON.stringify(failedDashboard.snapshot)).not.toContain(
      sensitiveDiagnostic,
    );
    expect(JSON.stringify(failedDashboard.snapshot)).not.toContain(sourcePath);
    const firstReport = investigationReport(firstInvestigation!);
    expect(firstReport).toContain("Reason code: encode.command_failed");
    expect(firstReport).toContain("- Exit status: 17");
    expect(firstReport).not.toContain(sensitiveDiagnostic);

    access.encodeJobs.requeue(job.id);
    await pollEncodeWorker({
      access,
      concurrency: 1,
      log: vi.fn(),
      mediaLibraryPath,
      originalsLibraryPath,
      runner: {
        run: vi.fn(async () => {
          throw new HandBrakeTimeoutError(
            86_400_000,
            "timeout /private/second.iso ENV=secret",
          );
        }),
      },
      signal: new AbortController().signal,
    });

    const retriedDashboard = await readDashboard(access);
    const investigations = encodeJobById(
      retriedDashboard.snapshot,
      job.id,
    )!.investigations!;
    expect(investigations).toHaveLength(2);
    expect(investigations.map(({ reasonCode }) => reasonCode)).toEqual([
      "encode.command_timeout",
      "encode.command_failed",
    ]);
    const investigationHtml = renderToStaticMarkup(
      <InvestigationPanel
        investigation={investigations[0]!}
        investigations={investigations}
        returnFocusTo={null}
        onClose={() => undefined}
      />,
    );
    expect(investigationHtml).toContain("Failure report");
    expect(investigationHtml).toContain("Latest");
    expect(investigationHtml).toContain("Older 1");
    expect(investigationHtml).toContain("encode.command_timeout");
    expect(investigationHtml).not.toContain("/private/second.iso");

    access.encodeJobs.requeue(job.id);
    await pollEncodeWorker({
      access,
      concurrency: 1,
      log: vi.fn(),
      mediaLibraryPath,
      originalsLibraryPath,
      runner: {
        run: vi.fn(async ({ outputPath }) => {
          writeFileSync(outputPath, "completed retry", { flag: "wx" });
        }),
      },
      signal: new AbortController().signal,
    });
    const completedDashboard = await readDashboard(access);
    const completedJob = encodeJobById(completedDashboard.snapshot, job.id)!;
    expect(completedJob.status).toBe("completed");
    expect(completedJob.investigations).toHaveLength(2);
    expect(completedDashboard.html).toContain("Investigate prior failures");
    expect(JSON.stringify(completedDashboard.snapshot)).not.toContain(
      sensitiveDiagnostic,
    );

    access.encodeJobs.requeue(job.id);
    const publicationClaim = access.encodeJobs.claimNext(
      "publication-investigation-worker",
    );
    if (!publicationClaim) {
      throw new Error("Expected publication investigation claim");
    }
    const privateRecoveryDiagnostic =
      "/media/private/output.mkv claim-token=private lock=/tmp/private.lock";
    access.encodeJobs.failWithReports(
      publicationClaim,
      "Encode publication recovery failed",
      [
        {
          schemaVersion: 1,
          reasonCode: "cleanup_failed",
          phase: "cleanup",
          retryability: "after_action",
          diagnostic: privateRecoveryDiagnostic,
          evidence: { kind: "cleanup", operation: "partial_output" },
        },
        {
          schemaVersion: 1,
          reasonCode: "publication_failed",
          phase: "publication",
          retryability: "after_action",
          diagnostic: privateRecoveryDiagnostic,
          evidence: {
            kind: "publication",
            operation: "publication_completion",
          },
        },
        {
          schemaVersion: 1,
          reasonCode: "lease_expired",
          phase: "previewing",
          retryability: "after_action",
          diagnostic: privateRecoveryDiagnostic,
          evidence: { kind: "lease", scope: "job_claim" },
        },
        {
          schemaVersion: 1,
          reasonCode: "worker_interrupted",
          phase: "validation",
          retryability: "after_action",
          diagnostic: privateRecoveryDiagnostic,
          evidence: { kind: "interruption", source: "worker_shutdown" },
        },
        {
          schemaVersion: 1,
          reasonCode: "publication_recovery_failed",
          phase: "recovery",
          retryability: "after_action",
          diagnostic: privateRecoveryDiagnostic,
          evidence: {
            kind: "recovery",
            operation: "publication_recovery",
          },
        },
      ],
    );

    const classifiedDashboard = await readDashboard(access);
    const classifiedInvestigations = encodeJobById(
      classifiedDashboard.snapshot,
      job.id,
    )!.investigations!;
    expect(
      classifiedInvestigations.slice(0, 5).map(({ reasonCode }) => reasonCode),
    ).toEqual([
      "encode.publication_recovery_failed",
      "encode.worker_interrupted",
      "encode.lease_expired",
      "encode.publication_failed",
      "encode.cleanup_failed",
    ]);
    expect(classifiedInvestigations.slice(0, 5)).toEqual([
      expect.objectContaining({
        failedPhase: "Recovery",
        retryability: "not_appropriate",
        explanation:
          "The Encode Worker could not reconcile output state left by an interrupted publication.",
        technicalEvidence: [{
          label: "Recovery operation",
          value: "Publication reconciliation",
        }],
      }),
      expect.objectContaining({
        failedPhase: "Validation",
        retryability: "not_appropriate",
        explanation:
          "The Encode Worker stopped before the active phase reached a durable terminal state.",
      }),
      expect.objectContaining({
        failedPhase: "Previewing",
        retryability: "not_appropriate",
        technicalEvidence: [{
          label: "Expired lease",
          value: "Encode Job claim",
        }],
      }),
      expect.objectContaining({
        failedPhase: "Publication",
        retryability: "not_appropriate",
        technicalEvidence: [{
          label: "Publication stage",
          value: "Completion commit",
        }],
      }),
      expect.objectContaining({
        failedPhase: "Cleanup",
        retryability: "not_appropriate",
        technicalEvidence: [{
          label: "Cleanup operation",
          value: "Partial output",
        }],
      }),
    ]);
    const classifiedPanelHtml = renderToStaticMarkup(
      <InvestigationPanel
        investigation={classifiedInvestigations[0]!}
        investigations={classifiedInvestigations}
        returnFocusTo={null}
        onClose={() => undefined}
      />,
    );
    expect(classifiedPanelHtml).toContain(
      "encode.publication_recovery_failed",
    );
    expect(JSON.stringify(classifiedDashboard.snapshot)).not.toContain(
      privateRecoveryDiagnostic,
    );
    for (const investigation of classifiedInvestigations.slice(0, 5)) {
      const copied = investigationReport(investigation);
      expect(copied).toContain("Suggested action:");
      expect(copied).not.toContain(privateRecoveryDiagnostic);
      expect(copied).not.toContain("claim-token");
      expect(copied).not.toContain("/tmp/private.lock");
    }

    access.encodeJobs.requeue(job.id);
    const recoveredClaim = access.encodeJobs.claimNext(
      "completed-publication-investigation-worker",
    );
    if (!recoveredClaim) {
      throw new Error("Expected completed publication investigation claim");
    }
    access.encodeJobs.complete(recoveredClaim);
    const recoveredDashboard = await readDashboard(access);
    const recoveredInvestigations = encodeJobById(
      recoveredDashboard.snapshot,
      job.id,
    )!.investigations!.slice(0, 5);
    for (const investigation of recoveredInvestigations) {
      expect(investigation).toMatchObject({
        retryability: "not_appropriate",
        suggestedAction:
          "No operator action is needed for this completed Encode Job. Keep this report as historical context.",
      });
      const copied = investigationReport(investigation);
      expect(copied).toContain(
        "Suggested action: No operator action is needed for this completed Encode Job. Keep this report as historical context.",
      );
      expect(copied).not.toContain("then retry the Encode Job");
    }
  });

  it("carries every preparation and validation failure through the safe dashboard workflow", async () => {
    const root = mkdtempSync(join(tmpdir(), "rip-dvd-encode-categories-"));
    temporaryDirectories.push(root);
    const originalsLibraryPath = join(root, "originals");
    const mediaLibraryPath = join(root, "media");
    const databasePath = join(root, "rip-dvd.sqlite");
    mkdirSync(originalsLibraryPath);
    mkdirSync(mediaLibraryPath);
    const sourcePath = join(originalsLibraryPath, "Categories.iso");
    const outputPath = join(mediaLibraryPath, "Categories.mkv");
    writeFileSync(sourcePath, "category source");
    const access = createLegacySidecarDataAccess({
      databasePath,
      mediaLibraryPath,
      originalsLibraryPath,
    });
    openAccess.push(access);
    const drive = access.catalog.upsertOpticalDrive({
      devicePath: "/dev/encode-categories",
      isPresent: true,
    });
    const contentId = `sha256:${"7".repeat(64)}`;
    const disc = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id,
      discKind: "dvd",
      fingerprint: contentId,
      scanData: {
        schemaVersion: 2,
        contentId,
        titles: [{
          number: 1,
          durationSeconds: 8_078,
          chapters: 12,
          audioStreams: [],
          subtitles: [],
        }],
      },
    });
    access.catalog.updateDetectedDiscStatus(disc.id, "scanned");
    access.catalog.updateDetectedDiscStatus(disc.id, "approved");
    const archive = access.catalog.createOriginalDiscArchive({
      detectedDiscId: disc.id,
      discKind: "dvd",
      archiveFormat: "iso",
      archivePath: sourcePath,
      fingerprint: contentId,
    });
    const item = access.catalog.createMediaItem({
      kind: "movie",
      title: "Encode Categories",
    });
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id,
      mediaItemId: item.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    access.catalog.completeCatalogReview(
      archive.id,
      access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!
        .updatedAt,
      "reviewed_with_selections",
    );
    const profile = access.encodingProfiles.create({
      key: "encode-categories",
      displayName: "Encode categories",
      mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30", container: "mkv" },
    });
    const job = access.encodeJobs.enqueue({
      discSelectionId: selection.id,
      encodingProfileId: profile.id,
      outputPath,
    });
    const sensitiveValues = [
      sourcePath,
      outputPath,
      "/private/validation.mkv",
      "--preset SECRET",
      "ENV=private",
      "claim-token-secret",
    ];
    const runAttempt = async ({
      outputValidator,
      runner,
    }: {
      outputValidator?: {
        prepareAndValidate(
          outputPath: string,
          signal: AbortSignal,
        ): Promise<void>;
      };
      runner: HandBrakeRunner;
    }) => {
      await pollEncodeWorker({
        access,
        concurrency: 1,
        log: vi.fn(),
        mediaLibraryPath,
        originalsLibraryPath,
        ...(outputValidator === undefined ? {} : { outputValidator }),
        runner,
        signal: new AbortController().signal,
      });
    };

    rmSync(sourcePath);
    await runAttempt({ runner: { run: vi.fn() } });
    writeFileSync(sourcePath, "category source");
    access.encodeJobs.requeue(job.id);

    const sqlite = new DatabaseSync(databasePath);
    sqlite.prepare("UPDATE encoding_profiles SET settings = '{}' WHERE id = ?")
      .run(profile.id);
    sqlite.close();
    await runAttempt({ runner: { run: vi.fn() } });
    const restoredSqlite = new DatabaseSync(databasePath);
    restoredSqlite.prepare(
      "UPDATE encoding_profiles SET settings = ? WHERE id = ?",
    ).run(JSON.stringify({ preset: "Fast 480p30", container: "mkv" }), profile.id);
    restoredSqlite.close();
    access.encodeJobs.requeue(job.id);

    writeFileSync(outputPath, "competing output");
    await runAttempt({ runner: { run: vi.fn() } });
    rmSync(outputPath);
    access.encodeJobs.requeue(job.id);

    symlinkSync(sourcePath, outputPath);
    await runAttempt({ runner: { run: vi.fn() } });
    rmSync(outputPath);
    access.encodeJobs.requeue(job.id);

    await runAttempt({
      runner: {
        run: vi.fn(async ({ outputPath: partialPath }) => {
          writeFileSync(partialPath, "invalid output", { flag: "wx" });
        }),
      },
      outputValidator: {
        prepareAndValidate: vi.fn(async () => {
          throw new EncodeOutputValidationError(
            `${sensitiveValues.slice(2).join(" ")} failed bounded decode`,
            { kind: "validation_check", check: "video_decode" },
          );
        }),
      },
    });
    access.encodeJobs.requeue(job.id);

    await runAttempt({
      runner: {
        run: vi.fn(async () => {
          throw new Error(sensitiveValues.slice(2).join(" "));
        }),
      },
    });

    const dashboard = await readDashboard(access);
    const investigations = encodeJobById(
      dashboard.snapshot,
      job.id,
    )!.investigations!;
    expect(new Set(investigations.map(({ reasonCode }) => reasonCode))).toEqual(
      new Set([
        "encode.input_unavailable",
        "encode.invalid_configuration",
        "encode.output_conflict",
        "encode.unsafe_output_state",
        "encode.output_validation_failed",
        "encode.unknown_failure",
      ]),
    );
    const renderedInvestigations = investigations.map((investigation) =>
      renderToStaticMarkup(
        <InvestigationPanel
          investigation={investigation}
          investigations={investigations}
          returnFocusTo={null}
          onClose={() => undefined}
        />,
      )
    ).join("\n");
    const copiedReports = investigations.map(investigationReport).join("\n");
    const exposedText = [
      JSON.stringify(dashboard.snapshot),
      renderedInvestigations,
      copiedReports,
    ].join("\n");
    for (const sensitiveValue of sensitiveValues) {
      expect(exposedText).not.toContain(sensitiveValue);
    }
    expect(renderedInvestigations).toContain("Bounded video decode");
    expect(copiedReports).toContain("Validation check: Bounded video decode");
  });

  it("presents bounded watchable-salvage evidence after unused-space validation", async () => {
    const root = mkdtempSync(join(tmpdir(), "rip-dvd-salvage-workflow-"));
    temporaryDirectories.push(root);
    const originalsLibraryPath = join(root, "originals");
    mkdirSync(originalsLibraryPath);
    const access = createLegacySidecarDataAccess({
      databasePath: join(root, "rip-dvd.sqlite"),
      originalsLibraryPath,
    });
    openAccess.push(access);
    const fingerprint = `dvdmeta-sha256:${"6".repeat(64)}`;
    const scanData = {
      schemaVersion: 2 as const,
      contentId: fingerprint,
      titles: [{
        number: 1,
        durationSeconds: 3_600,
        chapters: 10,
        audioStreams: [],
        subtitles: [],
      }],
    };
    const discoveredDrive = {
      devicePath: "/dev/sr0",
      displayName: "Salvage Optical Drive",
      serialNumber: "SALVAGE-WORKFLOW-001",
    };
    const hardware: OpticalDriveHardware = {
      discover: vi.fn().mockResolvedValue([discoveredDrive]),
      bindOpticalDrive: vi.fn(async (drive, signal) => {
        signal.throwIfAborted();
        return { deviceInstanceToken: "salvage-workflow-device", drive };
      }),
      confirmOpticalDrive: vi.fn(async (_binding, signal) => {
        signal.throwIfAborted();
      }),
      observeMedia: vi.fn().mockResolvedValue({
        mediaGeneration: "salvage-generation",
        capacityBytes: 4_096,
      }),
      observeMediaGeneration: vi.fn().mockResolvedValue("salvage-generation"),
      scanDvd: vi.fn().mockResolvedValue({
        fingerprint,
        scanData,
        sizeBytes: 4_096,
        volumeLabel: "SALVAGE_DISC",
      }),
    };
    const signal = new AbortController().signal;
    await pollArchiveWorker({
      access,
      configuredDevicePath: "/dev/sr0",
      hardware,
      log: vi.fn(),
      signal,
    });
    const disc = access.catalog.listDetectedDiscs()[0]!;
    access.archiveRequests.create({ detectedDiscId: disc.id });
    const rescuedImage = Buffer.alloc(4_096, 7);
    rescuedImage.fill(0, 2_048);

    await pollArchiveWorker({
      access,
      configuredDevicePath: "/dev/sr0",
      copyRunner: {
        copy: vi.fn(async ({ outputPath, sizeBytes }) => {
          writeFileSync(outputPath, rescuedImage);
          return createDamagedDvdRecoveryResult(sizeBytes, [
            { startLba: 1, sectorCount: 1 },
          ]);
        }),
        isActive: () => false,
        withDeviceInactive: vi.fn(async (_path, mutation) => mutation()),
        waitForInactive: vi.fn(async () => undefined),
      },
      hardware,
      log: vi.fn(),
      originalsLibraryPath,
      salvageValidator: {
        validate: vi.fn().mockResolvedValue({
          badSectorCountsByTitle: [],
          outcome: "accepted",
        }),
      },
      signal,
      workerId: "salvage-workflow-worker",
    });

    expect(access.archiveJobs.list(["failed"])).toEqual([]);
    const dashboard = await readDashboard(access);
    expect(JSON.stringify(dashboard.snapshot)).not.toContain(originalsLibraryPath);
    const archive = access.catalog.listOriginalDiscArchives()[0]!;
    const response = await readArchiveReviewRoute(
      new Request(`${trustedOrigin}/api/archive-reviews/${archive.id}`),
      { view: "show", id: archive.id },
      () => access,
    );
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review.archive).toMatchObject({ id: archive.id, integrity: "watchable_salvage" });
    expect(archive).toMatchObject({
      badSectorCount: 1,
      badAreaCount: 1,
      badSectorRanges: [{ startLba: 1, sectorCount: 1 }],
    });
    expect(JSON.stringify(review)).not.toContain(originalsLibraryPath);
  });

  it.each([
    ["filesystem_metadata", "filesystem metadata"],
    ["directory_data", "filesystem directory data"],
    ["ifo", "DVD IFO data"],
    ["bup", "DVD backup data"],
    ["menu", "DVD menu data"],
    ["navigation", "DVD navigation data"],
    ["referenced_content", "referenced DVD content"],
    ["ambiguous", "an ambiguous DVD region"],
    ["unmappable", "an unmappable DVD region"],
    ["decoder_stream", "a missing decoded audio or video stream"],
    ["decoder_duration", "an incomplete decoded title duration"],
    [
      "decoder_rate",
      "decoding failures beyond the automatic salvage policy limit",
    ],
    ["decoder_incomplete", "incomplete DVD title traversal"],
  ] as const)(
    "presents path-free retained-salvage evidence after %s rejection",
    async (reason, description) => {
      const root = mkdtempSync(join(tmpdir(), "rip-dvd-salvage-rejected-"));
      temporaryDirectories.push(root);
      const originalsLibraryPath = join(root, "originals");
      mkdirSync(originalsLibraryPath);
      const access = createLegacySidecarDataAccess({
        databasePath: join(root, "rip-dvd.sqlite"),
        originalsLibraryPath,
      });
      openAccess.push(access);
      const fingerprint = `dvdmeta-sha256:${"7".repeat(64)}`;
      const scanData = {
        schemaVersion: 2 as const,
        contentId: fingerprint,
        titles: [{
          number: 1,
          durationSeconds: 3_600,
          chapters: 10,
          audioStreams: [],
          subtitles: [],
        }],
      };
      const discoveredDrive = {
        devicePath: "/dev/sr0",
        displayName: "Rejected Salvage Drive",
        serialNumber: "SALVAGE-REJECTED-001",
      };
      const hardware: OpticalDriveHardware = {
        discover: vi.fn().mockResolvedValue([discoveredDrive]),
        bindOpticalDrive: vi.fn(async (drive, signal) => {
          signal.throwIfAborted();
          return { deviceInstanceToken: "salvage-rejected-device", drive };
        }),
        confirmOpticalDrive: vi.fn(async (_binding, signal) => {
          signal.throwIfAborted();
        }),
        observeMedia: vi.fn().mockResolvedValue({
          mediaGeneration: "salvage-rejected-generation",
          capacityBytes: 4_096,
        }),
        observeMediaGeneration: vi.fn().mockResolvedValue(
          "salvage-rejected-generation",
        ),
        scanDvd: vi.fn().mockResolvedValue({
          fingerprint,
          scanData,
          sizeBytes: 4_096,
          volumeLabel: "REJECTED_SALVAGE",
        }),
      };
      const signal = new AbortController().signal;
      await pollArchiveWorker({
        access,
        configuredDevicePath: "/dev/sr0",
        hardware,
        log: vi.fn(),
        signal,
      });
      const disc = access.catalog.listDetectedDiscs()[0]!;
      const request = access.archiveRequests.create({
        detectedDiscId: disc.id,
      });
      const rescuedImage = Buffer.alloc(4_096, 0);
      let rescuedPartialPath: string | undefined;

      await pollArchiveWorker({
        access,
        configuredDevicePath: "/dev/sr0",
        copyRunner: {
          copy: vi.fn(async ({ outputPath, sizeBytes }) => {
            rescuedPartialPath = outputPath;
            writeFileSync(outputPath, rescuedImage);
            return createDamagedDvdRecoveryResult(sizeBytes, [
              { startLba: 1, sectorCount: 1 },
            ]);
          }),
          isActive: () => false,
          withDeviceInactive: vi.fn(async (_path, mutation) => mutation()),
          waitForInactive: vi.fn(async () => undefined),
        },
        hardware,
        log: vi.fn(),
        originalsLibraryPath,
        salvageValidator: {
          validate: vi.fn().mockResolvedValue({ outcome: "rejected", reason }),
        },
        signal,
        workerId: `salvage-rejected-${reason}`,
      });

      expect(access.archiveRequests.list(["needs_attention"])).toEqual([
        expect.objectContaining({ id: request.id }),
      ]);
      expect(access.catalog.listOriginalDiscArchives()).toEqual([]);
      const rescuePaths = dvdRescueWorkspacePaths(
        realpathSync(originalsLibraryPath),
        request.id,
      );
      expect(existsSync(rescuedPartialPath!)).toBe(false);
      expect(existsSync(`${rescuedPartialPath}.failed`)).toBe(false);
      expect(readFileSync(rescuePaths.imagePath)).toEqual(rescuedImage);
      expect(existsSync(rescuePaths.mapPath)).toBe(true);
      const dashboard = await readDashboard(access);
      expect(dashboard.html).toContain(
        `Automatic salvage validation rejected damage to ${description}`,
      );
      expect(JSON.stringify(dashboard.snapshot)).not.toContain(
        originalsLibraryPath,
      );
    },
  );
});
