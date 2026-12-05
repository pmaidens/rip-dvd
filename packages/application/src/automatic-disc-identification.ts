import {
  type DataAccess,
  type DiscIdentificationLookupClaim,
  type DiscIdentificationLookupResult,
  type MediaItem,
} from "@rip-dvd/data-access";
import { decodeDvdTitleMap } from "@rip-dvd/data-access/dvd-scan";

import { suggestedTitleQuery } from "./disc-identification.js";
import { matchIdentity, matchInput, rankDiscIdentification, titleMatchBand, type MatchCandidate, type MatchInput } from "./disc-identification-ranking.js";
import { DiscIdentificationRateLimitError, type DiscIdentificationProvider } from "./tmdb-catalog-adapter.js";

const searchLimit = 20;
// At most three searches and eight details requests per claim.
const detailsPerSearch = [4, 2, 2];

function searchQueries(query: string) {
  const words = query.split(/\s+/);
  return [...new Set([query, words.slice(0, -1).join(" "), words.slice(1).join(" ")])]
    .filter((text) => suggestedTitleQuery(text) !== "");
}

function usableTitle(title: string) {
  return title.trim() !== "" && title.length <= 500 && !/[\u0000-\u001f\u007f]/u.test(title);
}

function tmdbKey(kind: MatchCandidate["subject"]["kind"], id: number) {
  return `tmdb:${kind}:${id}`;
}

function collectLocalCandidates(access: DataAccess, query: string, candidates: Map<string, MatchCandidate>, seasonNumber: number | null) {
  access.readConsistentSnapshot(({ catalog }) => {
    for (const item of catalog.searchMediaItems({ query, limit: searchLimit, kinds: ["movie", "tv_show"] })) {
      if ((item.kind !== "movie" && item.kind !== "tv_show") || !usableTitle(item.title)) continue;
      const tmdb = catalog.findTmdbIdentityByMediaItemId(item.id);
      const key = tmdb ? tmdbKey(item.kind, tmdb.tmdbId) : `catalog:${item.id}`;
      if (candidates.has(key)) continue;
      const seasonNumbers = item.kind === "tv_show" && seasonNumber !== null
        ? catalog.listMediaItems({ parentId: item.id, limit: 100 }).flatMap((child) =>
          child.kind === "season" && child.seasonNumber !== null ? [child.seasonNumber] : [])
        : null;
      candidates.set(key, {
        subject: { source: "catalog", kind: item.kind, id: item.id },
        title: item.title.trim(), catalogUpdatedAt: item.updatedAt, aliases: [], query, providerId: null, providerOrder: null, year: item.year, originalDate: null,
        runtimeMinutes: null, seasonNumbers, popularity: null,
      });
    }
  });
}

function mergeLocalTitle(candidate: MatchCandidate, local: MediaItem): void {
  if (local.kind !== candidate.subject.kind || !usableTitle(local.title)) return;
  candidate.aliases.push(candidate.title);
  candidate.title = local.title.trim();
  candidate.catalogUpdatedAt = local.updatedAt;
  candidate.subject = { source: "catalog", kind: local.kind, id: local.id };
  candidate.year ??= local.year;
}

async function collectProviderCandidates(
  access: DataAccess, provider: DiscIdentificationProvider,
  search: { query: string; index: number; input: MatchInput },
  candidates: Map<string, MatchCandidate>, hydrated: Set<MatchCandidate>, signal: AbortSignal,
) {
  const { query, index: queryIndex, input } = search;
  const results = (await provider.searchIdentification(query, signal)).slice(0, searchLimit);
  access.readConsistentSnapshot(({ catalog }) => {
    for (const [index, result] of results.entries()) {
      const { id, kind, title, titleVariant, year, originalDate, popularity } = result;
      if ((kind !== "movie" && kind !== "tv_show") || !Number.isSafeInteger(id) || id <= 0 || !usableTitle(title)) continue;
      const key = tmdbKey(kind, id);
      const aliases = [...(titleVariant ? [titleVariant] : []), ...(result.aliases ?? [])];
      const known = candidates.get(key);
      if (known && known.providerOrder !== null) {
        known.aliases.push(title, ...aliases);
        continue;
      }
      const candidate: MatchCandidate = {
        subject: { source: "tmdb", kind, id }, title: title.trim(), catalogUpdatedAt: null, aliases, query,
        providerId: id, providerOrder: queryIndex * searchLimit + index, year, originalDate: originalDate ?? null,
        popularity: popularity ?? null, runtimeMinutes: null, seasonNumbers: known?.seasonNumbers ?? null,
      };
      const local = catalog.findMediaItemByTmdbIdentity({ mediaType: kind, tmdbId: id });
      if (local) mergeLocalTitle(candidate, local);
      candidates.set(key, candidate);
    }
  });
  const shortlist = [...candidates.values()].flatMap((candidate) => {
    const { providerId, subject } = candidate;
    return providerId !== null && !hydrated.has(candidate)
      ? [{ id: providerId, kind: subject.kind, candidate, titleBand: titleMatchBand(input, candidate) }] : [];
  }).sort((a, b) => b.titleBand - a.titleBand || a.candidate.providerOrder! - b.candidate.providerOrder!);
  for (const { id, kind, candidate } of shortlist.slice(0, detailsPerSearch[queryIndex])) {
    hydrated.add(candidate);
    const details = await provider.getIdentificationDetails({ id, kind }, signal);
    if (!details) continue;
    candidate.aliases.push(...details.aliases);
    candidate.runtimeMinutes = details.runtimeMinutes;
    if (details.seasonNumbers) {
      candidate.seasonNumbers = [...new Set([...(candidate.seasonNumbers ?? []), ...details.seasonNumbers])];
    }
  }
}

async function identify(
  access: DataAccess, claim: DiscIdentificationLookupClaim, provider: DiscIdentificationProvider | null, signal: AbortSignal,
): Promise<DiscIdentificationLookupResult> {
  const query = suggestedTitleQuery(claim.observedLabel);
  if (!query) return { state: "no_match", reason: "no_usable_title" };
  const scan = decodeDvdTitleMap(claim.scanData);
  if (!scan) return { state: "unavailable", reason: "inspection_evidence_unavailable" };

  const input = matchInput(claim.observedLabel, query, scan.titles);
  const candidates = new Map<string, MatchCandidate>();
  const queries: string[] = [];
  const hydrated = new Set<MatchCandidate>();
  const availableQueries = searchQueries(query);
  for (const [index, search] of availableQueries.entries()) {
    signal.throwIfAborted();
    queries.push(search);
    collectLocalCandidates(access, search, candidates, input.observed.seasonNumber);
    if (provider) {
      try {
        await collectProviderCandidates(access, provider, { query: search, index, input }, candidates, hydrated, signal);
      } catch (error) {
        signal.throwIfAborted();
        return error instanceof DiscIdentificationRateLimitError
          ? { state: "retry", reason: "rate_limited", delayMs: error.delayMs }
          : { state: "retry", reason: "provider_unavailable", delayMs: 5_000 };
      }
    }
    const result = rankDiscIdentification(input, [...candidates.values()]);
    if (result.winner && (result.clearExact || index === availableQueries.length - 1)) {
      return {
        state: "selected", identity: matchIdentity(result.winner),
        catalogUpdatedAt: result.winner.candidate.catalogUpdatedAt,
        evidence: { policyVersion: "disc-identification-v1", decisive: result.decisive,
          ...input, queries, candidate: result.winner.evidence },
      };
    }
    if (!result.winner && index === availableQueries.length - 1) {
      return !provider && result.reason === "no_plausible_match"
        ? { state: "unavailable", reason: "provider_unconfigured" }
        : { state: "no_match", reason: result.reason };
    }
  }
  return { state: "no_match", reason: "no_plausible_match" };
}

/** Run one durable lookup. The lease lets another pass recover after a process exit. */
export async function runDiscIdentificationLookup(
  access: DataAccess, provider: DiscIdentificationProvider | null, signal = new AbortController().signal,
) {
  if (signal.aborted) return false;
  const claim = access.discIdentificationLookup.claim();
  if (!claim) return false;
  const result = await identify(access, claim, provider, signal);
  if (!signal.aborted) access.discIdentificationLookup.finish(claim, result);
  return true;
}
