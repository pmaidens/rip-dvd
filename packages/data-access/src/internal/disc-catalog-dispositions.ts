import { canonicalJson } from "../canonical-json.js";
import { sameEpisodeSourceCoverage } from "../disc-catalog.js";
import type {
  DiscCatalogChanges, DiscCatalogEvidence, DiscCatalogLayout, DiscCatalogSource,
  EpisodeOverlapReview, EpisodeSourceCoverage, MovieCatalogEdit, ReviewedMovieOverlap, TitleDisposition, TvCatalogEdit,
} from "../disc-catalog.js";
import { DiscCatalogError } from "../errors.js";
import type { MediaItemId } from "../types.js";
import { newId } from "./persistence.js";

type Edit = MovieCatalogEdit | TvCatalogEdit;
type MapEdit = Extract<Edit, { action: "map" }>;
type Mapping = Extract<TitleDisposition, { action: "map" }>;

export function dispositionTitleId(disposition: TitleDisposition): string {
  return disposition.action === "map" ? disposition.source.layoutTitleId : disposition.layoutTitleId;
}

export function unresolvedTitles(layout: DiscCatalogLayout | null, dispositions: readonly TitleDisposition[]): string[] {
  const resolved = new Set(dispositions.map(dispositionTitleId));
  return layout?.titles.map((title) => title.layoutTitleId).filter((id) => !resolved.has(id)) ?? [];
}

export function sourcesOverlap(left: DiscCatalogSource, right: DiscCatalogSource): boolean {
  return left.layoutTitleId === right.layoutTitleId &&
    (left.kind === "whole_title" || right.kind === "whole_title" ||
      (left.chapterStart <= right.chapterEnd && right.chapterStart <= left.chapterEnd));
}

function matchesSource(left: DiscCatalogSource, right: DiscCatalogSource): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function applyDispositions(input: {
  kind: DiscCatalogChanges["kind"];
  layout: DiscCatalogLayout;
  previous: readonly TitleDisposition[];
  edits: readonly { edit: Edit; evidence: DiscCatalogEvidence }[];
  seasonId: MediaItemId | null;
  resolveTarget: (edit: MapEdit) => MediaItemId;
  reviewedMovieOverlaps: DiscCatalogChanges["reviewedMovieOverlaps"];
  createMappingId?: () => string;
}): TitleDisposition[] {
  const { kind, layout, previous, edits, seasonId, resolveTarget, reviewedMovieOverlaps, createMappingId = newId } = input;
  const dispositions = [...previous];
  const titlesById = new Map(layout.titles.map((title) => [title.layoutTitleId, title]));
  const edited = new Set<string>();
  const proposedTargets = new Map<MediaItemId, ReviewedMovieOverlap["target"]>();
  for (const { edit, evidence } of edits) {
    const layoutTitleId = edit.action === "map" ? edit.source.layoutTitleId : edit.layoutTitleId;
    const title = titlesById.get(layoutTitleId);
    if (!title) {
      throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "Select a title from this Disc Record's inspected layout.",
        { layoutTitleId });
    }
    const matching = dispositions.filter((item) => dispositionTitleId(item) === layoutTitleId);
    const editKey = edit.action === "map"
      ? canonicalJson(kind === "movie" ? [edit.source, edit.role, edit.target] : edit.source)
      : canonicalJson([layoutTitleId, edit.action, "mappingId" in edit ? edit.mappingId : null]);
    if (edited.has(editKey)) {
      throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "The same title or source slice appears twice in this pass.", { layoutTitleId });
    }
    edited.add(editKey);
    if (edit.action === "remove_disposition") {
      const toRemove = edit.mappingId
        ? matching.filter((item) => item.action === "map" && item.mappingId === edit.mappingId)
        : matching;
      if (toRemove.length !== 1) {
        throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "Select the existing disposition or exact mapping to remove.",
          { layoutTitleId, mappingId: edit.mappingId });
      }
      dispositions.splice(dispositions.indexOf(toRemove[0]!), 1);
      continue;
    }
    if (edit.action === "dismiss") {
      if (matching.some((item) => item.action === "map")) {
        throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "Remove mapped slices before dismissing this title.", { layoutTitleId });
      }
      const reason = edit.reason.trim();
      if (!reason) {
        throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "Enter a reason for dismissing this title.", { layoutTitleId });
      }
      for (const item of matching) dispositions.splice(dispositions.indexOf(item), 1);
      dispositions.push({ action: "dismiss", layoutTitleId, reason, evidence });
      continue;
    }
    const source = edit.source;
    if (source.kind === "chapter_range" && (kind !== "movie" ||
      !Number.isSafeInteger(source.chapterStart) || !Number.isSafeInteger(source.chapterEnd) ||
      source.chapterStart < 1 || source.chapterEnd < source.chapterStart || source.chapterEnd > title.chapters)) {
      throw new DiscCatalogError("CATALOG_SOURCE_INVALID", "Use a whole title or a supported Movie chapter range within the inspected title.",
        { layoutTitleId, chapterCount: title.chapters });
    }
    const mediaItemId = resolveTarget(edit);
    if (edit.role === "main_feature") {
      proposedTargets.set(mediaItemId, { identifiedMovie: true });
    } else if (edit.role !== "episode" && "createExtra" in edit.target) {
      proposedTargets.set(mediaItemId, { createExtra: edit.target.createExtra, role: edit.role });
    }
    const existing = matching.find((item): item is Mapping =>
      item.action === "map" && matchesSource(item.source, source) &&
      (kind !== "movie" || (item.mediaItemId === mediaItemId && item.role === edit.role)));
    const conflicts = matching.filter((item): item is Mapping => item.action === "map" &&
      item !== existing && sourcesOverlap(item.source, source));
    if (conflicts.length) {
      const reviewed = (mapping: { source: DiscCatalogSource; mediaItemId: MediaItemId }) =>
        reviewedMovieOverlaps?.some((item) =>
          matchesSource(item.source, mapping.source) && (
            ("mediaItemId" in item.target && item.target.mediaItemId === mapping.mediaItemId) ||
            canonicalJson(item.target) === canonicalJson(proposedTargets.get(mapping.mediaItemId))
          ));
      if (kind !== "movie" || !reviewed({ source, mediaItemId }) || conflicts.some((item) => !reviewed(item))) {
        throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "Review the overlapping mappings for this inspected title.",
          { layoutTitleId, conflictingMappingIds: conflicts.map((item) => item.mappingId) });
      }
    }
    for (const item of matching) {
      if (item.action === "dismiss" || item === existing) dispositions.splice(dispositions.indexOf(item), 1);
    }
    const sameMapping = existing?.mediaItemId === mediaItemId && existing.role === edit.role;
    dispositions.push({
      action: "map", mappingId: sameMapping ? existing.mappingId : createMappingId(), role: edit.role, source,
      mediaItemId, seasonId, label: edit.label?.trim() || null, evidence,
      ...(sameMapping && existing.reviewedOtherSources ? { reviewedOtherSources: existing.reviewedOtherSources } : {}),
    });
  }
  const covered = new Set<MediaItemId>();
  for (const item of dispositions) {
    if (item.action !== "map" || item.role !== "episode") continue;
    if (covered.has(item.mediaItemId)) {
      throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "An Episode can be mapped only once on this Disc Record.",
        { episodeId: item.mediaItemId });
    }
    covered.add(item.mediaItemId);
  }
  return dispositions.sort((a, b) =>
    titlesById.get(dispositionTitleId(a))!.number - titlesById.get(dispositionTitleId(b))!.number);
}

export function checkProposedTvSources(input: {
  layout: DiscCatalogLayout;
  previous: readonly TitleDisposition[];
  seasonId: MediaItemId | null;
  edits: readonly { edit: TvCatalogEdit; mediaItemId: MediaItemId | null }[];
}) {
  const planned = new Map<Edit, MediaItemId | null>(input.edits.map(({ edit, mediaItemId }) => [edit, mediaItemId]));
  const resolveTarget = (edit: MapEdit) => planned.get(edit) ?? `proposal:${canonicalJson(edit.target)}` as MediaItemId;
  let generatedIds = 0;
  try {
    const dispositions = applyDispositions({
      kind: "tv_show", layout: input.layout, seasonId: input.seasonId,
      previous: input.previous,
      edits: input.edits.map(({ edit }) => ({ edit, evidence: { kind: "manual" } })),
      resolveTarget, reviewedMovieOverlaps: undefined,
      createMappingId: () => `proposal-mapping-${++generatedIds}`,
    });
    return { dispositions, sourceIssue: null };
  } catch (error) {
    if (!(error instanceof DiscCatalogError)) throw error;
    const { layoutTitleId, episodeId } = error.details;
    const proposedTitles = input.edits.flatMap(({ edit }) =>
      edit.action === "map" && resolveTarget(edit) === episodeId ? [edit.source.layoutTitleId] : []);
    const persistedTitles = input.previous.flatMap((item) =>
      item.action === "map" && item.mediaItemId === episodeId ? [item.source.layoutTitleId] : []);
    return {
      dispositions: null,
      sourceIssue: {
        code: error.code,
        message: error.message,
        episodeId: input.edits.find(({ mediaItemId }) => mediaItemId !== null && mediaItemId === episodeId)?.mediaItemId ?? null,
        layoutTitleIds: typeof layoutTitleId === "string" ? [layoutTitleId] : [...new Set([...proposedTitles, ...persistedTitles])],
      },
    };
  }
}

interface AlternateSourceReviewInput {
  dispositions: readonly TitleDisposition[];
  completed: readonly TitleDisposition[];
  previousDraft: readonly TitleDisposition[];
  coverage: readonly EpisodeSourceCoverage[];
  submitted: readonly EpisodeOverlapReview[];
  complete: boolean;
}

export function evaluateAlternateSources(input: AlternateSourceReviewInput) {
  const completed = new Set(input.completed.flatMap((item) => item.action === "map" ? [item.mappingId] : []));
  const previous = new Set(input.previousDraft.flatMap((item) => item.action === "map" ? [item.mappingId] : []));
  const submittedByEpisode = new Map(input.submitted.map((entry) => [entry.episodeId, entry.sources]));
  if (submittedByEpisode.size !== input.submitted.length) {
    throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "Review alternate sources once per Episode.");
  }
  return input.dispositions.flatMap((item) => {
    if (item.action !== "map" || item.role !== "episode" ||
      completed.has(item.mappingId) || (!input.complete && previous.has(item.mappingId) && !submittedByEpisode.has(item.mediaItemId))) return [];
    const current = input.coverage.filter((other) => other.episodeId === item.mediaItemId);
    const reviewed = submittedByEpisode.get(item.mediaItemId) ?? item.reviewedOtherSources ?? [];
    return [{
      mappingId: item.mappingId, episodeId: item.mediaItemId, layoutTitleId: item.source.layoutTitleId,
      coverage: current, matches: sameEpisodeSourceCoverage(current, reviewed),
    }];
  });
}

export function reviewAlternateSources(input: AlternateSourceReviewInput): TitleDisposition[] {
  const reviews = evaluateAlternateSources(input);
  const conflict = reviews.find(({ matches }) => !matches);
  if (conflict) {
    throw new DiscCatalogError("CATALOG_SOURCE_OVERLAP", "Review the current other-disc sources before mapping this Episode.",
      { episodeId: conflict.episodeId, coverage: conflict.coverage });
  }
  const sourcesByMapping = new Map(reviews.map(({ mappingId, coverage }) => [mappingId, coverage]));
  return input.dispositions.map((item) => {
    const reviewedOtherSources = item.action === "map" ? sourcesByMapping.get(item.mappingId) : undefined;
    return reviewedOtherSources ? { ...item, reviewedOtherSources } : item;
  });
}
