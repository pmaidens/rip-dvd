import type {
  DataAccess, DiscCatalogChanges, DiscCatalogSource, DiscRecordId, EpisodeOverlapReview, MediaItemId, MovieCatalogEdit,
  PreviewDiscCatalogInput, ReviewedMovieOverlap, TvCatalogEdit,
} from "@rip-dvd/data-access";

import { positiveInteger, validId } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";

type TvChanges = Extract<DiscCatalogChanges, { kind: "tv_show" }>;

export class InvalidTvCatalogInputError extends Error {
  constructor(message = "Submit a TV Catalog draft, completion or acceptance for this Disc Record with valid Season and revision fields.") {
    super(message);
  }
}

function objectWithFields(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some((key) => !fields.includes(key))) throw new InvalidTvCatalogInputError();
  return input as Record<string, unknown>;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && validId(value);
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2_000) throw new InvalidTvCatalogInputError();
  return value;
}

function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new InvalidTvCatalogInputError();
  return value;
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

function parseSubject(input: unknown): DiscCatalogChanges["subject"] {
  if (input === undefined) return undefined;
  const subject = objectWithFields(input, ["mediaItemId", "create"]);
  if (identifier(subject.mediaItemId) && subject.create === undefined) return { mediaItemId: subject.mediaItemId as MediaItemId };
  if (subject.mediaItemId !== undefined) throw new InvalidTvCatalogInputError();
  const { title, year } = objectWithFields(subject.create, ["title", "year"]);
  if (year !== undefined && (!positiveInteger(year) || year < 1800 || year > 9999)) throw new InvalidTvCatalogInputError();
  return { create: { title: text(title), ...(year === undefined ? {} : { year }) } };
}

function parseSource(input: unknown): DiscCatalogSource {
  const { layoutTitleId, kind, chapterStart, chapterEnd } = objectWithFields(input, ["kind", "layoutTitleId", "chapterStart", "chapterEnd"]);
  if (identifier(layoutTitleId)) {
    if (kind === "whole_title" && chapterStart === undefined && chapterEnd === undefined) return { kind, layoutTitleId };
    if (kind === "chapter_range" && positiveInteger(chapterStart) && positiveInteger(chapterEnd) && chapterStart <= chapterEnd) {
      return { kind, layoutTitleId, chapterStart, chapterEnd };
    }
  }
  throw new InvalidTvCatalogInputError();
}

function parseEdit(input: unknown, kind: "tv_show"): TvCatalogEdit;
function parseEdit(input: unknown, kind: "movie"): MovieCatalogEdit;
function parseEdit(input: unknown, kind: DiscCatalogChanges["kind"]): TvCatalogEdit | MovieCatalogEdit {
  const { action, role, source, target, label, layoutTitleId, mappingId, reason } = objectWithFields(input, [
    "action", "role", "source", "target", "label", "layoutTitleId", "mappingId", "reason",
  ]);
  if (action !== "map") {
    if (!identifier(layoutTitleId) || role !== undefined || source !== undefined || target !== undefined || label !== undefined) {
      throw new InvalidTvCatalogInputError();
    }
    if (action === "dismiss" && mappingId === undefined) return { action, layoutTitleId, reason: text(reason) };
    if (action === "remove_disposition" && reason === undefined && (mappingId === undefined || identifier(mappingId))) {
      return { action, layoutTitleId, ...(mappingId ? { mappingId } : {}) };
    }
    throw new InvalidTvCatalogInputError();
  }
  if (layoutTitleId !== undefined || mappingId !== undefined || reason !== undefined) throw new InvalidTvCatalogInputError();
  const inspected = parseSource(source);
  const fields = label === undefined ? {} : { label: text(label) };
  if (kind === "movie" && role === "main_feature" && inspected.kind === "whole_title" &&
    objectWithFields(target, ["identifiedMovie"]).identifiedMovie === true) {
    return { action, role, source: inspected, target: { identifiedMovie: true }, ...fields };
  }
  if (kind === "tv_show" && role === "episode" && inspected.kind === "whole_title") {
    const { episodeId, clientRef } = objectWithFields(target, ["episodeId", "clientRef"]);
    if (identifier(episodeId) && clientRef === undefined) {
      return { action, role, source: inspected, target: { episodeId: episodeId as MediaItemId }, ...fields };
    }
    if (episodeId === undefined && identifier(clientRef)) return { action, role, source: inspected, target: { clientRef }, ...fields };
  }
  if (role === "trailer" || role === "bonus_feature" || role === "other") {
    const { mediaItemId, createExtra } = objectWithFields(target, ["mediaItemId", "createExtra"]);
    if (identifier(mediaItemId) && createExtra === undefined) {
      return { action, role, source: inspected, target: { mediaItemId: mediaItemId as MediaItemId }, ...fields };
    }
    if (mediaItemId === undefined) {
      const extra = objectWithFields(createExtra, ["title"]);
      return { action, role, source: inspected, target: { createExtra: { title: text(extra.title) } }, ...fields };
    }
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
  const provider = snapshot === undefined ? undefined : objectWithFields(snapshot, ["snapshotRef", "acceptedEntryIds"]);
  if (provider && !identifier(provider.snapshotRef)) throw new InvalidTvCatalogInputError();
  return {
    ...(entries ? { manual: entries } : {}),
    ...(provider ? { snapshot: { snapshotRef: provider.snapshotRef as string, acceptedEntryIds: list(provider.acceptedEntryIds, 10_000).map(text) } } : {}),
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

function parseReviewedMovieOverlaps(input: unknown): ReviewedMovieOverlap[] | undefined {
  if (input === undefined) return undefined;
  return list(input, 512).map((item) => {
    const { source, target } = objectWithFields(item, ["source", "target"]);
    const overlap = objectWithFields(target, ["mediaItemId", "identifiedMovie", "createExtra", "role"]);
    const layout = parseSource(source);
    if (Object.keys(overlap).length === 1 && identifier(overlap.mediaItemId)) {
      return { source: layout, target: { mediaItemId: overlap.mediaItemId as MediaItemId } };
    }
    if (Object.keys(overlap).length === 1 && overlap.identifiedMovie === true) {
      return { source: layout, target: { identifiedMovie: true } };
    }
    const { role } = overlap;
    if (Object.keys(overlap).length === 2 && (role === "trailer" || role === "bonus_feature" || role === "other")) {
      return { source: layout, target: { role, createExtra: { title: text(objectWithFields(overlap.createExtra, ["title"]).title) } } };
    }
    throw new InvalidTvCatalogInputError();
  });
}

function parseCatalogChanges(id: string | undefined, input: unknown, preview: boolean): PreviewDiscCatalogInput {
  const fields = objectWithFields(input, [
    "kind", "discRecordId", "intent", "expected", "subject", "season", "rosterChanges", "edits", "reviewedOtherSources",
    "reviewedMovieOverlaps", "proposalRef", ...(preview ? [] : ["previewToken", "acknowledge", "mutationKey"]),
  ]);
  const { kind, discRecordId, intent, proposalRef, previewToken, acknowledge } = fields;
  if (!validId(id) || (discRecordId !== undefined && discRecordId !== id) ||
    (kind !== "tv_show" && !(preview && kind === "movie")) ||
    (intent !== "complete" && (preview || intent !== "save_draft")) || (proposalRef !== undefined && !identifier(proposalRef)) ||
    (previewToken !== undefined && !identifier(previewToken)) || (acknowledge !== undefined && acknowledge !== true)) {
    throw new InvalidTvCatalogInputError();
  }
  const { identificationRevision, layoutRevision, draftRevision } = objectWithFields(
    fields.expected, ["identificationRevision", "layoutRevision", "draftRevision"],
  );
  if (!identifier(identificationRevision) || (layoutRevision !== null && !identifier(layoutRevision)) ||
    (draftRevision !== null && !identifier(draftRevision))) throw new InvalidTvCatalogInputError();
  const subject = parseSubject(fields.subject);
  const common = {
    discRecordId: id as DiscRecordId, intent: intent as DiscCatalogChanges["intent"],
    expected: { identificationRevision, layoutRevision, draftRevision },
    ...(proposalRef ? { proposalRef } : {}), ...(subject ? { subject } : {}),
  };
  const edits = list(fields.edits, 512);
  if (kind === "movie") {
    if (fields.season !== undefined || fields.rosterChanges !== undefined || fields.reviewedOtherSources !== undefined) {
      throw new InvalidTvCatalogInputError();
    }
    const reviewedMovieOverlaps = parseReviewedMovieOverlaps(fields.reviewedMovieOverlaps);
    return { ...common, kind, edits: edits.map((edit) => parseEdit(edit, kind)), ...(reviewedMovieOverlaps ? { reviewedMovieOverlaps } : {}) };
  }
  if (fields.reviewedMovieOverlaps !== undefined) throw new InvalidTvCatalogInputError();
  const rosterChanges = parseRosterChanges(fields.rosterChanges);
  const reviewedOtherSources = parseReviewedSources(fields.reviewedOtherSources);
  return {
    ...common, kind, season: parseSeason(fields.season), edits: edits.map((edit) => parseEdit(edit, kind)),
    ...(rosterChanges ? { rosterChanges } : {}), ...(reviewedOtherSources ? { reviewedOtherSources } : {}),
  };
}

export function previewDiscCatalogCorrection(access: DataAccess, id: string | undefined, input: unknown) {
  try {
    return { schemaVersion: 1 as const, ...access.discCatalog.previewCompletion(parseCatalogChanges(id, input, true)) };
  } catch (error) {
    if (!(error instanceof InvalidTvCatalogInputError)) throw error;
    throw new InvalidTvCatalogInputError("Submit a Movie or TV correction completion with its current draft and review fields.");
  }
}

export function saveTvCatalog(access: DataAccess, id: string | undefined, input: unknown) {
  const changes = parseCatalogChanges(id, input, false);
  const { mutationKey, previewToken, acknowledge } = input as { mutationKey?: string; previewToken?: string; acknowledge?: true };
  const result = access.discCatalog.save({
    ...changes, mutationKey: parseMutationKey(mutationKey),
    ...(previewToken ? { previewToken } : {}), ...(acknowledge ? { acknowledge } : {}),
  });
  return { schemaVersion: 1 as const, ...result };
}
