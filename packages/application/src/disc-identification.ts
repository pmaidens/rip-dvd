import {
  RecordNotFoundError,
  type DiscIdentificationAccess,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscIdentificationIdentity,
  type DiscInspectionId,
  type DiscRecordId,
} from "@rip-dvd/data-access";

import { archivingMetric } from "./disc-intake-presentation.js";
import { parseMutationKey } from "./mutation-key.js";

export class InvalidDiscIdentificationInputError extends Error {}

function requireId(value: string | undefined, label: string) {
  if (value === undefined || value.trim() === "" || value.length > 256) {
    throw new InvalidDiscIdentificationInputError(`Provide a valid ${label} ID.`);
  }
  return value;
}

function archiveStatus(attempt: ReturnType<DiscIdentificationAccess["findArchiveAttempt"]>) {
  if (!attempt || attempt.requestStatus === "pending") return null;
  const { job } = attempt;
  switch (job.status) {
    case "running":
      return { state: "archiving" as const, percent: archivingMetric(job).percent };
    case "completed": return { state: "saved" as const };
    case "failed": return { state: "failed" as const };
    case "aborted": return { state: "cancelled" as const };
  }
}

export function readDiscIdentification(access: ConsistentReadAccess, id: string | undefined, inspection?: string) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  const inspectionId = inspection === undefined ? undefined : requireId(inspection, "Disc Inspection") as DiscInspectionId;
  const decision = access.discIdentification.find(discRecordId);
  if (!decision) throw new RecordNotFoundError("Disc Record", discRecordId);

  const observation = access.discIdentification.findObservation(discRecordId, inspectionId);
  if (inspectionId && !observation) throw new RecordNotFoundError("Disc Inspection for Disc Record", inspectionId);
  return {
    schemaVersion: 1 as const,
    ...decision,
    observedLabel: observation?.volumeLabel?.trim() || observation?.detectedVolumeLabel?.trim() || null,
    archive: archiveStatus(access.discIdentification.findArchiveAttempt(discRecordId)),
  };
}

export type DiscIdentificationReview = ReturnType<typeof readDiscIdentification>;

function manualIdentity({ kind, title, seasonNumber }: Record<string, unknown>): DiscIdentificationIdentity {
  if ((kind !== "movie" && kind !== "tv_show") || typeof title !== "string" ||
      title.trim() === "" || /[\u0000-\u001f\u007f]/u.test(title.trim())) {
    throw new InvalidDiscIdentificationInputError("Choose Movie or TV Show and enter a title.");
  }
  const normalizedTitle = title.trim();
  if (normalizedTitle.length > 500) {
    throw new InvalidDiscIdentificationInputError("Enter a title of at most 500 characters.");
  }
  const season = seasonNumber ?? null;
  if (season !== null && (kind !== "tv_show" || typeof season !== "number" ||
      !Number.isSafeInteger(season) || season < 0)) {
    throw new InvalidDiscIdentificationInputError("Enter a non-negative whole Season number for a TV Show, or leave it blank.");
  }
  return kind === "movie" ? { kind, title: normalizedTitle, seasonNumber: null } : { kind, title: normalizedTitle, seasonNumber: season };
}

export function saveDiscIdentification(access: DataAccess, id: string | undefined, action: "save" | "mark-unidentified", input: unknown) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidDiscIdentificationInputError("Provide the identification decision as a JSON object.");
  }
  const fields = input as Record<string, unknown>;
  const allowed = action === "save"
    ? ["mutationKey", "expectedDecisionRevision", "kind", "title", "seasonNumber"]
    : ["mutationKey", "expectedDecisionRevision"];
  if (Object.keys(fields).some((key) => !allowed.includes(key))) {
    throw new InvalidDiscIdentificationInputError("The identification decision contains unsupported fields.");
  }
  const mutationKey = parseMutationKey(fields.mutationKey);
  const { expectedDecisionRevision } = fields;
  if (typeof expectedDecisionRevision !== "number" || !Number.isSafeInteger(expectedDecisionRevision) || expectedDecisionRevision < 0) {
    throw new InvalidDiscIdentificationInputError("Provide the expected operator-decision revision from Disc Identification.");
  }
  const identity = action === "save" ? manualIdentity(fields) : null;
  return { schemaVersion: 1 as const, ...access.discIdentification.save({
    discRecordId, mutationKey, expectedDecisionRevision, identity,
  }) };
}
