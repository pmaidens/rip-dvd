import type { DiscCatalogLayout, TvPlacementEvidence } from "@rip-dvd/data-access";

import { catalogDiscLabelHints } from "./catalog-automation.js";
import { formatVolumeLabel } from "./catalog-label.js";
import type { ProviderEpisode, ProviderSeason } from "./tv-season-provider.js";

type Title = DiscCatalogLayout["titles"][number];
type ProposedPlacement = {
  title: Title;
  episode: ProviderEpisode;
  evidence: TvPlacementEvidence[];
};
type EpisodeOrder =
  | { kind: "label"; first: number; last: number; episodes: readonly ProviderEpisode[] }
  | { kind: "dvd_group"; groupId: string; discNumber: number; episodes: readonly ProviderEpisode[] };

const episodeRange = /(?:^|\s)(?:e|episodes?\s+)(\d{1,4})\s*(?:-|to)\s*e?(\d{1,4})(?=\s|$)/i;
const extrasLabel = /(?:^|\s)(?:bonus|extras?|supplements?)(?=\s|$)/i;
const dvdDiscName = /(?:^|\s)(?:disc|disk|dvd)\s+(\d{1,3})(?=\s|$)/i;

export function isBriefSilentClip(title: Title): boolean {
  return title.durationSeconds > 0 && title.durationSeconds <= 3 && title.chapters === 1 &&
    !title.audioStreams.length && !title.subtitles.length;
}

function matchesRuntime(title: Title, minutes: number | null) {
  if (minutes === null || title.chapters < 1 || title.durationSeconds < 60) return false;
  const seconds = minutes * 60;
  return Math.abs(title.durationSeconds - seconds) <= Math.min(seconds * 0.15, Math.max(70, seconds * 0.07));
}

function orderFromLabel(label: string, episodes: readonly ProviderEpisode[]): EpisodeOrder | null {
  const range = episodeRange.exec(label);
  if (!range) return null;
  const first = Number(range[1]);
  const last = Number(range[2]);
  return { kind: "label", first, last, episodes: episodes.filter(({ number }) => number >= first && number <= last) };
}

function ordersFromDvdGroups(
  provider: ProviderSeason, discNumber: number | null, seasonNumber: number,
): EpisodeOrder[] {
  if (!discNumber) return [];
  const episodes = new Map(provider.episodes.map((episode) => [episode.id, episode]));
  return (provider.dvdGroups ?? []).flatMap(({ id: groupId, discs }) => discs.flatMap(({ name, episodes: members }) => {
    if (Number(dvdDiscName.exec(name)?.[1]) !== discNumber ||
      !members.some((episode) => episode.seasonNumber === seasonNumber)) return [];
    const ordered = [...members].sort((left, right) => left.order - right.order);
    const resolved = ordered.flatMap((member) => {
      const episode = episodes.get(member.id);
      return episode && member.seasonNumber === seasonNumber ? [episode] : [];
    });
    const complete = resolved.length === ordered.length && new Set(resolved.map(({ id }) => id)).size === ordered.length &&
      ordered.every(({ order }, index) => index === 0 || order === ordered[index - 1]!.order + 1);
    return [{ kind: "dvd_group", groupId, discNumber, episodes: complete ? resolved : [] }];
  }));
}

function sameOrder(left: EpisodeOrder, right: EpisodeOrder) {
  return left.episodes.length === right.episodes.length &&
    left.episodes.every(({ id }, index) => id === right.episodes[index]!.id);
}

export function proposeEpisodePlacement(input: {
  titles: readonly Title[];
  label: string | null;
  seasonNumber: number;
  provider: ProviderSeason;
}) {
  const { provider, seasonNumber } = input;
  const label = formatVolumeLabel(input.label ?? "");
  const hints = catalogDiscLabelHints(label, { legacySpecials: false });
  const titles = [...input.titles].sort((left, right) => left.number - right.number)
    .filter((title) => !isBriefSilentClip(title));
  const matches = titles.map((title) => ({
    title, episodes: provider.episodes.filter((episode) => matchesRuntime(title, episode.runtimeMinutes)),
  }));
  const unresolved = (code: string) => ({ placements: [], question: code, matches });
  if (!titles.length) return unresolved("NO_EPISODE_TITLES");
  if (extrasLabel.test(label)) return unresolved("EXTRAS_DISC_LABEL");
  if ((hints.seasonNumber !== null && hints.seasonNumber !== seasonNumber) ||
    (hints.discCount !== null && (hints.discNumber ?? 0) > hints.discCount)) {
    return unresolved("DISC_LABEL_CONTEXT_CONFLICT");
  }

  const labelOrder = orderFromLabel(label, provider.episodes);
  const orders = [...(labelOrder ? [labelOrder] : []), ...ordersFromDvdGroups(provider, hints.discNumber, seasonNumber)];
  const [order] = orders;
  const candidates = matches.filter(({ episodes }) => episodes.length > 0);
  const titleLayouts = candidates.map(({ title }) =>
    JSON.stringify([title.durationSeconds, title.chapters, title.audioStreams, title.subtitles]));
  if (new Set(titleLayouts).size !== titleLayouts.length) return unresolved("DUPLICATE_TITLE_LAYOUT");

  if (order) {
    if (orders.some((other) => !sameOrder(order, other))) return unresolved("CONFLICTING_EPISODE_ORDER");
    if (order.kind === "label" && (order.last < order.first ||
      order.episodes.length !== order.last - order.first + 1)) return unresolved("INCOMPLETE_EPISODE_RANGE");
    // Every episode-length title competes for its position, including possible extras.
    if (candidates.length !== order.episodes.length || candidates.length === 0 ||
      candidates.some(({ title }, index) => !matchesRuntime(title, order.episodes[index]!.runtimeMinutes))) {
      return unresolved("TITLE_LAYOUT_DOES_NOT_MATCH_ORDER");
    }
  } else if (candidates.length !== titles.length) {
    return unresolved("UNCLASSIFIED_TITLES");
  } else if (candidates.length < 2 || hints.seasonNumber !== seasonNumber || !hints.discNumber) {
    return unresolved("DVD_ORDER_UNCONFIRMED");
  } else if (provider.episodes.some(({ number, runtimeMinutes }, index) => number !== index + 1 || runtimeMinutes === null)) {
    return unresolved("INCOMPLETE_RUNTIME_EVIDENCE");
  }

  const runtimeUse = new Map<number, number>();
  for (const { episodes } of candidates) {
    for (const { id } of episodes) runtimeUse.set(id, (runtimeUse.get(id) ?? 0) + 1);
  }
  const adjacentRuntimes = provider.episodes.flatMap((episode, index) => {
    const following = provider.episodes[index + 1];
    return episode.runtimeMinutes && following?.runtimeMinutes && following.number === episode.number + 1
      ? [episode.runtimeMinutes + following.runtimeMinutes] : [];
  });
  const possibleCombined = new Set(candidates.filter(({ title }) =>
    adjacentRuntimes.some((minutes) => matchesRuntime(title, minutes))).map(({ title }) => title.layoutTitleId));
  const placements = candidates.flatMap(({ title, episodes }, index): ProposedPlacement[] => {
    if (possibleCombined.has(title.layoutTitleId)) return [];
    const episode = order?.episodes[index] ?? (episodes.length === 1 && runtimeUse.get(episodes[0]!.id) === 1
      ? episodes[0] : undefined);
    if (!episode?.runtimeMinutes) return [];
    const evidence: TvPlacementEvidence[] = orders.flatMap((item): TvPlacementEvidence[] => item.kind === "label"
      ? [{ code: "DISC_LABEL_EPISODE_RANGE", first: item.first, last: item.last }]
      : [{ code: "TMDB_DVD_ORDER", groupId: item.groupId, discNumber: item.discNumber, order: index + 1 }]);
    evidence.push(order ? { code: "INSPECTED_TITLE_ORDER", position: index + 1 } : { code: "UNIQUE_EPISODE_RUNTIME" });
    evidence.push({ code: "EPISODE_RUNTIME", inspectedSeconds: title.durationSeconds, expectedSeconds: episode.runtimeMinutes * 60 });
    return [{ title, episode, evidence }];
  });
  return {
    placements, matches,
    question: possibleCombined.size ? "POSSIBLE_COMBINED_TITLE"
      : placements.length < candidates.length ? "AMBIGUOUS_EPISODE_RUNTIME"
      : placements.length < titles.length ? "UNCLASSIFIED_TITLES" : null,
  };
}
