import type { DvdTitle } from "./dvd-scan.js";
import type { CatalogMapping } from "./archive-playback.js";
import type { DiscCatalogLayout } from "./disc-catalog.js";
import type {
  SavedDvdRescueAcceptance, SavedDvdRescueDamage, SavedDvdRescueInspection, SavedDvdRescuePath, SavedDvdRescueRecord, SavedDvdRescueSelection, SavedDvdRescueSourceMap,
} from "./saved-dvd-rescue.js";
import type { UnreadableSectorRange } from "./types.js";

const bitCounts = new Uint8Array(256);
for (let byte = 1; byte < bitCounts.length; byte++) {
  bitCounts[byte] = bitCounts[byte >>> 1]! + (byte & 1);
}
const reportedRangeLimit = 64;

export function createSavedRescueDamageReader(record: SavedDvdRescueRecord) {
  const bitmap = Buffer.from(record.evidence.rescueMap.recoveryProtocol.badSectorBitmapHex, "hex");
  let counts: Uint32Array | undefined;
  function unrecoveredBefore(lba: number) {
    if (counts === undefined) {
      counts = new Uint32Array(bitmap.length + 1);
      for (let index = 0; index < bitmap.length; index++) {
        counts[index + 1] = counts[index]! + bitCounts[bitmap[index]!]!;
      }
    }
    const byte = Math.floor(lba / 8);
    const partialByte = (bitmap[byte] ?? 0) & ((1 << (lba % 8)) - 1);
    return counts[byte]! + bitCounts[partialByte]!;
  }
  function firstSector(start: number, end: number, unrecovered: boolean) {
    const preceding = unrecoveredBefore(start);
    let low = start;
    let high = end;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const missing = unrecoveredBefore(mid + 1) - preceding;
      if (unrecovered ? missing > 0 : missing < mid + 1 - start) high = mid;
      else low = mid + 1;
    }
    return low;
  }
  return (sourceMap: SavedDvdRescueSourceMap | undefined,
    chapterStart: number, chapterEnd: number): SavedDvdRescueDamage => {
    const groups = sourceMap ? [sourceMap.navigation, ...sourceMap.chapters.slice(chapterStart - 1, chapterEnd)] : [];
    const mappingComplete = groups.length === chapterEnd - chapterStart + 2 && groups.every(({ complete }) => complete);
    const ranges = groups.flatMap(({ ranges }) => ranges).sort((left, right) => left.startLba - right.startLba);
    let end = 0;
    let uniqueSourceSectorCount = 0;
    let knownUnrecoveredSourceSectorCount = 0;
    let reportedSectorCount = 0;
    const knownUnrecoveredSourceRanges: UnreadableSectorRange[] = [];
    for (const { startLba, sectorCount } of ranges) {
      const start = Math.max(end, startLba);
      end = Math.max(end, startLba + sectorCount);
      uniqueSourceSectorCount += end - start;
      const missing = unrecoveredBefore(end) - unrecoveredBefore(start);
      knownUnrecoveredSourceSectorCount += missing;
      if (missing === 0) continue;
      for (let lba = start; lba < end;) {
        const first = firstSector(lba, end, true);
        if (first === end) break;
        const previous = knownUnrecoveredSourceRanges.at(-1);
        const adjacent = previous && previous.startLba + previous.sectorCount === first;
        if (!adjacent && knownUnrecoveredSourceRanges.length === reportedRangeLimit) break;
        lba = firstSector(first, end, false);
        const sectorCount = lba - first;
        if (adjacent) previous.sectorCount += sectorCount;
        else knownUnrecoveredSourceRanges.push({ startLba: first, sectorCount });
        reportedSectorCount += sectorCount;
      }
    }
    return { mappingComplete, knownUnrecoveredSourceSectorCount,
      knownUnrecoveredSourceRanges, knownUnrecoveredSourceRangesTruncated: reportedSectorCount < knownUnrecoveredSourceSectorCount,
      uniqueSourceSectorCount: mappingComplete ? uniqueSourceSectorCount : null };
  };
}

export function resolveSavedRescueAcceptance(
  selection: SavedDvdRescueSelection,
  currentAcceptances: readonly SavedDvdRescueAcceptance[],
  priorSelections: () => readonly SavedDvdRescueSelection[],
) {
  const { navigation } = selection;
  const matchesPath = (reviewed: SavedDvdRescueSelection) =>
    reviewed.titleNumber === selection.titleNumber && reviewed.effectiveAngle === selection.effectiveAngle &&
    reviewed.navigation.videoTitleSetNumber === navigation.videoTitleSetNumber &&
    reviewed.navigation.titleSetTitleNumber === navigation.titleSetTitleNumber &&
    reviewed.navigation.programChainNumber === navigation.programChainNumber;
  const coversChapters = (reviewed: SavedDvdRescueSelection) =>
    reviewed.chapterStart <= selection.chapterStart && reviewed.chapterEnd >= selection.chapterEnd;
  const samePath = currentAcceptances.filter(({ selection: reviewed }) => matchesPath(reviewed));
  // Keep the first approved range applicable when another range overlaps it.
  // A later approval of that same range supersedes its earlier decision.
  const firstApproved = samePath.filter(({ selection: reviewed }) => coversChapters(reviewed)).at(-1)?.selection;
  const acceptance = firstApproved && samePath.find(({ selection: reviewed }) =>
    reviewed.chapterStart === firstApproved.chapterStart && reviewed.chapterEnd === firstApproved.chapterEnd);
  if (acceptance) return { acceptance, reviewReason: null };

  let message = "Record Title Damage Acceptance for this playback selection using the current saved rescue evidence.";
  if (priorSelections().some((reviewed) => matchesPath(reviewed) && coversChapters(reviewed))) {
    message = "The covering Title Damage Acceptance applies to earlier saved rescue evidence. Review the current evidence.";
  } else if (samePath.length > 0) {
    message = "The Catalog chapter range extends beyond the reviewed chapters for this saved playback path.";
  } else if (currentAcceptances.length > 0) {
    message = "This saved playback path and angle need their own Title Damage Acceptance.";
  }
  return {
    acceptance: null,
    reviewReason: { code: "TITLE_DAMAGE_REVIEW_REQUIRED", message },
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

type ProvedRescuePath = Extract<SavedDvdRescuePath, { state: "proved" }>;

export function proveSavedRescueMapping(mapping: CatalogMapping, originalTitles: DiscCatalogLayout["titles"] | undefined,
  inspection: SavedDvdRescueInspection) {
  const { mappingId, source, mediaItemId } = mapping;
    const title = originalTitles?.find((entry) => entry.layoutTitleId === source.layoutTitleId);
    const label = mapping.label ?? (title ? `Catalog title ${title.number}` : mapping.role.replaceAll("_", " "));
    const path = inspection.paths.find((entry) => entry.titleNumber === title?.number);
  const unresolved = (code: string, message: string, choices: NonNullable<ReturnType<typeof candidateFor>>[] = []) =>
    ({ mappingId, mediaItemId, label, state: "unresolved" as const, reason: { code, message }, choices });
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
  function candidateFor(path: ProvedRescuePath, title: DvdTitle) {
    const chapterStart = source.kind === "chapter_range" ? source.chapterStart : path.chapterStart;
    const chapterEnd = source.kind === "chapter_range" ? source.chapterEnd : path.chapterEnd;
    return chapterStart < path.chapterStart || chapterEnd > path.chapterEnd || chapterEnd < chapterStart
      ? null : { mappingId, mediaItemId, label, state: "compatible" as const, titleNumber: path.titleNumber,
        effectiveAngle: path.effectiveAngle, chapterStart, chapterEnd, path, title };
  }
  const original = candidateFor(path, title);
  if (!original) {
    return unresolved("RESCUE_CHAPTER_RANGE_UNPROVED", "The saved playback path does not cover the Catalog chapter range.");
  }
  const matchingPaths = inspection.paths.filter((entry): entry is ProvedRescuePath => entry.state === "proved" &&
    matchesTitle(title, entry.chapterEnd, entry.durationSeconds, entry.audioStreamIds, entry.subtitleStreamIds));
  const matchingTitles = originalTitles.filter((entry) => sameTitleMetadata(title, entry));
  if (matchingTitles.length === 1 && matchingPaths.length === 1) return original;

  const titlesByNumber = new Map(matchingTitles.map((entry) => [entry.number, entry]));
  const choices = matchingPaths.flatMap((entry) => {
    const inspectedTitle = titlesByNumber.get(entry.titleNumber);
    const candidate = inspectedTitle ? candidateFor(entry, inspectedTitle) : null;
    return candidate ? [candidate] : [];
  });
  return unresolved("RESCUE_TITLE_LAYOUT_AMBIGUOUS",
    "More than one title shares this chapter, duration and stream evidence. Review the exact saved playback path.", choices);
}
