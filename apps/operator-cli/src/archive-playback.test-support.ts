import { join } from "node:path";

import { createCleanReadArchiveIntegrityEvidence, createCorrectedDvdArchiveBoundaryEvidence, DVD_STRUCTURAL_CHECK_KINDS, type DvdTitleIdentityObservation, type DvdTitleIdentityObservationInput } from "@rip-dvd/data-access";
import { createArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { withEvidenceGuardsDisabled, writeCommittedArchiveEvidence } from "./archive-evidence.test-support.js";
import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";
import type { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

export function seedArchivePlayback(cli: ReturnType<typeof createOperatorWorkflowFixture>) {
  const access = cli.openAccess();
  const movie = seedMovie(access, "Synthetic Playback Feature");
  async function saveArchive(corrected = false) {
    const submitted = await cli.run(["submit-archive-request", "--key", "synthetic-playback-archive",
      "--detected-disc-id", movie.disc.id]);
    if (submitted.exitCode !== 0) throw new Error(JSON.stringify(submitted.result));
    const claim = access.archiveJobs.startForInspection(movie.inspection.id, "synthetic-worker")!;
    const normalBoundary = createNormalDvdArchiveBoundaryEvidenceForTest(4096);
    const boundaryEvidence = corrected ? createCorrectedDvdArchiveBoundaryEvidence({
      reportedSizeBytes: 4096, publishedSizeBytes: 2048, firstExcludedLba: 1, maximumReferencedLba: 0,
      outOfRangeEvidence: normalBoundary.endpointProof.outOfRangeEvidence,
    }) : normalBoundary;
    const job = access.archiveJobs.publish(claim, {
      archivePath: join(cli.originalsLibraryPath, "synthetic-playback.iso"),
      sizeBytes: boundaryEvidence.publishedSizeBytes,
      boundaryEvidence,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    return access.catalog.listOriginalDiscArchives({ ids: [job.originalDiscArchiveId!] })[0]!;
  }
  return { access, movie, saveArchive };
}

export async function seedCheckpointPlayback(cli: ReturnType<typeof createOperatorWorkflowFixture>, {
  withExtra = false, corrected = false,
}: { withExtra?: boolean; corrected?: boolean } = {}) {
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive(corrected);
    const extra = withExtra ? access.catalog.createMediaItem({
      kind: "bonus_feature", title: "Synthetic Second Title", parentId: movie.movie.id,
    }) : null;
    const catalog = access.discCatalog.read(movie.id);
    const [first, second] = catalog.layout!.titles;
    const completed = (extra ? access.discCatalog.save({
      discRecordId: movie.id, kind: "movie", intent: "complete", expected: catalog.expected,
      mutationKey: "synthetic-checkpoint-catalog", subject: { mediaItemId: movie.movie.id }, edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: first!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: { kind: "whole_title", layoutTitleId: second!.layoutTitleId },
          target: { mediaItemId: extra.id } },
      ],
    }) : movie.complete("complete", "synthetic-checkpoint-catalog")).completed!;
    const ownership = createArchiveImageOwnership({ authorityRootPath: cli.originalsLibraryPath });
    const { manifest } = await writeCommittedArchiveEvidence(cli, {
      archive, ownership, corrected,
      ranges: corrected ? [] : [{ startLba: 1, sectorCount: 1, classification: "skipped_untested" }],
      existingPublication: { fixtureId: "synthetic-playback-checkpoint",
        marker: corrected ? {} : { archiveRecovery: { id: "synthetic-playback-recovery" } },
      },
    });
    // The synthetic publication fixture creates a stand-in inspection. Attach
    // the saved source job to the actual inspected layout used by this fixture.
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare("UPDATE archive_jobs SET disc_inspection_id = ? WHERE id = ?")
        .run(movie.inspection.id, manifest.sourceArchiveJobId);
    });
    const recordObservations = (observations: DvdTitleIdentityObservationInput[]) => {
      const header = access.catalog.findDvdArchiveEvidenceHeader(archive.id)!;
      return access.catalog.recordDvdTitleIdentityObservations({
        originalDiscArchiveId: archive.id,
        checkpoint: {
          manifestId: header.currentManifestId, manifestRevision: header.currentManifestRevision,
          manifestDigest: header.currentManifestDigest,
        }, observations,
      });
    };
    const observation = (displayTitleNumber: number, cellId = 1): DvdTitleIdentityObservationInput => ({
      displayTitleNumber, selectedPath: [{ programNumber: 1, cellNumber: 1, vobId: 1, cellId }],
      navigation: { videoTitleSetNumber: 1, titleSetTitleNumber: 1, programChainNumber: 1 },
      angleNumber: 1, angleCount: 1, chapterStart: 1, chapterEnd: 2, chapterCount: 2,
      sourceExtents: [{ startLba: 0, sectorCount: withExtra ? 2 : 1 }],
    });
    const recordStructure = () => access.assessDvdStructure(archive.id, ownership, async () => ({
      outcome: "completed",
      findings: DVD_STRUCTURAL_CHECK_KINDS.map((checkKind) => ({
        checkKind, policyVersion: "synthetic-structure-v1", testedExtent: { startLba: 0, endLbaExclusive: 1, observedSectorCount: 1 },
        outcome: "valid", reason: null, evidenceReference: "synthetic-navigation-sector",
      })),
    }));
    const recordDamage = (...observations: DvdTitleIdentityObservation[]) =>
      access.assessDvdTitleDamage(archive.id, ownership, async () => observations.map((observed) => ({
          titleIdentityObservationId: observed.id,
          sourceReferences: [
            { kind: "navigation", startLba: 0, sectorCount: 1 },
            ...(withExtra ? [{ kind: "multiplexed_content" as const, startLba: 1, sectorCount: 1 }] : []),
          ],
          mappingCoverage: { state: "complete", policyVersion: "synthetic-title-map-v1", unknownReasons: [] },
          timingEvidence: { policyVersion: "dvd-title-damage-timing-v1", occurrences: [{
            playbackOccurrence: 1, spans: [], unknownReasons: [{ code: "TIMING_UNAVAILABLE", message: "No synthetic playback timing." }],
          }] },
      })));
    return { access, archive, completed, manifest, movie, extra, recordDamage, recordStructure, recordObservations, observation };
  } catch (error) {
    access.close();
    throw error;
  }
}
