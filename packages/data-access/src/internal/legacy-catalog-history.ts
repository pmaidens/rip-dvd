import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { DiscSelection, OriginalDiscArchiveId } from "../types.js";
import { savedDvdRescueAcceptanceOperation, savedDvdRescueHandoffOperation, savedDvdRescueOperation, savedDvdRescueWithdrawalOperation } from "./saved-dvd-rescue-store.js";
import { discSelections, encodeJobs, legacyCatalogSelectionLinks, mutationInvocations } from "./schema.js";

type Reader = Pick<ReturnType<typeof drizzle>, "select">;

const archiveOperations = [
  "archive_review.archive_only", "archive_review.reopen", savedDvdRescueOperation, savedDvdRescueAcceptanceOperation,
  savedDvdRescueHandoffOperation,
  savedDvdRescueWithdrawalOperation,
  "archive_review.confirm_legacy_review", "archive_review.queue_replacements",
  "catalog_review.archive_only", "catalog_review.reopen", "disc_selection.create",
  "disc_selection.update", "disc_selection.repair", "disc_selection.correct", "disc_selection.delete",
  "mapping_proposal.movie", "mapping_proposal.episodic",
  "dvd_title_damage_acceptance.accept", "dvd_title_damage_acceptance.withdraw", "rearchive_mapping_proposal.save",
];

type DeletedSelection = Pick<DiscSelection, "id" | "originalDiscArchiveId" | "mediaItemId" | "sourceIdentity" | "label">;

export function readDeletedLegacySelections(reader: Reader, archiveIds: readonly OriginalDiscArchiveId[]) {
  const { operation, semanticInput, outcome } = mutationInvocations;
  return reader.select({ outcome }).from(mutationInvocations)
    .where(and(eq(operation, "disc_selection.delete"),
      inArray(sql`json_extract(${semanticInput}, '$.originalDiscArchiveId')`, [...archiveIds]),
      sql`json_extract(${outcome}, '$.deletionComplete') = 1`))
    .orderBy(asc(mutationInvocations.key)).all()
    .map((row) => (JSON.parse(row.outcome) as { discSelection: DeletedSelection }).discSelection);
}

export function createLegacyCatalogHistory(reader: Reader) {
  const jobArchive = (id: OriginalDiscArchiveId) => reader.select({ id: encodeJobs.id }).from(encodeJobs)
    .innerJoin(discSelections, eq(discSelections.id, encodeJobs.discSelectionId))
    .where(eq(discSelections.originalDiscArchiveId, id));
  return {
    deletedSelections: (id: OriginalDiscArchiveId) => readDeletedLegacySelections(reader, [id]),
    links: (id: OriginalDiscArchiveId) => reader.select().from(legacyCatalogSelectionLinks)
      .where(eq(legacyCatalogSelectionLinks.archiveId, id)).orderBy(asc(legacyCatalogSelectionLinks.selectionId)).all(),
    encodeJobIds: (id: OriginalDiscArchiveId) => jobArchive(id).orderBy(asc(encodeJobs.createdAt), asc(encodeJobs.id))
      .all().map((row) => row.id),
    outcomes(id: OriginalDiscArchiveId, historyId?: string) {
      const { key, operation, semanticInput, outcome, createdAt } = mutationInvocations;
      return reader.select({ id: key, operation, outcome, recordedAt: createdAt }).from(mutationInvocations)
        .where(and(historyId === undefined ? undefined : or(eq(key, historyId),
          sql`json_extract(${outcome}, '$.id') = ${historyId}`,
          sql`json_extract(${outcome}, '$.choiceId') = ${historyId}`,
          sql`json_extract(${outcome}, '$.decision.id') = ${historyId}`,
          and(inArray(operation, [savedDvdRescueOperation, savedDvdRescueHandoffOperation]),
            sql`json_extract(${outcome}, '$.rescue.id') = ${historyId}`),
          and(eq(operation, savedDvdRescueHandoffOperation), sql`exists (
            select 1 from json_each(${outcome}, '$.decisions') as decision
            where json_extract(decision.value, '$.id') = ${historyId}
          )`),
          sql`json_extract(${outcome}, '$.discSelection.id') = ${historyId}`,
          and(eq(operation, "mapping_proposal.episodic"), sql`exists (
            select 1 from json_each(${outcome}, '$.episodes') as episode
            where json_extract(episode.value, '$.discSelection.id') = ${historyId}
          )`),
          sql`json_extract(${semanticInput}, '$.mutation.discSelectionId') = ${historyId}`),
        or(
          and(inArray(operation, archiveOperations), sql`json_extract(${semanticInput}, '$.originalDiscArchiveId') = ${id}`),
          and(eq(operation, "catalog_review.complete"), sql`json_extract(${semanticInput}, '$.id') = ${id}`),
          and(inArray(operation, ["archive_review.save_rearchive_plan", "archive_review.accept_rearchive"]),
            or(sql`json_extract(${semanticInput}, '$.id') = ${id}`, sql`json_extract(${semanticInput}, '$.request.sourceArchiveId') = ${id}`)),
          and(eq(operation, "rearchive.accept"), or(sql`json_extract(${semanticInput}, '$.targetArchiveId') = ${id}`,
            sql`json_extract(${outcome}, '$.sourceArchive.id') = ${id}`)),
          and(inArray(operation, ["encode_job.enqueue", "encode_job.cancel", "encode_job.requeue"]),
            sql`json_extract(${outcome}, '$.id') in (${jobArchive(id)})`),
        ))).orderBy(desc(createdAt), asc(key)).all()
        .map((row) => ({ ...row, outcome: JSON.parse(row.outcome) as unknown }));
    },
  };
}
