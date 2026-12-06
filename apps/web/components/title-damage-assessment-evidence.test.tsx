import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { TitleDamageAssessmentEvidence } from "./title-damage-assessment-evidence";

const unknown = { code: "TIMING_UNAVAILABLE", message: "No trustworthy timing evidence places this occurrence." };

const assessment = {
  mappingCoverage: { state: "complete" as const, policyVersion: "synthetic-map-v1", unknownReasons: [] },
  uniqueSourceSectorCount: 100,
  unrecoveredUniqueSourceSectorCount: 5,
  sourceContinuityRiskSectorCount: 2,
  titleMissingSourcePercentage: 5,
  estimatedAffectedPlayback: {
    policyVersion: "dvd-title-damage-timing-v1" as const,
    intervals: [
      { playbackOccurrence: 1, startMilliseconds: 62_123, endMilliseconds: 64_500,
        timingMethods: ["synthetic-vobu-timing-v1"], coverage: "source_span" as const, sourceRanges: [] },
      { playbackOccurrence: 2, startMilliseconds: 125_000, endMilliseconds: 130_000,
        timingMethods: ["synthetic-cell-timing-v1"], coverage: "whole_cell" as const, sourceRanges: [] },
    ],
    unknownCoverage: [{ playbackOccurrence: 3, unrecoveredSourceSectorCount: 5, unrecoveredSourceRanges: [], reasons: [unknown] }],
  },
};

it("qualifies estimated playback and keeps continuity risk separate from missing source", () => {
  const html = renderToStaticMarkup(<TitleDamageAssessmentEvidence assessment={assessment} />);
  expect(html).toContain("Title Missing-Source Percentage: 5%");
  expect(html).toContain("2 recovered source sectors have operator-confirmed uncertain continuity");
  expect(html).toContain("Occurrence 1: 01:02.123 to 01:04.500");
  expect(html).toContain("Coverage: source span");
  expect(html).toContain("Occurrence 2: 02:05.000 to 02:10.000");
  expect(html).toContain("Coverage: whole-cell span");
  expect(html).toContain("Occurrence 3: playback location unknown for 5 unrecovered source sectors");
  expect(html).toContain("They do not claim exact playback lost or bound decoder effects.");
});

it("rounds down a positive missing-source percentage to less than 0.01%", () => {
  const html = renderToStaticMarkup(<TitleDamageAssessmentEvidence assessment={{
    ...assessment, uniqueSourceSectorCount: 30_000, unrecoveredUniqueSourceSectorCount: 1,
    titleMissingSourcePercentage: 1 / 30_000 * 100,
  }} />);
  expect(html).toContain("Title Missing-Source Percentage: &lt;0.01%");
  expect(html).not.toContain("Title Missing-Source Percentage: 0%");
});
