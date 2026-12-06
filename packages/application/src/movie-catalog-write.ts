import type {
  DataAccess, DiscCatalogChanges, DiscRecordId, MediaItemId, MovieCatalogEdit, PreviewDiscCatalogInput, ReviewedMovieOverlap,
} from "@rip-dvd/data-access";

import { describeCataloging } from "./disc-catalog-lifecycle.js";
import { InvalidDiscCatalogInputError } from "./disc-catalog-operations.js";
import {
  identifier, list, objectWithFields, parseCatalogExpected, parseDispositionEdit, parseExtraTarget, parseSource, parseSubject,
} from "./disc-catalog-write-input.js";
import { parseMutationKey } from "./mutation-key.js";

const invalidMovieWrite = "Provide a Movie Catalog draft or completion with valid revisions and edits.";

function parseEdit(input: unknown): MovieCatalogEdit {
  const edit = parseDispositionEdit(input);
  if (edit.action !== "map") return edit;
  const { action, role, source, target, label } = edit;
  const fields = label === undefined ? {} : { label };
  if (role === "main_feature" && source.kind === "whole_title" &&
    objectWithFields(target, ["identifiedMovie"]).identifiedMovie === true) {
    return { action, role, source, target: { identifiedMovie: true }, ...fields };
  }
  if (role === "bonus_feature" || role === "trailer" || role === "other") {
    return { action, role, source, target: parseExtraTarget(target), ...fields };
  }
  throw new InvalidDiscCatalogInputError(invalidMovieWrite);
}

function parseOverlap(input: unknown): ReviewedMovieOverlap {
  const { source, target } = objectWithFields(input, ["source", "target"]);
  const inspected = parseSource(source);
  const fields = objectWithFields(target, ["mediaItemId", "identifiedMovie", "createExtra", "role"]);
  if (Object.keys(fields).length === 1) {
    if (identifier(fields.mediaItemId)) return { source: inspected, target: { mediaItemId: fields.mediaItemId as MediaItemId } };
    if (fields.identifiedMovie === true && inspected.kind === "whole_title") return { source: inspected, target: { identifiedMovie: true } };
  }
  const { role, createExtra } = fields;
  if (Object.keys(fields).length === 2 && (role === "bonus_feature" || role === "trailer" || role === "other")) {
    const extra = parseExtraTarget({ createExtra });
    if ("createExtra" in extra) return { source: inspected, target: { ...extra, role } };
  }
  throw new InvalidDiscCatalogInputError(invalidMovieWrite);
}

function parseMovieWrite(id: string | undefined, fields: Record<string, unknown>): PreviewDiscCatalogInput & Extract<DiscCatalogChanges, { kind: "movie" }> {
  const { discRecordId, intent, kind, proposalRef, reviewedMovieOverlaps } = fields;
  if (!identifier(id) || (discRecordId !== undefined && discRecordId !== id) || kind !== "movie" ||
    (intent !== "save_draft" && intent !== "complete") || (proposalRef !== undefined && !identifier(proposalRef))) {
    throw new InvalidDiscCatalogInputError(invalidMovieWrite);
  }
  const subject = parseSubject(fields.subject);
  return {
    discRecordId: id as DiscRecordId, kind, intent, expected: parseCatalogExpected(fields.expected),
    edits: list(fields.edits, 512).map(parseEdit),
    ...(subject ? { subject } : {}),
    ...(proposalRef ? { proposalRef } : {}),
    ...(reviewedMovieOverlaps === undefined ? {} : { reviewedMovieOverlaps: list(reviewedMovieOverlaps, 1024).map(parseOverlap) }),
  };
}

const movieFields = ["discRecordId", "kind", "intent", "expected", "subject", "edits", "proposalRef", "reviewedMovieOverlaps"];

export function saveMovieCatalog(access: DataAccess, id: string | undefined, input: unknown) {
  const fields = objectWithFields(input, [...movieFields, "mutationKey", "previewToken", "acknowledge"]);
  const { mutationKey, previewToken, acknowledge } = fields;
  if ((previewToken !== undefined && !identifier(previewToken)) || (acknowledge !== undefined && acknowledge !== true)) {
    throw new InvalidDiscCatalogInputError(invalidMovieWrite);
  }
  const result = access.discCatalog.save({
    ...parseMovieWrite(id, fields), mutationKey: parseMutationKey(mutationKey),
    ...(previewToken ? { previewToken } : {}), ...(acknowledge ? { acknowledge } : {}),
  });
  return { schemaVersion: 1 as const, ...describeCataloging(result), ...result };
}

export function parseMovieCatalogPreview(id: string | undefined, input: unknown) {
  const write = parseMovieWrite(id, objectWithFields(input, movieFields));
  if (write.intent !== "complete") throw new InvalidDiscCatalogInputError(invalidMovieWrite);
  return write;
}
