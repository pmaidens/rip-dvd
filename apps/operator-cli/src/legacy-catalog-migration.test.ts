import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCleanReadArchiveIntegrityEvidence, encodeOutputFilesystemIdentity,
  type LegacyCatalogMigrationUnit, type OriginalDiscArchiveId } from "@rip-dvd/data-access";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it } from "vitest";

import { seedArchivePlayback, seedCheckpointPlayback } from "./archive-playback.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

it("reviews, stages and resumes an exact migration unit through the JSON CLI", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const selection = access.catalog.createDiscSelection({
      originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 1 },
    });
    const plan = () => cli.run(["legacy-catalog-migration", "plan"]);
    const reviewed = await plan();
    expect(reviewed).toMatchObject({ exitCode: 0, result: { schemaVersion: 1, units: [{
      applied: false,
      selections: [{ selectionId: selection.id, status: "linked", playback: {
        titleNumber: 1, chapterStart: 1, chapterEnd: 1, effectiveAngle: 1,
      } }],
      eligibility: [{ archiveId: archive.id, replacement: "cataloging_incomplete" }],
    }] } });
    expect(access.discCatalog.read(movie.id).draft).toBeNull();
    const unit = (reviewed.result as { units: unknown[] }).units[0];
    const apply = () => cli.run(["legacy-catalog-migration", "apply", "--json", JSON.stringify(unit)]);
    const applied = await apply();
    expect(applied).toMatchObject({ exitCode: 0, result: { unit: { key: expect.any(String), applied: true } } });
    const staged = access.discCatalog.read(movie.id);
    expect(staged).toMatchObject({ completed: null, draft: { dispositions: [{ mediaItemId: movie.movie.id }] } });
    expect(await apply()).toEqual(applied);
    expect((await plan()).result).toEqual({ schemaVersion: 1, units: [(applied.result as { unit: unknown }).unit] });
    expect(access.discCatalog.read(movie.id)).toEqual(staged);
  } finally {
    access.close();
    cli.dispose();
  }
});

type Fixture = ReturnType<typeof createOperatorWorkflowFixture>;
type Unit = LegacyCatalogMigrationUnit & { applied: boolean };

async function planFrom(cli: Fixture) {
  const plan = await cli.run(["legacy-catalog-migration", "plan"]);
  expect(plan.exitCode).toBe(0);
  return (plan.result as { units: Unit[] }).units;
}

function applyUnit(cli: Fixture, unit: Unit) {
  return cli.run(["legacy-catalog-migration", "apply", "--stdin"], null, JSON.stringify(unit));
}

function inspectSql<T>(path: string, read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(path);
  try { return read(db); } finally { db.close(); }
}

function legacyEvidence(path: string) {
  return inspectSql(path, (db) => {
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const tables = [
      "original_disc_archives", "detected_discs", "disc_selections", "disc_selection_supersessions", "media_items",
      "archive_requests", "archive_jobs", "dvd_archive_evidence_headers", "dvd_archive_evidence_manifests",
      "catalog_review_evidence_choices", "dvd_title_damage_decisions", "dvd_structural_assessments", "mutation_invocations",
      "encode_jobs", "encode_claim_snapshots", "encode_output_validations", "retained_encode_outputs",
    ];
    return tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  });
}

it("rehearses interruption and resume on copied legacy evidence with conflicted, proved and incomparable selections", async () => {
  const original = createOperatorWorkflowFixture();
  const uninterrupted = createOperatorWorkflowFixture();
  const resumed = createOperatorWorkflowFixture();
  const checkpointed = await seedCheckpointPlayback(original, { corrected: true });
  const access = createLegacySidecarDataAccess({ databasePath: original.databasePath });
  function saveDisc(driveName: string, volumeLabel: string, previous?: OriginalDiscArchiveId) {
    if (previous) access.archiveRequests.submitRearchive({ mutationKey: driveName, sourceArchiveId: previous });
    const { disc, inspection } = inspectSyntheticDvd(access, { driveName, volumeLabel, titleDurationsSeconds: [2400, 500] });
    if (!previous) access.archiveRequests.submit({ detectedDiscId: disc.id, mutationKey: driveName });
    const job = access.archiveJobs.startForInspection(inspection.id, "synthetic-archive-worker")!;
    const published = access.archiveJobs.publish(job, { archivePath: join(original.originalsLibraryPath, `${driveName}.iso`),
      sizeBytes: 4096, boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-copy") });
    return { id: published.originalDiscArchiveId!, discRecordId: inspection.discRecordId };
  }
  const title = (titleNumber: number) => ({ kind: "dvd_title" as const, titleNumber });
  const completeReview = (archiveId: OriginalDiscArchiveId, mutationKey: string) =>
    access.catalog.completeCatalogReviewWithReplacements(archiveId,
      access.catalog.listOriginalDiscArchives({ ids: [archiveId] })[0]!.updatedAt, "reviewed_with_selections", [], { mutationKey });

  try {
    await checkpointed.recordStructure();
    const feature = saveDisc("synthetic-feature-disc", "Synthetic Feature Disc");
    const bonus = saveDisc("synthetic-bonus-disc", "Synthetic Bonus Disc");
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Collection Feature" });
    const extra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic Package Extra", parentId: movie.id });
    const excerpt = access.catalog.createDiscSelection({ originalDiscArchiveId: feature.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 1 }, label: "Synthetic excerpt" });
    const main = access.catalog.createDiscSelection({ originalDiscArchiveId: feature.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" } });
    const bonusSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: bonus.id, mediaItemId: extra.id,
      sourceIdentity: title(2) });
    completeReview(feature.id, "synthetic-migration-reviewed");
    const profile = access.encodingProfiles.create({ key: "synthetic-migration-profile", displayName: "Synthetic",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    const job = access.encodeJobs.enqueue({ mutationKey: "synthetic-migration-encode", discSelectionId: excerpt.id,
      encodingProfileId: profile.id, outputPath: join(original.mediaLibraryPath, "synthetic-published.mkv") });
    const claim = access.encodeJobs.claimNext("synthetic-worker")!;
    writeFileSync(claim.outputPath, "Synthetic published video");
    const cleanup = access.encodeJobs.registerPartialCleanup(claim, { publicationPending: true });
    const publication = access.encodeJobs.beginPublicationMutation(claim, cleanup);
    const published = access.encodeJobs.completePublishedClaim(claim, publication, () => true, {
      publishedOutputValidation: {
        result: "passed", filesystemIdentity: encodeOutputFilesystemIdentity(lstatSync(claim.outputPath)), completeness: "complete",
      },
    });
    access.encodeJobs.completePartialCleanup(publication);
    const outputDigest = () => createHash("sha256").update(readFileSync(published.outputPath)).digest("hex");
    const outputBefore = outputDigest();

    const show = access.catalog.createMediaItem({ kind: "tv_show", title: "Synthetic Harbour" });
    const season = access.catalog.createMediaItem({ kind: "season", parentId: show.id, seasonNumber: 1, title: "Season 1" });
    const episodes = [1, 2, 3].map((number) => access.catalog.createMediaItem({ kind: "episode", parentId: season.id,
      episodeNumber: number, title: `Synthetic Episode ${number}` }));
    const first = saveDisc("synthetic-tv-first", "Synthetic TV Disc");
    const second = saveDisc("synthetic-tv-second", "Synthetic TV Disc", first.id);
    const tvFirst = access.catalog.createDiscSelection({ originalDiscArchiveId: first.id, mediaItemId: episodes[0]!.id, sourceIdentity: title(1) });
    const tvClear = access.catalog.createDiscSelection({ originalDiscArchiveId: first.id, mediaItemId: episodes[2]!.id, sourceIdentity: title(2) });
    const tvSecond = "synthetic-tv-conflict";
    const rawHash = `sha256:${"e".repeat(64)}`;
    const drive = access.catalog.upsertOpticalDrive({ devicePath: "/dev/synthetic-unproved", isPresent: true });
    const detected = access.catalog.registerDetectedDisc({
      opticalDriveId: drive.id, discKind: "dvd", fingerprint: `dvdmeta-sha256:${"e".repeat(64)}`,
    });
    access.catalog.updateDetectedDiscStatus(detected.id, "scanned");
    access.catalog.updateDetectedDiscStatus(detected.id, "approved");
    const incomparable = access.catalog.createOriginalDiscArchive({ detectedDiscId: detected.id, discKind: "dvd", archiveFormat: "iso",
      archivePath: join(original.originalsLibraryPath, "synthetic-incomparable.iso"), fingerprint: detected.fingerprint });
    const unknown = access.catalog.createDiscSelection({ originalDiscArchiveId: incomparable.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" } });
    inspectSql(original.databasePath, (db) => {
      db.prepare("UPDATE original_disc_archives SET fingerprint=? WHERE id=?").run(rawHash, incomparable.id);
      db.prepare("UPDATE detected_discs SET fingerprint=? WHERE id=?").run(rawHash, detected.id);
      // Older writers allowed independently selected content on a re-archive.
      db.prepare(`INSERT INTO disc_selections
        (id,original_disc_archive_id,media_item_id,source_key,kind,title_number,created_at,updated_at)
        SELECT ?,?,?,source_key,kind,title_number,created_at,updated_at FROM disc_selections WHERE id=?`)
        .run(tvSecond, second.id, episodes[1]!.id, tvFirst.id);
      db.prepare("VACUUM INTO ?").run(uninterrupted.databasePath);
      db.prepare("VACUUM INTO ?").run(resumed.databasePath);
    });

    const baseline = legacyEvidence(original.databasePath);
    const plan = await planFrom(uninterrupted);
    expect(legacyEvidence(uninterrupted.databasePath)).toEqual(baseline);
    expect(await planFrom(resumed)).toEqual(plan);
    const unitFor = (id: OriginalDiscArchiveId) => plan.find((unit) => unit.archiveIds.includes(id))!;
    const outcomes = plan.flatMap(({ selections }) => selections);
    expect(outcomes).toHaveLength(7);
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ selectionId: excerpt.id, status: "linked", mediaItemId: movie.id,
        playback: expect.objectContaining({ chapterStart: 1, chapterEnd: 1, effectiveAngle: 1 }) }),
      expect.objectContaining({ selectionId: main.id, reason: "unproved_main_feature" }),
      expect.objectContaining({ selectionId: bonusSelection.id, status: "linked", mediaItemId: extra.id }),
      expect.objectContaining({ selectionId: unknown.id, reason: "incomparable_fingerprint" }),
      expect.objectContaining({ selectionId: tvClear.id, status: "linked" }),
      ...[tvFirst.id, tvSecond].map((id) => expect.objectContaining({ selectionId: id, reason: "conflicting_mapping" })),
    ]));
    // The two discs of the synthetic Release keep different Catalogs, while
    // the two archive generations of one TV disc share the same migration unit.
    expect(unitFor(feature.id).discRecordId).not.toBe(unitFor(bonus.id).discRecordId);
    expect(unitFor(first.id)).toEqual(unitFor(second.id));
    expect(unitFor(feature.id).eligibility[0]).toMatchObject({ replacement: "cataloging_incomplete",
      selectionResults: expect.arrayContaining([expect.objectContaining({ selectionId: excerpt.id, legacyEligible: true, replacement: "blocked" })]) });
    expect(unitFor(checkpointed.archive.id).eligibility[0]?.readiness).toMatchObject({ admissionAvailable: false });

    const unit = unitFor(feature.id);
    expect((await applyUnit(resumed, unit)).exitCode).toBe(0);
    const interrupted = unitFor(bonus.id);
    inspectSql(resumed.databasePath, (db) => db.exec(`CREATE TRIGGER synthetic_interrupt
      BEFORE INSERT ON legacy_catalog_migration_receipts BEGIN SELECT RAISE(ABORT, 'Synthetic interruption'); END`));
    expect((await applyUnit(resumed, interrupted)).exitCode).toBe(1);
    const halfApplied = await planFrom(resumed);
    expect(halfApplied.filter(({ applied }) => applied).map(({ key }) => key)).toEqual([unit.key]);
    const inProgress = resumed.openAccess("plan");
    try {
      expect(inProgress.discCatalog.read(bonus.discRecordId!).draft).toBeNull();
      expect(inProgress.discCatalog.readLegacySelection(bonusSelection.id)).toBeNull();
    } finally { inProgress.close(); }
    expect(legacyEvidence(resumed.databasePath)).toEqual(baseline);
    inspectSql(resumed.databasePath, (db) => db.exec("DROP TRIGGER synthetic_interrupt"));
    for (const copy of [uninterrupted, resumed]) {
      for (const reviewed of plan) expect((await applyUnit(copy, reviewed)).exitCode).toBe(0);
      expect(await planFrom(copy)).toEqual(plan.map((item) => ({ ...item, applied: true })));
      expect(legacyEvidence(copy.databasePath)).toEqual(baseline);
      expect(outputDigest()).toBe(outputBefore);
      const history = (collection: string, id: string, archiveId = feature.id) =>
        copy.run(["archive-review", "history", archiveId, "--collection", collection, "--history-id", id]);
      expect(await history("legacy-selections", excerpt.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ selection: { id: excerpt.id, mediaItemId: movie.id }, migration: { status: "linked" }, encodeJobIds: [job.id] }],
      } });
      expect(await history("legacy-selections", unknown.id, incomparable.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ migration: { status: "unresolved", reason: "incomparable_fingerprint" } }],
      } });
      expect(await history("encode-jobs", job.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ job: { id: job.id, discSelectionId: excerpt.id, status: "completed", outputPath: published.outputPath } }],
      } });
      expect(await history("committed-outcomes", "synthetic-migration-reviewed")).toMatchObject({ exitCode: 0, result: {
        items: [{ operation: "catalog_review.complete", outcome: { archive: { id: feature.id, catalogReviewOutcome: "reviewed_with_selections" } } }],
      } });
      expect(await history("committed-outcomes", "synthetic-migration-encode")).toMatchObject({ exitCode: 0, result: {
        items: [{ operation: "encode_job.enqueue", outcome: { id: job.id, status: "queued" } }],
      } });
    }
  } finally {
    checkpointed.access.close();
    access.close();
    original.dispose();
    uninterrupted.dispose();
    resumed.dispose();
  }
});

it("replans a changed pending unit while retaining the receipt for an unrelated unit", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const first = await saveArchive();
    const different = inspectSyntheticDvd(access, { driveName: "synthetic-unrelated", volumeLabel: "Synthetic unrelated" });
    access.archiveRequests.submit({ detectedDiscId: different.disc.id, mutationKey: "synthetic-unrelated" });
    const claim = access.archiveJobs.startForInspection(different.inspection.id, "synthetic-worker")!;
    const unrelated = access.archiveJobs.publish(claim, {
      archivePath: join(cli.originalsLibraryPath, "synthetic-unrelated.iso"), sizeBytes: 4096,
      integrityEvidence: createCleanReadArchiveIntegrityEvidence("synthetic-copy"),
      boundaryEvidence: createNormalDvdArchiveBoundaryEvidenceForTest(4096),
    });
    const before = await planFrom(cli);
    const reviewed = before.find(({ archiveIds }) => archiveIds.includes(first.id))!;
    const unaffected = before.find(({ archiveIds }) => archiveIds.includes(unrelated.originalDiscArchiveId!))!;
    expect((await applyUnit(cli, unaffected)).exitCode).toBe(0);
    access.catalog.createDiscSelection({ originalDiscArchiveId: first.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    expect(await applyUnit(cli, reviewed)).toMatchObject({ exitCode: 2, result: { error: { code: "STALE_CATALOG_REVISION" } } });
    const after = await planFrom(cli);
    const fresh = after.find(({ key }) => key === reviewed.key)!;
    expect(fresh.revision).not.toBe(reviewed.revision);
    expect(after.find(({ key }) => key === unaffected.key)).toEqual({ ...unaffected, applied: true });
    expect((await applyUnit(cli, fresh)).exitCode).toBe(0);
  } finally {
    access.close();
    cli.dispose();
  }
});

it("forecasts the eligible proved binding and preserves the original selection on enqueue", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    movie.complete("complete", "synthetic-migration-completed-catalog");
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    const [updated] = access.catalog.listOriginalDiscArchives({ ids: [archive.id] });
    access.catalog.completeCatalogReview(archive.id, updated!.updatedAt, "reviewed_with_selections");
    const [reviewed] = await planFrom(cli);
    const forecast = reviewed!.eligibility[0]!;
    expect(forecast).toMatchObject({ replacement: "ready", selectionResults: [{ selectionId: selection.id,
      legacyEligible: true, replacement: "ready", bindingId: expect.any(String), reasons: [] }] });
    expect((await applyUnit(cli, reviewed!)).exitCode).toBe(0);
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({ exitCode: 0, result: {
      encodingReadiness: forecast.readiness, binding: { items: [{ id: forecast.selectionResults[0]!.bindingId }] },
    } });
    const profile = access.encodingProfiles.create({ key: "synthetic-forecast", displayName: "Synthetic",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-forecast-encode", "--disc-selection-id", selection.id,
      "--encoding-profile-id", profile.id, "--output-path", join(cli.mediaLibraryPath, "synthetic-forecast.mkv")]))
      .toMatchObject({ exitCode: 0, result: { job: { discSelectionId: selection.id, status: "queued" } } });
  } finally {
    access.close();
    cli.dispose();
  }
});
