import {
  normalizeMediaItemSearchTitle as normalize,
  type DiscIdentificationCatalogEvidence,
  type DiscIdentificationEvidenceFit as Fit,
  type DiscIdentificationIdentity,
  type DiscIdentificationMatchEvidence as Evidence,
  type DiscIdentificationSubject,
} from "@rip-dvd/data-access";

import { catalogDiscLabelHints, likelyDiscKind } from "./catalog-automation.js";
import type { DvdTitle } from "@rip-dvd/data-access/dvd-scan";

export type MatchInput = ReturnType<typeof matchInput>;

export function matchInput(observedLabel: string, query: string, titles: readonly DvdTitle[]) {
  const { year, seasonNumber, discNumber, discCount } = catalogDiscLabelHints(observedLabel, { legacySpecials: false });
  const normalizedTitle = normalize(query);
  const meaningfulWords = [...titleWords(normalizedTitle)];
  const layout = likelyDiscKind(titles);
  const titleDurationsSeconds = titles.map((title) => title.durationSeconds);
  const longest = titleDurationsSeconds.reduce((length, duration) => Math.max(length, duration), 0);
  const featureRuntimeSeconds = layout === "tv_show" || longest === 0 ? null : longest;
  return {
    observedLabel, normalizedTitle, meaningfulWords,
    observed: { year, seasonNumber, discNumber, discCount, layout, titleDurationsSeconds, featureRuntimeSeconds },
  };
}

export interface MatchCandidate {
  subject: DiscIdentificationSubject;
  title: string;
  catalogEvidence: DiscIdentificationCatalogEvidence | null;
  aliases: string[];
  query: string;
  providerId: number | null;
  providerOrder: number | null;
  year: number | null;
  originalDate: string | null;
  runtimeMinutes: number | null;
  providerSeasonNumbers: readonly number[] | null;
  popularity: number | null;
}

const insignificant = new Set(["a", "an", "the", "of", "and", "in", "to", "for"]);

export function titleWords(title: string) {
  return new Set(title.split(" ").filter((word) => word && !insignificant.has(word)));
}

function spellingSimilarity(left: string, right: string) {
  const a = [...left];
  const b = [...right];
  // Skip distances that cannot meet the 90% threshold.
  const length = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) > length * 0.1) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (const [index, character] of a.entries()) {
    const next = [index + 1];
    for (const [position, other] of b.entries()) {
      next.push(Math.min(previous[position + 1]! + 1, next[position]! + 1,
        previous[position]! + Number(character !== other)));
    }
    previous = next;
  }
  return 1 - previous[b.length]! / length;
}

function titleEvidence(input: MatchInput, normalizedTitle: string) {
  const candidateWords = titleWords(normalizedTitle);
  const sharedWords = input.meaningfulWords.filter((word) => candidateWords.has(word)).length;
  const union = new Set([...input.meaningfulWords, ...candidateWords]).size;
  const wordSimilarity = union ? sharedWords / union : 0;
  const exact = input.normalizedTitle === normalizedTitle;
  const spelling = exact ? 1 : spellingSimilarity(input.normalizedTitle, normalizedTitle);
  const titleMatch = exact ? "exact" as const
    : (sharedWords >= 2 && wordSimilarity >= 0.8) || spelling >= 0.9 ? "partial" as const : null;
  return { normalizedTitle, sharedWords, wordSimilarity, spellingSimilarity: spelling, titleMatch };
}

function candidateAliases(candidate: MatchCandidate) {
  return [candidate.title, ...candidate.aliases].flatMap((title) => {
    const { query, seasonNumber, discNumber, discCount } = catalogDiscLabelHints(title, { legacySpecials: false });
    const forms = new Set([normalize(title)]);
    if (discNumber !== null || seasonNumber !== null) forms.add(normalize(query));
    return [...forms].filter((form) => form && form.length <= 256)
      .map((normalized) => ({ title, normalized, discNumber, discCount, seasonNumber }));
  });
}

export function titleMatchBand(input: MatchInput, candidate: MatchCandidate) {
  let band = 0;
  for (const { titleMatch, discFit } of scoreCandidateAliases(input, candidateAliases(candidate))) {
    if (discFit === "contradictory") continue;
    if (titleMatch === "exact") return 2;
    if (titleMatch === "partial") band = 1;
  }
  return band;
}

function compareFit<T>(observed: T | null, expected: T | null): Fit {
  return observed === null || expected === null ? "unknown" : observed === expected ? "corroborated" : "contradictory";
}

function combinedMarkerFit(...evidence: Fit[]): Fit {
  if (evidence.includes("contradictory")) return "contradictory";
  return evidence.includes("corroborated") ? "corroborated" : "unknown";
}

function scoreCandidateAliases(input: MatchInput, aliases: ReturnType<typeof candidateAliases>) {
  const { observed } = input;
  return aliases
    .filter((alias) => compareFit(observed.seasonNumber, alias.seasonNumber) !== "contradictory")
    .map((alias) => ({
      ...alias,
      ...titleEvidence(input, alias.normalized),
      discFit: combinedMarkerFit(compareFit(observed.discNumber, alias.discNumber), compareFit(observed.discCount, alias.discCount)),
    }))
    .filter((item) => item.titleMatch !== null);
}

function scoreCandidate(input: MatchInput, candidate: MatchCandidate) {
  const aliases = candidateAliases(candidate);
  const { observed } = input;
  const matches = scoreCandidateAliases(input, aliases)
    .sort((a, b) => Number(b.titleMatch === "exact") - Number(a.titleMatch === "exact") ||
      Math.max(b.wordSimilarity, b.spellingSimilarity) - Math.max(a.wordSimilarity, a.spellingSimilarity));
  // Stripping a part number aids title comparison without turning an
  // explicitly different part into evidence for this disc.
  const match = matches.find(({ discFit }) => discFit !== "contradictory");
  if (!match?.titleMatch) return null;

  const tv = candidate.subject.kind === "tv_show";
  if (!tv && observed.seasonNumber !== null) return null;
  const providerSupportsSeason = observed.seasonNumber !== null &&
    candidate.providerSeasonNumbers?.includes(observed.seasonNumber) === true;
  const seasonNumber = providerSupportsSeason || candidate.catalogEvidence?.seasonId ? observed.seasonNumber : null;
  const seasonFit = seasonNumber !== null ? "corroborated" as const
    : observed.seasonNumber !== null && candidate.providerSeasonNumbers !== null ? "contradictory" as const
    : "unknown" as const;
  const discMarkers = matches.filter(({ discNumber }) => discNumber !== null)
    .sort((a, b) => fits[b.discFit] - fits[a.discFit])[0];
  const markers = combinedMarkerFit(seasonFit, discMarkers?.discFit ?? "unknown");
  const yearFit = compareFit(observed.year, candidate.year);
  const runtimeFit = tv || candidate.runtimeMinutes === null || observed.featureRuntimeSeconds === null ? "unknown" as const
    : Math.abs(observed.featureRuntimeSeconds / 60 - candidate.runtimeMinutes) <= Math.max(10, candidate.runtimeMinutes * 0.15)
      ? "corroborated" as const : "contradictory" as const;
  const layoutFit = compareFit(observed.layout === "unknown" ? null : observed.layout, candidate.subject.kind);
  const evidence: Evidence["candidate"] = {
    subject: candidate.subject, matchedTitle: match.title, normalizedAliases: [...new Set(aliases.map(({ normalized }) => normalized))],
    query: candidate.query, providerId: candidate.providerId, providerOrder: candidate.providerOrder,
    year: candidate.year, originalDate: candidate.originalDate,
    runtimeMinutes: candidate.runtimeMinutes, seasonNumber, discNumber: discMarkers?.discNumber ?? null,
    discCount: discMarkers?.discCount ?? null, markerAlias: discMarkers?.title ?? null,
    popularity: candidate.popularity, titleMatch: match.titleMatch,
    sharedWords: match.sharedWords, wordSimilarity: match.wordSimilarity, spellingSimilarity: match.spellingSimilarity,
    markers, yearFit, runtimeFit, layoutFit,
  };
  const catalogEvidence = candidate.catalogEvidence && {
    ...candidate.catalogEvidence, seasonId: providerSupportsSeason ? null : candidate.catalogEvidence.seasonId,
  };
  return { candidate, evidence, catalogEvidence };
}

const fits = { corroborated: 2, unknown: 1, contradictory: 0 } as const;
const tieBreakers = [
  ["markers", "markers"], ["year", "yearFit"], ["runtime", "runtimeFit"], ["layout", "layoutFit"],
] as const;

type Ranked = NonNullable<ReturnType<typeof scoreCandidate>>;
type Decisive = Evidence["decisive"];

function fitsDisc(candidate: Ranked) {
  return tieBreakers.every(([, key]) => candidate.evidence[key] !== "contradictory");
}

function supportsSelection(candidate: Ranked) {
  return fitsDisc(candidate) || tieBreakers.some(([, key]) => candidate.evidence[key] === "corroborated");
}

function recencyLeaders(candidates: Ranked[]) {
  const recentYear = Math.max(...candidates.map(({ evidence }) => evidence.year ?? -Infinity));
  const leaders = candidates.filter(({ evidence }) => evidence.year === null || evidence.year === recentYear);
  const recentDate = leaders.flatMap(({ evidence }) => evidence.originalDate ?? []).sort().at(-1);
  return leaders.filter(({ evidence }) => evidence.originalDate === null || evidence.originalDate === recentDate);
}

function rankMatches(input: MatchInput, matches: Ranked[]) {
  // A year, Season or layout disagreement can be an edition clue. It prevents
  // an exact-title shortcut, but the candidate can still lose or win on evidence.
  const exact = matches.filter(({ evidence }) => evidence.titleMatch === "exact");
  const partial = matches.filter(({ evidence }) => evidence.titleMatch === "partial");
  // Compatibility controls the priority of the title bands. Inside a band a
  // weaker contradiction must not erase stronger evidence before comparison.
  const preferPartial = exact.length > 0 && !exact.some(fitsDisc) && partial.some(fitsDisc);
  let leaders = preferPartial || !exact.length ? partial : exact;
  if (!leaders.length) return { winner: null, reason: "no_plausible_match" as const };
  const titleBand = leaders[0]!.evidence.titleMatch;
  let decisive: Decisive = titleBand === "exact" ? "exact_title" : "partial_title";
  if (preferPartial) {
    decisive = tieBreakers.find(([, key]) => exact.every(({ evidence }) => evidence[key] === "contradictory"))?.[0]
      ?? "title_compatibility";
  }

  for (const [reason, key] of tieBreakers) {
    const best = Math.max(...leaders.map(({ evidence }) => fits[evidence[key]]));
    const next = leaders.filter(({ evidence }) => fits[evidence[key]] === best);
    if (next.length < leaders.length) decisive = reason;
    leaders = next;
  }
  if (leaders.length === 1) {
    const winner = leaders[0]!;
    const { discNumber, markers } = winner.evidence;
    if (decisive === "exact_title" && markers === "corroborated" &&
        discNumber !== null && discNumber === input.observed.discNumber) decisive = "markers";
    return { winner, decisive, clearExact: titleBand === "exact" && fitsDisc(winner), uniqueExact: exact.length === 1 };
  }

  const beforePopularity = leaders;
  for (const kind of ["movie", "tv_show"] as const) {
    const comparable = leaders.filter(({ evidence }) => evidence.subject.kind === kind &&
      evidence.providerId !== null && evidence.popularity !== null)
      .sort((a, b) => b.evidence.popularity! - a.evidence.popularity!);
    const [first, second] = comparable;
    if (first && second && first.evidence.popularity! >= second.evidence.popularity! * 2 &&
        first.evidence.popularity! - second.evidence.popularity! >= 10) {
      leaders = leaders.filter((candidate) => candidate === first || !comparable.includes(candidate));
    }
  }
  if (leaders.length === 1 && beforePopularity.length > leaders.length) {
    return { winner: leaders[0]!, decisive: "popularity" as const, clearExact: false, uniqueExact: false };
  }
  leaders = recencyLeaders(leaders);
  if (leaders.length === 1) return { winner: leaders[0]!, decisive: "recency" as const, clearExact: false, uniqueExact: false };
  if (leaders.some(({ evidence }) => evidence.providerOrder === null)) {
    return { winner: null, reason: "ambiguous_catalog_match" as const };
  }
  const winner = leaders.reduce((first, next) => next.evidence.providerOrder! < first.evidence.providerOrder! ? next : first);
  return { winner, decisive: "provider_order" as const, clearExact: false, uniqueExact: false };
}

export function rankDiscIdentification(input: MatchInput, candidates: MatchCandidate[]) {
  const matches = candidates.flatMap((candidate) => scoreCandidate(input, candidate) ?? []);
  const result = rankMatches(input, matches);
  // Keep the evidence that beat a contradictory alternative when the winner
  // can already be selected. Otherwise, reconsider only supported matches.
  if (result.winner && supportsSelection(result.winner)) return result;
  const supported = matches.filter(supportsSelection);
  return supported.length < matches.length ? rankMatches(input, supported) : result;
}

export function matchIdentity({ candidate, evidence }: Ranked): DiscIdentificationIdentity {
  const { subject, title } = candidate;
  return subject.kind === "movie" ? { kind: subject.kind, subject, title, seasonNumber: null }
    : { kind: subject.kind, subject, title, seasonNumber: evidence.seasonNumber };
}
