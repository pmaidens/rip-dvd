export function inspectionHref(id: string, {
  driveId, attemptId, triggeringAttemptId,
}: { driveId?: string; attemptId?: string; triggeringAttemptId?: string } = {}) {
  const params = new URLSearchParams();
  if (driveId) params.set("drive", driveId);
  if (attemptId) params.set("attempt", attemptId);
  if (triggeringAttemptId) params.set("fromAttempt", triggeringAttemptId);
  return `/discs/inspections/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

export function inspectionReturnFocus(id: string, attemptId?: string) {
  return attemptId ? `inspection:${id}:report:${attemptId}` : `inspection:${id}`;
}

export function candidateHref(driveId: string | undefined, focus: string) {
  const params = new URLSearchParams({ focus });
  if (driveId) params.set("drive", driveId);
  return `/discs/candidate?${params}`;
}

export type ArchiveDetailKind = "archive-requests" | "original-disc-archives";
export type ArchiveDetailOrigin = "overview" | "discs" | "notifications";

export function archiveDetailHref(kind: ArchiveDetailKind, id: string, {
  attemptId, driveId, origin, focus,
}: {
  attemptId?: string;
  driveId?: string;
  origin?: ArchiveDetailOrigin;
  focus?: string;
} = {}) {
  const params = new URLSearchParams();
  if (attemptId) params.set("attempt", attemptId);
  if (driveId) params.set("drive", driveId);
  if (origin) params.set("from", origin);
  if (focus) params.set("focus", focus);
  const segment = kind === "archive-requests" ? "requests" : "archives";
  return `/discs/${segment}/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

export function archiveDetailOrigin(value: string | null): ArchiveDetailOrigin | undefined {
  if (value === "overview" || value === "discs" || value === "notifications") return value;
}
