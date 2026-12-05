export function inspectionHref(id: string, driveId?: string, attemptId?: string) {
  const params = new URLSearchParams();
  if (driveId) params.set("drive", driveId);
  if (attemptId) params.set("attempt", attemptId);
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
