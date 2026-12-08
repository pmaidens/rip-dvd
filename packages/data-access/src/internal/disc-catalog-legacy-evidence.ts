import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";
import { alias } from "drizzle-orm/sqlite-core";

import type { LegacyCatalogSelectionOutcome } from "../disc-catalog.js";
import { createDvdMetadataFingerprint } from "../dvd-metadata-fingerprint.js";
import { decodeDvdTitleMap, isDvdMetadataFingerprint } from "../dvd-scan.js";
import type { DvdTitleDamageDecisionInspection, OriginalDiscArchiveId } from "../types.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import {
  archiveJobs, archiveRecoveries, detectedDiscs, discInspections, discInspectionScans, discSelections, discSelectionSupersessions,
  dvdArchiveEvidenceHeaders, dvdArchiveEvidenceManifests, dvdTitleIdentityObservations, dvdTitleIdentitySelectionBindings,
  encodeClaimSnapshots, encodeJobs, originalDiscArchives,
} from "./schema.js";

type Reader = Pick<ReturnType<typeof drizzle>, "select">;
type Archive = typeof originalDiscArchives.$inferSelect;
type Selection = typeof discSelections.$inferSelect;
type Playback = Extract<LegacyCatalogSelectionOutcome, { status: "linked" }>["playback"];
type LegacyTitleEvidence = {
  checkpoint: typeof dvdArchiveEvidenceHeaders.$inferSelect | null;
  observation: typeof dvdTitleIdentityObservations.$inferSelect | null;
  initial: typeof dvdTitleIdentityObservations.$inferSelect | null;
  initialCopyReadable: boolean;
};

export function legacyCatalogSourceRevision(reader: Reader, archiveIds: readonly OriginalDiscArchiveId[]): string {
  const rows = reader.select({
    archive: originalDiscArchives, selection: discSelections,
    supersededBy: discSelectionSupersessions.replacementDiscSelectionId,
    observation: dvdTitleIdentitySelectionBindings.lastObservationId,
    bindingState: dvdTitleIdentitySelectionBindings.state,
    checkpoint: dvdArchiveEvidenceHeaders.currentManifestDigest,
  }).from(originalDiscArchives)
    .leftJoin(discSelections, eq(discSelections.originalDiscArchiveId, originalDiscArchives.id))
    .leftJoin(discSelectionSupersessions, eq(discSelectionSupersessions.supersededDiscSelectionId, discSelections.id))
    .leftJoin(dvdTitleIdentitySelectionBindings, eq(dvdTitleIdentitySelectionBindings.discSelectionId, discSelections.id))
    .leftJoin(dvdArchiveEvidenceHeaders, eq(dvdArchiveEvidenceHeaders.originalDiscArchiveId, originalDiscArchives.id))
    .where(inArray(originalDiscArchives.id, [...archiveIds]))
    .orderBy(asc(originalDiscArchives.id), asc(discSelections.id)).all();
  return catalogDigest(rows);
}

export function legacyArchiveLayout(reader: Reader, archive: Archive, sourceJobId?: typeof archiveJobs.$inferSelect["id"]) {
  if (archive.discKind !== "dvd" || archive.archiveFormat !== "iso") return null;
  const original = reader.select({ jobId: archiveJobs.id, inspection: discInspections, scan: discInspectionScans.scanData })
    .from(archiveJobs)
    .innerJoin(discInspections, eq(discInspections.id, archiveJobs.discInspectionId))
    .leftJoin(discInspectionScans, eq(discInspectionScans.discInspectionId, discInspections.id))
    .where(and(eq(archiveJobs.originalDiscArchiveId, archive.id), eq(archiveJobs.status, "completed"),
      eq(archiveJobs.detectedDiscId, archive.detectedDiscId),
      eq(discInspections.detectedDiscId, archive.detectedDiscId),
      sourceJobId ? eq(archiveJobs.id, sourceJobId) : undefined))
    .orderBy(asc(archiveJobs.createdAt), asc(archiveJobs.id)).limit(1).get();
  const detected = reader.select().from(detectedDiscs).where(eq(detectedDiscs.id, archive.detectedDiscId)).get();
  const originalScan = original?.scan ?? (original?.inspection.completedAt && detected?.discKind === "dvd" &&
    detected.detectedAt <= original.inspection.completedAt ? detected.scanData : undefined);
  const originalMap = decodeDvdTitleMap(originalScan);
  const storedFingerprint = isDvdMetadataFingerprint(archive.fingerprint) ? archive.fingerprint : null;
  const comparableOriginal = originalMap && original?.inspection.mediaCapacityBytes
    ? createDvdMetadataFingerprint({
      sizeBytes: original.inspection.mediaCapacityBytes,
      volumeLabel: original.inspection.volumeLabel ?? undefined,
      titles: originalMap.titles,
    }) : null;
  if (storedFingerprint && comparableOriginal && storedFingerprint !== comparableOriginal) return null;
  const fingerprint = storedFingerprint ?? comparableOriginal;
  if (!fingerprint) return null;
  const recordedMap = detected && detected.detectedAt <= archive.archivedAt && detected.fingerprint === fingerprint
    ? decodeDvdTitleMap(detected.scanData) : null;
  const matchingOriginal = comparableOriginal === fingerprint ? originalMap : null;
  return {
    fingerprint,
    titles: matchingOriginal?.titles ?? (recordedMap?.contentId === fingerprint ? recordedMap.titles : []),
    originalInspection: comparableOriginal ? original?.inspection.id : undefined,
    originalJobId: original?.jobId,
    inspectionCapacity: original?.inspection.mediaCapacityBytes ?? null,
    cleanOriginalCopy: archive.integrity === "clean_read" &&
      archive.boundaryPolicyVersion === "dvd-archive-boundary-v2" &&
      archive.boundaryExcludedSectorCount === 0 &&
      archive.boundaryReportedSizeBytes === original?.inspection.mediaCapacityBytes &&
      archive.sizeBytes === archive.boundaryReportedSizeBytes &&
      !reader.select({ id: archiveRecoveries.id }).from(archiveRecoveries)
        .where(eq(archiveRecoveries.originalDiscArchiveId, archive.id)).get(),

  };
}

export function readLegacyTitleEvidence(reader: Reader, selectionIds: readonly Selection["id"][]) {
  const initial = alias(dvdTitleIdentityObservations, "legacy_initial_observation");
  const query = (ids: readonly Selection["id"][]) => reader.select({
    selectionId: discSelections.id,
    checkpoint: dvdArchiveEvidenceHeaders,
    observation: dvdTitleIdentityObservations,
    initial,
    initialCopyReadable: sql`coalesce(json_array_length(${dvdArchiveEvidenceManifests.unrecoveredSourceRanges}) = 0, 0)`
      .mapWith(Boolean),
  }).from(discSelections)
    .leftJoin(dvdArchiveEvidenceHeaders, eq(dvdArchiveEvidenceHeaders.originalDiscArchiveId, discSelections.originalDiscArchiveId))
    .leftJoin(dvdTitleIdentitySelectionBindings, and(eq(dvdTitleIdentitySelectionBindings.discSelectionId, discSelections.id),
      eq(dvdTitleIdentitySelectionBindings.state, "mapped")))
    .leftJoin(dvdTitleIdentityObservations, and(eq(dvdTitleIdentityObservations.id, dvdTitleIdentitySelectionBindings.lastObservationId),
      eq(dvdTitleIdentityObservations.manifestId, dvdArchiveEvidenceHeaders.currentManifestId)))
    .leftJoin(initial, and(eq(initial.titleIdentityId, dvdTitleIdentityObservations.titleIdentityId),
      eq(initial.continuityResult, "initial"), isNull(initial.previousObservationId)))
    .leftJoin(dvdArchiveEvidenceManifests, and(eq(dvdArchiveEvidenceManifests.id, initial.manifestId),
      eq(dvdArchiveEvidenceManifests.originalDiscArchiveId, discSelections.originalDiscArchiveId),
      eq(dvdArchiveEvidenceManifests.revision, 1)))
    .where(inArray(discSelections.id, [...ids])).all();
  const result = new Map<Selection["id"], LegacyTitleEvidence>();
  for (let offset = 0; offset < selectionIds.length; offset += 1000) {
    for (const row of query(selectionIds.slice(offset, offset + 1000))) {
      if (!result.has(row.selectionId)) result.set(row.selectionId, row);
    }
  }
  return result;
}

export function readLegacyPlayback(
  reader: Reader, archiveId: OriginalDiscArchiveId, selection: Selection,
  original: NonNullable<ReturnType<typeof legacyArchiveLayout>>,
  inspectTitleDamageDecision: (id: OriginalDiscArchiveId) => DvdTitleDamageDecisionInspection,
  prefetched?: LegacyTitleEvidence,
): { inspectedTitleNumber: number; observedChapterCount: number; playback: Playback; path: string } | null {
  const checkpoint = prefetched ? prefetched.checkpoint : reader.select().from(dvdArchiveEvidenceHeaders)
    .where(eq(dvdArchiveEvidenceHeaders.originalDiscArchiveId, archiveId)).get();
  if (!checkpoint) {
    // The legacy exact-title path used the inspected title/range and default
    // angle on a clean, complete copy of that inspection's source.
    if (!original.cleanOriginalCopy || !original.originalJobId ||
      selection.kind === "main_feature" || selection.titleNumber === null) return null;
    const title = original.titles.find((entry) => entry.number === selection.titleNumber);
    const chapterStart = selection.kind === "dvd_chapters" ? selection.chapterStart : 1;
    const chapterEnd = selection.kind === "dvd_chapters" ? selection.chapterEnd : title?.chapters ?? null;
    if (!title || chapterStart === null || chapterEnd === null ||
      chapterStart < 1 || chapterEnd < chapterStart || chapterEnd > title.chapters) return null;
    return {
      inspectedTitleNumber: selection.titleNumber, observedChapterCount: title.chapters,
      playback: { titleNumber: selection.titleNumber, chapterStart, chapterEnd, effectiveAngle: 1,
        proofId: original.originalJobId },
      path: "original_full_copy",
    };
  }
  if (checkpoint.sourceArchiveJobId !== original.originalJobId) return null;

  const boundObservation = prefetched ? prefetched.observation : reader.select({ observation: dvdTitleIdentityObservations })
    .from(dvdTitleIdentitySelectionBindings)
    .innerJoin(dvdTitleIdentityObservations,
      eq(dvdTitleIdentityObservations.id, dvdTitleIdentitySelectionBindings.lastObservationId))
    .where(and(eq(dvdTitleIdentitySelectionBindings.discSelectionId, selection.id),
      eq(dvdTitleIdentitySelectionBindings.state, "mapped"),
      eq(dvdTitleIdentityObservations.manifestId, checkpoint.currentManifestId))).get()?.observation;
  const claims = selection.kind === "main_feature"
    ? reader.select({ source: encodeClaimSnapshots.source }).from(encodeClaimSnapshots)
      .innerJoin(encodeJobs, eq(encodeJobs.id, encodeClaimSnapshots.encodeJobId))
      .where(eq(encodeJobs.discSelectionId, selection.id))
      .orderBy(desc(encodeClaimSnapshots.createdAt)).all().map(({ source }) => source)
      .filter((source): source is import("../encode-claim-snapshot.js").DvdCheckpointEncodeClaimSource =>
        !source.savedRescue && source.archive.id === archiveId &&
        source.checkpoint.manifestId === checkpoint.currentManifestId &&
        source.checkpoint.manifestDigest === checkpoint.currentManifestDigest &&
        source.selection.id === selection.id && source.selection.mediaItemId === selection.mediaItemId)
    : [];
  const claimed = claims[0]?.titleIdentity.id;
  const fromClaim = claimed && claims.every((claim) => claim.titleIdentity.id === claimed)
    ? reader.select().from(dvdTitleIdentityObservations)
      .where(and(eq(dvdTitleIdentityObservations.id, claimed),
        eq(dvdTitleIdentityObservations.manifestId, checkpoint.currentManifestId))).get()
    : undefined;
  const damage = selection.kind === "main_feature" && !boundObservation && !fromClaim
    ? inspectTitleDamageDecision(archiveId) : null;
  const resolution = damage && (damage.state === "accepted" || damage.state === "not_required")
    ? damage.current?.mainFeatureResolutions.find((item) => item.discSelectionId === selection.id) : undefined;
  const fromDecision = resolution ? reader.select().from(dvdTitleIdentityObservations)
    .where(and(eq(dvdTitleIdentityObservations.titleIdentityId, resolution.titleIdentityId),
      eq(dvdTitleIdentityObservations.manifestId, checkpoint.currentManifestId))).get() : undefined;
  const evidence = boundObservation ?? fromClaim ?? fromDecision;
  if (!evidence || evidence.angleNumber !== 1 ||
    (evidence.continuityResult !== "initial" && evidence.continuityResult !== "proved")) return null;
  // A matching original observation gives the inspected title number. Later
  // observations use the saved archive's own coordinates and checkpoint.
  const initial = prefetched ? prefetched.initial : reader.select().from(dvdTitleIdentityObservations)
    .where(and(eq(dvdTitleIdentityObservations.titleIdentityId, evidence.titleIdentityId),
      eq(dvdTitleIdentityObservations.continuityResult, "initial"),
      isNull(dvdTitleIdentityObservations.previousObservationId))).get();
  if (!initial || initial.angleNumber !== 1 || initial.contentDigest !== evidence.contentDigest) return null;
  const initialCopyReadable = prefetched ? prefetched.initialCopyReadable : reader.select().from(dvdArchiveEvidenceManifests)
    .where(and(eq(dvdArchiveEvidenceManifests.id, initial.manifestId),
      eq(dvdArchiveEvidenceManifests.originalDiscArchiveId, archiveId),
      eq(dvdArchiveEvidenceManifests.revision, 1))).get()?.unrecoveredSourceRanges.length === 0;
  // The first archive-local observation corresponds to the optical layout
  // only when it describes the initial saved copy of that inspected source
  // and the entire first image was readable, including navigation sectors.
  if (!initialCopyReadable) return null;
  if (selection.kind !== "main_feature" && selection.titleNumber !== initial.displayTitleNumber &&
    selection.titleNumber !== evidence.displayTitleNumber) return null;
  const chapterStart = selection.kind === "dvd_chapters" ? selection.chapterStart : 1;
  const chapterEnd = selection.kind === "dvd_chapters" ? selection.chapterEnd : evidence.chapterCount;
  if (chapterStart === null || chapterEnd === null || chapterStart < evidence.chapterStart ||
    chapterEnd > evidence.chapterEnd || chapterEnd < chapterStart) return null;
  return {
    inspectedTitleNumber: initial.displayTitleNumber, observedChapterCount: initial.chapterCount,
    playback: {
      titleNumber: evidence.displayTitleNumber, chapterStart, chapterEnd, effectiveAngle: 1, proofId: evidence.id,
    },
    path: catalogDigest(["title-identity", evidence.contentDigest]),
  };
}
