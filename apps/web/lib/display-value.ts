import type { ArchivePlaybackPath } from "@rip-dvd/data-access";

export function playbackLabel(path: ArchivePlaybackPath): string {
  const chapters = path.chapterStart === null ? "" : `, chapters ${path.chapterStart} to ${path.chapterEnd}`;
  return `Title ${path.titleNumber}${chapters}, angle ${path.effectiveAngle}`;
}

export function formatDuration(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return [
    ...(hours > 0 ? [`${hours}h`] : []),
    ...(minutes > 0 ? [`${minutes}m`] : []),
    `${seconds}s`,
  ].join(" ");
}

export function countLabel(
  count: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
