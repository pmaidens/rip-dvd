import { createHash } from "node:crypto";
import {
  decodeRecordedDvdTitles,
  discInspectionAttemptId,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscInspection,
  type DiscInspectionAttempt,
  type DiscInspectionAttemptId,
  type DiscInspectionId,
  type DvdAudioStream,
  type DvdSubtitleStream,
} from "@rip-dvd/data-access";

import { DISC_INSPECTION_FAILURE_PRESENTATIONS, DISC_INSPECTION_PHASE_LABELS } from "./disc-inspection-presentation.js";

const COLLECTIONS = ["attempts", "titles", "chapters", "audio", "subtitles"] as const;
type Collection = (typeof COLLECTIONS)[number];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const messages = {
  INVALID_ARGUMENTS: "Invalid Disc Inspection investigation query.",
  NOT_FOUND: "The requested inspection, title or attempt is unavailable.",
  STALE_CURSOR: "This page no longer matches the requested evidence. Start from the first page.",
} as const;

export class DiscInspectionEvidenceError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

function validId(value: string | undefined): value is string {
  return value !== undefined && value.length <= 256 && value.trim() !== "";
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type HistoryInput = {
  kind?: string;
  id?: string;
  collection?: string;
  title?: string;
  limit?: string;
  cursor?: string;
};

type HistoryQuery = {
  id: DiscInspectionId;
  collection: Collection;
  title: number | null;
  limit: number;
  cursor: string | undefined;
};

function historyQuery(input: HistoryInput): HistoryQuery {
  const collection = input.collection ?? "attempts";
  const title = input.title === undefined ? null : Number(input.title);
  const limit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  const nested = collection === "chapters" || collection === "audio" || collection === "subtitles";
  if (
    input.kind !== "disc-inspections" || !validId(input.id) ||
    !COLLECTIONS.some((value) => value === collection) ||
    (nested ? !positiveInteger(title) : title !== null) ||
    !positiveInteger(limit) || limit > MAX_LIMIT
  ) {
    throw new DiscInspectionEvidenceError("INVALID_ARGUMENTS");
  }
  return { id: input.id as DiscInspectionId, collection: collection as Collection, title, limit, cursor: input.cursor };
}

type PageCursor = {
  binding: string;
  position: number;
  direction: "next" | "previous";
};

function encodeCursor(query: HistoryQuery, cursor: PageCursor) {
  return Buffer.from(JSON.stringify([
    1, query.id, query.collection, query.title, cursor.binding, cursor.position, cursor.direction,
  ])).toString("base64url");
}

function readCursor(query: HistoryQuery): PageCursor | null {
  if (query.cursor === undefined) return null;
  try {
    if (query.cursor.length > 2048) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 7) throw new Error();
    const [, , , , binding, position, direction] = decoded;
    if (typeof binding !== "string" || !Number.isSafeInteger(position) || position < 0 ||
      (direction !== "next" && direction !== "previous")) throw new Error();
    const cursor: PageCursor = { binding, position, direction };
    if (encodeCursor(query, cursor) !== query.cursor) throw new Error();
    return cursor;
  } catch {
    throw new DiscInspectionEvidenceError("STALE_CURSOR");
  }
}

function findInspection(access: ConsistentReadAccess, id: DiscInspectionId) {
  const inspection = access.discInspections.list({ ids: [id] })[0];
  if (!inspection) throw new DiscInspectionEvidenceError("NOT_FOUND");
  return inspection;
}

function attemptProgress({ bytesHashed, totalBytes }: Pick<DiscInspectionAttempt, "bytesHashed" | "totalBytes">) {
  return bytesHashed === null ? null : { bytesHashed, totalBytes };
}

function visibleAttempt(attempt: DiscInspectionAttempt) {
  return {
    id: attempt.id,
    attemptNumber: attempt.attemptNumber,
    outcome: attempt.outcome,
    phase: attempt.phase,
    reasonCode: attempt.reasonCode,
    progress: attemptProgress(attempt),
    startedAt: attempt.startedAt.toISOString(),
    endedAt: attempt.endedAt.toISOString(),
    hasReport: attempt.reasonCode !== null,
  };
}

function currentAttempt(access: ConsistentReadAccess, inspection: DiscInspection) {
  const persisted = access.discInspections.findAttempt(inspection.id, inspection.attemptCount);
  if (persisted) return visibleAttempt(persisted);
  // An admitted attempt has an ID before it produces a persisted outcome.
  return {
    id: discInspectionAttemptId(inspection.id, inspection.attemptCount),
    attemptNumber: inspection.attemptCount,
    outcome: inspection.status,
    phase: inspection.phase,
    reasonCode: null,
    progress: attemptProgress(inspection),
    startedAt: inspection.attemptStartedAt.toISOString(),
    endedAt: inspection.completedAt?.toISOString() ?? null,
    hasReport: false,
  };
}

export function describeCurrentDiscInspectionAttempt(access: ConsistentReadAccess, inspection: DiscInspection) {
  const attempt = currentAttempt(access, inspection);
  return { currentAttemptId: attempt.id, hasCurrentReport: attempt.hasReport };
}

export function describeDiscInspectionCollectionAvailability(access: ConsistentReadAccess, id: DiscInspectionId) {
  const format = access.discInspections.readScanFormat(id);
  const current = format === "title-map";
  const legacy = format === "legacy-counts" ? decodeRecordedDvdTitles(access.discInspections.readScan(id)) : null;
  const availability = (recorded: boolean) => recorded ? "available" as const : "unavailable" as const;
  return {
    attempts: "available" as const,
    titles: availability(current || legacy !== null),
    chapters: availability(current || (legacy?.some(({ chapters }) => chapters !== null) ?? false)),
    audio: availability(current),
    subtitles: availability(current),
  };
}

interface HistoryItems {
  attempts: ReturnType<typeof currentAttempt>;
  titles: { number: number; durationSeconds: number | null; chapterCount: number | null };
  chapters: { number: number };
  audio: DvdAudioStream;
  subtitles: DvdSubtitleStream;
}

export type DiscInspectionHistoryItem<C extends Collection = Collection> = HistoryItems[C];

export type DiscInspectionHistoryPage<C extends Collection = Collection> = {
  schemaVersion: 1;
  inspectionId: string;
  collection: C;
  title: number | null;
  binding: string | null;
  availability: "available" | "unavailable";
  reason: string | null;
  items: DiscInspectionHistoryItem<C>[];
  nextCursor: string | null;
  previousCursor: string | null;
  currentAttemptId?: string;
  headAttemptId?: string;
  pageCursor?: string;
};

function attemptPage(
  access: ConsistentReadAccess,
  inspection: DiscInspection,
  query: HistoryQuery,
  cursor: PageCursor | null,
): DiscInspectionHistoryPage {
  const current = currentAttempt(access, inspection);
  const headId = cursor?.binding ?? current.id;
  const head = headId === current.id ? current.attemptNumber :
    access.discInspections.findAttempt(inspection.id, headId as DiscInspectionAttemptId)?.attemptNumber;
  if (head === undefined || (cursor && (cursor.position > head ||
    (cursor.position === 0 && cursor.direction === "previous")))) {
    throw new DiscInspectionEvidenceError("STALE_CURSOR");
  }

  const fromHead = cursor === null || cursor.position === 0;
  const newer = cursor?.direction === "previous";
  const after = newer ? cursor.position : 0;
  const through = newer || fromHead ? head : cursor.position - 1;
  const persisted = access.discInspections.pageAttempts(inspection.id, {
    after, through, order: newer ? "oldest" : "newest", limit: query.limit + 1,
  });
  const candidates: ReturnType<typeof currentAttempt>[] = persisted.map(visibleAttempt);
  if (current.attemptNumber <= through && current.attemptNumber > after &&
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
    schemaVersion: 1, inspectionId: inspection.id, collection: "attempts", title: null,
    binding: headId, headAttemptId: headId, currentAttemptId: current.id,
    pageCursor: query.cursor ?? encodeCursor(query, { binding: headId, position: 0, direction: "next" }),
    availability: "available", reason: null, items,
    previousCursor: (newer ? hasMore : !fromHead) && first
      ? encodeCursor(query, { binding: headId, position: first.attemptNumber, direction: "previous" }) : null,
    nextCursor: (newer ? cursor !== null : hasMore) && last
      ? encodeCursor(query, { binding: headId, position: last.attemptNumber, direction: "next" }) : null,
  };
}

function technicalEvidence(access: ConsistentReadAccess, inspection: DiscInspection, query: HistoryQuery) {
  const titles = decodeRecordedDvdTitles(access.discInspections.readScan(inspection.id));
  if (!titles) return null;

  if (query.collection === "titles") {
    return itemList(titles.map(({ number, durationSeconds, chapters }) => ({
      number, durationSeconds, chapterCount: chapters,
    })).sort((left, right) => left.number - right.number));
  }
  const title = titles.find(({ number }) => number === query.title);
  if (!title) throw new DiscInspectionEvidenceError("NOT_FOUND");

  if (query.collection === "chapters") {
    const { chapters } = title;
    if (chapters === null) return null;
    return {
      binding: evidenceBinding(chapters),
      count: chapters,
      page: (offset: number, end: number) => Array.from(
        { length: end - offset }, (_, index) => ({ number: offset + index + 1 }),
      ),
    };
  }
  const streams = query.collection === "audio" ? title.audioStreams : title.subtitles;
  return streams === null ? null : itemList(streams);
}

function evidenceBinding(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function itemList(items: readonly DiscInspectionHistoryItem[]) {
  return {
    binding: evidenceBinding(items),
    count: items.length,
    page: (offset: number, end: number) => items.slice(offset, end),
  };
}

function evidencePage(
  access: ConsistentReadAccess,
  inspection: DiscInspection,
  query: HistoryQuery,
  cursor: PageCursor | null,
): DiscInspectionHistoryPage {
  let evidence: ReturnType<typeof technicalEvidence>;
  try {
    evidence = technicalEvidence(access, inspection, query);
  } catch (error) {
    if (cursor && error instanceof DiscInspectionEvidenceError && error.code === "NOT_FOUND") {
      throw new DiscInspectionEvidenceError("STALE_CURSOR");
    }
    throw error;
  }
  if (cursor && (!evidence || cursor.binding !== evidence.binding ||
    cursor.position === 0 || cursor.position >= evidence.count)) {
    throw new DiscInspectionEvidenceError("STALE_CURSOR");
  }
  const scope = { schemaVersion: 1, inspectionId: inspection.id, collection: query.collection, title: query.title } as const;
  if (!evidence) return {
    ...scope, availability: "unavailable", binding: null, reason: "No technical evidence was retained for this collection.",
    items: [], previousCursor: null, nextCursor: null,
  };

  const position = cursor?.position ?? 0;
  const previous = cursor?.direction === "previous";
  const offset = previous ? Math.max(0, position - query.limit) : position;
  const end = previous ? position : Math.min(evidence.count, position + query.limit);
  const { binding } = evidence;
  return {
    ...scope, availability: "available", binding, reason: null, items: evidence.page(offset, end),
    previousCursor: offset > 0
      ? encodeCursor(query, { binding, position: offset, direction: "previous" }) : null,
    nextCursor: end < evidence.count
      ? encodeCursor(query, { binding, position: end, direction: "next" }) : null,
  };
}

export function readDiscInspectionHistory(access: Pick<DataAccess, "readConsistentSnapshot">, input: HistoryInput) {
  const query = historyQuery(input);
  return access.readConsistentSnapshot((snapshot) => {
    const inspection = findInspection(snapshot, query.id);
    const cursor = readCursor(query);
    return query.collection === "attempts" ? attemptPage(snapshot, inspection, query, cursor) :
      evidencePage(snapshot, inspection, query, cursor);
  });
}

type ReportInput = { kind?: string; id?: string; attemptId?: string };

export type DiscInspectionReport = {
  schemaVersion: 1;
  inspectionId: string;
  attempt: ReturnType<typeof currentAttempt>;
  availability: "available" | "unavailable";
  reason: string | null;
  text: string | null;
};

export function readDiscInspectionReport(access: Pick<DataAccess, "readConsistentSnapshot">, input: ReportInput): DiscInspectionReport {
  const { kind, id, attemptId } = input;
  if (kind !== "disc-inspections" || !validId(id) || !validId(attemptId)) {
    throw new DiscInspectionEvidenceError("INVALID_ARGUMENTS");
  }
  return access.readConsistentSnapshot((snapshot) => {
    const inspection = findInspection(snapshot, id as DiscInspectionId);
    const persisted = snapshot.discInspections.findAttempt(inspection.id, attemptId as DiscInspectionAttemptId);
    const attempt = persisted ? visibleAttempt(persisted) : currentAttempt(snapshot, inspection);
    if (attempt.id !== attemptId) throw new DiscInspectionEvidenceError("NOT_FOUND");

    const context = { schemaVersion: 1, inspectionId: inspection.id, attempt } as const;
    if (attempt.reasonCode === null) return {
      ...context, availability: "unavailable", reason: "No investigation report was recorded for this attempt.", text: null,
    };
    const { explanation } = DISC_INSPECTION_FAILURE_PRESENTATIONS[attempt.reasonCode];
    return {
      ...context, availability: "available", reason: null,
      text: [
        `Disc Inspection ${id}`,
        `Attempt ${attempt.attemptNumber} (${attempt.id})`,
        `Outcome: ${attempt.outcome}`,
        `Phase: ${DISC_INSPECTION_PHASE_LABELS[attempt.phase]}`,
        `Started: ${attempt.startedAt}`,
        `Ended: ${attempt.endedAt}`,
        `Reason: ${attempt.reasonCode}`,
        ...(attempt.progress ? [
          `Read: ${attempt.progress.bytesHashed}${attempt.progress.totalBytes === null ? "" : ` of ${attempt.progress.totalBytes}`} bytes`,
        ] : []),
        "", explanation,
      ].join("\n"),
    };
  });
}
