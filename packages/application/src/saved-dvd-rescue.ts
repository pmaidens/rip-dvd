import { createHash } from "node:crypto";
import { constants, fstatSync } from "node:fs";
import { open } from "node:fs/promises";

import {
  createSavedRescueDamageReader, proveSavedRescueMapping, currentSavedRescueFileIdentity, savedRescueFileIdentity,
  savedRescueDamageImpact, isBadSector, type ConsistentReadAccess, type DataAccess, type OriginalDiscArchiveId,
  type SavedDvdRescueDamage, type SavedDvdRescueEvidence, type SavedDvdRescueInspection, type SavedDvdRescueRecord, type SavedDvdRescueSelection,
} from "@rip-dvd/data-access";


import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { evidenceBinding } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";
import { inspectSavedDvdRescue } from "./saved-dvd-rescue-inspection.js";
import { parseSavedDvdRescueEvidence } from "./saved-dvd-rescue-evidence.js";

export const savedDvdRescueAction = "record_saved_rescue";

export function isSavedDvdRescueDecision(input: unknown) {
  return typeof input === "object" && input !== null && "action" in input && input.action === savedDvdRescueAction;
}

type Expected = ReturnType<DataAccess["savedDvdRescue"]["read"]>["expected"];

function tokenFor(id: OriginalDiscArchiveId, expected: Expected, evidenceDigest: string) {
  return evidenceBinding(["saved-dvd-rescue-v1", id, expected, evidenceDigest]);
}

export function previewSavedDvdRescue(access: DataAccess, id: OriginalDiscArchiveId, input: unknown) {
  const body = record(input, ["action", "evidence"]);
  const evidence = parseSavedDvdRescueEvidence(body.evidence);
  const { expected } = access.savedDvdRescue.requireSource(id, evidence);
  return {
    schemaVersion: 1 as const, action: savedDvdRescueAction as typeof savedDvdRescueAction, originalDiscArchiveId: id,
    previewToken: tokenFor(id, expected, evidenceBinding(evidence)), expected,
    acknowledgementRequired: true, blockingReasons: [], affectedIds: { originalDiscArchiveId: id },
    source: { sha256: evidence.sourceSha256, sizeBytes: evidence.rescueMap.imageByteCount },
    badSectorCount: evidence.rescueMap.recoveryProtocol.badSectorCount,
    badAreaCount: evidence.rescueMap.recoveryProtocol.badAreaCount,
  };
}

function verifyObservation(observation: SavedDvdRescueEvidence["playbackObservation"], inspection: SavedDvdRescueInspection) {
  if (!observation || inspection.reason) return;
  const path = inspection.paths.find(({ titleNumber }) => titleNumber === observation.titleNumber);
  if (!path || (path.state === "proved" && (path.effectiveAngle !== observation.effectiveAngle ||
    observation.chapterStart < path.chapterStart || observation.chapterEnd > path.chapterEnd))) {
    throw new ArchiveReviewError("RESCUE_OBSERVATION_MISMATCH", "The reported Playback Observation does not match the saved DVD navigation.");
  }
}

export async function commitSavedDvdRescue(
  access: DataAccess, id: OriginalDiscArchiveId, input: unknown, getOriginals?: () => string,
) {
  const body = record(input, ["action", "evidence", "acknowledge", "previewToken", "mutationKey"]);
  const key = parseMutationKey(body.mutationKey);
  if (body.acknowledge !== true || typeof body.previewToken !== "string" || !/^[a-f0-9]{64}$/.test(body.previewToken)) {
    invalid("Confirm the preview for this saved DVD rescue.");
  }
  const { previewToken } = body;
  const evidence = parseSavedDvdRescueEvidence(body.evidence);
  const evidenceDigest = evidenceBinding(evidence);
  const prepared = access.savedDvdRescue.prepare(key, id, previewToken, evidenceDigest, evidence);
  if (prepared.replay) return prepared.replay;

  const { archive, expected } = prepared.source;
  if (previewToken !== tokenFor(id, expected, evidenceDigest)) {
    throw new ArchiveReviewError("STALE_ARCHIVE_REVIEW", "The saved source or its rescue evidence changed. Preview again.");
  }
  return verifySavedDvdRescue(archive.archivePath, evidence, expected.sourceRevision, getOriginals, (verified, assertCurrentFile) =>
    access.savedDvdRescue.record(key, id, previewToken, evidenceDigest, expected, verified, assertCurrentFile));
}

export async function verifySavedDvdRescue<Result>(
  path: string, evidence: SavedDvdRescueEvidence, sourceRevision: string, getOriginals: (() => string) | undefined,
  commit: (verified: SavedDvdRescueRecord, assertCurrentFile: () => void) => Result,
) {
  const changed = () => new ArchiveReviewError("RESCUE_SOURCE_MISMATCH", "The saved ISO does not match the retained rescue's SHA-256 and extent.");
  // These legacy publications have no checkpoint and cannot enter Archive Recovery.
  // Keep the same regular file open for hashing and navigation and recheck its
  // pathname and write timestamps inside the keyed database transaction.
  const identity = currentSavedRescueFileIdentity(path, getOriginals?.() ?? "");
  if (!identity) throw changed();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw changed(); });
  try {
    const assertCurrentFile = () => {
      if (savedRescueFileIdentity(fstatSync(file.fd, { bigint: true })) !== identity ||
        currentSavedRescueFileIdentity(path, getOriginals?.() ?? "") !== identity) throw changed();
    };
    assertCurrentFile();
    const { imageByteCount, sectorSizeBytes, recoveryProtocol } = evidence.rescueMap;
    if ((await file.stat()).size !== imageByteCount) throw changed();
    const bitmap = Buffer.from(recoveryProtocol.badSectorBitmapHex, "hex");
    const buffer = Buffer.alloc(1024 * sectorSizeBytes);
    const hash = createHash("sha256");
    let nonzeroBadSector = false;
    for (let offset = 0; offset < imageByteCount; offset += buffer.length) {
      const chunk = buffer.subarray(0, Math.min(buffer.length, imageByteCount - offset));
      let filled = 0;
      while (filled < chunk.length) {
        const { bytesRead } = await file.read(chunk, filled, chunk.length - filled, offset + filled);
        if (bytesRead === 0) throw changed();
        filled += bytesRead;
      }
      hash.update(chunk);
      if (nonzeroBadSector) continue;
      for (let position = 0; position < chunk.length; position += sectorSizeBytes) {
        const lba = (offset + position) / sectorSizeBytes;
        if (isBadSector(bitmap, lba) && chunk.subarray(position, position + sectorSizeBytes).some((byte) => byte !== 0)) {
          nonzeroBadSector = true;
          break;
        }
      }
    }
    if (hash.digest("hex") !== evidence.sourceSha256) throw changed();
    if (nonzeroBadSector) throw new ArchiveReviewError("RESCUE_PROVENANCE_MISMATCH",
      "The rescue map marks sectors that do not contain the rescue reader's zero fill in the saved ISO.");
    assertCurrentFile();
    const inspection = await inspectSavedDvdRescue(file.fd, evidence.rescueMap.totalSectorCount);
    verifyObservation(evidence.playbackObservation, inspection);
    return commit({ evidence, sourceRevision, fileIdentity: identity, inspection }, assertCurrentFile);
  } finally {
    await file.close();
  }
}

export function readSavedDvdRescue(
  access: ConsistentReadAccess, id: OriginalDiscArchiveId, discRecordId: Parameters<ConsistentReadAccess["discCatalog"]["read"]>[0] | null,
  getOriginals?: () => string,
) {
  const { archive, latest, expected, available } = access.savedDvdRescue.read(id);
  if (!latest) return available ? { state: "not_recorded" as const } : null;
  const { rescue } = access.savedDvdRescue.present(id, latest);
  const evidence = latest.record.evidence;
  if (!available || latest.record.sourceRevision !== expected.sourceRevision ||
    currentSavedRescueFileIdentity(archive.archivePath, getOriginals?.() ?? "") !== latest.record.fileIdentity) {
    return { ...rescue, state: "stale" as const, mappings: [],
      reason: { code: "RESCUE_SOURCE_CHANGED", message: "The saved ISO changed or could not be verified. The recorded playback findings are historical." } };
  }
  const completed = discRecordId ? access.discCatalog.read(discRecordId)?.completed : null;
  const encoding = access.archivePlayback.readEncodingSource(id);
  const bindings = new Map(encoding?.playback.items.map((item) => [item.mapping.mappingId, item]));
  const readFallback = () => {
    const origin = completed && discRecordId ? access.savedDvdRescue.playbackLayout(id, evidence, discRecordId) : null;
    return {
      originalTitles: origin?.revision === completed?.layoutRevision ? origin?.titles : undefined,
      readDamage: createSavedRescueDamageReader(latest.record),
    };
  };
  let fallback: ReturnType<typeof readFallback> | undefined;
  const mappings = completed?.dispositions.filter((mapping) => mapping.action === "map").map((mapping) => {
    const binding = bindings.get(mapping.mappingId);
    const source = binding && encoding?.savedRescueByBinding?.get(binding.id);
    const present = (
      label: string,
      { titleNumber, effectiveAngle, chapterStart, chapterEnd }: Omit<SavedDvdRescueSelection, "navigation">,
      damage: SavedDvdRescueDamage,
    ) => ({
      mappingId: mapping.mappingId, mediaItemId: mapping.mediaItemId, label,
      state: "compatible" as const, titleNumber, effectiveAngle, chapterStart, chapterEnd,
      damage, damageImpact: savedRescueDamageImpact(damage), acceptance: source?.acceptance ?? null,
      bindingId: binding?.id ?? null, blockingReasons: binding?.readinessReasons ?? [],
    });
    if (binding && source) {
      const label = binding.mapping.label ?? (binding.inspectedTitleNumber === null
        ? binding.mapping.role.replaceAll("_", " ") : `Catalog title ${binding.inspectedTitleNumber}`);
      return present(label, source.selection, source.damage);
    }
    const { originalTitles, readDamage } = fallback ??= readFallback();
    const proof = proveSavedRescueMapping(mapping, originalTitles, latest.record.inspection);
    if (proof.state === "unresolved") {
      const { choices, ...unresolved } = proof;
      return unresolved;
    }
    return present(proof.label, proof, readDamage(proof.path.sourceMap, proof.chapterStart, proof.chapterEnd));
  }) ?? [];
  const currentAcceptances = [...access.savedDvdRescue.readCurrentDecisions(latest.id).values()]
    .filter((decision) => decision.decision === "accepted");
  return { ...rescue, state: "verified" as const, completedRevisionId: completed?.id ?? null, mappings, currentAcceptances };
}
