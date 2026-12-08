import { createHash } from "node:crypto";
import type { DvdArchiveEvidenceHeader, OriginalDiscArchive } from "./types.js";

export function archiveReviewSourceRevision(
  archive: Pick<OriginalDiscArchive, "id" | "detectedDiscId" | "archiveFormat" | "archivePath" |
    "fingerprint" | "sizeBytes" | "integrity" | "integrityEvidenceRevision">,
  header: Pick<DvdArchiveEvidenceHeader, "currentManifestId" | "currentManifestRevision" | "currentManifestDigest"> | null,
): string {
  return createHash("sha256").update(JSON.stringify([
    archive.id, archive.detectedDiscId, archive.archiveFormat, archive.archivePath,
    archive.fingerprint, archive.sizeBytes, archive.integrity, archive.integrityEvidenceRevision,
    header?.currentManifestId, header?.currentManifestRevision, header?.currentManifestDigest,
  ])).digest("hex");
}
