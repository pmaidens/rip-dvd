import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ConsistentReadAccess,
  type DataAccess,
  type FilesystemVerificationTargetReference,
  type OriginalDiscArchiveId,
} from "@rip-dvd/data-access";
import {
  createLegacySidecarDataAccess,
  type LegacySidecarDataAccess,
} from "@rip-dvd/data-access/legacy-sidecars";
import { afterEach } from "vitest";

type SnapshotOverrides = {
  dvdTitleDamageAssessments?: Partial<
    ConsistentReadAccess["dvdTitleDamageAssessments"]
  >;
  dvdStructuralAssessments?: Partial<
    ConsistentReadAccess["dvdStructuralAssessments"]
  >;
  dvdRecoveryStorage?: Partial<ConsistentReadAccess["dvdRecoveryStorage"]>;
  dvdRecoveryReconciliations?: Partial<
    ConsistentReadAccess["dvdRecoveryReconciliations"]
  >;
  catalog?: Partial<ConsistentReadAccess["catalog"]>;
  encodingProfiles?: Partial<ConsistentReadAccess["encodingProfiles"]>;
  discInspections?: Partial<ConsistentReadAccess["discInspections"]>;
  archiveRequests?: Partial<ConsistentReadAccess["archiveRequests"]>;
  archiveJobs?: Partial<ConsistentReadAccess["archiveJobs"]>;
  encodeJobs?: Partial<ConsistentReadAccess["encodeJobs"]>;
  workerIncidents?: Partial<ConsistentReadAccess["workerIncidents"]>;
  filesystemVerification?: Partial<ConsistentReadAccess["filesystemVerification"]>;
  archiveAudits?: Partial<ConsistentReadAccess["archiveAudits"]>;
};

let verificationInvocation = 0;

export async function executeFilesystemVerificationForTest(
  access: DataAccess,
  target: FilesystemVerificationTargetReference,
): Promise<void> {
  const run = access.filesystemVerification.submit({
    mutationKey: `web-verification-test-${verificationInvocation++}`,
    ...target,
  });
  const claim = access.filesystemVerification.claimNext();
  if (claim?.id !== run.id) throw new Error("Expected queued filesystem verification");
  await access.filesystemVerification.execute(claim);
}

export function completeCatalogReview(
  access: DataAccess,
  archiveId: OriginalDiscArchiveId,
) {
  const archive = access.catalog.listOriginalDiscArchives({
    ids: [archiveId],
  })[0]!;
  return access.catalog.completeCatalogReview(
    archiveId,
    archive.updatedAt,
    "reviewed_with_selections",
  );
}

export function withSnapshotOverrides(
  access: DataAccess,
  overrides: SnapshotOverrides,
): DataAccess {
  return {
    ...access,
    readConsistentSnapshot(read) {
      return access.readConsistentSnapshot((snapshotAccess) =>
        read({
          legacyCatalogHistory: snapshotAccess.legacyCatalogHistory,
          discCatalog: snapshotAccess.discCatalog,
          archivePlayback: snapshotAccess.archivePlayback,
          archiveReviewRearchive: snapshotAccess.archiveReviewRearchive,
          archiveReviewCompletion: snapshotAccess.archiveReviewCompletion,
          savedDvdRescue: snapshotAccess.savedDvdRescue,
          seasonWorkspace: snapshotAccess.seasonWorkspace,
          discIdentification: snapshotAccess.discIdentification,
          opticalDriveOrder: snapshotAccess.opticalDriveOrder,
          browserRenditions: snapshotAccess.browserRenditions,
          damagePreviews: snapshotAccess.damagePreviews,
          dvdDiscVerifications: snapshotAccess.dvdDiscVerifications,
          dvdRecoveryHandoffs: snapshotAccess.dvdRecoveryHandoffs,
          dvdTitleDamageAssessments: {
            ...snapshotAccess.dvdTitleDamageAssessments,
            ...overrides.dvdTitleDamageAssessments,
          },
          dvdStructuralAssessments: {
            ...snapshotAccess.dvdStructuralAssessments,
            ...overrides.dvdStructuralAssessments,
          },
          dvdRecoveryStorage: {
            ...snapshotAccess.dvdRecoveryStorage,
            ...overrides.dvdRecoveryStorage,
          },
          dvdRecoveryReconciliations: {
            ...snapshotAccess.dvdRecoveryReconciliations,
            ...overrides.dvdRecoveryReconciliations,
          },
          catalog: {
            ...snapshotAccess.catalog,
            ...overrides.catalog,
          },
          encodingProfiles: {
            ...snapshotAccess.encodingProfiles,
            ...overrides.encodingProfiles,
          },
          discInspections: {
            ...snapshotAccess.discInspections,
            ...overrides.discInspections,
          },
          archiveRequests: {
            ...snapshotAccess.archiveRequests,
            ...overrides.archiveRequests,
          },
          archiveJobs: {
            ...snapshotAccess.archiveJobs,
            ...overrides.archiveJobs,
          },
          encodeJobs: {
            ...snapshotAccess.encodeJobs,
            ...overrides.encodeJobs,
          },
          workerIncidents: {
            ...snapshotAccess.workerIncidents,
            ...overrides.workerIncidents,
          },
          filesystemVerification: {
            ...snapshotAccess.filesystemVerification,
            ...overrides.filesystemVerification,
          },
          archiveAudits: {
            ...snapshotAccess.archiveAudits,
            ...overrides.archiveAudits,
          },
        }),
      );
    },
  };
}

export function useDataAccessFixture(): {
  create(): LegacySidecarDataAccess;
  createWithDatabasePath(): {
    access: LegacySidecarDataAccess;
    databasePath: string;
  };
  createPair(): [LegacySidecarDataAccess, LegacySidecarDataAccess];
} {
  const temporaryDirectories: string[] = [];
  const openDataAccess: LegacySidecarDataAccess[] = [];

  afterEach(() => {
    for (const access of openDataAccess.splice(0)) {
      access.close();
    }
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  return {
    create() {
      const directory = mkdtempSync(join(tmpdir(), "rip-dvd-dashboard-"));
      temporaryDirectories.push(directory);
      const access = createLegacySidecarDataAccess({
        databasePath: join(directory, "test.sqlite"),
      });
      openDataAccess.push(access);
      return access;
    },
    createWithDatabasePath() {
      const directory = mkdtempSync(join(tmpdir(), "rip-dvd-dashboard-"));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, "test.sqlite");
      const access = createLegacySidecarDataAccess({ databasePath });
      openDataAccess.push(access);
      return { access, databasePath };
    },
    createPair() {
      const directory = mkdtempSync(join(tmpdir(), "rip-dvd-dashboard-"));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, "test.sqlite");
      const pair: [LegacySidecarDataAccess, LegacySidecarDataAccess] = [
        createLegacySidecarDataAccess({ databasePath }),
        createLegacySidecarDataAccess({ databasePath }),
      ];
      openDataAccess.push(...pair);
      return pair;
    },
  };
}
