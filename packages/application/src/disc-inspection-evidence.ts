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
import {
  detailPageLimit,
  DiscIntakeEvidenceError,
  evidenceBinding,
  pageAttemptHistory,
  pageBoundEvidence,
  positiveInteger,
  readCursor,
  validId,
  type PageCursor,
} from "./disc-intake-pagination.js";

export type HistoryInput = {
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
  const limit = detailPageLimit(input.limit);
  const nested = collection === "chapters" || collection === "audio" || collection === "subtitles";
  if (
    input.kind !== "disc-inspections" || !validId(input.id) ||
    !COLLECTIONS.some((value) => value === collection) ||
    (nested ? !positiveInteger(title) : title !== null)
  ) {
    throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
  return { id: input.id as DiscInspectionId, collection: collection as Collection, title, limit, cursor: input.cursor };
}

function findInspection(access: ConsistentReadAccess, id: DiscInspectionId) {
  const inspection = access.discInspections.list({ ids: [id] })[0];
  if (!inspection) throw new DiscIntakeEvidenceError("NOT_FOUND");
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
  const history = pageAttemptHistory(
    query, cursor, current,
    (id) => access.discInspections.findAttempt(inspection.id, id as DiscInspectionAttemptId)?.attemptNumber,
    (bounds) => access.discInspections.pageAttempts(inspection.id, bounds).map(visibleAttempt),
  );
  return {
    schemaVersion: 1, inspectionId: inspection.id, collection: "attempts", title: null, ...history,
    headAttemptId: history.headAttemptId ?? current.id, currentAttemptId: current.id,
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
  if (!title) throw new DiscIntakeEvidenceError("NOT_FOUND");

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
    if (cursor && error instanceof DiscIntakeEvidenceError && error.code === "NOT_FOUND") {
      throw new DiscIntakeEvidenceError("STALE_CURSOR");
    }
    throw error;
  }
  return {
    schemaVersion: 1, inspectionId: inspection.id, collection: query.collection, title: query.title,
    ...pageBoundEvidence(query, cursor, evidence, "No technical evidence was retained for this collection."),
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

export type ReportInput = { kind?: string; id?: string; attemptId?: string };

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
    throw new DiscIntakeEvidenceError("INVALID_ARGUMENTS");
  }
  return access.readConsistentSnapshot((snapshot) => {
    const inspection = findInspection(snapshot, id as DiscInspectionId);
    const persisted = snapshot.discInspections.findAttempt(inspection.id, attemptId as DiscInspectionAttemptId);
    const attempt = persisted ? visibleAttempt(persisted) : currentAttempt(snapshot, inspection);
    if (attempt.id !== attemptId) throw new DiscIntakeEvidenceError("NOT_FOUND");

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
