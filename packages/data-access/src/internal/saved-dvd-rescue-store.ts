import { createHash, randomUUID } from "node:crypto";

import { and, asc, desc, eq, exists, inArray, ne, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { archiveBoundaryEvidenceFromRecord } from "../archive-boundary.js";
import { archiveReviewSourceRevision } from "../archive-review-source.js";
import { canonicalJson } from "../canonical-json.js";
import { RecordNotFoundError } from "../errors.js";
import { createSavedRescueDamageReader } from "../saved-dvd-rescue-playback.js";
import {
  savedRescueDamageImpact,
  type SavedDvdRescueAcceptance, type SavedDvdRescueBindingSource, type SavedDvdRescueDamage, type SavedDvdRescueDecision, type SavedDvdRescueEvidence,
  type SavedDvdRescueRecord, type SavedDvdRescueWithdrawal, type SavedDvdRescueWithdrawalWork,
} from "../saved-dvd-rescue.js";
import type { DiscRecordId, OriginalDiscArchiveId } from "../types.js";
import { catalogLayout } from "./disc-catalog-layout.js";
import { legacyArchiveLayout } from "./disc-catalog-legacy-evidence.js";
import { readKeyedOutcome, runKeyedWrite } from "./keyed-write.js";
import {
  archiveJobs, archiveRecoveries, archiveRequests, discSelections, dvdArchiveEvidenceHeaders, encodeJobs, originalDiscArchives,
  savedDvdRescueAcceptances, savedDvdRescueReviews,
} from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export const savedDvdRescueOperation = "archive_review.record_saved_rescue";
export const savedDvdRescueAcceptanceOperation = "archive_review.accept_saved_rescue_title_damage";
export const savedDvdRescueHandoffAction = "handoff_saved_rescue_approval";
export const savedDvdRescueHandoffOperation = `archive_review.${savedDvdRescueHandoffAction}`;
const withdrawAction = "withdraw_saved_rescue_title_damage";
export const savedDvdRescueWithdrawalOperation = `archive_review.${withdrawAction}`;

type Receipt = typeof savedDvdRescueReviews.$inferSelect;
type Approval = Pick<SavedDvdRescueAcceptance, "selection" | "operator" | "observedPlaybackDamage"> & { damage: SavedDvdRescueDamage };
type HandoffDecision = SavedDvdRescueAcceptance | (Omit<SavedDvdRescueAcceptance, "decision" | "damageImpact"> & {
  decision: "not_required";
  damageImpact: "unaffected";
});

export function savedDvdRescueReviewedEvidence({ id, record }: Receipt) {
  const { evidence, sourceRevision } = record;
  return {
    receiptId: `saved-dvd-rescue-${id}`, sourceRevision, rescueMapSha256: evidence.rescueMapSha256,
    source: { sha256: evidence.sourceSha256, sizeBytes: evidence.rescueMap.imageByteCount },
  };
}

export class SavedDvdRescueConflictError extends Error {
  constructor(readonly code: "RESCUE_SOURCE_UNAVAILABLE" | "RESCUE_PROVENANCE_MISMATCH" | "STALE_ARCHIVE_REVIEW", message: string) {
    super(message);
  }
}

export function createSavedDvdRescueStore(database: Database, materialize: (
  transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date, bindingId?: string,
) => void) {
  function read(id: OriginalDiscArchiveId, reader: Reader = database) {
    const archive = reader.select().from(originalDiscArchives).where(eq(originalDiscArchives.id, id)).get();
    if (!archive) throw new RecordNotFoundError("Original Disc Archive", id);
    const recovery = reader.select({ id: archiveRecoveries.id }).from(archiveRecoveries)
      .where(eq(archiveRecoveries.originalDiscArchiveId, id)).get();
    const checkpoint = reader.select({ id: dvdArchiveEvidenceHeaders.originalDiscArchiveId }).from(dvdArchiveEvidenceHeaders)
      .where(eq(dvdArchiveEvidenceHeaders.originalDiscArchiveId, id)).get();
    const jobs = reader.select({ job: archiveJobs, request: archiveRequests }).from(archiveJobs)
      .innerJoin(archiveRequests, eq(archiveRequests.id, archiveJobs.archiveRequestId))
      .where(eq(archiveJobs.originalDiscArchiveId, id)).orderBy(archiveJobs.id).all();
    const available = archive.discKind === "dvd" && archive.archiveFormat === "iso" && archive.integrity === "unknown" &&
      !recovery && !checkpoint && jobs.length > 0 && jobs.every(({ job, request }) =>
        job.evidenceFormat === null && request.evidenceFormat === null && job.status === "completed" &&
        request.status === "fulfilled");
    const latest = reader.select().from(savedDvdRescueReviews).where(eq(savedDvdRescueReviews.archiveId, id))
      .orderBy(desc(savedDvdRescueReviews.id)).limit(1).get() ?? null;
    const sourceRevision = createHash("sha256").update(JSON.stringify([
      archiveReviewSourceRevision(archive, null), archive.boundaryPolicyVersion, archive.boundaryReportedSizeBytes,
      archive.boundaryPublishedSizeBytes, archive.boundaryFirstExcludedLba, archive.boundaryMaximumReferencedLba,
      jobs.map(({ job, request }) => [job.id, job.detectedDiscId, request.id, request.detectedDiscId]),
    ])).digest("hex");
    return {
      archive, available, latest,
      expected: { archiveReviewRevision: archive.updatedAt.toISOString(),
        sourceRevision, checkpoint: null, receiptId: latest?.id ?? null },
    };
  }

  function requireSource(reader: Reader, id: OriginalDiscArchiveId, evidence: SavedDvdRescueEvidence) {
    const source = read(id, reader);
    if (!source.available) {
      throw new SavedDvdRescueConflictError("RESCUE_SOURCE_UNAVAILABLE",
        "Rescue evidence requires a manually published DVD ISO without an Archive Recovery checkpoint or an active writer.");
    }
    const job = reader.select().from(archiveJobs).where(and(eq(archiveJobs.originalDiscArchiveId, id),
      eq(archiveJobs.id, evidence.archiveJobId as typeof archiveJobs.$inferSelect.id))).get();
    const map = evidence.rescueMap;
    const boundary = archiveBoundaryEvidenceFromRecord(source.archive);
    const boundaryMatches = map.declaredByteCount === (boundary?.reportedSizeBytes ?? source.archive.sizeBytes) &&
      (map.declaredByteCount === map.imageByteCount || (
        map.schemaVersion === 3 && boundary !== null && "maximumReferencedLba" in boundary &&
        boundary.publishedSizeBytes === map.imageByteCount && boundary.firstExcludedLba === map.totalSectorCount
      ));
    if (evidence.archiveId !== id || !job || job.detectedDiscId !== source.archive.detectedDiscId ||
      job.archiveRequestId !== evidence.rescueMap.archiveRequestId ||
      source.archive.fingerprint !== evidence.rescueMap.fingerprint || source.archive.sizeBytes !== map.imageByteCount || !boundaryMatches) {
      throw new SavedDvdRescueConflictError("RESCUE_PROVENANCE_MISMATCH",
        "The rescue map does not match the saved archive, publication job, request, fingerprint, and extent.");
    }
    if (source.latest && source.latest.record.evidence.sourceSha256 !== evidence.sourceSha256) {
      throw new SavedDvdRescueConflictError("RESCUE_PROVENANCE_MISMATCH",
        "A verified rescue already ties this publication to a different ISO checksum.");
    }
    return source;
  }

  type Expected = ReturnType<typeof read>["expected"];
  type Result = ReturnType<typeof result>;
  type HandoffResult = Result & { action: typeof savedDvdRescueHandoffAction; decisions: HandoffDecision[] };
  function result(id: OriginalDiscArchiveId, receipt: Receipt) {
    const { evidence, inspection } = receipt.record;
    const { rescueMap, playbackObservation } = evidence;
    const { recoveryProtocol: protocol, totalSectorCount, sectorSizeBytes } = rescueMap;
    const readDamage = createSavedRescueDamageReader(receipt.record);
    const { receiptId, source } = savedDvdRescueReviewedEvidence(receipt);
    return {
      schemaVersion: 1 as const, originalDiscArchiveId: id,
      rescue: {
        id: receiptId, recordedAt: receipt.createdAt.toISOString(), source,
        provenance: { archiveJobId: evidence.archiveJobId, archiveRequestId: rescueMap.archiveRequestId,
          fingerprint: rescueMap.fingerprint, rescueMapVersion: rescueMap.schemaVersion, rescueMapSha256: evidence.rescueMapSha256,
          recoveryPolicy: rescueMap.recoveryPolicyVersion },
        unrecoveredSource: { totalSectorCount, sectorSizeBytes, badSectorCount: protocol.badSectorCount, badAreaCount: protocol.badAreaCount },
        inspection: { ...inspection, paths: inspection.paths.map((path) => {
          if (path.state === "unresolved") return path;
          const { sourceMap, ...playback } = path;
          const damage = readDamage(sourceMap, path.chapterStart, path.chapterEnd);
          return { ...playback, damage, damageImpact: savedRescueDamageImpact(damage) };
        }) },
        playbackObservation: playbackObservation ? { ...playbackObservation, provenance: "operator_reported" as const } : null,
      },
    };
  }

  function assertExpected(current: Expected, expected: Expected) {
    if (current.archiveReviewRevision !== expected.archiveReviewRevision || current.sourceRevision !== expected.sourceRevision ||
      current.receiptId !== expected.receiptId) {
      throw new SavedDvdRescueConflictError("STALE_ARCHIVE_REVIEW", "The saved source or its rescue evidence changed.");
    }
  }

  function requireHandoffSource(reader: Reader, id: OriginalDiscArchiveId, evidence: SavedDvdRescueEvidence) {
    const source = requireSource(reader, id, evidence);
    const recorded = source.latest?.record.evidence;
    if (recorded && (recorded.archiveJobId !== evidence.archiveJobId || recorded.rescueMapSha256 !== evidence.rescueMapSha256)) {
      throw new SavedDvdRescueConflictError("RESCUE_PROVENANCE_MISMATCH",
        "The handoff evidence differs from the recorded rescue evidence. Review the current evidence before proceeding.");
    }
    return source;
  }

  function insertReceipt(transaction: Transaction, id: OriginalDiscArchiveId, timestamp: Date, verified: SavedDvdRescueRecord) {
    return transaction.insert(savedDvdRescueReviews).values({ archiveId: id, record: verified, createdAt: timestamp }).returning().get()!;
  }

  function approvalReceipt(receipt: Receipt, timestamp: Date, approval: Approval) {
    return { ...savedDvdRescueReviewedEvidence(receipt), ...approval, id: randomUUID(), recordedAt: timestamp.toISOString() };
  }

  function insertAcceptance(transaction: Transaction, receipt: Receipt, timestamp: Date, approval: Approval,
    damageImpact: SavedDvdRescueAcceptance["damageImpact"],
  ) {
    const decision: SavedDvdRescueAcceptance = {
      ...approvalReceipt(receipt, timestamp, approval), decision: "accepted", damageImpact,
    };
    transaction.insert(savedDvdRescueAcceptances).values({ reviewId: receipt.id, decision }).run();
    return decision;
  }

  return {
    read,
    listArchivesWithCurrentAcceptances(reader: Reader) {
      return reader.select({ archiveId: savedDvdRescueReviews.archiveId }).from(savedDvdRescueReviews)
        .where(and(
          exists(reader.select({ sequence: savedDvdRescueAcceptances.sequence }).from(savedDvdRescueAcceptances)
            .where(eq(savedDvdRescueAcceptances.reviewId, savedDvdRescueReviews.id))),
          sql`not exists (
            select 1 from saved_dvd_rescue_reviews as newer
            where newer.archive_id = ${savedDvdRescueReviews.archiveId} and newer.id > ${savedDvdRescueReviews.id}
          )`,
        )).all().map(({ archiveId }) => archiveId);
    },
    readCurrentDecisions(reviewId: number, reader: Reader = database) {
      const history = reader.select({ record: savedDvdRescueAcceptances.decision }).from(savedDvdRescueAcceptances)
        .where(eq(savedDvdRescueAcceptances.reviewId, reviewId)).orderBy(asc(savedDvdRescueAcceptances.sequence)).all();
      const current = new Map<string, SavedDvdRescueDecision>();
      for (const { record } of history) {
        const selection = canonicalJson(record.selection);
        const decision = "withdrawal" in record ? { ...record.withdrawal, selection: record.selection } : record;
        // Keep first-approval order within each period of active acceptance,
        // so another approval for the same scope does not reorder overlapping scopes.
        if (current.get(selection)?.decision === "withdrawn") current.delete(selection);
        current.set(selection, decision);
      }
      return current;
    },
    withdrawalWork(id: OriginalDiscArchiveId, accepted: SavedDvdRescueAcceptance): SavedDvdRescueWithdrawalWork[] {
      const status = sql<SavedDvdRescueWithdrawalWork["status"]>`${encodeJobs.status}`;
      return database.select({ id: encodeJobs.id, discSelectionId: encodeJobs.discSelectionId, status }).from(encodeJobs)
        .innerJoin(discSelections, eq(discSelections.id, encodeJobs.discSelectionId))
        .where(and(eq(discSelections.originalDiscArchiveId, id),
          inArray(encodeJobs.status, ["queued", "running", "cancellation_requested"]),
          sql`json_extract(${encodeJobs.expectedSourceDecision}, '$.reviewSetIdentity') = ${accepted.receiptId}`,
          sql`json_extract(${encodeJobs.expectedSourceDecision}, '$.acceptanceIdentity') = ${accepted.id}`))
        .orderBy(asc(encodeJobs.id)).all();
    },
    withdrawnAcceptanceIds(ids: readonly string[]) {
      if (ids.length === 0) return [];
      const acceptedDecisionId = sql<string>`json_extract(${savedDvdRescueAcceptances.decision}, '$.withdrawal.acceptedDecisionId')`;
      return database.select({ acceptedDecisionId }).from(savedDvdRescueAcceptances)
        .where(inArray(acceptedDecisionId, [...ids])).all().map((row) => row.acceptedDecisionId);
    },
    readEarlierAcceptedSelections(archiveId: OriginalDiscArchiveId, reviewId: number, reader: Reader) {
      return reader.select({ decision: savedDvdRescueAcceptances.decision }).from(savedDvdRescueAcceptances)
        .innerJoin(savedDvdRescueReviews, eq(savedDvdRescueReviews.id, savedDvdRescueAcceptances.reviewId))
        .where(and(eq(savedDvdRescueReviews.archiveId, archiveId), ne(savedDvdRescueReviews.id, reviewId)))
        .all().map(({ decision }) => decision.selection);
    },
    accept(key: string, id: OriginalDiscArchiveId,
      input: { mappingId: string; operator: string; observedPlaybackDamage: boolean; previewToken: string },
      verify: () => { source: SavedDvdRescueBindingSource; bindingId: string },
    ) {
      return runKeyedWrite(database, key, savedDvdRescueAcceptanceOperation, { originalDiscArchiveId: id, ...input }, (transaction, timestamp) => {
        const { source: { evidence, selection, damage }, bindingId } = verify();
        const { latest } = read(id, transaction);
        if (!latest || evidence.receiptId !== `saved-dvd-rescue-${latest.id}`) {
          throw new SavedDvdRescueConflictError("STALE_ARCHIVE_REVIEW", "The saved rescue evidence changed. Preview again.");
        }
        const damageImpact = savedRescueDamageImpact(damage);
        if (damageImpact === "unaffected") {
          throw new SavedDvdRescueConflictError("STALE_ARCHIVE_REVIEW", "This selection is eligible without Title Damage Acceptance.");
        }
        const decision = insertAcceptance(transaction, latest, timestamp,
          { selection, operator: input.operator, observedPlaybackDamage: input.observedPlaybackDamage, damage }, damageImpact);
        materialize(transaction, id, timestamp, bindingId);
        return { schemaVersion: 1 as const, originalDiscArchiveId: id, action: "accept_saved_rescue_title_damage" as const, decision };
      });
    },
    prepareHandoff(key: string, id: OriginalDiscArchiveId, inputDigest: string, evidence: SavedDvdRescueEvidence) {
      return database.transaction((reader) => {
        const prior = readKeyedOutcome<HandoffResult>(reader, key, savedDvdRescueHandoffOperation, { originalDiscArchiveId: id, inputDigest });
        return prior ? { replay: prior.outcome, source: null } : { replay: null, source: requireHandoffSource(reader, id, evidence) };
      });
    },
    handoff(key: string, id: OriginalDiscArchiveId, inputDigest: string, expected: Expected,
      verified: SavedDvdRescueRecord, selections: readonly Approval[], assertCurrentFile: () => void) {
      return runKeyedWrite(database, key, savedDvdRescueHandoffOperation, { originalDiscArchiveId: id, inputDigest },
        (transaction, timestamp): HandoffResult => {
          const source = requireHandoffSource(transaction, id, verified.evidence);
          assertExpected(source.expected, expected);
          assertCurrentFile();
          const latest = source.latest;
          // A separately reported Playback Observation is part of the prior
          // immutable receipt. The approval is for the published ISO and map.
          const verifiedRecord = latest ? { ...verified, evidence: latest.record.evidence } : verified;
          const receipt = latest && canonicalJson(latest.record) === canonicalJson(verifiedRecord)
            ? latest : insertReceipt(transaction, id, timestamp, verifiedRecord);
          const decisions = selections.map((approval): HandoffDecision => {
            const damageImpact = savedRescueDamageImpact(approval.damage);
            return damageImpact === "unaffected"
              ? { ...approvalReceipt(receipt, timestamp, approval), decision: "not_required", damageImpact }
              : insertAcceptance(transaction, receipt, timestamp, approval, damageImpact);
          });
          materialize(transaction, id, timestamp);
          assertCurrentFile();
          return { ...result(id, receipt), action: savedDvdRescueHandoffAction, decisions };
        });
    },
    withdraw(key: string, id: OriginalDiscArchiveId,
      input: { acceptedDecisionId: string; operator: string; previewToken: string },
      verify: () => { reviewId: number; accepted: SavedDvdRescueAcceptance; affectedWork: SavedDvdRescueWithdrawalWork[] },
    ) {
      return runKeyedWrite(database, key, savedDvdRescueWithdrawalOperation, { originalDiscArchiveId: id, ...input }, (transaction, timestamp) => {
        const { reviewId, accepted, affectedWork } = verify();
        const { receiptId, sourceRevision, rescueMapSha256, source, selection } = accepted;
        const withdrawal: Omit<SavedDvdRescueWithdrawal, "selection"> = {
          receiptId, sourceRevision, rescueMapSha256, source, affectedWork,
          operator: input.operator, decision: "withdrawn", acceptedDecisionId: accepted.id,
          id: randomUUID(), recordedAt: timestamp.toISOString(),
        };
        // Older readers use the latest matching selection. An empty id is
        // rejected as source authority and cannot match a queued decision.
        // A missing id would be read as automatic unaffected authority.
        transaction.insert(savedDvdRescueAcceptances).values({ reviewId, decision: { id: "", selection, withdrawal } }).run();
        return { schemaVersion: 1 as const, originalDiscArchiveId: id, action: withdrawAction, decision: { ...withdrawal, selection } };
      });
    },
    playbackLayout(id: OriginalDiscArchiveId, evidence: SavedDvdRescueEvidence, discRecordId: DiscRecordId) {
      const { archive } = requireSource(database, id, evidence);
      const origin = legacyArchiveLayout(database, archive, evidence.archiveJobId as typeof archiveJobs.$inferSelect.id);
      return origin?.originalInspection ? catalogLayout(discRecordId, origin.fingerprint, origin.titles) : null;
    },
    requireSource: (id: OriginalDiscArchiveId, evidence: SavedDvdRescueEvidence) =>
      database.transaction((reader) => requireSource(reader, id, evidence)),
    present: result,
    prepare(key: string, id: OriginalDiscArchiveId, previewToken: string, evidenceDigest: string, evidence: SavedDvdRescueEvidence) {
      return database.transaction((reader) => {
        const prior = readKeyedOutcome<Result>(reader, key, savedDvdRescueOperation, { originalDiscArchiveId: id, previewToken, evidenceDigest });
        return prior ? { replay: prior.outcome, source: null } : { replay: null, source: requireSource(reader, id, evidence) };
      });
    },
    record(key: string, id: OriginalDiscArchiveId, previewToken: string, evidenceDigest: string,
      expected: Expected, verified: SavedDvdRescueRecord, assertCurrentFile: () => void) {
      return runKeyedWrite(database, key, savedDvdRescueOperation, { originalDiscArchiveId: id, previewToken, evidenceDigest }, (transaction, timestamp) => {
        const source = requireSource(transaction, id, verified.evidence);
        assertExpected(source.expected, expected);
        assertCurrentFile();
        const receipt = insertReceipt(transaction, id, timestamp, verified);
        materialize(transaction, id, timestamp);
        return result(id, receipt);
      });
    },
  };
}
