import { createHash, timingSafeEqual } from "node:crypto";

import {
  normalizeMediaItemSearchTitle,
  RecordNotFoundError,
  type ConsistentReadAccess,
  type DataAccess,
  type DiscIdentificationIdentity,
  type DiscIdentificationDecision,
  type DiscIdentificationLookup,
  type DiscIdentificationMatchEvidence,
  type DiscIdentificationSubject,
  type DiscInspectionId,
  type DiscRecordId,
  type MediaItemId,
  type ReleaseId,
  type TmdbIdentity,
} from "@rip-dvd/data-access";

import { resolveArtworkPreview } from "./artwork-previews.js";
import { catalogDiscLabelHints, type CatalogMetadataLookup } from "./catalog-automation.js";
import { describeCataloging } from "./disc-catalog-lifecycle.js";
import { validId } from "./disc-intake-pagination.js";
import { archivingMetric } from "./disc-intake-presentation.js";
import { parseMutationKey } from "./mutation-key.js";

export class InvalidDiscIdentificationInputError extends Error {}

const searchLimit = 20;
const queryLengthLimit = 256;
const controlCharacters = /[\u0000-\u001f\u007f]/u;
const digestPattern = /^[a-f0-9]{64}$/;
const previewHandlePattern = /^(movie|tv_show)\.([1-9]\d{0,15})\.([a-f0-9]{64})$/u;
const genericLabelPhrase = /\b(?:dvd (?:video recorder|video|rom|volume|vr|rw|r)|video (?:title set|ts)|no name)\b/gu;
const genericLabelWord = /^(?:dvd(?:video|rom|volume|vr|r|rw)?|video(?:ts)?|vts|ts|disc|disk|volume|vol|side|title|generic|unknown|untitled|unlabeled|label|no|new|cd(?:rom)?|data|s|season|d|of|\d+)$/u;

function requireId(value: string | undefined, label: string) {
  if (value === undefined || value.trim() === "" || value.length > 256) {
    throw new InvalidDiscIdentificationInputError(`Provide a valid ${label} ID.`);
  }
  return value;
}

export function readDiscRecordWorkflows(access: ConsistentReadAccess, discRecordId: DiscRecordId | null | undefined) {
  const decision = discRecordId ? access.discIdentification.find(discRecordId) : null;
  return {
    decision,
    workflows: {
      identificationAction: decision ? {
        discRecordId: decision.discRecordId,
        action: decision.identity ? "edit" as const : "identify" as const,
      } : null,
      cataloging: decision ? describeCataloging(access.discCatalog.read(decision.discRecordId)) : null,
    },
  };
}

export function readDiscIdentificationArchive(access: ConsistentReadAccess["discIdentification"], discRecordId: DiscRecordId) {
  const attempt = access.findArchiveAttempt(discRecordId);
  if (!attempt || attempt.requestStatus === "pending") return null;
  const { job } = attempt;
  switch (job.status) {
    case "running":
      return { state: "archiving" as const, percent: archivingMetric(job).percent };
    case "completed": return { state: "saved" as const };
    case "failed": return { state: "failed" as const };
    case "aborted": return { state: "cancelled" as const };
  }
}

function titleQueryProblem(query: string, normalized: string) {
  if (query.length > queryLengthLimit || !normalized) {
    return "Enter a title query of at most 256 characters containing a letter or number.";
  }
  if (controlCharacters.test(query)) return "Remove control characters from the title query.";
  return null;
}

export function suggestedTitleQuery(label: string | null) {
  if (!label) return "";
  const { query } = catalogDiscLabelHints(label, { legacySpecials: false });
  const normalized = normalizeMediaItemSearchTitle(query);
  if (titleQueryProblem(query, normalized)) return "";
  const words = normalized.replace(genericLabelPhrase, "generic");
  return /\p{L}/u.test(words) &&
    !words.split(" ").every((word) => genericLabelWord.test(word)) ? query : "";
}

function automaticExplanation({ decisive, candidate, observed }: DiscIdentificationMatchEvidence) {
  switch (decisive) {
    case "exact_title": return `Exact title match for “${candidate.matchedTitle}”.`;
    case "partial_title": return `Similar title to “${candidate.matchedTitle}”.`;
    case "title_compatibility": return "This similar title fit the disc evidence better than the exact matches.";
    case "markers": {
      if (candidate.markers !== "corroborated") return "Best fit for the disc’s markers.";
      if (candidate.discNumber !== null && candidate.discNumber === observed.discNumber) {
        const disc = `The title variant matches disc ${candidate.discNumber}`;
        return candidate.seasonNumber === null ? `${disc}.` : `${disc}, and the show has Season ${candidate.seasonNumber}.`;
      }
      if (candidate.seasonNumber !== null) return `The disc label matches Season ${candidate.seasonNumber}.`;
      return "Best fit for the disc’s markers.";
    }
    case "year": return candidate.yearFit === "corroborated" ? `The year ${candidate.year} matches the label.`
      : "Best fit for the year on the label.";
    case "runtime": return candidate.runtimeFit === "corroborated" ? `The feature length fits the ${candidate.runtimeMinutes}-minute runtime.`
      : "Best fit for the feature length.";
    case "layout": return "Best fit for the disc’s title lengths.";
    case "popularity": return "Similar matches had comparable disc evidence. This title was substantially more popular.";
    case "recency": return "Similar matches had comparable disc evidence. This title was released more recently.";
    case "provider_order": return "Similar matches had comparable disc evidence. This title came first in the provider results.";
  }
}

export function identificationLookupPresentation(decision: DiscIdentificationDecision, lookup: DiscIdentificationLookup | null) {
  const current = decision.provenance?.kind === "operator"
    ? { state: "unavailable", reason: "operator_decision" } as const
    : lookup ?? { state: "unavailable", reason: "inspection_evidence_unavailable" } as const;
  return {
    ...current,
    message: decision.provenance?.kind === "automatic"
      ? `Automatic match. ${automaticExplanation(decision.provenance.evidence)}`
      : lookupMessages[current.reason],
  };
}

const lookupMessages: Record<DiscIdentificationLookup["reason"], string | null> = {
  queued: "Automatic lookup queued.",
  searching: "Searching for the disc title…",
  retry_scheduled: "Title lookup will retry.",
  rate_limited: "The title provider is rate limited.",
  matched: null,
  no_usable_title: null,
  no_plausible_match: "No automatic match.",
  ambiguous_catalog_match: "Several Catalog titles match.",
  provider_unconfigured: "No title provider is configured.",
  provider_unavailable: "The title provider is unavailable.",
  interrupted: "Automatic lookup was interrupted.",
  catalog_changed: "The Catalog title changed during lookup.",
  inspection_evidence_unavailable: null,
  operator_decision: null,
};

export function readDiscIdentification(access: ConsistentReadAccess, id: string | undefined, inspection?: string) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  const inspectionId = inspection === undefined ? undefined : requireId(inspection, "Disc Inspection") as DiscInspectionId;
  const decision = access.discIdentification.find(discRecordId);
  if (!decision) throw new RecordNotFoundError("Disc Record", discRecordId);

  const observation = access.discIdentification.findObservation(discRecordId, inspectionId);
  if (inspectionId && !observation) throw new RecordNotFoundError("Disc Inspection for Disc Record", inspectionId);
  const observedLabel = observation?.volumeLabel?.trim() || observation?.detectedVolumeLabel?.trim() || null;
  return {
    schemaVersion: 1 as const,
    ...decision,
    releaseId: decision.releaseId ?? null,
    releaseMemberships: access.discIdentification.listReleaseMemberships(discRecordId),
    lookup: identificationLookupPresentation(decision, access.discIdentification.findLookup(discRecordId)),
    observedLabel,
    suggestedQuery: suggestedTitleQuery(observedLabel),
    archive: readDiscIdentificationArchive(access.discIdentification, discRecordId),
    cataloging: describeCataloging(access.discCatalog.read(discRecordId)),
  };
}

export type DiscIdentificationReview = ReturnType<typeof readDiscIdentification>;

export type DiscIdentificationCandidate = {
  subject: DiscIdentificationSubject;
  title: string;
  year: number | null;
  titleVariant: string | null;
  previewHandle: string | null;
  selection: { queryId: string; token: string; subject: DiscIdentificationSubject; title: string };
};

type SearchState = "results" | "no_results" | "unconfigured" | "failed" | "not_requested";
export type DiscIdentificationSearchResults = { state: SearchState; candidates: DiscIdentificationCandidate[] };

export async function searchDiscIdentification(
  access: DataAccess,
  id: string | undefined,
  input: { query?: string; source?: string },
  getLookup: () => Pick<CatalogMetadataLookup, "search"> | null,
) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  const source = input.source ?? "both";
  if (source !== "both" && source !== "local" && source !== "provider") {
    throw new InvalidDiscIdentificationInputError("Choose local, provider, or both for the search source.");
  }
  const query = input.query?.trim() ?? "";
  const problem = titleQueryProblem(query, normalizeMediaItemSearchTitle(query));
  if (problem) throw new InvalidDiscIdentificationInputError(problem);
  const { decision, matches } = access.readConsistentSnapshot((snapshot) => {
    const decision = snapshot.discIdentification.find(discRecordId);
    if (!decision) throw new RecordNotFoundError("Disc Record", discRecordId);
    const matches = source === "provider" ? [] : snapshot.catalog.searchMediaItems({
      query, limit: searchLimit, kinds: ["movie", "tv_show"],
    });
    const local = matches.map((match) => ({ ...match, tmdb: snapshot.catalog.findTmdbIdentityByMediaItemId(match.id) }));
    return { decision, matches: local };
  });
  const queryId = createHash("sha256").update(JSON.stringify([discRecordId, query])).digest("hex");
  function reviewedCandidate(
    subject: DiscIdentificationSubject, title: string, year: number | null, titleVariant: string | null, tmdb: TmdbIdentity | null,
  ): DiscIdentificationCandidate {
    const token = access.discIdentification.signCandidate({
      discRecordId, expectedDecisionRevision: decision.decisionRevision, queryId, subject, title,
    });
    const previewHandle = tmdb
      ? `${tmdb.mediaType}.${tmdb.tmdbId}.${access.discIdentification.signPreview(discRecordId, queryId, tmdb)}`
      : null;
    return { subject, title, year, titleVariant, previewHandle, selection: { queryId, token, subject, title } };
  }
  function results(candidates: DiscIdentificationCandidate[]): DiscIdentificationSearchResults {
    return { state: candidates.length ? "results" : "no_results", candidates };
  }

  const local = source === "provider" ? { state: "not_requested" as const, candidates: [] } :
    results(matches.flatMap(({ id, kind, title, year, tmdb }) =>
      (kind === "movie" || kind === "tv_show") && validTitle(title.trim())
        ? [reviewedCandidate({ source: "catalog", id, kind }, title.trim(), year, null, tmdb)] : []));
  let provider: DiscIdentificationSearchResults = { state: "not_requested", candidates: [] };
  if (source !== "local") {
    const lookup = getLookup();
    if (!lookup) {
      provider = { state: "unconfigured", candidates: [] };
    } else {
      const response = await lookup.search(query).catch(() => null);
      if (response === null) {
        provider = { state: "failed", candidates: [] };
      } else {
        const seen = new Set<string>();
        provider = results(response.slice(0, searchLimit).flatMap(({ id, kind, title, year, titleVariant }) => {
          const key = `${kind}:${id}`;
          if (!Number.isSafeInteger(id) || id <= 0 || (kind !== "movie" && kind !== "tv_show") ||
              !validTitle(title.trim()) || seen.has(key)) return [];
          seen.add(key);
          return [reviewedCandidate({ source: "tmdb", id, kind }, title.trim(), year, titleVariant ?? null,
            { mediaType: kind, tmdbId: id })];
        }));
      }
    }
  }
  return { schemaVersion: 1 as const, discRecordId, query, queryId, local, provider };
}

export type DiscIdentificationSearch = Awaited<ReturnType<typeof searchDiscIdentification>>;

export async function resolveDiscIdentificationPreview(
  access: DataAccess, id: string | undefined, { queryId, handle }: { queryId?: string; handle?: string },
) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  const invalid = () => new InvalidDiscIdentificationInputError("Provide a preview handle from this Disc Record and search query.");
  const match = handle?.match(previewHandlePattern);
  if (!queryId || !digestPattern.test(queryId) || !match) throw invalid();
  const [, kind, providerId, signature] = match;
  const tmdbId = Number(providerId);
  if ((kind !== "movie" && kind !== "tv_show") || !Number.isSafeInteger(tmdbId) || !signature) throw invalid();
  if (!access.discIdentification.find(discRecordId)) throw new RecordNotFoundError("Disc Record", discRecordId);
  const subject: TmdbIdentity = { mediaType: kind, tmdbId };
  const expected = access.discIdentification.signPreview(discRecordId, queryId, subject);
  if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) throw invalid();
  return { schemaVersion: 1 as const, discRecordId, queryId, handle,
    ...await resolveArtworkPreview(access.artworkCache, subject) };
}

export type DiscIdentificationPreview = Awaited<ReturnType<typeof resolveDiscIdentificationPreview>>;

function validTitle(title: string) {
  return title !== "" && title.length <= 500 && !controlCharacters.test(title);
}

function reviewedSeason(kind: DiscIdentificationIdentity["kind"], seasonNumber: unknown) {
  const season = seasonNumber ?? null;
  if (season !== null && (kind !== "tv_show" || typeof season !== "number" ||
      !Number.isSafeInteger(season) || season < 0)) {
    throw new InvalidDiscIdentificationInputError("Enter a non-negative whole Season number for a TV Show, or leave it blank.");
  }
  return season;
}

function manualIdentity({ kind, title, seasonNumber }: Record<string, unknown>): DiscIdentificationIdentity {
  if ((kind !== "movie" && kind !== "tv_show") || typeof title !== "string" ||
      title.trim() === "" || controlCharacters.test(title.trim())) {
    throw new InvalidDiscIdentificationInputError("Choose Movie or TV Show and enter a title.");
  }
  const normalizedTitle = title.trim();
  if (normalizedTitle.length > 500) {
    throw new InvalidDiscIdentificationInputError("Enter a title of at most 500 characters.");
  }
  const season = reviewedSeason(kind, seasonNumber);
  return kind === "movie" ? { kind, title: normalizedTitle, seasonNumber: null } : { kind, title: normalizedTitle, seasonNumber: season };
}

function candidateIdentity(value: unknown, seasonNumber: unknown) {
  const invalid = () => new InvalidDiscIdentificationInputError("Provide a candidate selection from Disc Identification search.");
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { queryId, token, title, subject, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || typeof queryId !== "string" || !digestPattern.test(queryId) ||
      typeof token !== "string" || !digestPattern.test(token) || typeof title !== "string" || !validTitle(title) ||
      subject === null || typeof subject !== "object" || Array.isArray(subject)) throw invalid();
  const { source, kind, id, ...extraSubject } = subject as Record<string, unknown>;
  if (Object.keys(extraSubject).length || (kind !== "movie" && kind !== "tv_show")) throw invalid();
  let typedSubject: DiscIdentificationSubject;
  if (source === "catalog" && typeof id === "string" && id.trim() !== "" && id.length <= 256) {
    typedSubject = { source, kind, id: id as MediaItemId };
  } else if (source === "tmdb" && typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
    typedSubject = { source, kind, id };
  } else {
    throw invalid();
  }
  const season = reviewedSeason(kind, seasonNumber);
  const identity: DiscIdentificationIdentity = kind === "movie"
    ? { kind, title, seasonNumber: null, subject: typedSubject }
    : { kind, title, seasonNumber: season, subject: typedSubject };
  return { identity, candidateReview: { queryId, token } };
}

export function saveDiscIdentification(access: DataAccess, id: string | undefined, action: "save" | "mark-unidentified", input: unknown) {
  const discRecordId = requireId(id, "Disc Record") as DiscRecordId;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidDiscIdentificationInputError("Provide the identification decision as a JSON object.");
  }
  const fields = input as Record<string, unknown>;
  const allowed = action === "save"
    ? ["mutationKey", "expectedDecisionRevision", "releaseId", "seasonNumber", ...("candidate" in fields ? ["candidate"] : ["kind", "title"])]
    : ["mutationKey", "expectedDecisionRevision"];
  if (Object.keys(fields).some((key) => !allowed.includes(key))) {
    throw new InvalidDiscIdentificationInputError("The identification decision contains unsupported fields.");
  }
  const mutationKey = parseMutationKey(fields.mutationKey);
  const { expectedDecisionRevision } = fields;
  if (typeof expectedDecisionRevision !== "number" || !Number.isSafeInteger(expectedDecisionRevision) || expectedDecisionRevision < 0) {
    throw new InvalidDiscIdentificationInputError("Provide the expected operator-decision revision from Disc Identification.");
  }
  const { releaseId } = fields;
  if (releaseId !== undefined && releaseId !== null && (typeof releaseId !== "string" || !validId(releaseId))) {
    throw new InvalidDiscIdentificationInputError("Provide a linked Release ID or null.");
  }
  const contextOnly = releaseId !== undefined && !["candidate", "kind", "title", "seasonNumber"].some((key) => key in fields);
  const decision = "candidate" in fields ? candidateIdentity(fields.candidate, fields.seasonNumber) :
    { identity: action === "mark-unidentified" ? null : contextOnly ? undefined : manualIdentity(fields) };
  return { schemaVersion: 1 as const, ...access.discIdentification.save({
    discRecordId, mutationKey, expectedDecisionRevision, ...decision, releaseId: releaseId as ReleaseId | null | undefined,
  }) };
}
