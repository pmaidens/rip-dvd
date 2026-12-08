import type { DvdTitle } from "./dvd-scan.js";
import type { CatalogMapping } from "./archive-playback.js";
import type { DiscCatalogLayout } from "./disc-catalog.js";
import { isBadSector } from "./dvd-bad-sector-bitmap.js";
import { savedRescueDamageImpact, type SavedDvdRescueDamage, type SavedDvdRescueRecord } from "./saved-dvd-rescue.js";
import type { UnreadableSectorRange } from "./types.js";

export function createSavedRescueDamageReader(record: SavedDvdRescueRecord) {
  const bitmap = Buffer.from(record.evidence.rescueMap.recoveryProtocol.badSectorBitmapHex, "hex");
  return (sourceMap: Extract<SavedDvdRescueRecord["inspection"]["paths"][number], { state: "proved" }>["sourceMap"],
    chapterStart: number, chapterEnd: number): SavedDvdRescueDamage => {
    const groups = sourceMap ? [sourceMap.navigation, ...sourceMap.chapters.slice(chapterStart - 1, chapterEnd)] : [];
    const mappingComplete = groups.length === chapterEnd - chapterStart + 2 && groups.every(({ complete }) => complete);
    const ranges = groups.flatMap(({ ranges }) => ranges).sort((left, right) => left.startLba - right.startLba);
    let end = 0;
    let uniqueSourceSectorCount = 0;
    let knownUnrecoveredSourceSectorCount = 0;
    for (const { startLba, sectorCount } of ranges) {
      const start = Math.max(end, startLba);
      end = Math.max(end, startLba + sectorCount);
      uniqueSourceSectorCount += end - start;
      for (let lba = start; lba < end; lba++) {
        if (isBadSector(bitmap, lba)) knownUnrecoveredSourceSectorCount++;
      }
    }
    return { mappingComplete, knownUnrecoveredSourceSectorCount,
      uniqueSourceSectorCount: mappingComplete ? uniqueSourceSectorCount : null };
  };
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

export function proveSavedRescueMapping(mapping: CatalogMapping, originalTitles: DiscCatalogLayout["titles"] | undefined,
  record: SavedDvdRescueRecord, readDamage = createSavedRescueDamageReader(record)) {
  const { inspection } = record;
  const { mappingId, source, mediaItemId } = mapping;
    const title = originalTitles?.find((entry) => entry.layoutTitleId === source.layoutTitleId);
    const label = mapping.label ?? (title ? `Catalog title ${title.number}` : mapping.role.replaceAll("_", " "));
    const path = inspection.paths.find((entry) => entry.titleNumber === title?.number);
    const unresolved = (code: string, message: string) =>
      ({ mappingId, mediaItemId, label, state: "unresolved" as const, reason: { code, message } });
    if (!title || !originalTitles) {
      return unresolved("RESCUE_CATALOG_ORIGIN_UNPROVED", "The original publication inspection cannot establish the completed Catalog layout for this mapping.");
    }
    if (!path || path.state === "unresolved") {
      const reason = path?.reason ?? inspection.reason;
      return unresolved(reason?.code ?? "RESCUE_TITLE_UNAVAILABLE", reason?.message ?? "This title was not found in the saved ISO.");
    }
    if (!matchesTitle(title, path.chapterEnd, path.durationSeconds, path.audioStreamIds, path.subtitleStreamIds)) {
      return unresolved("RESCUE_TITLE_LAYOUT_MISMATCH", "The saved title's chapters, duration or streams differ from the original inspection.");
    }
    if (originalTitles.filter((entry) => sameTitleMetadata(title, entry)).length !== 1 ||
      inspection.paths.filter((entry) => entry.state === "proved" &&
        matchesTitle(title, entry.chapterEnd, entry.durationSeconds, entry.audioStreamIds, entry.subtitleStreamIds)).length !== 1) {
      return unresolved("RESCUE_TITLE_LAYOUT_AMBIGUOUS", "More than one title shares this chapter, duration and stream evidence.");
    }
    const chapterStart = source.kind === "chapter_range" ? source.chapterStart : path.chapterStart;
    const chapterEnd = source.kind === "chapter_range" ? source.chapterEnd : path.chapterEnd;
    if (chapterStart < path.chapterStart || chapterEnd > path.chapterEnd || chapterEnd < chapterStart) {
      return unresolved("RESCUE_CHAPTER_RANGE_UNPROVED", "The saved playback path does not cover the Catalog chapter range.");
    }
  const damage = readDamage(path.sourceMap, chapterStart, chapterEnd);
  return { mappingId, mediaItemId, label, state: "compatible" as const, titleNumber: path.titleNumber,
    effectiveAngle: path.effectiveAngle, chapterStart, chapterEnd, damage, damageImpact: savedRescueDamageImpact(damage), path, title };
}
