import { createHash } from "node:crypto";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const messages = {
  INVALID_ARGUMENTS: "Invalid Disc intake investigation query.",
  NOT_FOUND: "The requested record, title or attempt is unavailable.",
  STALE_CURSOR: "This page no longer matches the requested evidence. Start from the first page.",
} as const;

export class DiscIntakeEvidenceError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

export function validId(value: string | undefined): value is string {
  return value !== undefined && value.length <= 256 && value.trim() !== "";
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function detailPageLimit(value: string | undefined) {
  const limit = value === undefined ? DEFAULT_LIMIT : Number(value);
  if (!positiveInteger(limit) || limit > MAX_LIMIT) throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  return limit;
}

export type PageCursor = {
  binding: string;
  position: number;
  direction: "next" | "previous";
};

export function encodeCursor(query: CursorQuery, cursor: PageCursor) {
  return Buffer.from(JSON.stringify([
    1, query.id, query.collection, query.title, cursor.binding, cursor.position, cursor.direction,
  ])).toString("base64url");
}

export function readCursor(query: CursorQuery, invalid: "STALE_CURSOR" | "INVALID_ARGUMENTS" = "STALE_CURSOR"): PageCursor | null {
  if (query.cursor === undefined) return null;
  let cursor: PageCursor;
  try {
    if (query.cursor.length > 2048) throw new Error();
    const input: unknown = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
    if (!Array.isArray(input) || input.length !== 7) throw new Error();
    const [version, id, collection, title, binding, position, direction] = input;
    if (version !== 1 || typeof id !== "string" || !validId(id) ||
      typeof collection !== "string" || !validId(collection) || (title !== null && !positiveInteger(title)) ||
      typeof binding !== "string" || !validId(binding) ||
      typeof position !== "number" || !Number.isSafeInteger(position) || position < 0 ||
      (direction !== "next" && direction !== "previous")) throw new Error();
    cursor = { binding, position, direction };
  } catch {
    throw new DiscIntakeEvidenceError(invalid);
  }
  if (encodeCursor(query, cursor) !== query.cursor) throw new DiscIntakeEvidenceError("STALE_CURSOR");
  return cursor;
}


interface CursorQuery {
  id: string;
  collection: string;
  title: number | null;
  cursor?: string;
}

export function evidenceBinding(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function pageBoundEvidence<T>(
  query: CursorQuery & { limit: number },
  cursor: PageCursor | null,
  evidence: { binding: string; count: number; page: (offset: number, end: number) => T[] } | null,
  unavailableReason: string,
) {
  if (cursor && (!evidence || cursor.binding !== evidence.binding ||
    cursor.position === 0 || cursor.position >= evidence.count)) {
    throw new DiscIntakeEvidenceError("STALE_CURSOR");
  }
  if (!evidence) return {
    availability: "unavailable" as const, binding: null, reason: unavailableReason,
    items: [], previousCursor: null, nextCursor: null,
  };

  const position = cursor?.position ?? 0;
  const previous = cursor?.direction === "previous";
  const offset = previous ? Math.max(0, position - query.limit) : position;
  const end = previous ? position : Math.min(evidence.count, position + query.limit);
  const { binding } = evidence;
  return {
    availability: "available" as const, binding, reason: null, items: evidence.page(offset, end),
    previousCursor: offset > 0
      ? encodeCursor(query, { binding, position: offset, direction: "previous" }) : null,
    nextCursor: end < evidence.count
      ? encodeCursor(query, { binding, position: end, direction: "next" }) : null,
  };
}

export type AttemptPageBounds = {
  after: number;
  through: number;
  order: "oldest" | "newest";
  limit: number;
};

export function pageAttemptHistory<T extends { id: string; attemptNumber: number }>(
  query: CursorQuery & { limit: number },
  cursor: PageCursor | null,
  current: T | null,
  findHeadAttemptNumber: (id: string) => number | undefined,
  readPage: (bounds: AttemptPageBounds) => T[],
) {
  const headId = cursor?.binding ?? current?.id ?? null;
  const head = headId === null ? 0 : headId === current?.id
    ? current.attemptNumber : findHeadAttemptNumber(headId);
  if (head === undefined || (cursor && (cursor.position > head ||
    (cursor.position === 0 && cursor.direction === "previous")))) {
    throw new DiscIntakeEvidenceError("STALE_CURSOR");
  }
  const fromHead = cursor === null || cursor.position === 0;
  const newer = cursor?.direction === "previous";
  const after = newer ? cursor.position : 0;
  const through = newer || fromHead ? head : cursor.position - 1;
  const candidates = readPage({ after, through, order: newer ? "oldest" : "newest", limit: query.limit + 1 });
  if (current && current.attemptNumber <= through && current.attemptNumber > after &&
    !candidates.some(({ id }) => id === current.id) && (!newer || candidates.length <= query.limit)) {
    if (newer) candidates.push(current);
    else candidates.unshift(current);
  }
  const hasMore = candidates.length > query.limit;
  const items = candidates.slice(0, query.limit);
  if (newer) items.reverse();
  const first = items.at(0);
  const last = items.at(-1);

  return {
    binding: headId,
    headAttemptId: headId,
    currentAttemptId: current?.id ?? null,
    pageCursor: query.cursor ?? (headId === null ? undefined
      : encodeCursor(query, { binding: headId, position: 0, direction: "next" })),
    availability: "available" as const,
    reason: null,
    items,
    previousCursor: headId && (newer ? hasMore : !fromHead) && first
      ? encodeCursor(query, { binding: headId, position: first.attemptNumber, direction: "previous" }) : null,
    nextCursor: headId && (newer ? cursor !== null : hasMore) && last
      ? encodeCursor(query, { binding: headId, position: last.attemptNumber, direction: "next" }) : null,
  };
}
