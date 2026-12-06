import type { DiscCatalogChanges, DiscCatalogExpected, DiscCatalogSource, MediaItemId } from "@rip-dvd/data-access";

import { InvalidDiscCatalogInputError } from "./disc-catalog-operations.js";
import { positiveInteger, validId } from "./disc-intake-pagination.js";

const invalidWrite = "Provide valid Disc Catalog fields, expected revisions and disposition edits.";

export function objectWithFields(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some((key) => !fields.includes(key))) throw new InvalidDiscCatalogInputError(invalidWrite);
  return input as Record<string, unknown>;
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && validId(value);
}

export function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2_000) throw new InvalidDiscCatalogInputError(invalidWrite);
  return value;
}

export function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new InvalidDiscCatalogInputError(invalidWrite);
  return value;
}

export function parseSubject(input: unknown): DiscCatalogChanges["subject"] {
  if (input === undefined) return undefined;
  const subject = objectWithFields(input, ["mediaItemId", "create"]);
  if (identifier(subject.mediaItemId) && subject.create === undefined) return { mediaItemId: subject.mediaItemId as MediaItemId };
  if (subject.mediaItemId !== undefined) throw new InvalidDiscCatalogInputError(invalidWrite);
  const { title, year } = objectWithFields(subject.create, ["title", "year"]);
  if (year !== undefined && (!positiveInteger(year) || year < 1800 || year > 9999)) throw new InvalidDiscCatalogInputError(invalidWrite);
  return { create: { title: text(title), ...(year === undefined ? {} : { year }) } };
}

export function parseSource(input: unknown): DiscCatalogSource {
  const { layoutTitleId, kind, chapterStart, chapterEnd } = objectWithFields(input, ["kind", "layoutTitleId", "chapterStart", "chapterEnd"]);
  if (identifier(layoutTitleId)) {
    if (kind === "whole_title" && chapterStart === undefined && chapterEnd === undefined) return { kind, layoutTitleId };
    if (kind === "chapter_range" && positiveInteger(chapterStart) && positiveInteger(chapterEnd) && chapterStart <= chapterEnd) {
      return { kind, layoutTitleId, chapterStart, chapterEnd };
    }
  }
  throw new InvalidDiscCatalogInputError(invalidWrite);
}

export function parseDispositionEdit(input: unknown) {
  const { action, role, source, target, label, layoutTitleId, mappingId, reason } = objectWithFields(input, [
    "action", "role", "source", "target", "label", "layoutTitleId", "mappingId", "reason",
  ]);
  if (action !== "map") {
    if (!identifier(layoutTitleId) || role !== undefined || source !== undefined || target !== undefined || label !== undefined) {
      throw new InvalidDiscCatalogInputError(invalidWrite);
    }
    if (action === "dismiss" && mappingId === undefined) return { action: "dismiss" as const, layoutTitleId, reason: text(reason) };
    if (action === "remove_disposition" && reason === undefined && (mappingId === undefined || identifier(mappingId))) {
      return { action: "remove_disposition" as const, layoutTitleId, ...(mappingId ? { mappingId } : {}) };
    }
    throw new InvalidDiscCatalogInputError(invalidWrite);
  }
  if (layoutTitleId !== undefined || mappingId !== undefined || reason !== undefined) throw new InvalidDiscCatalogInputError(invalidWrite);
  const inspected = parseSource(source);
  const fields = label === undefined ? {} : { label: text(label) };
  return { action: "map" as const, role, source: inspected, target, ...fields };
}

export function parseExtraTarget(target: unknown) {
  const { mediaItemId, createExtra } = objectWithFields(target, ["mediaItemId", "createExtra"]);
  if (identifier(mediaItemId) && createExtra === undefined) {
    return { mediaItemId: mediaItemId as MediaItemId };
  }
  if (mediaItemId === undefined) {
    const extra = objectWithFields(createExtra, ["title"]);
    return { createExtra: { title: text(extra.title) } };
  }
  throw new InvalidDiscCatalogInputError(invalidWrite);
}

export function parseCatalogExpected(input: unknown): DiscCatalogExpected {
  const { identificationRevision, layoutRevision, draftRevision } = objectWithFields(
    input, ["identificationRevision", "layoutRevision", "draftRevision"],
  );
  if (!identifier(identificationRevision) || (layoutRevision !== null && !identifier(layoutRevision)) ||
    (draftRevision !== null && !identifier(draftRevision))) throw new InvalidDiscCatalogInputError(invalidWrite);
  return { identificationRevision, layoutRevision, draftRevision };
}
