import {
  isDiscCatalogExtraTarget, matchingDiscIdentificationCandidate, type CatalogExtraRole, type ConsistentReadAccess, type DataAccess,
  type DiscCatalogChanges, type DiscRecordId, type MovieCatalogEdit, type PreviewDiscCatalogInput,
} from "@rip-dvd/data-access";

import { catalogDiscLabelHints } from "./catalog-automation.js";
import { observedDiscCatalogLabel } from "./disc-catalog-lifecycle.js";
import { hasBonusDiscLabel, isBriefSilentClip, matchesCatalogRuntime } from "./catalog-title-evidence.js";
import { readSubject } from "./season-workspace.js";
import { InvalidSeasonWorkspaceQueryError, parseSeasonWorkspaceQuery } from "./season-workspace-query.js";
import { suggestTvCatalog } from "./tv-catalog-suggestion.js";
import type { TvSeasonProvider } from "./tv-season-provider.js";

type MovieChanges = Extract<DiscCatalogChanges, { kind: "movie" }>;
type MovieAcceptance = MovieChanges & Pick<PreviewDiscCatalogInput, "proposalRef">;
const isExtra = (kind: string): kind is CatalogExtraRole => kind === "trailer" || kind === "bonus_feature" || kind === "other";

function readMovieSuggestion(access: ConsistentReadAccess, id: DiscRecordId) {
  const { state, carry } = access.seasonWorkspace.readCatalog(id);
  const identification = state.identification.identity;
  if (identification?.kind !== "movie") return null;
  const { expected, layout } = state;
  const observedLabel = observedDiscCatalogLabel(access, id);
  const subject = readSubject(access, state);
  const { selection, ambiguousIds } = access.discCatalog.readMovieSubject(state);
  const subjectId = selection && "mediaItemId" in selection ? selection.mediaItemId : null;
  const extras = subjectId ? access.catalog.listMediaItems({ parentId: subjectId }).flatMap(({ id, parentId, kind, title }) =>
    isExtra(kind) && isDiscCatalogExtraTarget({ kind, parentId }, kind, subjectId, null) ? [{ id, kind, title }] : []) : [];
  const base = { schemaVersion: 1 as const, kind: "movie" as const, discRecordId: id, expected, observedLabel, identification, extras };
  const questions: { code: string; message: string; layoutTitleIds: readonly string[] }[] = [];
  const unavailable = (code: string, message: string) => ({
    ...base, status: "unavailable" as const, questions: [{ code, message, layoutTitleIds: [] }],
    titles: [], proposal: null,
  });
  if (!layout) return unavailable("INSPECTION_REQUIRED", "Complete Disc Inspection to get the DVD title layout.");
  if (subject.conflict || ambiguousIds.length > 0) {
    return unavailable("IDENTIFY_MOVIE", "Select the matching Movie in Disc Identification.");
  }
  if (state.completed && !state.draft) return unavailable("OPEN_CORRECTION", "Open a correction draft before editing the completed Disc Catalog.");

  const unresolved = new Set(state.unresolvedLayoutTitleIds);
  const unclassified = layout.titles.filter(({ layoutTitleId }) => unresolved.has(layoutTitleId));
  const runtime = matchingDiscIdentificationCandidate(state.identification)?.runtimeMinutes ?? null;
  const hasRuntime = runtime !== null && Number.isFinite(runtime) && runtime > 0;
  const runtimeMatches = new Set(unclassified.filter((title) => matchesCatalogRuntime(title, runtime)));
  const plausibleFeatures = unclassified.filter((title) => title.chapters > 0 &&
    (runtimeMatches.has(title) || title.durationSeconds >= 70 * 60));
  const hasFeature = carry.some((item) => item.action === "map" && item.role === "main_feature");
  const isBonusDisc = hasBonusDiscLabel(catalogDiscLabelHints(observedLabel ?? "").query, identification.title);
  const onlyFeature = !hasFeature && !isBonusDisc && plausibleFeatures.length === 1 ? plausibleFeatures[0] : undefined;
  const runtimeMismatch = onlyFeature !== undefined && hasRuntime && !runtimeMatches.has(onlyFeature);
  const candidate = runtimeMismatch ? undefined : onlyFeature;
  const edits: MovieCatalogEdit[] = [];
  const titles = layout.titles.map((title) => {
    const { number: titleNumber, layoutTitleId, durationSeconds } = title;
    const basic = { titleNumber, layoutTitleId, durationSeconds };
    if (!unresolved.has(layoutTitleId)) return { ...basic, action: "retained" as const, evidence: [] };
    if (isBriefSilentClip(title)) {
      const reason = "Brief silent clip";
      edits.push({ action: "dismiss", layoutTitleId, reason });
      return { ...basic, action: "dismiss" as const, reason, evidence: ["BRIEF_SILENT_CLIP"] };
    }
    const runtimeEvidence = runtimeMatches.has(title);
    if (title === candidate) {
      edits.push({ action: "map", role: "main_feature", source: { kind: "whole_title", layoutTitleId }, target: { identifiedMovie: true } });
      return { ...basic, action: "map" as const, role: "main_feature" as const, evidence: [runtimeEvidence ? "IDENTIFIED_MOVIE_RUNTIME" : "UNIQUE_FEATURE_LENGTH_TITLE"] };
    }
    return { ...basic, action: "review" as const, evidence: runtimeEvidence ? ["IDENTIFIED_MOVIE_RUNTIME"] : plausibleFeatures.includes(title) ? ["FEATURE_LENGTH_TITLE"] : [] };
  });
  const review = titles.filter(({ action }) => action === "review").map(({ layoutTitleId }) => layoutTitleId);
  if (review.length) questions.push({
    code: isBonusDisc ? "EXTRAS_DISC_LABEL" : plausibleFeatures.length > 1 ? "AMBIGUOUS_FEATURES" :
      runtimeMismatch ? "FEATURE_RUNTIME_MISMATCH" : "UNCLASSIFIED_TITLES",
    message: isBonusDisc ? "Review this disc's titles for extras." : plausibleFeatures.length > 1
      ? "Several titles could be the feature. Review each title before choosing a mapping."
      : runtimeMismatch ? "The feature-length title differs from the identified Movie runtime. Review it before mapping."
      : "Map the remaining titles or dismiss them after review.",
    layoutTitleIds: review,
  });
  if (state.reviewRequired) questions.push({ code: "REVIEW_REQUIRED_DISPOSITIONS", message: "Review the affected dispositions before completing.", layoutTitleIds: [] });
  if (state.completed) questions.push({ code: "REVIEW_CORRECTION", message: "Preview and acknowledge the correction before completing.", layoutTitleIds: [] });
  const proposal: MovieChanges | null = questions.length === 0 && edits.length > 0 && edits.length <= 512 && selection &&
    (candidate || carry.some(({ action }) => action === "map"))
    ? { discRecordId: id, kind: "movie", intent: "complete", expected, subject: selection, edits }
    : null;
  return { ...base, status: proposal ? "proposed" as const : "needs_review" as const, questions, titles, proposal };
}

export async function suggestDiscCatalog(
  access: DataAccess, id: string | undefined, parameters: URLSearchParams,
  getProvider: () => Partial<TvSeasonProvider> | null,
) {
  const query = parseSeasonWorkspaceQuery(id, parameters);
  const movie = access.readConsistentSnapshot((snapshot) => readMovieSuggestion(snapshot, query.discRecordId));
  if (!movie) return suggestTvCatalog(access, id, parameters, getProvider);
  if (parameters.size) throw new InvalidSeasonWorkspaceQueryError();
  const { proposal, ...result } = movie;
  const proposalRef = proposal ? access.discCatalog.recordProposal(proposal) : null;
  const acceptance: MovieAcceptance | null = proposal && proposalRef ? { ...proposal, edits: [], proposalRef } : null;
  return { ...result, proposalRef, acceptance };
}
