import { RecordNotFoundError, type ConsistentReadAccess, type DataAccess, type DiscRecordId, type DiscSelectionId } from "@rip-dvd/data-access";

import { describeCataloging, observedDiscCatalogLabel } from "./disc-catalog-lifecycle.js";
import { DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor, validId } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

const listStates = ["draft", "completed", "needs_mapping_review"];

export class InvalidDiscCatalogInputError extends Error {}

export class StaleDiscCatalogCursorError extends Error {
  constructor(readonly current: { discRecordId: string | null; collection: "list" | "history"; revision: string }) {
    super("The Disc Catalog page changed or this cursor belongs to a different collection. Start from the first page.");
  }
}

function catalogId(value: unknown): value is string {
  return typeof value === "string" && validId(value);
}

function parsePage(parameters: URLSearchParams, filters: readonly string[]) {
  const limitValue = parameters.get("limit") ?? "20";
  const limit = Number(limitValue);
  const cursor = parameters.get("cursor") ?? undefined;
  if ([...parameters.keys()].some((key) => (!["limit", "cursor", ...filters].includes(key) || parameters.getAll(key).length > 1)) ||
    !/^\d+$/.test(limitValue) || limit < 1 || limit > 100 ||
    (cursor !== undefined && (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)))) {
    throw new InvalidDiscCatalogInputError("Provide valid Disc Catalog filters, a page size from 1 to 100 and, if needed, a cursor.");
  }
  return { limit, cursor };
}

function catalogPage<T>(options: ReturnType<typeof parsePage>, target: string | null, collection: "list" | "history",
  filter: unknown, ids: readonly string[], read: (offset: number, end: number) => T[],
) {
  const revision = evidenceBinding([filter, ids]);
  const query = { ...options, id: target ?? "disc-catalogs", collection, title: null };
  try {
    const cursor = readCursor(query, "INVALID_ARGUMENTS");
    const { items, previousCursor, nextCursor } = pageBoundEvidence(query, cursor, { binding: revision, count: ids.length, page: read }, "");
    return { schemaVersion: 1 as const, count: ids.length, revision, items, previousCursor, nextCursor };
  } catch (error) {
    if (!(error instanceof DiscIntakeEvidenceError)) throw error;
    if (error.code === "INVALID_ARGUMENTS") throw new InvalidDiscCatalogInputError("Provide a valid Disc Catalog cursor.");
    throw new StaleDiscCatalogCursorError({ discRecordId: target, collection, revision });
  }
}

export function listDiscCatalogs(access: ConsistentReadAccess, parameters: URLSearchParams) {
  const page = parsePage(parameters, ["state", "query"]);
  const state = parameters.get("state");
  const query = parameters.get("query")?.trim().toLowerCase() ?? "";
  if ((state !== null && !listStates.includes(state)) || query.length > 256) {
    throw new InvalidDiscCatalogInputError("Provide a valid Disc Catalog state and a query of at most 256 characters.");
  }
  const filter = { state, query };
  const heads = access.discCatalog.listCatalogHeads();
  function readItem({ id, updatedAt }: typeof heads[number], observedLabel = observedDiscCatalogLabel(access, id)) {
    const record = access.discCatalog.read(id);
    return { ...describeCataloging(record), identification: record.identification.identity, observedLabel, updatedAt: updatedAt.toISOString() };
  }
  if (state === null && !query) {
    return catalogPage(page, null, "list", filter, heads.map(({ id }) => id),
      (offset, end) => heads.slice(offset, end).map((head) => readItem(head)));
  }
  const matches = heads.flatMap((head) => {
    const observedLabel = observedDiscCatalogLabel(access, head.id);
    if (query) {
      const identification = access.discIdentification.find(head.id)?.identity;
      if (![identification?.title, observedLabel].some((label) => label?.toLowerCase().includes(query))) return [];
    }
    const item = readItem(head, observedLabel);
    return item.state === "not_started" || (state && state !== item.state) ? [] : [item];
  });
  return catalogPage(page, null, "list", filter, matches.map(({ discRecordId }) => discRecordId),
    (offset, end) => matches.slice(offset, end));
}

export function readCatalogingAttention(access: ConsistentReadAccess, limit: number) {
  const attention = access.discCatalog.listCatalogAttention();
  return {
    count: attention.length,
    items: attention.slice(0, limit).map(({ id, title }) => ({
      id, label: title || observedDiscCatalogLabel(access, id) || "Unlabelled disc",
    })),
  };
}

type LinkedLegacySelection = Extract<ReturnType<ConsistentReadAccess["discCatalog"]["readMigrationHistory"]>[number], { status: "linked" }>;

export function readDiscCatalogHistory(access: ConsistentReadAccess, id: string | undefined, parameters: URLSearchParams) {
  const page = parsePage(parameters, ["revisionId", "legacySelectionId"]);
  const revisionId = parameters.get("revisionId") ?? undefined;
  const legacySelectionId = parameters.get("legacySelectionId") ?? undefined;
  if (!catalogId(id) || (revisionId !== undefined && !catalogId(revisionId)) ||
    (legacySelectionId !== undefined && !catalogId(legacySelectionId))) {
    throw new InvalidDiscCatalogInputError("Provide a valid Disc Record ID and any revision or legacy Disc Selection IDs.");
  }
  const discRecordId = id as DiscRecordId;
  if (!access.discIdentification.find(discRecordId)) throw new RecordNotFoundError("Disc Record", id);
  const filter = { revisionId, legacySelectionId: legacySelectionId as DiscSelectionId | undefined };
  if (revisionId !== undefined && access.discCatalog.listCompletedRevisions(discRecordId, { revisionId }).length === 0) {
    throw new RecordNotFoundError("Completed Disc Catalog revision", revisionId);
  }
  const revisions = access.discCatalog.listCompletedRevisions(discRecordId, filter);
  return { discRecordId, ...catalogPage(page, id, "history", filter, revisions.map((revision) => revision.id),
    (offset, end) => revisions.slice(offset, end).map((header) => {
      const revision = access.discCatalog.readRevision(discRecordId, header.id);
      if (!revision) throw new RecordNotFoundError("Completed Disc Catalog revision", header.id);
      const mappings = new Set(revision.dispositions.flatMap((item) => item.action === "map" ? [item.mappingId] : []));
      return { ...revision, createdAt: header.createdAt.toISOString(),
        migrationProvenance: access.discCatalog.readMigrationHistory(header.id)
          .filter((selection): selection is LinkedLegacySelection => selection.status === "linked" && mappings.has(selection.mappingId)) };
    })) };
}

function reviewedObject(input: unknown, fields: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !fields.includes(key))) {
    throw new InvalidDiscCatalogInputError("Provide the reviewed completed, draft, identification and layout revisions, with an optional reason.");
  }
  return input as Record<string, unknown>;
}

export function reopenDiscCatalog(access: DataAccess, id: string | undefined, input: unknown) {
  const { discRecordId, mutationKey, completedRevisionId, expected, reason } = reviewedObject(input,
    ["discRecordId", "mutationKey", "completedRevisionId", "expected", "reason"]);
  const { identificationRevision, draftRevision, layoutRevision } = reviewedObject(expected,
    ["identificationRevision", "draftRevision", "layoutRevision"]);
  if (!catalogId(id) || (discRecordId !== undefined && discRecordId !== id) || !catalogId(completedRevisionId) ||
    !catalogId(identificationRevision) || (draftRevision !== null && !catalogId(draftRevision)) ||
    (layoutRevision !== null && !catalogId(layoutRevision)) ||
    (reason !== undefined && (typeof reason !== "string" || reason.trim() === "" || reason.length > 2_000))) {
    throw new InvalidDiscCatalogInputError("Provide valid Disc Catalog revision fields and an optional reason of at most 2000 characters.");
  }
  const state = access.discCatalog.reopen({
    discRecordId: id as DiscRecordId, mutationKey: parseMutationKey(mutationKey), completedRevisionId,
    expected: { identificationRevision, draftRevision, layoutRevision }, ...(reason === undefined ? {} : { reason }),
  });
  return { schemaVersion: 1 as const, ...state };
}
