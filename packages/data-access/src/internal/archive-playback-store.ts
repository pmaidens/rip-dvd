import { and, count, desc, eq, exists, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { ArchivePlaybackError } from "../archive-playback.js";
import type {
  ArchiveEncodingSource, ArchivePlaybackAccess, ArchivePlaybackBinding, ArchivePlaybackCandidate, ArchivePlaybackExpected, ArchivePlaybackHistoryItem,
  ArchivePlaybackReadAccess, ArchivePlaybackReason, ArchivePlaybackRequest, ArchivePlaybackReviewEvidence, ArchivePlaybackSnapshot, CatalogMapping,
} from "../archive-playback.js";
import { archiveReviewSourceRevision } from "../archive-review-source.js";
import { canonicalJson } from "../canonical-json.js";
import type { DiscCatalogState } from "../disc-catalog.js";
import { createDiscSelectionSourceIdentity, discSelectionSourceDescription, type DiscSelectionSourceIdentityInput } from "../disc-selection-source-identity.js";
import { DomainInvariantError, RecordNotFoundError } from "../errors.js";
import { assessmentHasUnknownSourceImpact, type DvdTitleDamageAssessmentRecord } from "../dvd-title-damage-assessment.js";
import type { DvdStructuralCheckpoint } from "../dvd-structural-assessment.js";
import { DVD_RECOVERY_EVIDENCE_ENCODING, DVD_RECOVERY_EVIDENCE_FORMAT } from "../dvd-recovery-evidence.js";
import { currentSavedRescueFileIdentity } from "../saved-dvd-rescue-file.js";
import { createSavedRescueDamageReader, proveSavedRescueMapping, resolveSavedRescueAcceptance } from "../saved-dvd-rescue-playback.js";
import { savedRescueDamageImpact, type SavedDvdRescueBindingSource, type SavedDvdRescueSelection } from "../saved-dvd-rescue.js";
import type {
  DiscRecordId, DiscSelectionId, DvdArchiveEvidenceHeader, DvdTitleIdentityObservation, DvdTitleDamageDecision, DvdTitleDamageDecisionInspection, OriginalDiscArchiveId,
} from "../types.js";
import { findArchiveDiscRecordIds, readDiscCatalogArchiveLinks } from "./disc-catalog-archive-links.js";
import { catalogLayout } from "./disc-catalog-layout.js";
import { legacyArchiveLayout } from "./disc-catalog-legacy-evidence.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import { runKeyedWrite } from "./keyed-write.js";
import { requireRow } from "./persistence.js";
import { savedDvdRescueReviewedEvidence, type createSavedDvdRescueStore } from "./saved-dvd-rescue-store.js";
import {
  archiveJobs, archivePlaybackHistory, discCatalogRevisions, discCatalogs, dvdArchiveEvidenceManifests, discSelections, mediaItems, originalDiscArchives,
  savedDvdRescueReviews,
} from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Archive = typeof originalDiscArchives.$inferSelect;
type RecordedEvidence = (id: OriginalDiscArchiveId, hasMappings: boolean) => {
  header: DvdArchiveEvidenceHeader | null;
  observations: readonly DvdTitleIdentityObservation[];
  damageDecision: DvdTitleDamageDecisionInspection | null;
  assessment: DvdTitleDamageAssessmentRecord | null;
  recoveryQuiescent: boolean;
  titleEvidenceInvalid: boolean;
};
interface InitialPlaybackEvidence {
  readInitialStructure(checkpoint: DvdStructuralCheckpoint): string | null;
  readOriginalObservations(checkpoint: DvdStructuralCheckpoint): DvdTitleIdentityObservation[];
}

const bindingOperation = "archive_review.bind_playback";
const reason = (code: string, message: string): ArchivePlaybackReason => ({ code, message });
const catalogIncomplete = reason("PLAYBACK_BINDING_UNRESOLVED", "Playback binding requires a completed Disc Catalog.");
const bindingUnproved = reason("PLAYBACK_BINDING_UNRESOLVED", "Review this selection against the exact saved playback evidence.");
const rescueSourceChanged = reason("RESCUE_SOURCE_CHANGED", "The saved rescue source or its recorded evidence could not be verified.");

export function archivePlaybackBindingId(archiveId: OriginalDiscArchiveId, sourceRevision: string, completedRevisionId: string,
  mappingId: string, candidate?: Pick<ArchivePlaybackCandidate, "playback" | "proof">) {
  return catalogDigest(["archive-playback-v1", archiveId, sourceRevision, completedRevisionId, mappingId, candidate?.playback, candidate?.proof]);
}

function matchesLegacySelection(
  selection: typeof discSelections.$inferSelect,
  mapping: CatalogMapping,
  playback: ArchivePlaybackCandidate["playback"],
  inspectedChapterCount: number,
) {
  const { titleNumber, effectiveAngle, chapterStart, chapterEnd } = playback;
  if (effectiveAngle !== 1 || selection.mediaItemId !== mapping.mediaItemId || selection.titleNumber !== titleNumber ||
    (selection.kind !== "dvd_title" && selection.kind !== "dvd_chapters")) return false;
  const legacyWholeTitle = selection.kind === "dvd_title";
  // A whole title and the full inspected chapter range cover the same proved path.
  return (legacyWholeTitle ? 1 : selection.chapterStart) === (chapterStart ?? 1) &&
    (legacyWholeTitle ? inspectedChapterCount : selection.chapterEnd) === (chapterEnd ?? inspectedChapterCount);
}

function readLegacySelections(reader: Reader, archiveId: OriginalDiscArchiveId) {
  return reader.select().from(discSelections).where(and(
    eq(discSelections.originalDiscArchiveId, archiveId), eq(discSelections.isCatalogActive, true),
  )).all();
}

function readOrigin(reader: Reader, archive: Archive, header: DvdArchiveEvidenceHeader,
  observations: readonly DvdTitleIdentityObservation[], evidence: InitialPlaybackEvidence) {
  const initial = reader.select({
    id: dvdArchiveEvidenceManifests.id, ranges: dvdArchiveEvidenceManifests.unrecoveredSourceRanges,
    digest: dvdArchiveEvidenceManifests.manifestDigest, boundaryDigest: dvdArchiveEvidenceManifests.boundaryEvidenceDigest,
    acceptedEndLbaExclusive: dvdArchiveEvidenceManifests.acceptedEndLbaExclusive,
  }).from(dvdArchiveEvidenceManifests).where(and(
    eq(dvdArchiveEvidenceManifests.originalDiscArchiveId, archive.id),
    eq(dvdArchiveEvidenceManifests.revision, 1),
  )).get();
  // The checkpoint reader validated the measured or corrected boundary.
  // The original and current manifests must describe the same saved extent.
  if (!initial || initial.boundaryDigest !== header.boundaryEvidenceDigest ||
    initial.acceptedEndLbaExclusive !== header.acceptedEndLbaExclusive ||
    archive.sizeBytes !== header.acceptedEndLbaExclusive * header.sectorSizeBytes) return null;
  const checkpoint = {
    originalDiscArchiveId: archive.id, manifestId: initial.id, manifestRevision: 1, manifestDigest: initial.digest,
    acceptedEndLbaExclusive: header.acceptedEndLbaExclusive,
  };
  const structure = initial.ranges.length ? evidence.readInitialStructure(checkpoint) : null;
  if (initial.ranges.length && !structure) return null;
  const rows = header.currentManifestRevision === 1 ? observations : evidence.readOriginalObservations(checkpoint);
  return { rows: rows.filter((item) => item.continuity.result === "initial" && item.continuity.previousObservationId === null), structure };
}

function readProofs(reader: Reader, archive: Archive, catalog: DiscCatalogState, header: DvdArchiveEvidenceHeader | null,
  observations: readonly DvdTitleIdentityObservation[], evidenceInvalid: boolean, checkpointRequired: boolean,
  evidence: InitialPlaybackEvidence) {
  const fail = (code: string, message: string) => ({ find: () => ({ candidates: [], automatic: null, reasons: [reason(code, message)] }) });
  if (archive.discKind !== "dvd" || archive.archiveFormat !== "iso") {
    return fail("PLAYBACK_FORMAT_UNSUPPORTED", "This archive format cannot prove a DVD playback path.");
  }
  if (evidenceInvalid || (checkpointRequired && !header)) {
    return fail("DVD_CHECKPOINT_UNAVAILABLE", "Check the committed checkpoint and Title Identity evidence.");
  }
  const original = legacyArchiveLayout(reader, archive, header?.sourceArchiveJobId);
  const layout = original && catalogLayout(catalog.discRecordId, original.fingerprint, original.titles);
  if (!original || !layout || layout.revision !== catalog.completed?.layoutRevision || !original.originalInspection ||
    (header && original.inspectionCapacity !== archive.boundaryReportedSizeBytes)) {
    return fail("ARCHIVE_INSPECTION_LAYOUT_UNPROVED", "The recorded Archive Job and inspection do not establish the Catalog layout for this source.");
  }
  if (!header && (!original.cleanOriginalCopy || !original.originalJobId)) {
    return fail("ARCHIVE_FULL_COPY_UNPROVED", "The historical archive has no proved complete copy of the inspected DVD.");
  }
  if (header && observations.length === 0) {
    return fail("TITLE_IDENTITY_UNAVAILABLE", "Wait for Title Identity evidence for the current checkpoint.");
  }
  let origin: ReturnType<typeof readOrigin> = null;
  try {
    if (header) origin = readOrigin(reader, archive, header, observations, evidence);
  } catch (error) {
    if (!(error instanceof DomainInvariantError) && !(error instanceof TypeError)) throw error;
  }
  if (header && (!origin || origin.rows.length === 0)) {
    return fail("TITLE_IDENTITY_ORIGIN_UNPROVED", "The first saved copy lacks verified navigation and title evidence tied to the inspected layout.");
  }
  const selectorCounts = new Map<number, number>();
  const observedPaths = new Map<string, DvdTitleIdentityObservation[]>();
  for (const observation of observations) {
    if (observation.angleNumber !== 1) continue;
    const title = observation.displayTitleNumber;
    selectorCounts.set(title, (selectorCounts.get(title) ?? 0) + 1);
    const matches = observedPaths.get(observation.contentDigest) ?? [];
    matches.push(observation);
    observedPaths.set(observation.contentDigest, matches);
  }
  return {
    find(mapping: CatalogMapping): {
      candidates: ArchivePlaybackCandidate[]; automatic: ArchivePlaybackCandidate | null; reasons: ArchivePlaybackReason[];
    } {
      const source = mapping.source;
      const title = layout.titles.find(({ layoutTitleId }) => layoutTitleId === source.layoutTitleId);
      const chapterStart = source.kind === "chapter_range" ? source.chapterStart : null;
      const chapterEnd = source.kind === "chapter_range" ? source.chapterEnd : null;
      const missing = (code: string, message: string) => ({ candidates: [], automatic: null, reasons: [reason(code, message)] });
      if (!title || (chapterStart !== null && (chapterStart < 1 || chapterEnd! > title.chapters || chapterEnd! < chapterStart))) {
        return missing("PLAYBACK_CHAPTERS_INCOMPATIBLE", "The saved title cannot cover the mapped chapter range.");
      }
      if (!header) {
        const candidate: ArchivePlaybackCandidate = {
          playback: { titleNumber: title.number, titleIdentityId: null, chapterStart, chapterEnd, effectiveAngle: 1 },
          proof: { kind: "original_full_copy", id: original.originalJobId! },
        };
        return { candidates: [candidate], automatic: candidate, reasons: [] };
      }
      const initial = origin!.rows.filter((item) => item.displayTitleNumber === title.number && item.angleNumber === 1);
      if (initial.length !== 1) {
        return missing("TITLE_IDENTITY_ORIGIN_AMBIGUOUS", "The first saved copy does not establish one default-angle Title Identity for this title.");
      }
      const anchor = initial[0]!;
      if (anchor.chapterCount !== title.chapters || anchor.chapterStart > (chapterStart ?? 1) ||
        anchor.chapterEnd < (chapterEnd ?? title.chapters)) {
        return missing("PLAYBACK_CHAPTERS_INCOMPATIBLE", "The saved title evidence does not cover the inspected chapter range.");
      }
      const exact = observedPaths.get(anchor.contentDigest) ?? [];
      const selectable = exact.filter((item) => selectorCounts.get(item.displayTitleNumber) === 1);
      const candidates: ArchivePlaybackCandidate[] = selectable.map((item) => ({
        playback: { titleNumber: item.displayTitleNumber, titleIdentityId: item.titleIdentityId, chapterStart, chapterEnd, effectiveAngle: 1 },
        proof: {
          kind: "title_identity", id: item.id, originalObservationId: anchor.id,
          originalStructuralAssessmentId: origin!.structure,
        },
      }));
      if (exact.length === 1 && selectable.length === 1 && selectable[0]!.titleIdentityId === anchor.titleIdentityId &&
        (selectable[0]!.continuity.result === "initial" || selectable[0]!.continuity.result === "proved")) {
        return { candidates, automatic: candidates[0]!, reasons: [] };
      }
      if (exact.length > 0) return { candidates, automatic: null, reasons: [reason("PLAYBACK_PATH_AMBIGUOUS",
        candidates.length ? "Review which saved title to use among paths with matching playback evidence."
          : "The matching observations do not identify a unique title and angle that the player can select.")] };
      const changed = observations.some((item) => item.titleIdentityId === anchor.titleIdentityId);
      return missing(changed ? "PLAYBACK_PATH_INCOMPATIBLE" : "PLAYBACK_TITLE_UNRESOLVED", changed
        ? "The saved path differs from the inspected title's navigation, chapter or angle evidence."
        : "No current Title Identity proves continuity with the inspected title.");
    },
  };
}

function archiveReadiness(archive: Archive, checkpointRequired: boolean, superseded: boolean): ArchivePlaybackReason[] {
  const reasons: ArchivePlaybackReason[] = [];
  if (archive.catalogReviewOutcome === "archive_only") {
    reasons.push(reason("CATALOG_REVIEW_ARCHIVE_ONLY", "Reopen Archive Review before using this saved source for Encoding."));
  } else if (archive.catalogReviewOutcome !== "reviewed_with_selections") {
    if (archive.rearchiveSourceArchiveId !== null) reasons.push(
      reason("REARCHIVE_ACCEPTANCE_REQUIRED", "Accept this Re-archive before using it for Encoding."));
    else if (!checkpointRequired) reasons.push(
      reason("ARCHIVE_REVIEW_REQUIRED", "Review this saved source before using it for Encoding."));
  }
  if (superseded) reasons.push(reason("REARCHIVE_SOURCE_SUPERSEDED", "An accepted Re-archive replaced this source for new Encoding."));
  if (archive.legacyCutoverPending) reasons.push(reason("ARCHIVE_STAGED", "Complete the archive migration before using this source."));
  return reasons;
}

function excludedByDamageDecision(binding: ArchivePlaybackBinding, decision: DvdTitleDamageDecision | null | undefined): boolean {
  const { playback, proof } = binding;
  return Boolean(playback && proof?.kind === "title_identity" && decision?.snapshot.exclusions.some((excluded) =>
    excluded.titleIdentityObservationId === proof.id && excluded.titleIdentityId === playback.titleIdentityId &&
    excluded.displayTitleNumber === playback.titleNumber && excluded.angleNumber === playback.effectiveAngle));
}

function playbackReviewEvidence(
  outcome: Archive["catalogReviewOutcome"],
  checkpointRequired: boolean,
  inspection: DvdTitleDamageDecisionInspection | null,
  items: readonly ArchivePlaybackBinding[],
  expected: ArchivePlaybackExpected,
): ArchivePlaybackReviewEvidence {
  if (!checkpointRequired) return { outcome, titleDamage: null };
  const decision = inspection?.current;
  const playbackKey = (titleNumber: number, angle: number, start: number | null, end: number | null,
    observationId: string, target: string, label: string | null) => canonicalJson([titleNumber, angle, start, end, observationId, target, label]);
  const scopedKey = ({ playback, proof, mapping }: Pick<ArchivePlaybackBinding, "playback" | "proof" | "mapping">) =>
    playback && proof?.kind === "title_identity"
      ? canonicalJson([playback, proof, mapping.mediaItemId, mapping.label, mapping.role]) : null;
  const scoped = decision?.snapshot.archiveReview;
  const reviewed = decision?.snapshot.reviewedContent.flatMap((content) => content.catalogMappings.map((mapping) => {
    const { resolvedSourceIdentity: path, sourceIdentity } = mapping;
    const isChapterRange = sourceIdentity.kind === "dvd_chapters";
    return playbackKey(path.displayTitleNumber, path.angleNumber, isChapterRange ? path.chapterStart : null,
      isChapterRange ? path.chapterEnd : null, content.titleIdentityObservationId, mapping.mediaItem.id, mapping.label);
  })) ?? [];
  const included = items.filter((item) => !excludedByDamageDecision(item, decision));
  const current = included.flatMap(({ playback, proof, mapping }) => playback && proof?.kind === "title_identity"
    ? [playbackKey(playback.titleNumber, playback.effectiveAngle, playback.chapterStart, playback.chapterEnd,
      proof.id, mapping.mediaItemId, mapping.label)] : []);
  const applicable = scoped ? scoped.expected.sourceRevision === expected.sourceRevision && items.length > 0 &&
    items.every((item) => scopedKey(item) !== null) &&
    canonicalJson(items.map(scopedKey).sort()) === canonicalJson(scoped.bindings.map(scopedKey).sort())
    : Boolean(included.length && current.length === included.length && reviewed.length === current.length &&
      canonicalJson(current.sort()) === canonicalJson(reviewed.sort()));
  return {
    outcome,
    titleDamage: {
      state: inspection?.state === "accepted" || inspection?.state === "not_required"
        ? applicable ? inspection.state : "binding_review_required"
        : inspection?.state ?? "unavailable",
      currentDecisionId: applicable ? decision?.id ?? null : null,
      latestDecisionId: inspection?.latest?.id ?? null,
      assessmentId: inspection?.currentIdentities.assessmentIdentity ?? null,
      reviewSetId: inspection?.currentIdentities.reviewSetIdentity ?? null,
    },
  };
}

function titleDamageReadiness(
  accepted: boolean,
  assessment: DvdTitleDamageAssessmentRecord | null,
  recoveryQuiescent: boolean,
  binding: ArchivePlaybackBinding,
  observations: ReadonlyMap<string, DvdTitleIdentityObservation>,
) {
  if (!binding.playback || binding.proof?.kind !== "title_identity") return [];
  if (!recoveryQuiescent) {
    return [reason("RECOVERY_NOT_QUIESCENT", "Archive Recovery must stop or complete before the source is ready for Encoding.")];
  }
  const observed = observations.get(binding.proof.id);
  const { titleIdentityId, titleNumber, effectiveAngle, chapterStart, chapterEnd } = binding.playback;
  const item = observed && assessment?.items.find(({ titleIdentityObservationId, titleIdentityId: identity, displayTitleNumber, selection }) =>
    identity === titleIdentityId && titleIdentityObservationId === observed.id && displayTitleNumber === titleNumber &&
    selection.angleNumber === effectiveAngle && selection.chapterStart <= (chapterStart ?? 1) &&
    selection.chapterEnd >= (chapterEnd ?? observed.chapterCount));
  if (!assessment || !item) {
    return [reason("TITLE_DAMAGE_ASSESSMENT_REQUIRED", "A current Title Damage Assessment is required for this playback path.")];
  }
  const requiresAcceptance = assessmentHasUnknownSourceImpact(assessment) ||
    (assessment.unattributedSourceContinuityRisk?.sourceSectorCount ?? 0) > 0 ||
    item.mappingCoverage.state !== "complete" || item.unrecoveredUniqueSourceSectorCount > 0 || item.sourceContinuityRiskSectorCount > 0;
  return !requiresAcceptance || accepted ? [] :
    [reason("TITLE_DAMAGE_REVIEW_REQUIRED", "Review damage for the current playback bindings and saved checkpoint.")];
}

export function createArchivePlaybackAccess(database: Database, dependencies: {
  readCatalog: (id: DiscRecordId, reader: Reader) => DiscCatalogState;
  readEvidence: RecordedEvidence;
  legacyEncodingSource: SQL;
  savedRescue: Pick<ReturnType<typeof createSavedDvdRescueStore>,
    "read" | "readCurrentDecisions" | "readEarlierAcceptedSelections" | "playbackLayout">;
  materializeSavedRescue: (transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date) => void;
  isRearchiveSourceSuperseded: (reader: Reader, id: OriginalDiscArchiveId) => boolean;
} & InitialPlaybackEvidence) {
  function latestReview(reader: Reader, archiveId: OriginalDiscArchiveId, sourceRevision: string, mappingId: string) {
    return reader.select({ value: archivePlaybackHistory.value }).from(archivePlaybackHistory)
      .where(and(eq(archivePlaybackHistory.archiveId, archiveId), eq(archivePlaybackHistory.sourceRevision, sourceRevision),
        eq(archivePlaybackHistory.mappingId, mappingId), eq(archivePlaybackHistory.reviewed, true)))
      .orderBy(desc(archivePlaybackHistory.sequence)).limit(1).get()?.value;
  }

  function readProjection(id: OriginalDiscArchiveId, reader: Reader, options: {
    preferred?: ReadonlyMap<string, ArchivePlaybackCandidate>;
    association?: { discRecordId: DiscRecordId | null };
    includeSelectionIds?: boolean;
    stageRescueSelections?: boolean;
  }): ArchiveEncodingSource & {
    selectionSourcesByBinding: ReadonlyMap<string, { sourceIdentity: DiscSelectionSourceIdentityInput; chapterCount: number }>;
    ambiguousSelectionBindings: ReadonlySet<string>;
  } {
    const { preferred, association, includeSelectionIds } = options;
    const selectionSourcesByBinding = new Map<string, { sourceIdentity: DiscSelectionSourceIdentityInput; chapterCount: number }>();
    const ambiguousSelectionBindings = new Set<string>();
    const source = { archiveId: id, selectionSourcesByBinding, ambiguousSelectionBindings };
    const savedRescueByBinding = new Map<string, SavedDvdRescueBindingSource>();
    const selectionIdsByBinding = new Map<string, DiscSelectionId>();
    const archive = requireRow(reader.select().from(originalDiscArchives).where(eq(originalDiscArchives.id, id)).get(), "Original Disc Archive", id);
    const ids = association ? association.discRecordId ? [association.discRecordId] : [] : findArchiveDiscRecordIds(reader, id);
    const catalog = ids.length === 1 ? dependencies.readCatalog(ids[0]!, reader) : undefined;
    const checkpointJob = reader.select({ id: archiveJobs.id }).from(archiveJobs).where(and(
      eq(archiveJobs.originalDiscArchiveId, id), eq(archiveJobs.evidenceFormat, DVD_RECOVERY_EVIDENCE_FORMAT),
    )).get();
    const mappings = catalog?.completed?.dispositions.filter((item) => item.action === "map") ?? [];
    let header: DvdArchiveEvidenceHeader | null = null;
    let observations: readonly DvdTitleIdentityObservation[] = [];
    let evidenceInvalid = false;
    let damageDecision: DvdTitleDamageDecisionInspection | null = null;
    let assessment: DvdTitleDamageAssessmentRecord | null = null;
    let recoveryQuiescent = false;
    try {
      ({ header, observations, damageDecision, assessment, recoveryQuiescent, titleEvidenceInvalid: evidenceInvalid } = dependencies.readEvidence(id, mappings.length > 0));
    } catch (error) {
      if (!(error instanceof DomainInvariantError) && !(error instanceof TypeError)) throw error;
      evidenceInvalid = true;
    }
    const expected = {
      archiveReviewRevision: archive.updatedAt.toISOString(),
      sourceRevision: archiveReviewSourceRevision(archive, header),
      completedRevisionId: catalog?.completed?.id ?? null,
      checkpoint: header && { manifestId: header.currentManifestId, revision: header.currentManifestRevision, manifestDigest: header.currentManifestDigest },
    };
    const checkpointRequired = Boolean(checkpointJob || header || evidenceInvalid);
    const rescue = !checkpointRequired && archive.integrity === "unknown" ? dependencies.savedRescue.read(id, reader) : null;
    const receipt = rescue?.latest;
    const currentRescueReceipt = rescue?.available && receipt && receipt.record.sourceRevision === rescue.expected.sourceRevision;
    const rescueFileVerified = currentRescueReceipt && currentSavedRescueFileIdentity(archive.archivePath) === receipt.record.fileIdentity;
    const rescueInspectionAvailable = currentRescueReceipt && (options.stageRescueSelections || rescueFileVerified);
    const sourceReasons = archiveReadiness(archive, checkpointRequired, dependencies.isRearchiveSourceSuperseded(reader, id))
      .filter(({ code }) => code !== "ARCHIVE_REVIEW_REQUIRED" || !receipt);
    const admissionReasons = checkpointRequired ? [DVD_RECOVERY_EVIDENCE_ENCODING] : [];
    if (!catalog || !catalog.completed) {
      const reviewEvidence = playbackReviewEvidence(archive.catalogReviewOutcome, checkpointRequired, damageDecision, [], expected);
      return { ...source, selectionIdsByBinding, playback: {
        expected, items: [], admissionReasons, readinessReasons: [catalogIncomplete, ...sourceReasons],
        decisionRevision: catalogDigest(reviewEvidence), reviewEvidence,
      } };
    }
    const completed = catalog.completed;
    const layoutCurrent = completed.identificationRevision === catalog.expected.identificationRevision &&
      completed.layoutRevision === catalog.expected.layoutRevision;
    const reviewRequired = !layoutCurrent || (!catalog.draft && catalog.reviewRequired);
    const proofs = receipt ? null : readProofs(reader, archive, catalog, header, observations, evidenceInvalid, checkpointRequired, dependencies);
    const rescueLayout = rescueInspectionAvailable && receipt
      ? dependencies.savedRescue.playbackLayout(id, receipt.record.evidence, catalog.discRecordId) : null;
    const rescueTitles = rescueLayout?.revision === completed.layoutRevision ? rescueLayout?.titles : undefined;
    const rescueDecisions = rescueInspectionAvailable && receipt ? dependencies.savedRescue.readCurrentDecisions(receipt.id, reader) : null;
    const rescueAcceptances = rescueDecisions
      ? [...rescueDecisions.values()].filter((decision) => decision.decision === "accepted").reverse() : [];
    const readRescueDamage = rescueInspectionAvailable && receipt ? createSavedRescueDamageReader(receipt.record) : undefined;
    let earlierAcceptedSelections: SavedDvdRescueSelection[] | undefined;
    const targets = mappings.length ? reader.select({ id: mediaItems.id, title: mediaItems.title }).from(mediaItems)
      .where(inArray(mediaItems.id, mappings.map(({ mediaItemId }) => mediaItemId))).all() : [];
    const targetTitles = new Map(targets.map(({ id, title }) => [id, title]));
    const inspectedTitles = new Map(catalog.layout?.titles.map((title) => [title.layoutTitleId, title]) ?? []);
    const reviewedLegacy = !checkpointRequired && archive.catalogReviewOutcome === "reviewed_with_selections";
    const legacySelections = includeSelectionIds || reviewedLegacy
      ? readLegacySelections(reader, id)
      : [];
    const paths = mappings.map((mapping): ArchivePlaybackBinding => {
      const blocked = reviewRequired
        ? reason("MAPPING_REVIEW_REQUIRED", "Resolve the completed Catalog against the current Disc Identification and title layout.")
        : !targetTitles.has(mapping.mediaItemId) ? reason("CATALOG_TARGET_UNAVAILABLE", "Review the mapping's missing Media Item in the Disc Catalog.")
        : null;
      const rescueProof = !blocked && receipt && readRescueDamage
        ? proveSavedRescueMapping(mapping, rescueTitles, receipt.record.inspection) : null;
      const rescueReceiptId = receipt ? `saved-dvd-rescue-${receipt.id}` : null;
      const rescueChoices = rescueProof?.state === "compatible" ? [rescueProof] : rescueProof?.choices ?? [];
      const rescueCandidates: ArchivePlaybackCandidate[] = rescueReceiptId ? rescueChoices.map((choice) => ({
        playback: { titleNumber: choice.titleNumber, effectiveAngle: choice.effectiveAngle,
          titleIdentityId: null, chapterStart: choice.chapterStart, chapterEnd: choice.chapterEnd },
        proof: { kind: "saved_dvd_rescue", id: rescueReceiptId },
      })) : [];
      const result = blocked ? { candidates: [], automatic: null, reasons: [blocked] }
        : proofs ? proofs.find(mapping)
        : { candidates: rescueCandidates, automatic: rescueProof?.state === "compatible" ? rescueCandidates[0] ?? null : null,
          reasons: rescueProof?.state === "unresolved" ? [rescueProof.reason] : rescueCandidates.length ? [] : [rescueSourceChanged] };
      const bindingReview = latestReview(reader, id, expected.sourceRevision, mapping.mappingId);
      const previous = bindingReview?.binding;
      const retained = previous && canonicalJson(previous.mapping.source) === canonicalJson(mapping.source) &&
        previous.mapping.role === mapping.role && previous.mapping.mediaItemId === mapping.mediaItemId &&
        result.candidates.some(({ playback, proof }) => canonicalJson([playback, proof]) === canonicalJson([previous.playback, previous.proof]));
      const selected = preferred?.get(mapping.mappingId);
      const path = selected ?? (retained ? previous : result.automatic);
      const bindingId = archivePlaybackBindingId(id, expected.sourceRevision, completed.id, mapping.mappingId,
        path?.playback && path.proof ? { playback: path.playback, proof: path.proof } : undefined);
      let rescueReviewReason: ArchivePlaybackReason | null = null;
      const rescuePlayback = path?.proof?.kind === "saved_dvd_rescue" ? path.playback : null;
      const rescueChoice = rescuePlayback && rescueChoices.find(({ titleNumber }) => titleNumber === rescuePlayback.titleNumber);
      if (rescueChoice && receipt && readRescueDamage) {
        const { titleNumber, effectiveAngle, chapterStart, chapterEnd, path: { navigation, sourceMap }, title } = rescueChoice;
        const selection = { titleNumber, effectiveAngle, chapterStart, chapterEnd, navigation };
        const damage = readRescueDamage(sourceMap, chapterStart, chapterEnd);
        // Unaffected selections bind only to source evidence, even when an overlapping approved range is damaged.
        const review = savedRescueDamageImpact(damage) === "unaffected" ? null :
          resolveSavedRescueAcceptance(selection, rescueAcceptances, () =>
            earlierAcceptedSelections ??= options.stageRescueSelections ? [] :
              dependencies.savedRescue.readEarlierAcceptedSelections(id, receipt.id, reader));
        rescueReviewReason = review?.reviewReason ?? null;
        savedRescueByBinding.set(bindingId, {
          evidence: savedDvdRescueReviewedEvidence(receipt),
          acceptance: review?.acceptance ?? null, fileIdentity: receipt.record.fileIdentity, selection, title, damage,
          decisionId: rescueDecisions?.get(canonicalJson(selection))?.id ?? null,
        });
      }
      const playback = path?.playback;
      const inspectedTitle = inspectedTitles.get(mapping.source.layoutTitleId);
      const matches = playback && inspectedTitle ? legacySelections.filter((selection) =>
        matchesLegacySelection(selection, mapping, playback, inspectedTitle.chapters),
      ) : [];
      if (includeSelectionIds && playback && inspectedTitle && playback.effectiveAngle === 1) {
        if (matches.length === 1) selectionIdsByBinding.set(bindingId, matches[0]!.id);
        if (matches.length > 1) ambiguousSelectionBindings.add(bindingId);
        const { titleNumber, chapterStart, chapterEnd } = playback;
        const sourceIdentity = chapterStart === null || chapterEnd === null || (chapterStart === 1 && chapterEnd === inspectedTitle.chapters)
          ? { kind: "dvd_title" as const, titleNumber }
          : { kind: "dvd_chapters" as const, titleNumber, chapterStart, chapterEnd };
        selectionSourcesByBinding.set(bindingId, { sourceIdentity, chapterCount: inspectedTitle.chapters });
      }
      const reviewReasons = reviewedLegacy && !receipt && path && matches.length !== 1
        ? [reason("PLAYBACK_REVIEW_REQUIRED", "Review this exact playback path and Media Item for this saved source.")] : [];
      const rescueSource = savedRescueByBinding.get(bindingId);
      if (rescueSource && !rescueFileVerified) reviewReasons.push(rescueSourceChanged);
      if (rescueReviewReason) reviewReasons.push(rescueReviewReason);
      if (rescueSource && matches.length > 1) reviewReasons.push(
        reason("PLAYBACK_REVIEW_REQUIRED", "More than one Disc Selection matches this playback and Media Item."));
      return {
        id: bindingId, mapping, candidates: result.candidates, reviewed: Boolean(selected ?? retained),
        reviewReceiptId: !selected && retained ? bindingReview!.id : null,
        mediaTitle: targetTitles.get(mapping.mediaItemId) ?? null,
        inspectedTitleNumber: inspectedTitle?.number ?? null,
        state: path ? "compatible" : "unresolved", playback: path?.playback ?? null,
        proof: path?.proof ?? null, reasons: path ? [] : result.reasons,
        readinessReasons: [...(path ? [] : result.reasons), ...sourceReasons, ...reviewReasons],
      };
    });
    const reviewEvidence = playbackReviewEvidence(archive.catalogReviewOutcome, checkpointRequired, damageDecision, paths, expected);
    const observationsById = new Map<string, DvdTitleIdentityObservation>(observations.map((item) => [item.id, item]));
    const items = paths.map((item) => ({ ...item, readinessReasons: [...item.readinessReasons,
      ...titleDamageReadiness(reviewEvidence.titleDamage?.state === "accepted" && !excludedByDamageDecision(item, damageDecision?.current),
        assessment, recoveryQuiescent, item, observationsById),
    ] }));
    const compatible = items.filter((item) => item.state === "compatible");
    const ready = compatible.some((item) => item.readinessReasons.length === 0);
    const reasons = compatible.length === 0 ? [bindingUnproved, ...sourceReasons]
      : ready ? [] : [...new Map(compatible.flatMap((item) => item.readinessReasons).map((item) => [item.code, item])).values()];
    return { ...source, selectionIdsByBinding, savedRescueByBinding, playback: {
      expected, items, decisionRevision: catalogDigest(reviewEvidence), reviewEvidence, admissionReasons, readinessReasons: reasons,
    } };
  }

  function read(id: OriginalDiscArchiveId, reader: Reader,
    preferred?: ReadonlyMap<string, ArchivePlaybackCandidate>,
    association?: { discRecordId: DiscRecordId | null },
  ): ArchivePlaybackSnapshot {
    return readProjection(id, reader, { preferred, association }).playback;
  }

  function record(transaction: Transaction, archiveId: OriginalDiscArchiveId, snapshot: ArchivePlaybackSnapshot,
    binding: ArchivePlaybackBinding, timestamp: Date, mutationKey?: string,
    automaticRescueSelectionId?: DiscSelectionId): ArchivePlaybackHistoryItem {
    const { expected, decisionRevision, reviewEvidence, admissionReasons } = snapshot;
    if (mutationKey === undefined && automaticRescueSelectionId === undefined && binding.reviewed) {
      const latest = latestReview(transaction, archiveId, expected.sourceRevision, binding.mapping.mappingId);
      if (latest?.decisionRevision === decisionRevision &&
        canonicalJson(latest.expected) === canonicalJson(expected) &&
        canonicalJson(latest.binding) === canonicalJson(binding)) return latest;
    }
    const historyId = catalogDigest(["archive-playback-history-v1", archiveId, expected, binding, decisionRevision, mutationKey,
      ...(automaticRescueSelectionId === undefined ? [] : [automaticRescueSelectionId])]);
    const item = { id: historyId, recordedAt: timestamp.toISOString(), expected,
      binding: mutationKey === undefined ? binding : { ...binding, reviewReceiptId: historyId },
      readinessReasons: binding.readinessReasons, admissionReasons, decisionRevision, reviewEvidence,
      ...(automaticRescueSelectionId === undefined ? {} : { automaticRescueSelectionId }) };
    return transaction.insert(archivePlaybackHistory).values({
      id: historyId, archiveId, sourceRevision: expected.sourceRevision, mappingId: binding.mapping.mappingId,
      checkpointRevision: expected.checkpoint?.revision ?? null, reviewed: mutationKey !== undefined, value: item,
    }).onConflictDoNothing().returning().get()?.value ??
      transaction.select().from(archivePlaybackHistory).where(eq(archivePlaybackHistory.id, historyId)).get()!.value;
  }

  function preview(reader: Reader, id: OriginalDiscArchiveId, request: ArchivePlaybackRequest) {
    const current = read(id, reader);
    const affectedIds = { originalDiscArchiveId: id, mappingId: request.mappingId };
    if (canonicalJson(request.expected) !== canonicalJson(current.expected)) {
      const code = request.expected.completedRevisionId !== current.expected.completedRevisionId
        ? "STALE_CATALOG_REVISION" : "STALE_ARCHIVE_REVIEW";
      const message = "Cataloging or saved evidence changed. Review the current source and preview again.";
      throw new ArchivePlaybackError(code, message, { current: current.expected, affectedIds, reasons: [reason(code, message)] });
    }
    const binding = current.items.find((item) => item.mapping.mappingId === request.mappingId);
    const candidate = binding?.candidates.find(({ playback }) => canonicalJson(playback) === canonicalJson(request.playback));
    const blockingReasons = !binding ? [reason("CATALOG_MAPPING_UNAVAILABLE", "Select a mapping from the current completed Disc Catalog.")]
      : candidate ? [] : [...binding.reasons, reason("PLAYBACK_PROPOSAL_UNPROVED", "The proposed title, chapter range and angle do not match a proved path for this saved source.")];
    const previewToken = binding && candidate
      ? catalogDigest(["archive-playback-preview-v1", id, request, binding, current.decisionRevision, current.readinessReasons]) : null;
    return { binding, candidate, result: {
      schemaVersion: 1 as const, originalDiscArchiveId: id, ...request, proof: candidate?.proof ?? null, previewToken,
      requiresAcknowledgement: previewToken !== null, blockingReasons, affectedIds,
    } };
  }

  const history: ArchivePlaybackReadAccess["history"] = (id, filters, offset, limit) => {
    const condition = and(eq(archivePlaybackHistory.archiveId, id),
      filters.historyId === undefined ? undefined : or(eq(archivePlaybackHistory.id, filters.historyId),
        sql`json_extract(${archivePlaybackHistory.value}, '$.binding.id') = ${filters.historyId}`),
      filters.revision === undefined ? undefined : eq(archivePlaybackHistory.checkpointRevision, filters.revision));
    const total = database.select({ value: count() }).from(archivePlaybackHistory).where(condition).get()?.value ?? 0;
    const items = database.select({ value: archivePlaybackHistory.value }).from(archivePlaybackHistory).where(condition)
      .orderBy(desc(archivePlaybackHistory.sequence)).limit(limit).offset(offset).all().map(({ value }) => value);
    return { count: total, items };
  };
  const readEncodingSource: ArchivePlaybackReadAccess["readEncodingSource"] = (archiveId) => {
    try {
      return readProjection(archiveId, database, { includeSelectionIds: true });
    } catch (error) {
      // Scope malformed evidence to this archive so another saved source for
      // the same Disc Record can still be read or scheduled.
      if (error instanceof DomainInvariantError || error instanceof RecordNotFoundError ||
          error instanceof SyntaxError || error instanceof TypeError) return null;
      throw error;
    }
  };
  function listArchivesWithCompletedCatalog() {
    const completed = database.select({ id: discCatalogs.discRecordId }).from(discCatalogs)
      .where(isNotNull(discCatalogs.completedRevisionId)).all();
    return [...new Set(readDiscCatalogArchiveLinks(database, completed.map(({ id }) => id)).map(({ id }) => id))];
  }
  const snapshot: ArchivePlaybackReadAccess = {
    read: (id) => read(id, database),
    history,
    readEncodingSource,
    listArchivesWithCompletedCatalog,
    listEncodingCandidates() {
      const linkedArchives = new Set(listArchivesWithCompletedCatalog());
      if (linkedArchives.size === 0) return [];
      const archives = database.selectDistinct({ id: originalDiscArchives.id }).from(originalDiscArchives)
        .innerJoin(discSelections, eq(discSelections.originalDiscArchiveId, originalDiscArchives.id))
        .where(and(eq(originalDiscArchives.legacyCutoverPending, false), eq(discSelections.isCatalogActive, true),
          eq(originalDiscArchives.discKind, "dvd"), eq(originalDiscArchives.archiveFormat, "iso"),
          or(and(eq(originalDiscArchives.integrity, "clean_read"), eq(originalDiscArchives.catalogReviewOutcome, "reviewed_with_selections")),
            and(eq(originalDiscArchives.integrity, "unknown"), exists(database.select({ id: savedDvdRescueReviews.id })
              .from(savedDvdRescueReviews).where(eq(savedDvdRescueReviews.archiveId, originalDiscArchives.id))))),
          inArray(discSelections.kind, ["dvd_title", "dvd_chapters"]),
          dependencies.legacyEncodingSource)).all();
      return archives.flatMap(({ id }) => {
        if (!linkedArchives.has(id)) return [];
        const source = readEncodingSource(id);
        if (!source) return [];
        const { playback, selectionIdsByBinding } = source;
        const completedRevisionId = playback.expected.completedRevisionId;
        if (completedRevisionId === null || playback.admissionReasons.length > 0) return [];
        return playback.items.flatMap((binding) => {
          const discSelectionId = selectionIdsByBinding.get(binding.id);
          if (discSelectionId === undefined || !binding.playback || binding.readinessReasons.length > 0) return [];
          const { titleNumber, chapterStart, chapterEnd } = binding.playback;
          const identity = createDiscSelectionSourceIdentity(chapterStart === null || chapterEnd === null
            ? { kind: "dvd_title", titleNumber }
            : { kind: "dvd_chapters", titleNumber, chapterStart, chapterEnd });
          return [{ bindingId: binding.id, completedRevisionId, discSelectionId, label: binding.mapping.label,
            ...(source.savedRescueByBinding?.has(binding.id) ? { savedRescue: true } : {}),
            sourceDescription: discSelectionSourceDescription(identity) }];
        });
      });
    },
    encodingContextForRevision(revisionId) {
      const revision = database.select({ discRecordId: discCatalogRevisions.discRecordId,
        completed: discCatalogRevisions.completed, currentCompletedRevisionId: discCatalogs.completedRevisionId })
        .from(discCatalogRevisions)
        .leftJoin(discCatalogs, eq(discCatalogs.discRecordId, discCatalogRevisions.discRecordId))
        .where(eq(discCatalogRevisions.id, revisionId)).get();
      if (!revision) return null;
      const { completed, currentCompletedRevisionId, discRecordId } = revision;
      return { completed, currentCompletedRevisionId,
        archiveIds: readDiscCatalogArchiveLinks(database, [discRecordId]).map(({ id }) => id) };
    },
    findBindingHistory(bindingId) {
      return database.select({ archiveId: archivePlaybackHistory.archiveId, mappingId: archivePlaybackHistory.mappingId })
        .from(archivePlaybackHistory)
        .where(sql`json_extract(${archivePlaybackHistory.value}, '$.binding.id') = ${bindingId}`)
        .orderBy(desc(archivePlaybackHistory.sequence)).limit(1).get() ?? null;
    },
  };
  const access: ArchivePlaybackAccess = {
    ...snapshot,
    read: (id) => database.transaction((transaction) => read(id, transaction)),
    readEncodingSource: (id) => database.transaction(() => readEncodingSource(id)),
    listArchivesWithCompletedCatalog: () => database.transaction(listArchivesWithCompletedCatalog),
    listEncodingCandidates: () => database.transaction(snapshot.listEncodingCandidates),
    history: (...args) => database.transaction(() => history(...args)),
    preview: (id, request) => database.transaction((transaction) => preview(transaction, id, request).result),
    commit(id, request, mutationKey, previewToken) {
      return runKeyedWrite(database, mutationKey, bindingOperation, { id, request, previewToken }, (transaction, timestamp) => {
        const { binding, candidate, result } = preview(transaction, id, request);
        if (!binding || !candidate || result.previewToken !== previewToken) {
          const reasons = result.blockingReasons.length ? result.blockingReasons
            : [reason("STALE_ARCHIVE_REVIEW", "The reviewed evidence changed. Preview the playback binding again.")];
          throw new ArchivePlaybackError(result.blockingReasons.length ? "PLAYBACK_BINDING_UNRESOLVED" : "STALE_ARCHIVE_REVIEW",
            reasons[0]!.message, { current: result.expected, affectedIds: result.affectedIds, reasons });
        }
        const reviewed = read(id, transaction, new Map([[request.mappingId, candidate]]));
        const decision = record(transaction, id, reviewed, reviewed.items.find((item) => item.mapping.mappingId === request.mappingId)!, timestamp, mutationKey);
        if (candidate.proof.kind === "saved_dvd_rescue") dependencies.materializeSavedRescue(transaction, id, timestamp);
        return { schemaVersion: 1 as const, originalDiscArchiveId: id, decision };
      });
    },
  };
  return {
    access, snapshot, read,
    readEncoding: (id: OriginalDiscArchiveId, reader: Reader) => readProjection(id, reader, { includeSelectionIds: true }),
    // Catalog writes can allocate Disc Selections from recorded proof during an ISO outage.
    // The regular projection still verifies the live file for history and Encoding.
    readForRescueSelectionStaging: (id: OriginalDiscArchiveId, reader: Reader) =>
      readProjection(id, reader, { includeSelectionIds: true, stageRescueSelections: true }),
    recordAdoptedBindings(transaction: Transaction, id: OriginalDiscArchiveId,
      bindings: readonly (ArchivePlaybackCandidate & { mappingId: string })[], timestamp: Date) {
      const reviewed = read(id, transaction, new Map(bindings.map((binding) => [binding.mappingId, binding])));
      for (const item of reviewed.items) {
        record(transaction, id, reviewed, item, timestamp, "rearchive-acceptance");
      }
    },
    retain(transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date, previous?: ArchivePlaybackSnapshot,
      automaticRescueSelections?: ReadonlyMap<string, DiscSelectionId>) {
      let current: ArchivePlaybackSnapshot;
      try {
        current = previous ?? read(id, transaction);
      } catch (error) {
        // A corrupt Catalog projection cannot provide playback evidence or
        // prevent committing an otherwise valid Recovery checkpoint.
        if (error instanceof DomainInvariantError || error instanceof RecordNotFoundError || error instanceof TypeError) return;
        throw error;
      }
      for (const item of current.items) {
        record(transaction, id, current, item, timestamp, undefined, automaticRescueSelections?.get(item.id));
      }
    },
  };
}
