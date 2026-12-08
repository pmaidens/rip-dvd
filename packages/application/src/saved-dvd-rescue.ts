import { createHash } from "node:crypto";
import { constants, fstatSync, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

import { isBadSector, type ConsistentReadAccess, type DataAccess, type OriginalDiscArchiveId, type SavedDvdRescueEvidence, type SavedDvdRescueInspection } from "@rip-dvd/data-access";

import type { DvdTitle } from "@rip-dvd/data-access/dvd-scan";

import { ArchiveReviewError, invalid, record } from "./archive-review-input.js";
import { evidenceBinding } from "./disc-intake-pagination.js";
import { parseMutationKey } from "./mutation-key.js";
import { inspectSavedDvdRescue } from "./saved-dvd-rescue-inspection.js";
import { parseSavedDvdRescueEvidence } from "./saved-dvd-rescue-evidence.js";

export const savedDvdRescueAction = "record_saved_rescue";

export function isSavedDvdRescueDecision(input: unknown) {
  return typeof input === "object" && input !== null && "action" in input && input.action === savedDvdRescueAction;
}

function fileIdentity(stat: BigIntStats) {
  return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
}

function pathInOriginals(path: string, root: string) {
  if (!isAbsolute(path) || !isAbsolute(root)) return null;
  const canonicalRoot = realpathSync(root);
  const canonical = realpathSync(path);
  const location = relative(canonicalRoot, canonical);
  if (canonical !== path || !location || isAbsolute(location) || location === ".." || location.startsWith(`..${sep}`)) return null;
  return canonical;
}

function currentFileIdentity(path: string, getOriginals?: () => string) {
  try {
    const canonical = pathInOriginals(path, getOriginals?.() ?? "");
    return canonical && fileIdentity(lstatSync(canonical, { bigint: true }));
  } catch {
    return null;
  }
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
  const path = archive.archivePath;
  const changed = () => new ArchiveReviewError("RESCUE_SOURCE_MISMATCH", "The saved ISO does not match the retained rescue's SHA-256 and extent.");
  // These legacy publications have no checkpoint and cannot enter Archive Recovery.
  // Keep the same regular file open for hashing and navigation and recheck its
  // pathname and write timestamps inside the keyed database transaction.
  const identity = currentFileIdentity(path, getOriginals);
  if (!identity) throw changed();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw changed(); });
  try {
    const assertCurrentFile = () => {
      if (fileIdentity(fstatSync(file.fd, { bigint: true })) !== identity ||
        currentFileIdentity(path, getOriginals) !== identity) throw changed();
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
    const inspection = await inspectSavedDvdRescue(file.fd);
    verifyObservation(evidence.playbackObservation, inspection);
    return access.savedDvdRescue.record(key, id, previewToken, evidenceDigest, expected,
      { evidence, sourceRevision: expected.sourceRevision, fileIdentity: identity, inspection }, assertCurrentFile);
  } finally {
    await file.close();
  }
}

function sameStreams(left: readonly number[], right: readonly number[]) {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function matchesTitle(title: DvdTitle, chapters: number, durationSeconds: number,
  audioStreamIds: readonly number[], subtitleStreamIds: readonly number[]) {
  return title.chapters === chapters && title.durationSeconds === durationSeconds &&
    sameStreams(audioStreamIds, title.audioStreams.map(({ id }) => id)) &&
    sameStreams(subtitleStreamIds, title.subtitles.map(({ id }) => id));
}

function sameTitleMetadata(left: DvdTitle, right: DvdTitle) {
  return matchesTitle(left, right.chapters, right.durationSeconds,
    right.audioStreams.map(({ id }) => id), right.subtitles.map(({ id }) => id));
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
    currentFileIdentity(archive.archivePath, getOriginals) !== latest.record.fileIdentity) {
    return { ...rescue, state: "stale" as const, mappings: [],
      reason: { code: "RESCUE_SOURCE_CHANGED", message: "The saved ISO changed or could not be verified. The recorded playback findings are historical." } };
  }
  const completed = discRecordId ? access.discCatalog.read(discRecordId)?.completed : null;
  const origin = completed && discRecordId ? access.savedDvdRescue.playbackLayout(id, evidence, discRecordId) : null;
  const originalTitles = origin?.revision === completed?.layoutRevision ? origin?.titles : undefined;
  const mappings = completed?.dispositions.filter((mapping) => mapping.action === "map").map((mapping) => {
    const { mappingId, source, mediaItemId } = mapping;
    const title = originalTitles?.find((entry) => entry.layoutTitleId === source.layoutTitleId);
    const label = mapping.label ?? (title ? `Catalog title ${title.number}` : mapping.role.replaceAll("_", " "));
    const path = rescue.inspection.paths.find((entry) => entry.titleNumber === title?.number);
    const unresolved = (code: string, message: string) =>
      ({ mappingId, mediaItemId, label, state: "unresolved" as const, reason: { code, message } });
    if (!title || !originalTitles) {
      return unresolved("RESCUE_CATALOG_ORIGIN_UNPROVED", "The original publication inspection cannot establish the completed Catalog layout for this mapping.");
    }
    if (!path || path.state === "unresolved") {
      const reason = path?.reason ?? rescue.inspection.reason;
      return unresolved(reason?.code ?? "RESCUE_TITLE_UNAVAILABLE", reason?.message ?? "This title was not found in the saved ISO.");
    }
    if (!matchesTitle(title, path.chapterEnd, path.durationSeconds, path.audioStreamIds, path.subtitleStreamIds)) {
      return unresolved("RESCUE_TITLE_LAYOUT_MISMATCH", "The saved title's chapters, duration or streams differ from the original inspection.");
    }
    if (originalTitles.filter((entry) => sameTitleMetadata(title, entry)).length !== 1 ||
      rescue.inspection.paths.filter((entry) => entry.state === "proved" &&
        matchesTitle(title, entry.chapterEnd, entry.durationSeconds, entry.audioStreamIds, entry.subtitleStreamIds)).length !== 1) {
      return unresolved("RESCUE_TITLE_LAYOUT_AMBIGUOUS", "More than one title shares this chapter, duration and stream evidence.");
    }
    const chapterStart = source.kind === "chapter_range" ? source.chapterStart : path.chapterStart;
    const chapterEnd = source.kind === "chapter_range" ? source.chapterEnd : path.chapterEnd;
    if (chapterStart < path.chapterStart || chapterEnd > path.chapterEnd || chapterEnd < chapterStart) {
      return unresolved("RESCUE_CHAPTER_RANGE_UNPROVED", "The saved playback path does not cover the Catalog chapter range.");
    }
    return { mappingId, mediaItemId, label, state: "compatible" as const, titleNumber: path.titleNumber,
      effectiveAngle: path.effectiveAngle, chapterStart, chapterEnd, damageImpact: "unknown" as const };
  }) ?? [];
  return { ...rescue, state: "verified" as const, completedRevisionId: completed?.id ?? null, mappings };
}
