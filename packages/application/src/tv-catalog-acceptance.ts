import type { DataAccess, DiscCatalogChanges, DiscRecordId, MediaItemId } from "@rip-dvd/data-access";

import { validId } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

export class InvalidTvCatalogAcceptanceError extends Error {
  constructor() {
    super("Submit the acceptance object from a ready TV Catalog suggestion for this Disc Record.");
  }
}

function objectWithFields(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some((key) => !fields.includes(key))) throw new InvalidTvCatalogAcceptanceError();
  return input as Record<string, unknown>;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && validId(value);
}

function parseSeason(input: unknown): Extract<DiscCatalogChanges, { kind: "tv_show" }>["season"] {
  const season = objectWithFields(input, ["seasonId", "expectedRosterRevision", "seasonNumber", "create"]);
  if (identifier(season.seasonId) && identifier(season.expectedRosterRevision) && Object.keys(season).length === 2) {
    return { seasonId: season.seasonId as MediaItemId, expectedRosterRevision: season.expectedRosterRevision };
  }
  if (typeof season.seasonNumber === "number" && Number.isSafeInteger(season.seasonNumber) && season.seasonNumber >= 0 &&
    season.create === true && Object.keys(season).length === 2) return { seasonNumber: season.seasonNumber, create: true };
  throw new InvalidTvCatalogAcceptanceError();
}

export function acceptTvCatalog(access: DataAccess, id: string | undefined, input: unknown) {
  const fields = objectWithFields(input, ["kind", "discRecordId", "intent", "expected", "season", "edits", "proposalRef", "mutationKey"]);
  const { kind, discRecordId, intent, edits, proposalRef } = fields;
  if (!validId(id) || (discRecordId !== undefined && discRecordId !== id) || kind !== "tv_show" || intent !== "complete" ||
    !Array.isArray(edits) || edits.length !== 0 || typeof proposalRef !== "string" || !/^[a-f0-9]{64}$/.test(proposalRef)) {
    throw new InvalidTvCatalogAcceptanceError();
  }
  const { identificationRevision, layoutRevision, draftRevision } = objectWithFields(
    fields.expected, ["identificationRevision", "layoutRevision", "draftRevision"],
  );
  if (!identifier(identificationRevision) || !identifier(layoutRevision) || (draftRevision !== null && !identifier(draftRevision))) {
    throw new InvalidTvCatalogAcceptanceError();
  }
  const season = parseSeason(fields.season);
  const mutationKey = parseMutationKey(fields.mutationKey);
  return access.discCatalog.save({
    discRecordId: id as DiscRecordId, kind, intent, season, mutationKey, proposalRef, edits: [],
    expected: { identificationRevision, layoutRevision, draftRevision },
  }, { requireSuggestedCompletion: true });
}
