import { MAX_DVD_SUBTITLES_PER_TITLE } from "@rip-dvd/data-access";
import { createHandBrakeLogReader } from "./handbrake-log-reader.js";

import {
  EncodeOutputValidationError,
  type EncodeOutputVobSubExpectation,
} from "./encode-output-validator.js";

// Allow both closed-caption formats and one additional search result.
const MAX_OUTPUT_SUBTITLE_TRACKS = MAX_DVD_SUBTITLES_PER_TITLE + 3;

export interface HandBrakeVobSubProvenance {
  sourceTrackNumber: number;
  kind: "source" | "foreign_audio_search";
  selectedBySearch?: true;
  default: boolean;
  forcedOnly: boolean;
}

interface SubtitleSelection {
  sourceTrackNumber: number;
  id: string;
  picture: boolean;
  default: boolean;
  forcedOnly: boolean;
}

interface SubtitleStatistics {
  sourceTrackNumber: number;
  hits: number;
  forced: number;
}

function invalidProvenance(): never {
  throw new EncodeOutputValidationError(
    "HandBrake subtitle provenance is incomplete or invalid",
    { kind: "validation_check", check: "subtitle_streams" },
  );
}

// HandBrake 1.9.2 logs the sanitized output list after foreign-audio search.
// Log source tracks are zero-based; JSON scan TrackNumber is one-based.
// Its scan statistics distinguish a complete source reused by the search from
// an additional forced-only subset. Keep only this bounded evidence, not logs.
// See libhb/work.c: analyze_subtitle_scan, sanitize_subtitles, hb_display_job_info.
export function createHandBrakeSubtitleProvenanceParser() {
  let invalid = false;
  let task = "";
  let configuration = false;
  let selectedId: string | undefined;
  const statistics = new Map<string, SubtitleStatistics>();
  let selections: SubtitleSelection[] = [];

  function line(value: string): void {
    if (invalid) return;
    if (value.startsWith("Starting Task: ")) {
      task = value.slice("Starting Task: ".length);
      configuration = false;
      if (task === "Subtitle Scan") {
        statistics.clear();
        selectedId = undefined;
      }
      return;
    }
    if (value === "job configuration:") {
      configuration = task === "Encoding Pass" || task === "Analysis Pass";
      if (configuration) selections = [];
      return;
    }
    if (task === "Subtitle Scan") {
      const stats = /^Subtitle track (\d+) \(id 0x([\da-f]+)\) '.*': (\d+) hits \((\d+) forced\)$/.exec(value);
      if (stats) {
        const [, track, id, hits, forced] = stats;
        const count = Number(hits);
        const forcedCount = Number(forced);
        if (
          statistics.has(id!) ||
          statistics.size >= MAX_DVD_SUBTITLES_PER_TITLE ||
          !Number.isSafeInteger(count) ||
          !Number.isSafeInteger(forcedCount) ||
          forcedCount > count
        ) {
          invalid = true;
          return;
        }
        statistics.set(id!, {
          sourceTrackNumber: Number(track) + 1,
          hits: count,
          forced: forcedCount,
        });
      }
      const candidate = /^Found a subtitle candidate with id 0x([\da-f]+)(?: \(contains forced subs\))?$/.exec(value);
      if (candidate) {
        if (selectedId !== undefined) invalid = true;
        selectedId = candidate[1];
      }
    }
    if (configuration && value.startsWith("* subtitle track ")) {
      const selection = /^\* subtitle track (\d+), .* \(track (\d+), id 0x([\da-f]+), (Picture|Text)\) -> Passthru(, Forced Only)?(, Default)?$/.exec(value);
      if (
        !selection ||
        Number(selection[1]) !== selections.length + 1 ||
        selections.length >= MAX_OUTPUT_SUBTITLE_TRACKS
      ) {
        invalid = true;
        return;
      }
      selections.push({
        sourceTrackNumber: Number(selection[2]) + 1,
        id: selection[3]!,
        picture: selection[4] === "Picture",
        forcedOnly: selection[5] !== undefined,
        default: selection[6] !== undefined,
      });
    }
  }

  const reader = createHandBrakeLogReader(line, () => { invalid = true; });
  return {
    push: reader.push,
    finish(
      expectations: readonly EncodeOutputVobSubExpectation[],
    ): readonly HandBrakeVobSubProvenance[] {
      reader.finish();
      if (invalid || !configuration || task !== "Encoding Pass") invalidProvenance();
      const sourceNumbers = new Set(
        expectations.map((source) => source.sourceTrackNumber),
      );
      if (
        sourceNumbers.size !== expectations.length ||
        [...sourceNumbers].some((number) => !Number.isSafeInteger(number) || number! < 1)
      ) invalidProvenance();
      // The Matroska muxer chooses the last default across picture and text.
      // Multiple defaults are unsupported; do not infer flags from a subset.
      if (selections.filter((selection) => selection.default).length > 1) invalidProvenance();
      const result: HandBrakeVobSubProvenance[] = [];
      for (const [position, selection] of selections.entries()) {
        if (!selection.picture) continue;
        if (!sourceNumbers.has(selection.sourceTrackNumber)) invalidProvenance();
        let kind: HandBrakeVobSubProvenance["kind"] = "source";
        const selectedBySearch = position === 0 && selection.id === selectedId;
        if (selection.default || selection.forcedOnly || selectedBySearch) {
          const stats = statistics.get(selection.id);
          if (
            !selectedBySearch ||
            !stats ||
            stats.sourceTrackNumber !== selection.sourceTrackNumber ||
            stats.hits === 0 ||
            (selection.forcedOnly && stats.forced === 0)
          ) invalidProvenance();
          if (selection.forcedOnly && stats.forced < stats.hits) {
            kind = "foreign_audio_search";
          }
        }
        result.push({
          sourceTrackNumber: selection.sourceTrackNumber,
          kind,
          ...(selectedBySearch ? { selectedBySearch: true } : {}),
          default: selection.default,
          forcedOnly: selection.forcedOnly,
        });
      }
      // A partial search result can never stand in for its complete source.
      for (const sourceTrackNumber of sourceNumbers) {
        const completeSources = result.filter(
          (track) => track.kind === "source" && track.sourceTrackNumber === sourceTrackNumber,
        );
        if (completeSources.length !== 1) invalidProvenance();
      }
      return result;
    },
  };
}
