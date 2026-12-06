"use client";

import type { DvdTitleDamageAssessmentItem } from "@rip-dvd/data-access";

function percentage(value: number): string {
  if (value > 0 && value < 0.01) return "<0.01%";
  return `${value.toFixed(2).replace(/\.00$/, "")}%`;
}

function playbackTime(milliseconds: number): string {
  const wholeSeconds = Math.floor(milliseconds / 1_000);
  const hours = Math.floor(wholeSeconds / 3_600);
  const minutes = Math.floor(wholeSeconds % 3_600 / 60);
  const seconds = wholeSeconds % 60;
  const fraction = milliseconds % 1_000;
  const clock = [
    ...(hours > 0 ? [String(hours).padStart(2, "0")] : []),
    String(minutes).padStart(2, "0"),
    String(seconds).padStart(2, "0"),
  ].join(":");
  return `${clock}.${String(fraction).padStart(3, "0")}`;
}

type TitleDamageAssessment = Pick<
  DvdTitleDamageAssessmentItem,
  | "estimatedAffectedPlayback"
  | "mappingCoverage"
  | "sourceContinuityRiskSectorCount"
  | "titleMissingSourcePercentage"
  | "uniqueSourceSectorCount"
  | "unrecoveredUniqueSourceSectorCount"
>;

export function TitleDamageAssessmentEvidence({
  assessment,
}: {
  assessment: TitleDamageAssessment;
}) {
  return (
    <>
      <span>
        {assessment.unrecoveredUniqueSourceSectorCount} known unrecovered {
          assessment.unrecoveredUniqueSourceSectorCount === 1
            ? "source sector"
            : "source sectors"
        }.
      </span>
      {assessment.sourceContinuityRiskSectorCount > 0 ? (
        <span>
          {assessment.sourceContinuityRiskSectorCount} recovered source {
            assessment.sourceContinuityRiskSectorCount === 1
              ? "sector has"
              : "sectors have"
          } operator-confirmed uncertain continuity.
        </span>
      ) : null}
      {assessment.titleMissingSourcePercentage === null ? (
        <span>Complete Title Missing-Source Percentage unavailable.</span>
      ) : (
        <span>
          Title Missing-Source Percentage: {
            percentage(assessment.titleMissingSourcePercentage)
          } ({assessment.unrecoveredUniqueSourceSectorCount} of {
            assessment.uniqueSourceSectorCount
          } unique source sectors).
        </span>
      )}
      {assessment.mappingCoverage.unknownReasons.length === 0 ? null : (
        <ul>
          {assessment.mappingCoverage.unknownReasons.map((reason) => (
            <li key={`${reason.code}\0${reason.message}`}>
              <code>{reason.code}</code> {reason.message}
            </li>
          ))}
        </ul>
      )}
      {assessment.estimatedAffectedPlayback !== null &&
          (assessment.estimatedAffectedPlayback.intervals.length > 0 ||
            assessment.estimatedAffectedPlayback.unknownCoverage.length > 0)
        ? (
          <div>
            <p>Estimated affected playback</p>
            <p>
              These intervals locate source associated with the gap. They do
              not claim exact playback lost or bound decoder effects.
            </p>
            {assessment.estimatedAffectedPlayback.intervals.length > 0
              ? (
                <ul>
                  {assessment.estimatedAffectedPlayback.intervals.map(
                    (interval) => (
                      <li
                        key={JSON.stringify([
                          interval.playbackOccurrence,
                          interval.startMilliseconds,
                          interval.endMilliseconds,
                          interval.timingMethods,
                        ])}
                      >
                        Occurrence {interval.playbackOccurrence}: {
                          playbackTime(interval.startMilliseconds)
                        } to {playbackTime(interval.endMilliseconds)}. Timing {
                          interval.timingMethods.length === 1
                            ? "method"
                            : "methods"
                        }: {interval.timingMethods.join(", ")}. Coverage: {
                          interval.coverage === "whole_cell"
                            ? "whole-cell span"
                            : "source span"
                        }.
                      </li>
                    ),
                  )}
                </ul>
              )
              : null}
            {assessment.estimatedAffectedPlayback.unknownCoverage.map(
              (unknown) => (
                <div key={unknown.playbackOccurrence}>
                  <p>
                    Occurrence {unknown.playbackOccurrence}: playback location
                    unknown for {unknown.unrecoveredSourceSectorCount} {
                      unknown.unrecoveredSourceSectorCount === 1
                        ? "unrecovered source sector"
                        : "unrecovered source sectors"
                    }.
                  </p>
                  <ul>
                    {unknown.reasons.map((reason) => (
                      <li key={`${reason.code}\0${reason.message}`}>
                        <code>{reason.code}</code> {reason.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ),
            )}
          </div>
        )
        : null}
    </>
  );
}
