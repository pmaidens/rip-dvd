import { RecordNotFoundError, type ConsistentReadAccess, type OriginalDiscArchiveId } from "@rip-dvd/data-access";

import { serializeDiscSelection } from "./catalog-review-read.js";
import { serializeJob } from "./encode-jobs.js";
import { evidenceBinding, pageBoundEvidence, readCursor } from "./disc-intake-pagination.js";

export function legacyHistoryCollection(value: string) {
  return value === "legacy-selections" || value === "encode-jobs" || value === "committed-outcomes";
}

// Committed receipts predate the public history projection and can contain
// worker credentials and filesystem identity records nested inside job results.
const privateOutcomeFields = new Set([
  "claimToken", "claimedBy", "partialCleanupClaimToken", "partialCleanupLeaseToken",
  "replacementOutputIdentity", "outputValidationFilesystemIdentity", "partialCleanupOutputPath", "archivePath",
]);

function presentCommittedOutcome(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(presentCommittedOutcome);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) =>
    privateOutcomeFields.has(key) ? [] : [[key, presentCommittedOutcome(child)]]));
}

export function readLegacyArchiveHistory(
  snapshot: ConsistentReadAccess,
  id: OriginalDiscArchiveId,
  collection: "legacy-selections" | "encode-jobs" | "committed-outcomes",
  historyId: string | undefined,
  limit: number,
  rawCursor: string | undefined,
) {
  const history = snapshot.legacyCatalogHistory;
  const query = { id, collection: `archive-review:${collection}:${historyId ?? ""}`, title: null, limit, cursor: rawCursor };
  const cursor = readCursor(query, "INVALID_ARGUMENTS");

  function page<T, Item>(items: T[], readPage: (items: T[]) => Item[]) {
    if (historyId !== undefined && items.length === 0) throw new RecordNotFoundError("Archive Review history", historyId);
    return { schemaVersion: 1, originalDiscArchiveId: id, count: items.length, assessment: null,
      ...pageBoundEvidence(query, cursor, {
        binding: evidenceBinding(items), count: items.length, page: (offset, end) => readPage(items.slice(offset, end)),
      }, "ARCHIVE_REVIEW_HISTORY_UNAVAILABLE") };
  }

  if (collection === "committed-outcomes") {
    return { collection, ...page(history.outcomes(id, historyId), (items) => items.map((item) => ({
      ...item, outcome: presentCommittedOutcome(item.outcome), recordedAt: item.recordedAt.toISOString(),
    }))) };
  }
  if (collection === "encode-jobs") {
    const ids = history.encodeJobIds(id).filter((jobId) => historyId === undefined || jobId === historyId);
    return { collection, ...page(ids, (jobIds) => {
      const related = snapshot.encodeJobs.listCorrectionLinks(jobIds);
      return jobIds.map((jobId) => {
        const job = related.find(({ id: relatedId }) => relatedId === jobId)!;
        return {
          id: jobId, job: serializeJob(job), predecessorEncodeJobId: job.predecessorEncodeJobId,
          replacementEncodeJobIds: related.filter((item) => item.predecessorEncodeJobId === jobId).map(({ id }) => id),
        };
      });
    }) };
  }
  const selections = [...history.deletedSelections(id),
    ...snapshot.catalog.listDiscSelections({ originalDiscArchiveId: id, includeHistorical: true })]
    .filter((selection) => historyId === undefined || selection.id === historyId);
  const links = new Map(history.links(id).map((link) => [link.selectionId, link]));
  const ids = [...new Set([...selections.map((selection) => selection.id), ...links.keys()])]
    .filter((selectionId) => historyId === undefined || selectionId === historyId);
  const byId = new Map(selections.map((selection) => [selection.id, selection]));
  const references = ids.map((selectionId) => ({
    id: selectionId, selection: byId.get(selectionId), link: links.get(selectionId),
  }));
  return { collection, ...page(references, (items) => {
    const supersessions = snapshot.catalog.listDiscSelectionSupersessions({ discSelectionIds: items.map(({ id }) => id) });
    return items.map(({ id: selectionId, selection, link }) => ({
      id: selectionId,
      selection: selection ? serializeDiscSelection(selection) : null,
      migration: link?.outcome ?? null,
      catalogRevisionId: link?.catalogRevisionId ?? null,
      supersessions: supersessions.filter((item) =>
        item.supersededDiscSelectionId === selectionId || item.replacementDiscSelectionId === selectionId),
      encodeJobIds: snapshot.encodeJobs.listForDiscSelection(selectionId).map(({ id }) => id),
    }));
  }) };
}
