import type { DiscInspectionAttemptId, DiscInspectionId } from "./types.js";

export function discInspectionAttemptId(id: DiscInspectionId, attemptNumber: number): DiscInspectionAttemptId {
  return `${id}:attempt:${attemptNumber}` as DiscInspectionAttemptId;
}
