import { join } from "node:path";

import { createCleanReadArchiveIntegrityEvidence, createCorrectedDvdArchiveBoundaryEvidence, DVD_STRUCTURAL_CHECK_KINDS, type DvdTitleIdentityObservation, type DataAccess, type OriginalDiscArchiveId, type DvdTitleIdentityObservationInput } from "@rip-dvd/data-access";
import { createArchiveImageOwnership } from "@rip-dvd/worker-runtime";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";

import { withEvidenceGuardsDisabled, writeCommittedArchiveEvidence } from "./archive-evidence.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { seedMovie } from "./disc-catalog-lifecycle.test-support.js";
import type { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

export function seedArchivePlayback(cli: ReturnType<typeof createOperatorWorkflowFixture>, suffix = "") {
  const access = cli.openAccess();
  const movie = seedMovie(access, `Synthetic Playback Feature${suffix}`);
  async function saveArchive(corrected = false) {
    const submitted = await cli.run(["submit-archive-request", "--key", `synthetic-playback-archive${suffix}`,
      "--detected-disc-id", movie.disc.id]);
    if (submitted.exitCode !== 0) throw new Error(JSON.stringify(submitted.result));
    const claim = access.archiveJobs.startForInspection(movie.inspection.id, "synthetic-worker")!;
    const normalBoundary = createNormalDvdArchiveBoundaryEvidenceForTest(4096);
    const boundaryEvidence = corrected ? createCorrectedDvdArchiveBoundaryEvidence({
      reportedSizeBytes: 4096, publishedSizeBytes: 2048, firstExcludedLba: 1, maximumReferencedLba: 0,
      outOfRangeEvidence: normalBoundary.endpointProof.outOfRangeEvidence,
    }) : normalBoundary;
    const job = access.archiveJobs.publish(claim, {
      archivePath: join(cli.originalsLibraryPath, `synthetic-playback${suffix}.iso`),
      sizeBytes: boundaryEvidence.publishedSizeBytes,
      boundaryEvidence,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
    });
    return access.catalog.listOriginalDiscArchives({ ids: [job.originalDiscArchiveId!] })[0]!;
  }
  return { access, movie, saveArchive };
}

export async function seedCheckpointPlayback(cli: ReturnType<typeof createOperatorWorkflowFixture>, {
  withExtra = false, corrected = false, twoMainFeatures = false,
}: { withExtra?: boolean; corrected?: boolean; twoMainFeatures?: boolean } = {}) {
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
        twoMainFeatures ? { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: second!.layoutTitleId },
          target: { identifiedMovie: true } } : { action: "map", role: "bonus_feature",
          source: { kind: "whole_title", layoutTitleId: second!.layoutTitleId }, target: { mediaItemId: extra.id } },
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
          sourceReferences: observed.sourceExtents.map((range) => ({
            kind: range.startLba === 0 ? "navigation" : "multiplexed_content", ...range,
          })),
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

export async function seedArchiveDamageReview(cli: ReturnType<typeof createOperatorWorkflowFixture>, {
  legacyMainFeature = false, legacyExtra = false, distinctTitleExtents = false, twoMainFeatures = false,
} = {}) {
  const fixture = await seedCheckpointPlayback(cli, { withExtra: true, twoMainFeatures });
  const { access, archive, movie, observation, recordObservations, recordStructure, recordDamage } = fixture;
  try {
    const selection = legacyMainFeature ? access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "main_feature" }, mediaItemId: movie.movie.id }) : null;
    const extraSelection = legacyExtra ? access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 2 }, mediaItemId: fixture.extra!.id }) : null;
    const observations = [observation(1), observation(2, 2)];
    const { items } = recordObservations(distinctTitleExtents ? observations.map((path) => ({
      ...path, sourceExtents: [{ startLba: path.displayTitleNumber - 1, sectorCount: 1 }],
    })) : observations);
    await recordStructure();
    withEvidenceGuardsDisabled(cli.databasePath, (db) => {
      db.prepare(`UPDATE archive_recoveries SET status = 'stopped', stop_operation_id = 'synthetic-stop',
        stop_requested_at = updated_at, stopped_at = updated_at WHERE original_disc_archive_id = ?`).run(archive.id);
    });
    const assessment = await recordDamage(...items.map((item) => item.observation));
    if (!assessment) throw new Error("Expected a synthetic Title Damage Assessment");
    return { ...fixture, items, selection, extraSelection, assessment };
  } catch (error) {
    access.close();
    throw error;
  }
}

export async function seedReviewedMovieEncoding(cli: ReturnType<typeof createOperatorWorkflowFixture>, suffix = "") {
  const { access, movie, saveArchive } = seedArchivePlayback(cli, suffix);
  try {
    const archive = await saveArchive();
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 },
    });
    access.catalog.completeCatalogReview(
      archive.id, access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!.updatedAt,
      "reviewed_with_selections",
    );
    const completed = movie.complete("complete", `synthetic-reviewed-encoding-catalog${suffix}`).completed!;
    const binding = access.archivePlayback.read(archive.id).items[0]!;
    const profile = access.encodingProfiles.create({
      key: `synthetic-reviewed-dvd${suffix}`, displayName: "Synthetic DVD", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const pair = { bindingId: binding.id, completedRevisionId: completed.id };
    return { access, archive, movie, selection, completed, profile, pair, pairArgs: encodePairArgs(pair) };
  } catch (error) {
    access.close();
    throw error;
  }
}

export function encodePairArgs(pair: { bindingId: string; completedRevisionId: string }) {
  return ["--binding-id", pair.bindingId, "--completed-revision-id", pair.completedRevisionId];
}

export async function seedBoundCheckpointEncoding(cli: ReturnType<typeof createOperatorWorkflowFixture>) {
  const seeded = await seedCheckpointPlayback(cli);
  try {
    const { access, archive, completed, observation, recordObservations, recordStructure, recordDamage } = seeded;
    const original = recordObservations([observation(1)]).items[0]!.observation;
    await recordStructure();
    await recordDamage(original);
    const binding = access.archivePlayback.read(archive.id).items[0]!;
    const profile = access.encodingProfiles.create({
      key: "synthetic-checkpoint-encoding", displayName: "Synthetic checkpoint", mediaDomain: "dvd_video",
      settings: { preset: "Fast 480p30" },
    });
    const pair = { bindingId: binding.id, completedRevisionId: completed.id };
    return { ...seeded, archive: access.catalog.listOriginalDiscArchives({ ids: [archive.id] })[0]!,
      original, profile, pair, pairArgs: encodePairArgs(pair) };
  } catch (error) {
    seeded.access.close();
    throw error;
  }
}

export async function correctMoviePlayback(
  cli: ReturnType<typeof createOperatorWorkflowFixture>,
  seeded: Awaited<ReturnType<typeof seedReviewedMovieEncoding>>,
) {
  const { access, movie, archive, completed, pair } = seeded;
  const catalog = access.discCatalog.read(movie.id);
  const draft = catalog.draft ? catalog : access.discCatalog.reopen({
    discRecordId: movie.id, mutationKey: "synthetic-encoding-correction-draft",
    completedRevisionId: pair.completedRevisionId, expected: catalog.expected,
  });
  const [first, second] = draft.layout!.titles;
  const correction = {
    kind: "movie", intent: "complete", expected: draft.expected,
    subject: { mediaItemId: completed.subjectId },
    edits: [
      { action: "remove_disposition", layoutTitleId: first!.layoutTitleId },
      { action: "dismiss", layoutTitleId: first!.layoutTitleId, reason: "Synthetic alternate cut" },
      { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: second!.layoutTitleId },
        target: { identifiedMovie: true } },
    ],
  } as const;
  const preview = await cli.run(["disc-catalog", "preview", movie.id, "--json", JSON.stringify(correction)]);
  if (preview.exitCode !== 0) throw new Error(JSON.stringify(preview.result));
  const { previewToken } = preview.result as { previewToken: string };
  access.discCatalog.save({ ...correction, discRecordId: movie.id,
    mutationKey: "synthetic-encoding-correction", acknowledge: true, previewToken });
  const source = access.archivePlayback.read(archive.id);
  return { bindingId: source.items[0]!.id, completedRevisionId: source.expected.completedRevisionId! };
}

export function retainReviewedEncodingPath(seeded: Awaited<ReturnType<typeof seedReviewedMovieEncoding>>) {
  const { access, archive } = seeded;
  const { expected, items: [binding] } = access.archivePlayback.read(archive.id);
  const input = { action: "bind_playback" as const, expected, mappingId: binding!.mapping.mappingId, playback: binding!.playback! };
  const { previewToken } = access.archivePlayback.preview(archive.id, input);
  access.archivePlayback.commit(archive.id, input, "synthetic-retain-before-injected-checkpoint", previewToken!);
}

export async function saveFreshSource(
  cli: ReturnType<typeof createOperatorWorkflowFixture>,
  access: DataAccess,
  sourceId: OriginalDiscArchiveId,
) {
  const source = access.catalog.listOriginalDiscArchives({ ids: [sourceId] })[0]!;
  const submitted = await cli.run(["request-rearchive", "--key", "synthetic-fresh-request", "--source-archive-id", sourceId]);
  if (submitted.exitCode !== 0) throw new Error(JSON.stringify(submitted.result));
  const { inspection } = inspectSyntheticDvd(access, {
    driveName: "fresh-source", volumeLabel: "Synthetic Playback Feature", titleDurationsSeconds: [2500, 45],
    fingerprint: source.fingerprint,
  });
  const claim = access.archiveJobs.startForInspection(inspection.id, "synthetic-rearchive-worker")!;
  const job = access.archiveJobs.publish(claim, {
    archivePath: join(cli.originalsLibraryPath, "synthetic-fresh.iso"),
    sizeBytes: 4096, boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-policy-v1"),
  });
  return job.originalDiscArchiveId!;
}
