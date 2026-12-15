import type { ConsistentReadAccess, DiscRecordId, OpticalDriveId } from "@rip-dvd/data-access";

import { publicationCondition } from "./disc-intake-presentation.js";
import { describeDvdRecoveryHandoff } from "./dvd-recovery-handoff.js";

import { DiscIntakeEvidenceError, evidenceBinding, pageBoundEvidence, readCursor } from "./disc-intake-pagination.js";

export type DiscIntakeDetailTarget = {
  kind: "disc-inspections" | "archive-requests" | "original-disc-archives";
  id: string;
};

export type PreviousDisc = {
  target: DiscIntakeDetailTarget;
  label: string;
  reason: { code: string; label: string };
  attention: boolean;
};

export type RetainedWork = PreviousDisc & { changedAt: number };

export function retainedWorkIdentity({ kind, id }: DiscIntakeDetailTarget | { kind: "drive"; id: string }) {
  return `${kind}:${id}`;
}

export function orderPreviousDiscs(work: RetainedWork[]) {
  const items = work.map(({ changedAt, ...item }) => ({ changedAt, item, identity: retainedWorkIdentity(item.target) }))
    .sort((left, right) => Number(right.item.attention) - Number(left.item.attention) ||
      right.changedAt - left.changedAt || (left.identity < right.identity ? -1 : Number(left.identity > right.identity)));
  return {
    totalCount: items.length,
    listRevision: evidenceBinding(items.map(({ identity }) => identity)),
    items: items.map(({ item }) => item),
  };
}

export class PreviousDiscsListChangedError extends Error {
  readonly code = "PREVIOUS_DISCS_LIST_CHANGED";

  constructor(readonly listRevision: string) {
    super("Previous discs changed. Start from the first page.");
  }
}

export function pagePreviousDiscs(list: ReturnType<typeof orderPreviousDiscs>, cursor?: string) {
  const { totalCount, listRevision, items } = list;
  const query = { id: "disc-intake", collection: "previous", title: null, limit: 5, cursor };
  try {
    const page = pageBoundEvidence(query, readCursor(query), {
      binding: listRevision, count: totalCount, page: (start, end) => items.slice(start, end),
    }, "");
    return {
      schemaVersion: 1 as const, totalCount, listRevision,
      items: page.items, previousCursor: page.previousCursor, nextCursor: page.nextCursor,
    };
  } catch (error) {
    if (!(error instanceof DiscIntakeEvidenceError)) throw error;
    throw new PreviousDiscsListChangedError(listRevision);
  }
}

type LastDiscOutcome = {
  target: DiscIntakeDetailTarget;
  attemptId: string | null;
  discRecordId: DiscRecordId | null;
  completedAt: string;
  status: string;
  volumeLabel: string | null;
};

export function readLastDiscOutcome(access: ConsistentReadAccess, driveId: OpticalDriveId): LastDiscOutcome | null {
  const { inspection, job } = access.catalog.findLastDiscIntakeOutcomes(driveId);
  if (job?.completedAt && (!inspection || job.completedAt >= inspection.completedAt)) {
    const saved = job.status === "completed";
    const handoff = saved && job.originalDiscArchiveId
      ? access.dvdRecoveryHandoffs?.find(job.originalDiscArchiveId) : null;
    const publication = handoff && describeDvdRecoveryHandoff(handoff,
      access.catalog.findArchiveRecovery(handoff.originalDiscArchiveId));
    const savedStatus = publication ? publicationCondition(publication)?.label ?? "Archive staged" : "Archive saved";
    return {
      attemptId: job.id,
      discRecordId: job.discRecordId,
      completedAt: job.completedAt.toISOString(),
      status: saved ? savedStatus : job.status === "failed" ? "Archive failed" : "Archive cancelled",
      target: saved && job.originalDiscArchiveId
        ? { kind: "original-disc-archives", id: job.originalDiscArchiveId }
        : { kind: "archive-requests", id: job.archiveRequestId },
      volumeLabel: job.volumeLabel,
    };
  }
  if (!inspection) return null;
  return {
    attemptId: inspection.attemptId,
    discRecordId: inspection.discRecordId,
    completedAt: inspection.completedAt.toISOString(),
    status: inspection.status === "completed" ? "Disc Inspection complete" : "Disc Inspection failed",
    target: { kind: "disc-inspections", id: inspection.id },
    volumeLabel: inspection.volumeLabel,
  };
}
