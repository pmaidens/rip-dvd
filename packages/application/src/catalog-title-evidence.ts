import { normalizeMediaItemSearchTitle, type DvdTitle } from "@rip-dvd/data-access";

export function isBriefSilentClip(title: DvdTitle): boolean {
  return title.durationSeconds > 0 && title.durationSeconds <= 3 && title.chapters === 1 &&
    !title.audioStreams.length && !title.subtitles.length;
}

export function hasBonusDiscLabel(label: string, identifiedTitle: string): boolean {
  const name = normalizeMediaItemSearchTitle(identifiedTitle);
  const labelTitle = normalizeMediaItemSearchTitle(label);
  const descriptor = labelTitle === name || labelTitle.startsWith(`${name} `) ? labelTitle.slice(name.length) : labelTitle;
  return /(?:^|\s)(?:bonus|extras?|supplements?)(?=\s|$)/i.test(descriptor);
}

export function matchesCatalogRuntime(title: DvdTitle, minutes: number | null) {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0 || title.chapters < 1 || title.durationSeconds < 60) return false;
  const seconds = minutes * 60;
  return Math.abs(title.durationSeconds - seconds) <= Math.min(seconds * 0.15, Math.max(70, seconds * 0.07));
}
