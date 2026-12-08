import { spawn } from "node:child_process";

import type { SavedDvdRescueInspection, SavedDvdRescuePath, SavedDvdRescueSourceRanges } from "@rip-dvd/data-access";

const messages = {
  RESCUE_ANGLE_UNSUPPORTED: "The saved title uses an angle layout this inspection cannot prove.",
  RESCUE_NAVIGATION_UNREADABLE: "The saved title's navigation does not establish a complete chapter and cell path.",
  RESCUE_MULTIPLE_PROGRAM_CHAINS: "The saved title crosses program chains this inspection cannot prove.",
  RESCUE_TITLE_VOBS_UNAVAILABLE: "The saved title's video object files are unavailable.",
  RESCUE_CELL_BOUNDS_UNPROVED: "The saved title contains cells with invalid or out-of-bounds video references.",
  RESCUE_TITLE_TABLE_UNREADABLE: "The saved ISO does not contain a readable DVD title table.",
  RESCUE_INSPECTOR_UNAVAILABLE: "DVD navigation inspection could not run to completion.",
} as const;

function failure(code: "RESCUE_INSPECTOR_UNAVAILABLE" | "RESCUE_TITLE_TABLE_UNREADABLE"): SavedDvdRescueInspection {
  return { paths: [], reason: { code, message: messages[code] } };
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function streamIds(value: unknown, max: number): value is number[] {
  return Array.isArray(value) && value.length <= max && new Set(value).size === value.length &&
    value.every((id) => integer(id, 0, 255));
}

function decodeRanges(value: unknown, totalSectorCount: number): SavedDvdRescueSourceRanges {
  if (typeof value !== "object" || value === null || !("complete" in value) || typeof value.complete !== "boolean" ||
    !("ranges" in value) || !Array.isArray(value.ranges) || value.ranges.length > 255 ||
    (value.complete && value.ranges.length === 0)) return { complete: false, ranges: [] };
  const ranges = value.ranges.filter((range) => integer(range?.startLba, 0, totalSectorCount - 1) &&
    integer(range?.sectorCount, 1, totalSectorCount - range.startLba))
    .map(({ startLba, sectorCount }) => ({ startLba, sectorCount }));
  return { complete: value.complete && ranges.length === value.ranges.length, ranges };
}

function decodePath(raw: string, title: number, totalSectorCount: number): SavedDvdRescuePath {
  const { titleNumber, reason, chapterEnd, durationSeconds, navigation, audioStreamIds, subtitleStreamIds, sourceMap } = JSON.parse(raw);
  if (titleNumber !== title) throw new Error("Malformed DVD inspection title list");
  if (typeof reason === "string" && Object.hasOwn(messages, reason)) {
    return { titleNumber, state: "unresolved", reason: { code: reason, message: messages[reason as keyof typeof messages] } };
  }
  if (!integer(chapterEnd, 1, 999) || !integer(durationSeconds, 0, 360_000) ||
    !integer(navigation?.videoTitleSetNumber, 1, 99) || !integer(navigation?.titleSetTitleNumber, 1, 99) ||
    !integer(navigation?.programChainNumber, 1, 65_535) ||
    !streamIds(audioStreamIds, 8) || !streamIds(subtitleStreamIds, 32)) {
    throw new Error("Malformed DVD inspection playback path");
  }
  const source = Array.isArray(sourceMap?.chapters) && sourceMap.chapters.length === chapterEnd
    ? { sourceMap: {
      navigation: decodeRanges(sourceMap.navigation, totalSectorCount),
      chapters: sourceMap.chapters.map((chapter: unknown) => decodeRanges(chapter, totalSectorCount)),
    } } : {};
  return { titleNumber, state: "proved", effectiveAngle: 1, chapterStart: 1, chapterEnd,
    durationSeconds, navigation, audioStreamIds, subtitleStreamIds, ...source };
}

export async function inspectSavedDvdRescue(descriptor: number, totalSectorCount: number): Promise<SavedDvdRescueInspection> {
  try {
    const child = spawn("rip-dvd-preview-title", ["--inspect-rescue"], {
      stdio: ["ignore", "pipe", "ignore", descriptor],
      signal: AbortSignal.timeout(60_000),
      killSignal: "SIGKILL",
    });
    const stdout = child.stdout!;
    const output = await new Promise<string>((resolve, reject) => {
      let raw = "";
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 3_000_000) child.kill("SIGKILL");
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0 && raw.length <= 3_000_000) resolve(raw);
        else reject(new Error("DVD navigation inspection failed"));
      });
    });
    const lines = output.split("\n");
    const titlePrefix = "SAVED_DVD_RESCUE_TITLES ";
    const pathPrefix = "SAVED_DVD_RESCUE_PATH ";
    const count = Number(lines.find((line) => line.startsWith(titlePrefix))?.slice(titlePrefix.length));
    const paths = lines.filter((line) => line.startsWith(pathPrefix));
    if (lines.includes('SAVED_DVD_RESCUE {"paths":[],"reason":"RESCUE_TITLE_TABLE_UNREADABLE"}') && paths.length === 0) {
      return failure("RESCUE_TITLE_TABLE_UNREADABLE");
    }
    if (!integer(count, 1, 99) || paths.length !== count) return failure("RESCUE_INSPECTOR_UNAVAILABLE");
    return { paths: paths.map((line, index) => decodePath(line.slice(pathPrefix.length), index + 1, totalSectorCount)), reason: null };
  } catch {
    return failure("RESCUE_INSPECTOR_UNAVAILABLE");
  }
}
