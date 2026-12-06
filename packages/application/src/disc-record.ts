import type { ConsistentReadAccess, DetectedDisc, DiscInspection, DiscRecordId, OriginalDiscArchiveId } from "@rip-dvd/data-access";
import { isDvdMetadataFingerprint } from "@rip-dvd/data-access/dvd-scan";

type DiscRecordAssociation =
  | { state: "associated"; id: DiscRecordId }
  | { state: "unresolved"; reason:
    | "inspection_not_completed"
    | "incomparable_fingerprint"
    | "unsupported_disc_kind"
    | "association_not_recorded" };

export function describeInspectionDiscRecord(inspection: DiscInspection): DiscRecordAssociation {
  if (inspection.discRecordId) return { state: "associated", id: inspection.discRecordId };
  return {
    state: "unresolved",
    reason: inspection.status === "completed"
      ? inspection.discRecordUnresolvedReason ?? "association_not_recorded"
      : "inspection_not_completed",
  };
}

export function describeDetectedDiscRecord(disc: DetectedDisc): DiscRecordAssociation {
  if (disc.discRecordId) return { state: "associated", id: disc.discRecordId };
  if (disc.discKind !== "dvd") return { state: "unresolved", reason: "unsupported_disc_kind" };
  return {
    state: "unresolved",
    reason: isDvdMetadataFingerprint(disc.fingerprint) ? "association_not_recorded" : "incomparable_fingerprint",
  };
}

export function readArchiveDiscRecordAssociation(access: ConsistentReadAccess, archiveId: OriginalDiscArchiveId) {
  const ids = access.catalog.findArchiveDiscRecordIds(archiveId);
  return { discRecordId: ids.length === 1 ? ids[0]! : null, conflicting: ids.length > 1 };
}
