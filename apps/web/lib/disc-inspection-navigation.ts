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

export function intakeHref(driveId: string | undefined, focus: string, previousCursor?: string) {
  const params = new URLSearchParams({ focus });
  if (previousCursor) params.set("previousCursor", previousCursor);
  if (driveId) params.set("drive", driveId);
  // The client router can reuse a cached query during navigation. It preserves the requested fragment.
  return `/discs#${params}`;
}

export type ArchiveDetailKind = "archive-requests" | "original-disc-archives";
export type ArchiveDetailOrigin = "overview" | "discs" | "notifications";

type ArchiveDetailOptions = {
  attemptId?: string;
  driveId?: string;
  origin?: ArchiveDetailOrigin;
  focus?: string;
  previousCursor?: string;
};

function archiveNavigationParams({ attemptId, driveId, origin, focus, previousCursor }: ArchiveDetailOptions, query?: Record<string, string>) {
  const params = new URLSearchParams(query);
  if (attemptId) params.set("attempt", attemptId);
  if (driveId) params.set("drive", driveId);
  if (origin) params.set("from", origin);
  if (focus) params.set("focus", focus);
  if (previousCursor) params.set("previousCursor", previousCursor);
  return params;
}

export function archiveDetailHref(kind: ArchiveDetailKind, id: string, options: ArchiveDetailOptions = {}) {
  const params = archiveNavigationParams(options);
  const segment = kind === "archive-requests" ? "requests" : "archives";
  return `/discs/${segment}/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

export function archiveDetailOrigin(value: string | null): ArchiveDetailOrigin | undefined {
  if (value === "overview" || value === "discs" || value === "notifications") return value;
}

export function archiveDetailOptions(params: Pick<URLSearchParams, "get">): ArchiveDetailOptions {
  return {
    attemptId: params.get("attempt") || undefined,
    driveId: params.get("drive") || undefined,
    origin: archiveDetailOrigin(params.get("from")),
    focus: params.get("focus") || undefined,
    previousCursor: params.get("previousCursor") ?? undefined,
  };
}

export function intakeTargetHref(
  { kind, id }: DiscIntakeDetailTarget,
  options: { driveId?: string; focus: string; previousCursor?: string; attemptId?: string },
) {
  return kind === "disc-inspections" ? inspectionHref(id, options) : archiveDetailHref(kind, id, options);
}

export function discCatalogHref(id: string, options: {
  drive?: string; from?: "identification"; view?: "history" | "dispositions";
  cursor?: string; revisionId?: string; seasonNumber?: string;
} = {}) {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) if (value) parameters.set(key, value);
  return `/catalog/discs/${encodeURIComponent(id)}${parameters.size ? `?${parameters}` : ""}`;
}

export function catalogReturnFocus(id: string) {
  return `cataloging:${id}`;
}

export function identificationReturnFocus(id: string) {
  return `identification:${id}`;
}

export function archiveReviewHref(id: string, { fromIntake, ...options }: ArchiveDetailOptions & { fromIntake?: boolean } = {},
  query?: Record<string, string>) {
  const params = archiveNavigationParams(options, query);
  if (fromIntake) params.set("from", "intake");
  return `/discs/archives/${encodeURIComponent(id)}/review${params.size ? `?${params}` : ""}`;
}

export function archiveReviewReturnFocus(id: string) {
  return `archive-review:${id}`;
}
