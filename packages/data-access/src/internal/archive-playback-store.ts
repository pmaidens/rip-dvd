import { and, count, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { ArchivePlaybackError } from "../archive-playback.js";
import type {
  ArchivePlaybackAccess, ArchivePlaybackBinding, ArchivePlaybackCandidate, ArchivePlaybackHistoryItem,
  ArchivePlaybackReadAccess, ArchivePlaybackReason, ArchivePlaybackRequest, ArchivePlaybackReviewEvidence, ArchivePlaybackSnapshot, CatalogMapping,
} from "../archive-playback.js";
import { archiveReviewSourceRevision } from "../archive-review-source.js";
import { canonicalJson } from "../canonical-json.js";
import type { DiscCatalogState } from "../disc-catalog.js";
import { DomainInvariantError, RecordNotFoundError } from "../errors.js";
import type { DvdStructuralCheckpoint } from "../dvd-structural-assessment.js";
import { DVD_RECOVERY_EVIDENCE_ENCODING, DVD_RECOVERY_EVIDENCE_FORMAT } from "../dvd-recovery-evidence.js";
import type {
  DiscRecordId, DvdArchiveEvidenceHeader, DvdTitleIdentityObservation, OriginalDiscArchiveId,
} from "../types.js";
import { findArchiveDiscRecordIds } from "./disc-catalog-archive-links.js";
import { catalogLayout } from "./disc-catalog-layout.js";
import { legacyArchiveLayout } from "./disc-catalog-legacy-evidence.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import { runKeyedWrite } from "./keyed-write.js";
import { requireRow } from "./persistence.js";
import {
  archiveJobs, archivePlaybackHistory, dvdArchiveEvidenceManifests, dvdTitleIdentityObservations,
  dvdTitleIdentitySets, discSelections, mediaItems, originalDiscArchives,
} from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Archive = typeof originalDiscArchives.$inferSelect;
type RecordedEvidence = (id: OriginalDiscArchiveId, hasMappings: boolean) => {
  header: DvdArchiveEvidenceHeader | null;
  observations: readonly DvdTitleIdentityObservation[];
  titleDamage: ArchivePlaybackReviewEvidence["titleDamage"];
  titleEvidenceInvalid: boolean;
};
type ReadInitialStructure = (checkpoint: DvdStructuralCheckpoint) => string | null;

const bindingOperation = "archive_review.bind_playback";
const reason = (code: string, message: string): ArchivePlaybackReason => ({ code, message });
const catalogIncomplete = reason("PLAYBACK_BINDING_UNRESOLVED", "Playback binding requires a completed Disc Catalog.");
const bindingUnproved = reason("PLAYBACK_BINDING_UNRESOLVED", "Review this selection against the exact saved playback evidence.");

function readOrigin(reader: Reader, archive: Archive, header: DvdArchiveEvidenceHeader, readInitialStructure: ReadInitialStructure) {
  const initial = reader.select({
    id: dvdArchiveEvidenceManifests.id, ranges: dvdArchiveEvidenceManifests.unrecoveredSourceRanges,
    digest: dvdArchiveEvidenceManifests.manifestDigest,
  }).from(dvdArchiveEvidenceManifests).where(and(
    eq(dvdArchiveEvidenceManifests.originalDiscArchiveId, archive.id),
    eq(dvdArchiveEvidenceManifests.revision, 1),
  )).get();
  if (!initial || archive.boundaryExcludedSectorCount !== 0 ||
    archive.boundaryReportedSizeBytes !== archive.boundaryPublishedSizeBytes ||
    archive.boundaryPublishedSizeBytes !== archive.sizeBytes) return null;
  const structure = initial.ranges.length ? readInitialStructure({
    originalDiscArchiveId: archive.id, manifestId: initial.id, manifestRevision: 1, manifestDigest: initial.digest,
    acceptedEndLbaExclusive: header.acceptedEndLbaExclusive,
  }) : null;
  if (initial.ranges.length && !structure) return null;
  const rows = reader.select({ observation: dvdTitleIdentityObservations }).from(dvdTitleIdentityObservations)
    .innerJoin(dvdTitleIdentitySets, eq(dvdTitleIdentitySets.manifestId, dvdTitleIdentityObservations.manifestId))
    .where(and(eq(dvdTitleIdentitySets.manifestId, initial.id),
      eq(dvdTitleIdentitySets.originalDiscArchiveId, archive.id),
      eq(dvdTitleIdentitySets.manifestRevision, 1), eq(dvdTitleIdentitySets.manifestDigest, initial.digest),
      eq(dvdTitleIdentityObservations.continuityResult, "initial"),
      ...(header.currentManifestRevision === 1 ? [eq(dvdTitleIdentitySets.manifestDigest, header.currentManifestDigest)] : []),
    )).all().map(({ observation }) => observation);
  return { rows, structure };
}

function readProofs(reader: Reader, archive: Archive, catalog: DiscCatalogState, header: DvdArchiveEvidenceHeader | null,
  observations: readonly DvdTitleIdentityObservation[], evidenceInvalid: boolean, checkpointRequired: boolean,
  readInitialStructure: ReadInitialStructure) {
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
  const origin = header ? readOrigin(reader, archive, header, readInitialStructure) : null;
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

function readiness(archive: Archive, checkpointRequired: boolean): ArchivePlaybackReason[] {
  const reasons: ArchivePlaybackReason[] = [];
  if (archive.catalogReviewOutcome === "archive_only") {
    reasons.push(reason("CATALOG_REVIEW_ARCHIVE_ONLY", "Reopen Archive Review before using this saved source for Encoding."));
  } else if (archive.catalogReviewOutcome !== "reviewed_with_selections") {
    reasons.push(archive.rearchiveSourceArchiveId !== null
      ? reason("REARCHIVE_ACCEPTANCE_REQUIRED", "Accept this Re-archive before using it for Encoding.")
      : reason("ARCHIVE_REVIEW_REQUIRED", "Review this saved source before using it for Encoding."));
  }
  if (archive.legacyCutoverPending) reasons.push(reason("ARCHIVE_STAGED", "Complete the archive migration before using this source."));
  if (checkpointRequired) reasons.push(DVD_RECOVERY_EVIDENCE_ENCODING);
  return reasons;
}

export function createArchivePlaybackAccess(database: Database, dependencies: {
  readCatalog: (id: DiscRecordId, reader: Reader) => DiscCatalogState;
  readEvidence: RecordedEvidence;
  readInitialStructure: ReadInitialStructure;
}) {
  function read(id: OriginalDiscArchiveId, reader: Reader): ArchivePlaybackSnapshot {
    const archive = requireRow(reader.select().from(originalDiscArchives).where(eq(originalDiscArchives.id, id)).get(), "Original Disc Archive", id);
    const ids = findArchiveDiscRecordIds(reader, id);
    const catalog = ids.length === 1 ? dependencies.readCatalog(ids[0]!, reader) : undefined;
    const checkpointJob = reader.select({ id: archiveJobs.id }).from(archiveJobs).where(and(
      eq(archiveJobs.originalDiscArchiveId, id), eq(archiveJobs.evidenceFormat, DVD_RECOVERY_EVIDENCE_FORMAT),
    )).get();
    const mappings = catalog?.completed?.dispositions.filter((item) => item.action === "map") ?? [];
    let header: DvdArchiveEvidenceHeader | null = null;
    let observations: readonly DvdTitleIdentityObservation[] = [];
    let evidenceInvalid = false;
    let titleDamage: ArchivePlaybackReviewEvidence["titleDamage"] = null;
    try {
      ({ header, observations, titleDamage, titleEvidenceInvalid: evidenceInvalid } = dependencies.readEvidence(id, mappings.length > 0));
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
    const sourceReasons = readiness(archive, checkpointRequired);
    const reviewEvidence = { outcome: archive.catalogReviewOutcome, titleDamage };
    const decisionRevision = catalogDigest(reviewEvidence);
    if (!catalog || !catalog.completed) {
      return { expected, items: [], readinessReasons: [catalogIncomplete, ...sourceReasons], decisionRevision, reviewEvidence };
    }
    const completed = catalog.completed;
    const layoutCurrent = completed.identificationRevision === catalog.expected.identificationRevision &&
      completed.layoutRevision === catalog.expected.layoutRevision;
    const reviewRequired = !layoutCurrent || (!catalog.draft && catalog.reviewRequired);
    const proofs = readProofs(reader, archive, catalog, header, observations, evidenceInvalid, checkpointRequired, dependencies.readInitialStructure);
    const targets = mappings.length ? reader.select({ id: mediaItems.id }).from(mediaItems)
      .where(inArray(mediaItems.id, mappings.map(({ mediaItemId }) => mediaItemId))).all() : [];
    const targetIds = new Set(targets.map(({ id }) => id));
    const legacySelections = !checkpointRequired && archive.catalogReviewOutcome === "reviewed_with_selections"
      ? reader.select().from(discSelections).where(and(eq(discSelections.originalDiscArchiveId, id), eq(discSelections.isCatalogActive, true))).all()
      : [];
    const reviewed = reader.select({ value: archivePlaybackHistory.value }).from(archivePlaybackHistory)
      .where(and(eq(archivePlaybackHistory.archiveId, id), eq(archivePlaybackHistory.reviewed, true),
        eq(archivePlaybackHistory.sourceRevision, expected.sourceRevision)))
      .orderBy(desc(archivePlaybackHistory.sequence)).all().map(({ value }) => value);
    const items = mappings.map((mapping): ArchivePlaybackBinding => {
      const blocked = reviewRequired
        ? reason("MAPPING_REVIEW_REQUIRED", "Resolve the completed Catalog against the current Disc Identification and title layout.")
        : !targetIds.has(mapping.mediaItemId) ? reason("CATALOG_TARGET_UNAVAILABLE", "Review the mapping's missing Media Item in the Disc Catalog.")
        : null;
      const result = blocked ? { candidates: [], automatic: null, reasons: [blocked] } : proofs.find(mapping);
      const receipt = reviewed.find(({ binding, expected: prior }) =>
        prior.archiveReviewRevision === expected.archiveReviewRevision &&
        binding.mapping.mappingId === mapping.mappingId &&
        canonicalJson(binding.mapping.source) === canonicalJson(mapping.source) &&
        binding.mapping.mediaItemId === mapping.mediaItemId &&
        result.candidates.some(({ playback, proof }) => canonicalJson([playback, proof]) === canonicalJson([binding.playback, binding.proof])));
      const path = receipt ? receipt.binding : result.automatic;
      const bindingId = catalogDigest(["archive-playback-v1", id, expected.sourceRevision, completed.id, mapping.mappingId, path?.playback, path?.proof]);
      const legacyProof = path?.playback && legacySelections.some((selection) => {
        const { titleNumber, chapterStart, chapterEnd } = path.playback!;
        return selection.mediaItemId === mapping.mediaItemId && selection.titleNumber === titleNumber &&
          (chapterStart === null ? selection.kind === "dvd_title" : selection.kind === "dvd_chapters" &&
            selection.chapterStart === chapterStart && selection.chapterEnd === chapterEnd);
      });
      const reviewReasons = !checkpointRequired && path && archive.catalogReviewOutcome === "reviewed_with_selections" && !legacyProof
        ? [reason("PLAYBACK_REVIEW_REQUIRED", "Review this exact playback path and Media Item for this saved source.")] : [];
      return {
        id: bindingId, mapping, candidates: result.candidates, reviewed: receipt !== undefined,
        state: path ? "compatible" : "unresolved", playback: path?.playback ?? null,
        proof: path?.proof ?? null, reasons: path ? [] : result.reasons,
        readinessReasons: [...(path ? [] : result.reasons), ...sourceReasons, ...reviewReasons],
      };
    });
    return { expected, items, decisionRevision, reviewEvidence, readinessReasons: [
      ...(items.some((item) => item.state === "compatible") ? [] : [bindingUnproved]),
      ...sourceReasons,
      ...(sourceReasons.length === 0 && items.some((item) => item.state === "compatible") && items.every((item) => item.readinessReasons.length > 0)
        ? items.find((item) => item.state === "compatible")!.readinessReasons : []),
    ] };
  }

  function record(transaction: Transaction, archiveId: OriginalDiscArchiveId, snapshot: ArchivePlaybackSnapshot,
    binding: ArchivePlaybackBinding, timestamp: Date): ArchivePlaybackHistoryItem {
    const { expected, decisionRevision, reviewEvidence } = snapshot;
    const historyId = catalogDigest(["archive-playback-history-v1", archiveId, expected, binding, decisionRevision]);
    const item = { id: historyId, recordedAt: timestamp.toISOString(), expected, binding,
      readinessReasons: binding.readinessReasons, decisionRevision, reviewEvidence };
    return transaction.insert(archivePlaybackHistory).values({
      id: historyId, archiveId, sourceRevision: expected.sourceRevision,
      checkpointRevision: expected.checkpoint?.revision ?? null, reviewed: binding.reviewed, value: item,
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
    return { current, binding, candidate, result: {
      schemaVersion: 1 as const, originalDiscArchiveId: id, ...request, previewToken,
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
  const snapshot: ArchivePlaybackReadAccess = { read: (id) => read(id, database), history };
  const access: ArchivePlaybackAccess = {
    read: (id) => database.transaction((transaction) => read(id, transaction)),
    history: (...args) => database.transaction(() => history(...args)),
    preview: (id, request) => database.transaction((transaction) => preview(transaction, id, request).result),
    commit(id, request, mutationKey, previewToken) {
      return runKeyedWrite(database, mutationKey, bindingOperation, { id, request, previewToken }, (transaction, timestamp) => {
        const { current, binding, candidate, result } = preview(transaction, id, request);
        if (!binding || !candidate || result.previewToken !== previewToken) {
          const reasons = result.blockingReasons.length ? result.blockingReasons
            : [reason("STALE_ARCHIVE_REVIEW", "The reviewed evidence changed. Preview the playback binding again.")];
          throw new ArchivePlaybackError(result.blockingReasons.length ? "PLAYBACK_BINDING_UNRESOLVED" : "STALE_ARCHIVE_REVIEW",
            reasons[0]!.message, { current: result.expected, affectedIds: result.affectedIds, reasons });
        }
        const decision = record(transaction, id, current, {
          ...binding, ...candidate,
          id: catalogDigest(["archive-playback-v1", id, current.expected.sourceRevision, current.expected.completedRevisionId,
            binding.mapping.mappingId, candidate.playback, candidate.proof]),
          reviewed: true, state: "compatible", reasons: [],
          readinessReasons: binding.readinessReasons.filter((item) => !binding.reasons.includes(item)),
        }, timestamp);
        return { schemaVersion: 1 as const, originalDiscArchiveId: id, decision };
      });
    },
  };
  return {
    access, snapshot, read,
    retain(transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date) {
      let current: ArchivePlaybackSnapshot;
      try {
        current = read(id, transaction);
      } catch (error) {
        // A corrupt Catalog projection cannot provide playback evidence or
        // prevent committing an otherwise valid Recovery checkpoint.
        if (error instanceof DomainInvariantError || error instanceof RecordNotFoundError || error instanceof TypeError) return;
        throw error;
      }
      for (const item of current.items) record(transaction, id, current, item, timestamp);
    },
  };
}
