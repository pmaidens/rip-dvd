import type { ArchivePlaybackSnapshot, ArchivePlaybackBinding, describeArchivePlaybackReadiness } from "./archive-playback.js";
import { canonicalJson } from "./canonical-json.js";
import type { DvdTitle } from "./dvd-scan.js";
import type {
  DiscIdentificationDecision, DiscRecordId, DiscSelectionId, MediaItem, MediaItemId, OriginalDiscArchiveId,
} from "./types.js";

export type DiscCatalogKind = "movie" | "tv_show";
export type CatalogExtraRole = "trailer" | "bonus_feature" | "other";

export function isDiscCatalogExtraTarget(
  item: Pick<MediaItem, "kind" | "parentId">, role: CatalogExtraRole,
  subjectId: MediaItemId | null, seasonId: MediaItemId | null,
) {
  return item.kind === role && ((subjectId !== null && item.parentId === subjectId) ||
    (seasonId !== null && item.parentId === seasonId));
}

export type DiscCatalogSource =
  | { kind: "whole_title"; layoutTitleId: string }
  | { kind: "chapter_range"; layoutTitleId: string; chapterStart: number; chapterEnd: number };

export interface DiscCatalogLayout {
  revision: string;
  titles: readonly (DvdTitle & { layoutTitleId: string })[];
}

export interface DiscCatalogExpected {
  identificationRevision: string;
  layoutRevision: string | null;
  draftRevision: string | null;
}

export interface EpisodeSourceCoverage {
  episodeId: MediaItemId;
  discRecordId: DiscRecordId;
  completedRevisionId: string;
  mappingId: string;
}

export interface EpisodeOverlapReview {
  episodeId: MediaItemId;
  sources: readonly EpisodeSourceCoverage[];
}

export function sameEpisodeSourceCoverage(left: readonly EpisodeSourceCoverage[], right: readonly EpisodeSourceCoverage[]) {
  const ordered = (sources: readonly EpisodeSourceCoverage[]) => sources.map(canonicalJson).sort();
  return left.length === right.length && canonicalJson(ordered(left)) === canonicalJson(ordered(right));
}

export type DiscCatalogEvidence =
  | { kind: "manual" }
  | { kind: "proposal"; proposalRef: string }
  | { kind: "legacy" };

export type TitleDisposition =
  | { action: "dismiss"; layoutTitleId: string; reason: string; evidence: DiscCatalogEvidence }
  | {
    action: "map";
    mappingId: string;
    role: "main_feature" | "episode" | CatalogExtraRole;
    source: DiscCatalogSource;
    mediaItemId: MediaItemId;
    seasonId: MediaItemId | null;
    label: string | null;
    evidence: DiscCatalogEvidence;
    reviewedOtherSources?: readonly EpisodeSourceCoverage[];
  };

export interface DiscCatalogRevision {
  id: string;
  previousRevisionId: string | null;
  kind: DiscCatalogKind;
  subjectId: MediaItemId;
  identificationRevision: string;
  identifiedSeasonNumber: number | null;
  layoutRevision: string;
  reviewRequiredDispositions: readonly TitleDisposition[];
  revivedTitleIds?: readonly string[];
  dispositions: readonly TitleDisposition[];
}

export interface DiscCatalogState {
  discRecordId: DiscRecordId;
  identification: DiscIdentificationDecision;
  resolvedSubjectId: MediaItemId | null;
  expected: DiscCatalogExpected;
  layout: DiscCatalogLayout | null;
  draft: DiscCatalogRevision | null;
  completed: DiscCatalogRevision | null;
  reviewRequired: boolean;
  mappingReviewReason: "identification_changed" | "season_changed" | null;
  reviewRequiredDispositions: readonly TitleDisposition[];
  unresolvedLayoutTitleIds: readonly string[];
  migrationIssues: readonly LegacyCatalogSelectionOutcome[];
  archiveIds: readonly OriginalDiscArchiveId[];
}

type RemoveDisposition = { action: "remove_disposition"; layoutTitleId: string; mappingId?: string };
type DismissTitle = { action: "dismiss"; layoutTitleId: string; reason: string };
type MapExtra = {
  action: "map"; role: CatalogExtraRole; source: DiscCatalogSource; label?: string;
  target: { mediaItemId: MediaItemId } | { createExtra: { title: string } };
};

export type MovieCatalogEdit = RemoveDisposition | DismissTitle | MapExtra | {
  action: "map"; role: "main_feature";
  source: Extract<DiscCatalogSource, { kind: "whole_title" }>;
  target: { identifiedMovie: true };
  label?: string;
};

export type TvCatalogEdit = RemoveDisposition | DismissTitle | MapExtra | {
  action: "map"; role: "episode";
  source: Extract<DiscCatalogSource, { kind: "whole_title" }>;
  target: { episodeId: MediaItemId } | { clientRef: string };
  label?: string;
};

export interface ReviewedMovieOverlap {
  source: DiscCatalogSource;
  target:
    | { mediaItemId: MediaItemId }
    | { identifiedMovie: true }
    | { createExtra: { title: string }; role: CatalogExtraRole };
}

interface DiscCatalogWrite {
  discRecordId: DiscRecordId;
  expected: DiscCatalogExpected;
  intent: "save_draft" | "complete";
  subject?: { mediaItemId: MediaItemId } | { create: { title: string; year?: number } };
  reviewedOtherSources?: readonly EpisodeOverlapReview[];
  /** Exact Movie mappings that the operator reviewed as intentionally overlapping. */
  reviewedMovieOverlaps?: readonly ReviewedMovieOverlap[];
}

export type DiscCatalogChanges = DiscCatalogWrite & (
  | { kind: "movie"; edits: readonly MovieCatalogEdit[] }
  | {
    kind: "tv_show";
    season: { seasonId: MediaItemId; expectedRosterRevision: string } | { seasonNumber: number; create: true };
    rosterChanges?: {
      manual?: readonly {
        clientRef: string; episodeNumber: number; title?: string; acceptNumberedPlaceholder?: true;
      }[];
      snapshot?: {
        snapshotRef: string;
        acceptedEntryIds: readonly string[];
        overrides?: readonly { entryId: string; episodeNumber: number; title: string }[];
      };
    };
    edits: readonly TvCatalogEdit[];
  }
);

export type PreviewDiscCatalogInput = DiscCatalogChanges & { proposalRef?: string };
export type SaveDiscCatalogInput = PreviewDiscCatalogInput & {
  mutationKey: string;
  previewToken?: string;
  acknowledge?: true;
};

type MovieNamingItem = Pick<MediaItem, "kind" | "title" | "year">;

export type MovieCatalogCompletionTitle = { titleNumber: number } & (
  | { action: "dismiss"; reason: string }
  | {
    action: "map";
    role: Extract<TitleDisposition, { action: "map" }>["role"];
    source: DiscCatalogSource;
    label: string | null;
    target: MovieNamingItem;
    suggestedOutputName: string | null;
    requiresDistinctName: boolean;
  }
);

export interface DiscCatalogCompletionPreview {
  previewToken: string;
  completedRevisionId: string;
  expected: DiscCatalogExpected;
  archiveIds: readonly OriginalDiscArchiveId[];
  previousDispositions: readonly TitleDisposition[];
  movieTitles?: readonly MovieCatalogCompletionTitle[];
  catalogChanges: DiscCatalogChanges;
  mediaItems: readonly Pick<MediaItem, "id" | "parentId" | "kind" | "title" | "year" | "seasonNumber" | "episodeNumber">[];
  affectedSources: readonly {
    archiveId: OriginalDiscArchiveId;
    archiveRevision: string;
    checkpointDigest: string | null;
    selectionId: DiscSelectionId | null;
    sourceKey: string | null;
    targetId: MediaItemId | null;
    titleObservationId: string | null;
    bindingState: "mapped" | "needs_mapping_review" | null;
    archiveTitleNumber: number | null;
    chapterStart: number | null;
    chapterEnd: number | null;
    effectiveAngle: number | null;
    legacyLink: LegacyCatalogSelectionOutcome | null;
  }[];
  affectedBindings: readonly {
    archiveId: OriginalDiscArchiveId;
    before: ArchivePlaybackSnapshot;
    after: readonly (Pick<ArchivePlaybackBinding, "state" | "playback" | "proof" | "reasons" | "readinessReasons"> &
      Partial<Pick<ArchivePlaybackBinding, "mediaTitle" | "inspectedTitleNumber">> &
      { source: DiscCatalogSource; role: Extract<TitleDisposition, { action: "map" }>["role"] })[];
  }[];
  futureOutputs: readonly {
    source: DiscCatalogSource;
    role: Extract<TitleDisposition, { action: "map" }>["role"];
    titleNumber: number | null;
    relativePath: string | null;
    requiresDistinctName: boolean;
  }[];
  proposedRosterEntries: TmdbRosterSnapshot["entries"];
  affectedWork: readonly {
    id: string; discSelectionId: DiscSelectionId; status: string; outputPath: string;
  }[];
}

export interface TmdbRosterSnapshot {
  tvShowTmdbId: number;
  tmdbSeasonId?: number;
  seasonNumber: number;
  locale: string;
  fetchedAt: string;
  expiresAt: string;
  entries: readonly {
    entryId: string; tmdbEpisodeId: number; episodeNumber: number; title: string; order: number;
    runtimeMinutes?: number | null;
  }[];
}

export type TvPlacementEvidence =
  | { code: "BRIEF_SILENT_CLIP" }
  | { code: "DISC_LABEL_EPISODE_RANGE"; first: number; last: number }
  | { code: "TMDB_DVD_ORDER"; groupId: string; discNumber: number; order: number }
  | { code: "UNIQUE_EPISODE_RUNTIME" }
  | { code: "INSPECTED_TITLE_ORDER"; position: number }
  | { code: "EPISODE_RUNTIME"; inspectedSeconds: number; expectedSeconds: number }
  | { code: "OTHER_DISC_COVERAGE"; sources: readonly EpisodeSourceCoverage[] };

export type DiscCatalogProposal = DiscCatalogChanges & {
  placementEvidence?: {
    snapshotRef: string | null;
    status: "proposed" | "needs_review" | "unavailable";
    revision: string;
    questions: readonly { code: string; message: string; layoutTitleIds: readonly string[] }[];
    titles: Readonly<Record<string, readonly TvPlacementEvidence[]>>;
  };
};

export interface SeasonRoster {
  season: MediaItem;
  rosterRevision: string;
  episodes: readonly (MediaItem & {
    missingName: boolean;
    provider: { tmdbEpisodeId: number; snapshotRef: string } | null;
  })[];
}

export type DiscCatalogSaveResult = DiscCatalogState & { seasonId: MediaItemId | null };

export interface DiscCatalogReadAccess {
  readMovieSubject(state: DiscCatalogState): {
    selection: DiscCatalogChanges["subject"];
    ambiguousIds: MediaItemId[];
  };
  read(id: DiscRecordId): DiscCatalogState;
  readRevision(id: DiscRecordId, revisionId: string): DiscCatalogRevision | null;
  listCatalogHeads(): { id: DiscRecordId; updatedAt: Date }[];
  listCatalogAttention(): { id: DiscRecordId; title: string | null }[];
  listCompletedRevisions(id: DiscRecordId, filters: {
    revisionId?: string; legacySelectionId?: DiscSelectionId;
  }): { id: string; createdAt: Date }[];
  readMigrationHistory(revisionId: string): LegacyCatalogSelectionOutcome[];
  readRoster(seasonId: MediaItemId): SeasonRoster;
  readEpisodeCoverage(episodeIds: readonly MediaItemId[]): EpisodeSourceCoverage[];
  readLegacySelection(id: DiscSelectionId): LegacyCatalogSelectionOutcome | null;
}

export interface DiscCatalogAccess extends DiscCatalogReadAccess {
  save(input: SaveDiscCatalogInput): DiscCatalogSaveResult;
  previewCompletion(input: PreviewDiscCatalogInput): DiscCatalogCompletionPreview;
  reopen(input: {
    discRecordId: DiscRecordId; mutationKey: string; expected: DiscCatalogExpected;
    completedRevisionId: string; reason?: string;
  }): DiscCatalogState;
  recordProposal(input: DiscCatalogProposal): string;
  recordTmdbRosterSnapshot(snapshot: TmdbRosterSnapshot): string;
}


export type LegacyCatalogSelectionOutcome = {
  selectionId: DiscSelectionId;
  archiveId: OriginalDiscArchiveId;
  mediaItemId: MediaItemId;
} & (
  | { status: "historical"; reason: "superseded" | "inactive" | "deleted_before_staging" | "deleted_during_staging" }
  | {
    status: "unresolved";
    reason: "incomparable_fingerprint" | "layout_unavailable" | "unsupported_tv_chapters"
      | "unproved_main_feature" | "unproved_playback" | "invalid_media_hierarchy"
      | "conflicting_mapping" | "conflicting_subject" | "operator_catalog_exists" | "association_changed";
  }
  | {
    status: "linked"; mappingId: string;
    playback: { titleNumber: number; chapterStart: number; chapterEnd: number; effectiveAngle: 1; proofId: string };
  }
);

export interface LegacyCatalogMigrationUnit {
  key: string;
  revision: string;
  inputRevision?: string;
  completedRevisionId?: string | null;
  associationEpoch: number;
  sourceRevision: string;
  archiveIds: readonly OriginalDiscArchiveId[];
  discRecordId: DiscRecordId | null;
  association: "comparable_fingerprint" | "incomparable_fingerprint";
  selections: readonly LegacyCatalogSelectionOutcome[];
  unresolvedTitleIds: readonly string[];
  eligibility: readonly {
    archiveId: OriginalDiscArchiveId;
    legacyReview: string;
    legacyQueueSelectionIds: readonly DiscSelectionId[];
    replacement: "cataloging_incomplete" | "association_unresolved" | "archive_review_required" | "ready";
    readiness: ReturnType<typeof describeArchivePlaybackReadiness>;
    selectionResults: readonly {
      selectionId: DiscSelectionId;
      legacyEligible: boolean;
      replacement: "historical" | "unresolved" | "blocked" | "ready";
      bindingId: string | null;
      reasons: ArchivePlaybackSnapshot["readinessReasons"];
    }[];
  }[];
}

export interface LegacyCatalogMigrationAccess {
  plan(): LegacyCatalogMigrationUnit[];
  planWithProgress(): (LegacyCatalogMigrationUnit & { applied: boolean })[];
  apply(reviewed: Pick<LegacyCatalogMigrationUnit, "key" | "revision">): LegacyCatalogMigrationUnit;
}
