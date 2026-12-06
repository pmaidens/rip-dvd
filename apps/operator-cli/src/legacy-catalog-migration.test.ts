import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCleanReadArchiveIntegrityEvidence, encodeOutputFilesystemIdentity,
  type LegacyCatalogMigrationUnit, type OriginalDiscArchiveId } from "@rip-dvd/data-access";
import { createLegacySidecarDataAccess } from "@rip-dvd/data-access/legacy-sidecars";
import { createNormalDvdArchiveBoundaryEvidenceForTest } from "@rip-dvd/data-access/test-support";
import { expect, it } from "vitest";

import { encodePairArgs, seedArchivePlayback, seedCheckpointPlayback } from "./archive-playback.test-support.js";
import { withEvidenceGuardsDisabled } from "./archive-evidence.test-support.js";
import { inspectSyntheticDvd } from "./disc-record.test-support.js";
import { completeSyntheticLegacyReview, createOperatorWorkflowFixture } from "./operator-workflow.test-support.js";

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

    const setFingerprint = (fingerprint: string) => inspectSql(cli.databasePath, (db) =>
      db.prepare("UPDATE original_disc_archives SET fingerprint = ? WHERE id = ?").run(fingerprint, archive.id));
    setFingerprint(`dvdmeta-sha256:${"f".repeat(64)}`);
    const [changed] = await planFrom(cli);
    expect(changed).toMatchObject({ association: "incomparable_fingerprint", applied: false });
    expect((await applyUnit(cli, changed!)).exitCode).toBe(0);
    expect(access.discCatalog.read(movie.id).draft).toBeNull();
    setFingerprint(archive.fingerprint);
    const [restored] = await planFrom(cli);
    expect(restored).toMatchObject({ association: "comparable_fingerprint", applied: false });
    expect(restored?.revision).not.toBe((unit as Unit).revision);
    expect(await apply()).toEqual(applied);
    expect(access.discCatalog.read(movie.id).draft).toBeNull();
    expect((await applyUnit(cli, restored!)).exitCode).toBe(0);
    expect(access.discCatalog.read(movie.id).draft?.dispositions).toEqual(staged.draft?.dispositions);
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

it("does not use an unrelated inspection scan to construct a historical layout", async () => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: movie.movie.id,
      sourceIdentity: { kind: "dvd_title", titleNumber: 1 } });
    inspectSql(cli.databasePath, (db) => {
      db.prepare(`UPDATE disc_inspections SET disc_record_id=NULL, media_capacity_bytes=NULL,
        settling_baseline_capacity_bytes=NULL, stable_observation_count=NULL, settling_quiet_window_started_at=NULL,
        settling_started_at=NULL, settling_reset_count=NULL WHERE id=?`).run(movie.inspection.id);
      db.prepare(`INSERT INTO disc_inspection_scans (disc_inspection_id, scan_data)
        SELECT ?, json_set(scan_data, '$.contentId', ?) FROM detected_discs WHERE id=?
        ON CONFLICT(disc_inspection_id) DO UPDATE SET scan_data=excluded.scan_data`)
        .run(movie.inspection.id, `dvdmeta-sha256:${"e".repeat(64)}`, archive.detectedDiscId);
      db.prepare("UPDATE detected_discs SET scan_data=NULL WHERE id=?").run(archive.detectedDiscId);
    });
    const [unit] = await planFrom(cli);
    expect(unit).toMatchObject({ association: "comparable_fingerprint", unresolvedTitleIds: [],
      selections: [{ selectionId: selection.id, status: "unresolved", reason: "layout_unavailable" }] });
    expect((await applyUnit(cli, unit!)).exitCode).toBe(0);
    expect(access.discCatalog.read(movie.id)).toMatchObject({ layout: null, draft: null });
  } finally {
    access.close();
    cli.dispose();
  }
});

it("rehearses interruption and resume on copied legacy evidence with conflicted, proved and incomparable selections", async () => {
  const original = createOperatorWorkflowFixture();
  const uninterrupted = createOperatorWorkflowFixture();
  const resumed = createOperatorWorkflowFixture();
  const checkpointed = await seedCheckpointPlayback(original);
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

  try {
    await checkpointed.recordStructure();
    const { archive: stoppedArchive, manifest } = checkpointed;
    withEvidenceGuardsDisabled(original.databasePath, (db) => {
      db.prepare("UPDATE original_disc_archives SET catalog_review_outcome='needs_review', catalog_reviewed_at=NULL WHERE id=?").run(stoppedArchive.id);
      db.prepare(`UPDATE archive_recoveries SET status='stopped', stop_operation_id='synthetic-migration-stop',
        stop_requested_at=updated_at, stopped_at=updated_at WHERE original_disc_archive_id=?`).run(stoppedArchive.id);
    });
    const review = await original.run(["archive-review", "show", stoppedArchive.id]);
    const { expected } = review.result as { expected: unknown };
    const input = { action: "archive_only", expected };
    const preview = await original.run(["archive-review", "preview", stoppedArchive.id, "--json", JSON.stringify(input)]);
    const { previewToken } = preview.result as { previewToken: string };
    expect(previewToken).toEqual(expect.any(String));
    const decisionKey = "synthetic-migration.checkpoint-choice";
    const decision = await original.run(["archive-review", "commit", stoppedArchive.id, "--key", decisionKey,
      "--json", JSON.stringify({ ...input, previewToken, acknowledge: true })]);
    expect(decision).toMatchObject({ exitCode: 0, result: { decision: { checkpoint: { manifestId: manifest.id } } } });

    const feature = saveDisc("synthetic-feature-disc", "Synthetic Feature Disc");
    const bonus = saveDisc("synthetic-bonus-disc", "Synthetic Bonus Disc");
    const movie = access.catalog.createMediaItem({ kind: "movie", title: "Synthetic Collection Feature" });
    const extra = access.catalog.createMediaItem({ kind: "bonus_feature", title: "Synthetic Package Extra", parentId: movie.id });
    const excerpt = access.catalog.createDiscSelection({ originalDiscArchiveId: feature.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "dvd_chapters", titleNumber: 1, chapterStart: 1, chapterEnd: 1 }, label: "Synthetic excerpt" });
    const main = access.catalog.createDiscSelection({ originalDiscArchiveId: feature.id, mediaItemId: movie.id,
      sourceIdentity: { kind: "main_feature" } });
    const oldBonusSelection = access.catalog.createDiscSelection({ originalDiscArchiveId: bonus.id, mediaItemId: extra.id,
      sourceIdentity: title(2) });
    completeSyntheticLegacyReview(access, feature.id, "synthetic-migration.reviewed", original.mediaLibraryPath);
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
    access.catalog.completeCatalogReview(bonus.id, access.catalog.listOriginalDiscArchives({ ids: [bonus.id] })[0]!.updatedAt,
      "reviewed_with_selections");
    access.encodeJobs.enqueue({ discSelectionId: oldBonusSelection.id, encodingProfileId: profile.id,
      outputPath: join(original.mediaLibraryPath, "synthetic-prior-bonus.mkv") });
    access.encodeJobs.complete(access.encodeJobs.claimNext("synthetic-worker")!);
    const bonusSelection = access.catalog.correctDiscSelection(oldBonusSelection.id, {
      originalDiscArchiveId: bonus.id, mediaItemId: extra.id, sourceIdentity: title(1), reason: "Correct the synthetic title.",
      catalogRevision: access.catalog.listOriginalDiscArchives({ ids: [bonus.id] })[0]!.updatedAt,
    }).discSelection;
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
    expect(outcomes).toHaveLength(8);
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ selectionId: excerpt.id, status: "linked", mediaItemId: movie.id,
        playback: expect.objectContaining({ chapterStart: 1, chapterEnd: 1, effectiveAngle: 1 }) }),
      expect.objectContaining({ selectionId: main.id, reason: "unproved_main_feature" }),
      expect.objectContaining({ selectionId: bonusSelection.id, status: "linked", mediaItemId: extra.id }),
      expect.objectContaining({ selectionId: oldBonusSelection.id, status: "historical", reason: "superseded" }),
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
      expect(await history("legacy-selections", oldBonusSelection.id, bonus.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ migration: { status: "historical" }, supersessions: [{ supersededDiscSelectionId: oldBonusSelection.id,
          replacementDiscSelectionId: bonusSelection.id }] }],
      } });
      expect(await history("committed-outcomes", decisionKey, stoppedArchive.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ operation: "archive_review.archive_only", outcome: {
          checkpoint: { revision: manifest.revision, manifestDigest: manifest.manifestDigest } } }],
      } });
      expect(await history("encode-jobs", job.id)).toMatchObject({ exitCode: 0, result: {
        items: [{ job: { id: job.id, discSelectionId: excerpt.id, status: "completed", outputPath: published.outputPath } }],
      } });
      expect(await history("committed-outcomes", "synthetic-migration.reviewed")).toMatchObject({ exitCode: 0, result: {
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

it.each([
  { path: "whole title", legacyKind: "dvd_title", catalogUsesChapters: false },
  { path: "legacy full chapter range", legacyKind: "dvd_chapters", catalogUsesChapters: false },
  { path: "completed full chapter range", legacyKind: "dvd_title", catalogUsesChapters: true },
] as const)("forecasts $path and preserves the original selection on enqueue", async ({ legacyKind, catalogUsesChapters }) => {
  const cli = createOperatorWorkflowFixture();
  const { access, movie, saveArchive } = seedArchivePlayback(cli);
  try {
    const archive = await saveArchive();
    const catalog = access.discCatalog.read(movie.id);
    const [feature, extra] = catalog.layout!.titles;
    const bonus = catalogUsesChapters ? access.catalog.createMediaItem({
      kind: "bonus_feature", parentId: movie.movie.id, title: "Synthetic bonus",
    }) : null;
    const title = bonus ? extra! : feature!;
    const chapterRange = { chapterStart: 1, chapterEnd: title.chapters };
    const completionKey = "synthetic-migration-completed-catalog";
    const completed = (bonus ? access.discCatalog.save({
      discRecordId: movie.id, mutationKey: completionKey, kind: "movie", intent: "complete", expected: catalog.expected,
      subject: { mediaItemId: movie.movie.id }, edits: [
        { action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId: feature!.layoutTitleId },
          target: { identifiedMovie: true } },
        { action: "map", role: "bonus_feature", source: { kind: "chapter_range", layoutTitleId: title.layoutTitleId, ...chapterRange },
          target: { mediaItemId: bonus.id } },
      ],
    }) : movie.complete("complete", completionKey)).completed!;
    const selection = access.catalog.createDiscSelection({ originalDiscArchiveId: archive.id, mediaItemId: bonus?.id ?? movie.movie.id,
      sourceIdentity: legacyKind === "dvd_chapters" ? { kind: legacyKind, titleNumber: title.number, ...chapterRange }
        : { kind: legacyKind, titleNumber: title.number } });
    const [updated] = access.catalog.listOriginalDiscArchives({ ids: [archive.id] });
    access.catalog.completeCatalogReview(archive.id, updated!.updatedAt, "reviewed_with_selections");
    const [reviewed] = await planFrom(cli);
    expect(reviewed?.completedRevisionId).toBe(completed.id);
    const forecast = reviewed!.eligibility[0]!;
    expect(forecast).toMatchObject({ replacement: "ready", selectionResults: [{ selectionId: selection.id,
      legacyEligible: true, replacement: "ready", bindingId: expect.any(String), reasons: [] }] });
    expect((await applyUnit(cli, reviewed!)).exitCode).toBe(0);
    expect(reviewed?.unresolvedTitleIds).toEqual([]);
    expect(await cli.run(["disc-catalog", "history", movie.id, "--legacy-selection-id", selection.id]))
      .toMatchObject({ exitCode: 0, result: { count: 1,
        items: [{ migrationProvenance: [expect.objectContaining({ selectionId: selection.id })] }] } });
    const pair = { bindingId: forecast.selectionResults[0]!.bindingId!, completedRevisionId: completed.id };
    expect(await cli.run(["archive-review", "show", archive.id])).toMatchObject({ exitCode: 0, result: {
      encodingReadiness: forecast.readiness, binding: { items: expect.arrayContaining([expect.objectContaining({ id: pair.bindingId })]) },
    } });
    const profile = access.encodingProfiles.create({ key: "synthetic-forecast", displayName: "Synthetic",
      mediaDomain: "dvd_video", settings: { preset: "Fast 480p30" } });
    expect(await cli.run(["encode-queue", "--encoding-profile-id", profile.id])).toMatchObject({ exitCode: 0, result: {
      selections: [expect.objectContaining({ ...pair, id: selection.id })],
    } });
    expect(await cli.run(["encode-resolve", "--encoding-profile-id", profile.id, ...encodePairArgs(pair)])).toMatchObject({
      exitCode: 0, result: { resolvedBindings: [{ ...pair, blockingReasons: [] }] },
    });
    expect(await cli.run(["encode-enqueue", "--key", "synthetic-forecast-encode", ...encodePairArgs(pair),
      "--encoding-profile-id", profile.id, "--output-path", join(cli.mediaLibraryPath, "synthetic-forecast.mkv")]))
      .toMatchObject({ exitCode: 0, result: { job: { discSelectionId: selection.id, status: "queued" } } });
  } finally {
    access.close();
    cli.dispose();
  }
});
