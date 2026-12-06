import { catalogLayout } from "./disc-catalog-layout.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { describeArchivePlaybackReadiness, type ArchivePlaybackSnapshot } from "../archive-playback.js";
import type {
  DiscCatalogKind, DiscCatalogSource, LegacyCatalogMigrationAccess,
  LegacyCatalogMigrationUnit, LegacyCatalogSelectionOutcome, TitleDisposition,
} from "../disc-catalog.js";
import { DiscCatalogError } from "../errors.js";
import type { DiscRecordId, DvdTitleDamageDecisionInspection, MediaItem, MediaItemId, OriginalDiscArchiveId } from "../types.js";
import { sourcesOverlap, unresolvedTitles } from "./disc-catalog-dispositions.js";
import { legacyArchiveLayout, legacyCatalogSourceRevision, readLegacyPlayback, readLegacyTitleEvidence } from "./disc-catalog-legacy-evidence.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import { insertCatalogRevision, readDiscCatalogLayout, readRevision } from "./disc-catalog-store.js";
import { readRetainedMediaHierarchy } from "./media-item-validation.js";
import { readDeletedLegacySelections } from "./legacy-catalog-history.js";
import { newId, requireRow } from "./persistence.js";
import {
  discCatalogIdentificationSubjects, discCatalogs, discRecords, discSelections,
  discSelectionSupersessions, legacyCatalogAssociation, legacyCatalogAssociationEpoch, legacyCatalogLayouts,
  legacyCatalogMigrationReceipts, legacyCatalogSelectionLinks, mediaItems, originalDiscArchives,
} from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Archive = typeof originalDiscArchives.$inferSelect;
type Selection = typeof discSelections.$inferSelect;
type UnresolvedReason = Extract<LegacyCatalogSelectionOutcome, { status: "unresolved" }>["reason"];
type Mapping = Extract<TitleDisposition, { action: "map" }>;
type Receipt = typeof legacyCatalogMigrationReceipts.$inferSelect;

function stagedProjectionMatches(
  reader: Reader, receipt: Receipt, archiveIds: readonly OriginalDiscArchiveId[], draftRevision: string | null,
) {
  if (receipt.stagedDraftRevision && receipt.stagedDraftRevision !== draftRevision) return false;
  const associations = reader.select().from(legacyCatalogAssociation)
    .where(inArray(legacyCatalogAssociation.archiveId, [...archiveIds])).all();
  if (associations.length !== archiveIds.length ||
    associations.some(({ discRecordId }) => discRecordId !== receipt.outcome.discRecordId)) return false;
  const links = reader.select().from(legacyCatalogSelectionLinks)
    .where(inArray(legacyCatalogSelectionLinks.archiveId, [...archiveIds])).all();
  const linkedRevision = receipt.stagedDraftRevision ?? receipt.outcome.completedRevisionId ?? null;
  if (links.some(({ outcome, catalogRevisionId }) =>
    catalogRevisionId !== (outcome.status === "linked" ? linkedRevision : null))) return false;
  const outcomes = links.map(({ outcome }) => outcome).sort((a, b) => a.selectionId.localeCompare(b.selectionId));
  return catalogDigest(outcomes) === catalogDigest(receipt.outcome.selections);
}

function legacyTarget(hierarchy: ReturnType<typeof readRetainedMediaHierarchy>, item: MediaItem, selection: Selection) {
  const { parentOf, allowsTvNumber } = hierarchy;
  const parent = parentOf(item);
  if (item.kind === "episode" && parent?.kind === "season") {
    const show = parentOf(parent);
    if (!show || show.kind !== "tv_show") return null;
    if (!allowsTvNumber(parent) || !allowsTvNumber(item)) return null;
    return { subjectId: show.id, kind: show.kind, role: "episode" as const, seasonId: parent.id };
  }
  if (item.kind === "movie" && item.parentId === null) {
    return {
      subjectId: item.id, kind: item.kind,
      role: selection.kind === "dvd_chapters" ? "other" as const : "main_feature" as const,
      seasonId: null,
    };
  }
  if (item.kind !== "trailer" && item.kind !== "bonus_feature" && item.kind !== "other") return null;
  const season = parent?.kind === "season" ? parent : null;
  const subject = season ? parentOf(season) : parent;
  if (!subject || (subject.kind !== "movie" && subject.kind !== "tv_show") || subject.parentId !== null) return null;
  if (season && !allowsTvNumber(season)) return null;
  return { subjectId: subject.id, kind: subject.kind, role: item.kind, seasonId: season?.id ?? null };
}

export function createLegacyCatalogMigrationAccess(
  database: Database, legacyQueueCondition: () => SQL | undefined,
  inspectTitleDamageDecision: (id: OriginalDiscArchiveId) => DvdTitleDamageDecisionInspection,
  readArchivePlayback: (id: OriginalDiscArchiveId, reader: Reader, discRecordId: DiscRecordId | null) => ArchivePlaybackSnapshot,
): LegacyCatalogMigrationAccess & {
  stagedSourcesCurrent(reader: Reader, receipt: LegacyCatalogMigrationUnit): boolean;
} {
  function buildPlan(reader: Reader, associationEpoch: number, options: {
    key?: string; archiveScope?: readonly OriginalDiscArchiveId[]; checkingStagedSources?: boolean;
  } = {}) {
    const { key: requestedKey, archiveScope, checkingStagedSources } = options;
    const evidence = reader.select().from(originalDiscArchives)
      .where(archiveScope ? inArray(originalDiscArchives.id, [...archiveScope]) : undefined)
      .orderBy(asc(originalDiscArchives.id)).all()
      .map((archive) => ({ archive, layout: legacyArchiveLayout(reader, archive) }));
    const groups = new Map<string, typeof evidence>();
    for (const member of evidence) {
      const group = member.layout?.fingerprint ?? member.archive.id;
      const grouped = groups.get(group) ?? [];
      grouped.push(member);
      groups.set(group, grouped);
    }
    return [...groups].flatMap(([group, members]) => {
      const key = catalogDigest(["legacy-disc-catalog", group]);
      if (requestedKey !== undefined && requestedKey !== key) return [];
      const fingerprint = members[0]?.layout?.fingerprint ?? null;
      const archives = members.map(({ archive }) => archive);
      const archiveIds = archives.map(({ id }) => id);
      const record = fingerprint ? reader.select().from(discRecords)
        .where(eq(discRecords.dvdMetadataFingerprint, fingerprint)).get() : undefined;
      const discRecordId = record?.id ?? (fingerprint ? `legacy-${catalogDigest(fingerprint)}` as DiscRecordId : null);
      const head = discRecordId ? reader.select().from(discCatalogs).where(eq(discCatalogs.discRecordId, discRecordId)).get() : undefined;
      const receipt = head?.draftRevision ? reader.select().from(legacyCatalogMigrationReceipts)
        .where(eq(legacyCatalogMigrationReceipts.stagedDraftRevision, head.draftRevision)).get() : undefined;
      const operatorCatalog = !!head && (!!head.completedRevisionId || (!!head.draftRevision && !receipt));
      const completedRevisionId = head?.completedRevisionId ?? null;
      const completed = discRecordId && completedRevisionId ? readRevision(reader, discRecordId, completedRevisionId) : null;
      const playbackByArchive = new Map(checkingStagedSources ? [] : archives.map(({ id }) => [
        id, readArchivePlayback(id, reader, completedRevisionId ? discRecordId : null),
      ]));
      const inspected = members.find(({ layout }) => layout?.titles.length)?.layout?.titles;
      const preferredLayout = discRecordId ? readDiscCatalogLayout(reader, discRecordId) : null;
      const layout = preferredLayout ?? (discRecordId && fingerprint && inspected
        ? catalogLayout(discRecordId, fingerprint, inspected) : null);
      const pinned = record ? reader.select().from(discCatalogIdentificationSubjects)
        .where(and(eq(discCatalogIdentificationSubjects.discRecordId, record.id),
          eq(discCatalogIdentificationSubjects.subjectRevision, record.identificationSubjectRevision))).get() : undefined;
      const subject = record?.identificationIdentity?.subject;
      const acceptedSubject = pinned?.mediaItemId ?? (subject?.source === "catalog" ? subject.id : completed?.subjectId ?? null);
      const byArchive = new Map<Archive["id"], typeof members[number]>(members.map((member) => [member.archive.id, member]));
      const rows = reader.select({
        selection: discSelections, item: mediaItems, replacedBy: discSelectionSupersessions.replacementDiscSelectionId,
        legacyQueued: sql<number>`case when ${legacyQueueCondition()} then 1 else 0 end`,
      })
        .from(discSelections).innerJoin(mediaItems, eq(mediaItems.id, discSelections.mediaItemId))
        .leftJoin(discSelectionSupersessions, eq(discSelections.id, discSelectionSupersessions.supersededDiscSelectionId))
        .where(inArray(discSelections.originalDiscArchiveId, archiveIds)).orderBy(asc(discSelections.id)).all();

      const hierarchy = readRetainedMediaHierarchy(reader, rows.flatMap(({ selection, item, replacedBy }) =>
        selection.isCatalogActive && !replacedBy && item.parentId ? [item.id] : []));
      const titleEvidence = readLegacyTitleEvidence(reader, rows.flatMap(({ selection, replacedBy }) =>
        selection.isCatalogActive && !replacedBy && selection.kind !== "main_feature" &&
          byArchive.get(selection.originalDiscArchiveId)?.layout?.originalInspection ? [selection.id] : []));
      const mappings = new Map<string, { value: Mapping; subjectId: MediaItemId; kind: DiscCatalogKind }>();
      const subjects = new Set<MediaItemId>();
      const outcomes = rows.map(({ selection, item, replacedBy }): LegacyCatalogSelectionOutcome => {
        const reference = { selectionId: selection.id, archiveId: selection.originalDiscArchiveId, mediaItemId: item.id };
        const unresolved = (reason: UnresolvedReason) => ({ ...reference, status: "unresolved" as const, reason });
        if (!selection.isCatalogActive || replacedBy) {
          return { ...reference, status: "historical", reason: replacedBy ? "superseded" : "inactive" };
        }
        if (!fingerprint || !discRecordId) return unresolved("incomparable_fingerprint");
        if (item.kind === "episode" && selection.kind === "dvd_chapters") return unresolved("unsupported_tv_chapters");
        const target = legacyTarget(hierarchy, item, selection);
        if (!target) return unresolved("invalid_media_hierarchy");
        if (target.kind === "tv_show" && selection.kind === "dvd_chapters") return unresolved("unsupported_tv_chapters");
        subjects.add(target.subjectId);
        if (operatorCatalog && !completedRevisionId) return unresolved("operator_catalog_exists");
        if (acceptedSubject && acceptedSubject !== target.subjectId) return unresolved("conflicting_subject");
        if (!layout) return unresolved("layout_unavailable");
        const member = byArchive.get(selection.originalDiscArchiveId);
        const original = member?.layout;
        const proof = original?.originalInspection ? readLegacyPlayback(
          reader, selection.originalDiscArchiveId, selection, original, inspectTitleDamageDecision, titleEvidence.get(selection.id),
        ) : null;
        if (!proof || !member) return unresolved(selection.kind === "main_feature" ? "unproved_main_feature" : "unproved_playback");
        const title = layout.titles.find((candidate) => candidate.number === proof.inspectedTitleNumber);
        const observed = original?.titles.find((candidate) => candidate.number === proof.inspectedTitleNumber);
        if (!title || !observed || title.chapters !== observed.chapters ||
          title.chapters !== proof.observedChapterCount || proof.playback.chapterEnd > title.chapters) return unresolved("unproved_playback");

        const { layoutTitleId } = title;
        if (operatorCatalog) {
          const binding = playbackByArchive.get(selection.originalDiscArchiveId)?.items.find(({ mapping, playback }) =>
            mapping.mediaItemId === item.id && mapping.source.layoutTitleId === layoutTitleId &&
            playback?.titleNumber === proof.playback.titleNumber && playback.effectiveAngle === proof.playback.effectiveAngle &&
            (playback.chapterStart ?? 1) === proof.playback.chapterStart &&
            (playback.chapterEnd ?? proof.observedChapterCount) === proof.playback.chapterEnd);
          return binding ? { ...reference, status: "linked", mappingId: binding.mapping.mappingId, playback: proof.playback }
            : unresolved("operator_catalog_exists");
        }
        const source: DiscCatalogSource = selection.kind === "dvd_chapters" ? {
          kind: "chapter_range", layoutTitleId, chapterStart: proof.playback.chapterStart, chapterEnd: proof.playback.chapterEnd,
        } : { kind: "whole_title", layoutTitleId };
        const mappingId = catalogDigest(["legacy-catalog-mapping", discRecordId, layoutTitleId, item.id,
          proof.playback.chapterStart, proof.playback.chapterEnd, proof.playback.effectiveAngle, proof.path]);
        const equivalent = mappings.get(mappingId);
        if (!equivalent || (equivalent.value.source.kind === "chapter_range" && source.kind === "whole_title")) {
          mappings.set(mappingId, {
            value: {
              action: "map", mappingId, role: target.role, source, mediaItemId: item.id, seasonId: target.seasonId,
              label: selection.label, evidence: { kind: "legacy" },
            },
            subjectId: target.subjectId, kind: target.kind,
          });
        }
        return { ...reference, status: "linked", mappingId, playback: proof.playback };
      });
      const conflicting = new Set<string>();
      const possible = [...mappings.values()];
      for (const [index, { value }] of possible.entries()) {
        for (const { value: other } of possible.slice(index + 1)) {
          if (sourcesOverlap(value.source, other.source) ||
            (value.role === "episode" && other.role === "episode" && value.mediaItemId === other.mediaItemId)) {
            conflicting.add(value.mappingId);
            conflicting.add(other.mappingId);
          }
        }
      }
      const conflictReason = !acceptedSubject && subjects.size > 1 ? "conflicting_subject" : null;
      const liveIds = new Set(rows.map(({ selection }) => selection.id));
      const deletedReceipts = readDeletedLegacySelections(reader, archiveIds);
      const deleted = new Map(deletedReceipts.map(({ id, originalDiscArchiveId, mediaItemId }): [Selection["id"], LegacyCatalogSelectionOutcome] =>
        [id, { selectionId: id, archiveId: originalDiscArchiveId, mediaItemId, status: "historical", reason: "deleted_before_staging" }]));
      const stagedLinks = reader.select({ outcome: legacyCatalogSelectionLinks.outcome }).from(legacyCatalogSelectionLinks)
        .where(inArray(legacyCatalogSelectionLinks.archiveId, archiveIds)).all();
      for (const { outcome } of stagedLinks) {
        const { selectionId, archiveId, mediaItemId } = outcome;
        const reason = outcome.status === "historical" && outcome.reason === "deleted_before_staging"
          ? outcome.reason : "deleted_during_staging";
        deleted.set(selectionId, { selectionId, archiveId, mediaItemId, status: "historical", reason });
      }
      for (const id of liveIds) deleted.delete(id);
      const selections = [...outcomes.map((outcome): LegacyCatalogSelectionOutcome => {
        if (outcome.status !== "linked" || (!conflictReason && !conflicting.has(outcome.mappingId))) return outcome;
        const { selectionId, archiveId, mediaItemId } = outcome;
        return { selectionId, archiveId, mediaItemId, status: "unresolved", reason: conflictReason ?? "conflicting_mapping" };
      }), ...deleted.values()].sort((a, b) => a.selectionId.localeCompare(b.selectionId));
      const keptIds = new Set(selections.flatMap((outcome) => outcome.status === "linked" ? [outcome.mappingId] : []));
      const kept = possible.filter(({ value }) => keptIds.has(value.mappingId));
      const dispositions = kept.map(({ value }) => value);
      const unresolvedTitleIds = unresolvedTitles(layout, completed?.dispositions ?? dispositions);
      const sourceRevision = catalogDigest([
        legacyCatalogSourceRevision(reader, archiveIds), layout, members, rows, [...titleEvidence], outcomes, deletedReceipts, selections,
      ]);
      const eligibility = archives.flatMap((archive): LegacyCatalogMigrationUnit["eligibility"] => {
        const playback = playbackByArchive.get(archive.id);
        if (!playback) return [];
        const readiness = describeArchivePlaybackReadiness(playback);
        const legacyQueueSelectionIds = rows.flatMap(({ legacyQueued, selection }) =>
          legacyQueued && selection.originalDiscArchiveId === archive.id ? [selection.id] : []);
        const selectionResults = selections.filter(({ archiveId }) => archiveId === archive.id).map((selection) => {
          const binding = selection.status === "linked" ? playback.items.find(({ mapping }) => mapping.mappingId === selection.mappingId) : undefined;
          const reasons = [...(binding?.readinessReasons ?? readiness.reasons), ...readiness.admissionReasons];
          return {
            selectionId: selection.selectionId,
            legacyEligible: legacyQueueSelectionIds.includes(selection.selectionId),
            replacement: selection.status === "linked"
              ? binding && reasons.length === 0 ? "ready" as const : "blocked" as const
              : selection.status,
            bindingId: binding?.id ?? null,
            reasons,
          };
        });
        return [{ archiveId: archive.id, legacyReview: archive.catalogReviewOutcome, legacyQueueSelectionIds,
          replacement: !discRecordId ? "association_unresolved" : !completedRevisionId ? "cataloging_incomplete"
            : readiness.state === "ready" ? "ready" : "archive_review_required",
          readiness, selectionResults }];
      });
      const inputRevision = catalogDigest([key, sourceRevision, completedRevisionId, operatorCatalog && head?.draftRevision,
        record?.identificationSubjectRevision ?? 0, completed, [...playbackByArchive]]);
      const latest = checkingStagedSources ? undefined : reader.select().from(legacyCatalogMigrationReceipts)
        .where(eq(legacyCatalogMigrationReceipts.key, key)).orderBy(desc(sql`rowid`)).limit(1).get();
      const applied = latest?.outcome.inputRevision === inputRevision &&
        stagedProjectionMatches(reader, latest, archiveIds, head?.draftRevision ?? null);
      const entry: LegacyCatalogMigrationUnit = {
        key, inputRevision, completedRevisionId,
        revision: applied ? latest.revision : catalogDigest([inputRevision, latest?.revision ?? null]),
        associationEpoch, sourceRevision,
        archiveIds,
        discRecordId,
        association: fingerprint ? "comparable_fingerprint" : "incomparable_fingerprint",
        selections,
        unresolvedTitleIds,
        eligibility,
      };
      return [{ entry, fingerprint, record, head, receipt, layout, kept, applied }];
    });
  }

  const readAssociationEpoch = (reader: Reader) => requireRow(
    reader.select().from(legacyCatalogAssociationEpoch).where(eq(legacyCatalogAssociationEpoch.id, 1)).get(),
    "legacy migration association epoch", "1",
  ).revision;
  const findReceipt = (reader: Reader, key: string, revision: string) => reader.select().from(legacyCatalogMigrationReceipts)
    .where(and(eq(legacyCatalogMigrationReceipts.key, key), eq(legacyCatalogMigrationReceipts.revision, revision))).get();
  return {
    stagedSourcesCurrent(reader, receipt) {
      const epoch = readAssociationEpoch(reader);
      const scope = epoch === receipt.associationEpoch ? receipt.archiveIds : undefined;
      const [current] = buildPlan(reader, epoch, { archiveScope: scope, key: receipt.key, checkingStagedSources: true });
      return current?.entry.sourceRevision === receipt.sourceRevision;
    },
    plan: () => database.transaction((transaction) => buildPlan(transaction, readAssociationEpoch(transaction)).map(({ entry }) => entry)),
    planWithProgress: () => database.transaction((transaction) =>
      buildPlan(transaction, readAssociationEpoch(transaction)).map(({ entry, applied }) => ({
        ...entry, applied,
      }))),
    apply(reviewed) {
      const { key, revision: expectedRevision } = reviewed;
      return database.transaction((transaction) => {
        const prior = findReceipt(transaction, key, expectedRevision);
        if (prior) return prior.outcome;
        const currentEpoch = readAssociationEpoch(transaction);
        const [unit] = buildPlan(transaction, currentEpoch, { key });
        if (unit?.entry.revision !== expectedRevision) {
          throw new DiscCatalogError("STALE_CATALOG_REVISION", "Legacy Cataloging evidence changed. Review a new migration plan.",
            { key, currentRevision: unit?.entry.revision ?? null });
        }
        const { entry, fingerprint, record, head, receipt, layout, kept } = unit;
        const { discRecordId } = entry;
        const timestamp = new Date();
        let stagedDraftRevision: string | null = null;
        if (discRecordId && fingerprint) {
          if (!record) transaction.insert(discRecords).values({ id: discRecordId, dvdMetadataFingerprint: fingerprint, createdAt: timestamp }).run();
          if (layout && !readDiscCatalogLayout(transaction, discRecordId)) {
            transaction.insert(legacyCatalogLayouts).values({ discRecordId, value: layout }).onConflictDoNothing().run();
          }
          const first = kept[0];
          if (layout && first) {
            stagedDraftRevision = newId();
            insertCatalogRevision(transaction, discRecordId, {
              id: stagedDraftRevision, previousRevisionId: head?.draftRevision ?? null,
              kind: first.kind, subjectId: first.subjectId,
              identificationRevision: String(record?.identificationSubjectRevision ?? 0),
              identifiedSeasonNumber: record?.identificationIdentity?.seasonNumber ?? null,
              layoutRevision: layout.revision, dispositions: kept.map(({ value }) => value), reviewRequiredDispositions: [],
            }, false, timestamp);
            transaction.insert(discCatalogs).values({ discRecordId, draftRevision: stagedDraftRevision })
              .onConflictDoUpdate({ target: discCatalogs.discRecordId, set: { draftRevision: stagedDraftRevision } }).run();
          } else if (receipt && !head?.completedRevisionId) {
            transaction.update(discCatalogs).set({ draftRevision: null }).where(eq(discCatalogs.discRecordId, discRecordId)).run();
          }
        }
        const previousAssociations = transaction.select({
          discRecordId: legacyCatalogAssociation.discRecordId, archiveId: legacyCatalogAssociation.archiveId,
        }).from(legacyCatalogAssociation).where(inArray(legacyCatalogAssociation.archiveId, [...entry.archiveIds])).all();
        const movedFrom = new Map<DiscRecordId, Set<OriginalDiscArchiveId>>();
        for (const previous of previousAssociations) {
          if (!previous.discRecordId || previous.discRecordId === discRecordId) continue;
          const moved = movedFrom.get(previous.discRecordId) ?? new Set<OriginalDiscArchiveId>();
          moved.add(previous.archiveId);
          movedFrom.set(previous.discRecordId, moved);
        }
        for (const [previousId, moved] of movedFrom) {
          const staged = transaction.select({
            revision: discCatalogs.draftRevision,
            archives: legacyCatalogMigrationReceipts.outcome,
          }).from(discCatalogs)
            .innerJoin(legacyCatalogMigrationReceipts, eq(legacyCatalogMigrationReceipts.stagedDraftRevision, discCatalogs.draftRevision))
            .where(eq(discCatalogs.discRecordId, previousId)).get();
          if (!staged?.revision || !staged.archives.archiveIds.some((archiveId) => moved.has(archiveId))) continue;
          transaction.update(discCatalogs).set({ draftRevision: null }).where(eq(discCatalogs.discRecordId, previousId)).run();
          const links = transaction.select().from(legacyCatalogSelectionLinks)
            .where(eq(legacyCatalogSelectionLinks.catalogRevisionId, staged.revision)).all();
          for (const link of links) {
            const { selectionId, mediaItemId, archiveId } = link.outcome;
            transaction.update(legacyCatalogSelectionLinks).set({
              catalogRevisionId: null,
              outcome: { selectionId, mediaItemId, archiveId, status: "unresolved", reason: "association_changed" },
            }).where(eq(legacyCatalogSelectionLinks.selectionId, selectionId)).run();
          }
        }
        for (const archiveId of entry.archiveIds) {
          transaction.insert(legacyCatalogAssociation).values({ archiveId, discRecordId })
            .onConflictDoUpdate({ target: legacyCatalogAssociation.archiveId, set: { discRecordId } }).run();
        }
        for (const outcome of entry.selections) {
          const catalogRevisionId = outcome.status === "linked" ? stagedDraftRevision ?? head?.completedRevisionId ?? null : null;
          transaction.insert(legacyCatalogSelectionLinks).values({
            selectionId: outcome.selectionId, archiveId: outcome.archiveId, catalogRevisionId, outcome,
          }).onConflictDoUpdate({ target: legacyCatalogSelectionLinks.selectionId, set: { catalogRevisionId, outcome } }).run();
        }
        transaction.insert(legacyCatalogMigrationReceipts).values({
          key, revision: expectedRevision, outcome: entry, stagedDraftRevision,
        }).run();
        return entry;
      }, { behavior: "immediate" });
    },
  };
}
