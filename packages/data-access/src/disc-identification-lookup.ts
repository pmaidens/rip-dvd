import { canonicalJson } from "./canonical-json.js";
import type { DiscIdentificationDecision, DiscIdentificationIdentity, DiscIdentificationSubject, DiscRecordId, MediaItemId } from "./types.js";

export type DiscIdentificationLookupReason =
  | "queued" | "searching" | "retry_scheduled" | "rate_limited" | "matched"
  | "no_usable_title" | "no_plausible_match" | "ambiguous_catalog_match"
  | "provider_unconfigured" | "provider_unavailable" | "interrupted"
  | "catalog_changed" | "inspection_evidence_unavailable" | "operator_decision";

export type DiscIdentificationLookup = {
  state: "pending" | "searching" | "selected" | "no_match" | "unavailable";
  reason: DiscIdentificationLookupReason;
};

export type DiscIdentificationEvidenceFit = "corroborated" | "unknown" | "contradictory";

export interface DiscIdentificationMatchEvidence {
  policyVersion: "disc-identification-v1";
  decisive: "exact_title" | "partial_title" | "title_compatibility" | "markers" | "year" | "runtime" | "layout"
    | "popularity" | "recency" | "provider_order";
  observedLabel: string;
  normalizedTitle: string;
  meaningfulWords: string[];
  queries: string[];
  observed: {
    year: number | null;
    seasonNumber: number | null;
    discNumber: number | null;
    discCount: number | null;
    layout: "movie" | "tv_show" | "unknown";
    titleDurationsSeconds: number[];
    featureRuntimeSeconds: number | null;
  };
  candidate: {
    subject: DiscIdentificationSubject;
    matchedTitle: string;
    normalizedAliases: string[];
    query: string;
    providerId: number | null;
    providerOrder: number | null;
    year: number | null;
    originalDate: string | null;
    runtimeMinutes: number | null;
    seasonNumber: number | null;
    discNumber: number | null;
    discCount: number | null;
    markerAlias: string | null;
    popularity: number | null;
    titleMatch: "exact" | "partial";
    sharedWords: number;
    wordSimilarity: number;
    spellingSimilarity: number;
    markers: DiscIdentificationEvidenceFit;
    yearFit: DiscIdentificationEvidenceFit;
    runtimeFit: DiscIdentificationEvidenceFit;
    layoutFit: DiscIdentificationEvidenceFit;
  };
}

export interface DiscIdentificationLookupClaim {
  id: string;
  token: string;
  discRecordId: DiscRecordId;
  observedLabel: string;
  scanData: unknown;
}

export type DiscIdentificationLookupResult =
  | {
      state: "selected";
      identity: DiscIdentificationIdentity;
      evidence: DiscIdentificationMatchEvidence;
      catalogEvidence: DiscIdentificationCatalogEvidence | null;
    }
  | { state: "no_match" | "unavailable"; reason: DiscIdentificationLookupReason }
  | { state: "retry"; reason: "provider_unavailable" | "rate_limited"; delayMs: number };

export interface DiscIdentificationLookupAccess {
  claim(): DiscIdentificationLookupClaim | null;
  finish(claim: DiscIdentificationLookupClaim, result: DiscIdentificationLookupResult): void;
}

export interface DiscIdentificationCatalogEvidence {
  updatedAt: Date;
  seasonId: MediaItemId | null;
}

export function matchingDiscIdentificationCandidate({ identity, provenance }: DiscIdentificationDecision) {
  if (!identity?.subject || provenance?.kind !== "automatic") return null;
  const { candidate } = provenance.evidence;
  return canonicalJson(candidate.subject) === canonicalJson(identity.subject) ? candidate : null;
}
