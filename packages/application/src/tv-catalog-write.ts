import type {
  DataAccess, DiscCatalogChanges, DiscRecordId, EpisodeOverlapReview, MediaItemId, TvCatalogEdit,
} from "@rip-dvd/data-access";

import {
  identifier, list, objectWithFields, parseCatalogExpected, parseDispositionEdit, parseExtraTarget, parseSubject, text,
} from "./disc-catalog-write-input.js";
import { positiveInteger, validId } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

type TvChanges = Extract<DiscCatalogChanges, { kind: "tv_show" }>;

export class InvalidTvCatalogInputError extends Error {
  constructor(message = "Submit a TV Catalog draft, completion or acceptance for this Disc Record with valid Season and revision fields.") {
    super(message);
  }
}

function parseSeason(input: unknown): TvChanges["season"] {
  const season = objectWithFields(input, ["seasonId", "expectedRosterRevision", "seasonNumber", "create"]);
  if (identifier(season.seasonId) && identifier(season.expectedRosterRevision) && Object.keys(season).length === 2) {
    return { seasonId: season.seasonId as MediaItemId, expectedRosterRevision: season.expectedRosterRevision };
  }
  if (typeof season.seasonNumber === "number" && Number.isSafeInteger(season.seasonNumber) && season.seasonNumber >= 0 &&
    season.create === true && Object.keys(season).length === 2) return { seasonNumber: season.seasonNumber, create: true };
  throw new InvalidTvCatalogInputError();
}

function parseEdit(input: unknown): TvCatalogEdit {
  const edit = parseDispositionEdit(input);
  if (edit.action !== "map") return edit;
  const { action, role, source, target, label } = edit;
  const fields = label === undefined ? {} : { label };
  if (role === "episode" && source.kind === "whole_title") {
    const { episodeId, clientRef } = objectWithFields(target, ["episodeId", "clientRef"]);
    if (identifier(episodeId) && clientRef === undefined) {
      return { action, role, source, target: { episodeId: episodeId as MediaItemId }, ...fields };
    }
    if (episodeId === undefined && identifier(clientRef)) return { action, role, source, target: { clientRef }, ...fields };
  }
  if (role === "trailer" || role === "bonus_feature" || role === "other") {
    return { action, role, source, target: parseExtraTarget(target), ...fields };
  }
  throw new InvalidTvCatalogInputError();
}

function parseRosterChanges(input: unknown): TvChanges["rosterChanges"] {
  if (input === undefined) return undefined;
  const { manual, snapshot } = objectWithFields(input, ["manual", "snapshot"]);
  const entries = manual === undefined ? undefined : list(manual, 512).map((input) => {
    const { clientRef, episodeNumber, title, acceptNumberedPlaceholder } = objectWithFields(input, [
      "clientRef", "episodeNumber", "title", "acceptNumberedPlaceholder",
    ]);
    if (!identifier(clientRef) || !positiveInteger(episodeNumber)) throw new InvalidTvCatalogInputError();
    if (acceptNumberedPlaceholder === true && title === undefined) return { clientRef, episodeNumber, acceptNumberedPlaceholder: true as const };
    if (acceptNumberedPlaceholder !== undefined) throw new InvalidTvCatalogInputError();
    return { clientRef, episodeNumber, title: text(title) };
  });
  const provider = snapshot === undefined ? undefined : objectWithFields(snapshot, ["snapshotRef", "acceptedEntryIds", "overrides"]);
  if (provider && !identifier(provider.snapshotRef)) throw new InvalidTvCatalogInputError();
  const overrides = provider?.overrides === undefined ? undefined : list(provider.overrides, 512).map((input) => {
    const { entryId, episodeNumber, title } = objectWithFields(input, ["entryId", "episodeNumber", "title"]);
    if (!positiveInteger(episodeNumber)) throw new InvalidTvCatalogInputError();
    return { entryId: text(entryId), episodeNumber, title: text(title) };
  });
  return {
    ...(entries ? { manual: entries } : {}),
    ...(provider ? { snapshot: {
      snapshotRef: provider.snapshotRef as string, acceptedEntryIds: list(provider.acceptedEntryIds, 10_000).map(text),
      ...(overrides ? { overrides } : {}),
    } } : {}),
  };
}

function parseReviewedSources(input: unknown): EpisodeOverlapReview[] | undefined {
  if (input === undefined) return undefined;
  return list(input, 512).map((item) => {
    const { episodeId, sources } = objectWithFields(item, ["episodeId", "sources"]);
    if (!identifier(episodeId)) throw new InvalidTvCatalogInputError();
    return { episodeId: episodeId as MediaItemId, sources: list(sources, 512).map((source) => {
      const fields = objectWithFields(source, ["episodeId", "discRecordId", "completedRevisionId", "mappingId"]);
      const { discRecordId, completedRevisionId, mappingId } = fields;
      if (fields.episodeId !== episodeId || !identifier(discRecordId) || !identifier(completedRevisionId) || !identifier(mappingId)) {
        throw new InvalidTvCatalogInputError();
      }
      return { episodeId: episodeId as MediaItemId, discRecordId: discRecordId as DiscRecordId, completedRevisionId, mappingId };
    }) };
  });
}

const tvFields = [
  "kind", "discRecordId", "intent", "expected", "subject", "season", "rosterChanges", "edits", "reviewedOtherSources", "proposalRef",
];

function parseTvWrite(id: string | undefined, fields: Record<string, unknown>): TvChanges & { proposalRef?: string } {
  const { kind, discRecordId, intent, proposalRef } = fields;
  if (!validId(id) || (discRecordId !== undefined && discRecordId !== id) || kind !== "tv_show" ||
    (intent !== "complete" && intent !== "save_draft") || (proposalRef !== undefined && !identifier(proposalRef))) {
    throw new InvalidTvCatalogInputError();
  }
  const subject = parseSubject(fields.subject);
  const rosterChanges = parseRosterChanges(fields.rosterChanges);
  const reviewedOtherSources = parseReviewedSources(fields.reviewedOtherSources);
  return {
    discRecordId: id as DiscRecordId, kind, intent, season: parseSeason(fields.season),
    expected: parseCatalogExpected(fields.expected), edits: list(fields.edits, 512).map(parseEdit),
    ...(proposalRef ? { proposalRef } : {}), ...(subject ? { subject } : {}),
    ...(rosterChanges ? { rosterChanges } : {}), ...(reviewedOtherSources ? { reviewedOtherSources } : {}),
  };
}

export function parseTvCatalogPreview(id: string | undefined, input: unknown) {
  const write = parseTvWrite(id, objectWithFields(input, tvFields));
  if (write.intent !== "complete") throw new InvalidTvCatalogInputError("Submit a correction completion with its current draft and review fields.");
  return write;
}

export function saveTvCatalog(access: DataAccess, id: string | undefined, input: unknown) {
  const fields = objectWithFields(input, [...tvFields, "previewToken", "acknowledge", "mutationKey"]);
  const { previewToken, acknowledge } = fields;
  if ((previewToken !== undefined && !identifier(previewToken)) || (acknowledge !== undefined && acknowledge !== true)) {
    throw new InvalidTvCatalogInputError();
  }
  const result = access.discCatalog.save({
    ...parseTvWrite(id, fields), mutationKey: parseMutationKey(fields.mutationKey),
    ...(previewToken ? { previewToken } : {}), ...(acknowledge ? { acknowledge } : {}),
  });
  return { schemaVersion: 1 as const, ...result };
}
