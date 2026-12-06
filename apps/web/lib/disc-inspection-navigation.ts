import type { DiscIntakeDetailTarget } from "@rip-dvd/application";

export function inspectionHref(id: string, {
  driveId, attemptId, triggeringAttemptId, focus, previousCursor,
}: { driveId?: string; attemptId?: string; triggeringAttemptId?: string; focus?: string; previousCursor?: string } = {}) {
  const params = new URLSearchParams();
  if (driveId) params.set("drive", driveId);
  if (attemptId) params.set("attempt", attemptId);
  if (triggeringAttemptId) params.set("fromAttempt", triggeringAttemptId);
  if (focus) params.set("focus", focus);
  if (previousCursor) params.set("previousCursor", previousCursor);
  return `/discs/inspections/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

export function inspectionReturnFocus(id: string, attemptId?: string) {
  return attemptId ? `inspection:${id}:report:${attemptId}` : `inspection:${id}`;
}

export function candidateHref(driveId: string | undefined, focus: string, previousCursor?: string) {
  const params = new URLSearchParams({ focus });
  if (previousCursor) params.set("previousCursor", previousCursor);
  if (driveId) params.set("drive", driveId);
  return `/discs/candidate?${params}`;
}

export type ArchiveDetailKind = "archive-requests" | "original-disc-archives";
export type ArchiveDetailOrigin = "overview" | "discs" | "notifications";

export function archiveDetailHref(kind: ArchiveDetailKind, id: string, {
  attemptId, driveId, origin, focus, previousCursor,
}: {
  attemptId?: string;
  driveId?: string;
  origin?: ArchiveDetailOrigin;
  focus?: string;
  previousCursor?: string;
} = {}) {
  const params = new URLSearchParams();
  if (attemptId) params.set("attempt", attemptId);
  if (driveId) params.set("drive", driveId);
  if (origin) params.set("from", origin);
  if (focus) params.set("focus", focus);
  if (previousCursor) params.set("previousCursor", previousCursor);
  const segment = kind === "archive-requests" ? "requests" : "archives";
  return `/discs/${segment}/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

export function archiveDetailOrigin(value: string | null): ArchiveDetailOrigin | undefined {
  if (value === "overview" || value === "discs" || value === "notifications") return value;
}

export function intakeTargetHref(
  { kind, id }: DiscIntakeDetailTarget,
  options: { driveId?: string; focus: string; previousCursor?: string; attemptId?: string },
) {
  return kind === "disc-inspections" ? inspectionHref(id, options) : archiveDetailHref(kind, id, options);
}

export function discCatalogHref(id: string, driveId?: string, view?: "dispositions") {
  const parameters = new URLSearchParams();
  if (driveId) parameters.set("drive", driveId);
  if (view) parameters.set("view", view);
  return `/catalog/discs/${encodeURIComponent(id)}${parameters.size ? `?${parameters}` : ""}`;
}

export function catalogReturnFocus(id: string) {
  return `cataloging:${id}`;
}
