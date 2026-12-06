import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { ArchiveEncodingSource, ArchivePlaybackPath, CatalogMapping } from "../archive-playback.js";
import { ArchiveReviewCompletionError, type ArchiveReviewCompletionRequest } from "../archive-review-completion.js";
import { canonicalJson } from "../canonical-json.js";
import { isEncodeJobSafelyTerminal } from "../corrected-encode-readiness.js";
import { encodeRequeueRevision } from "../encode-requeue-preview.js";
import { encodingProfileQueueBlockingReasons } from "../encoding-profile-eligibility.js";
import { DomainInvariantError, RecordNotFoundError } from "../errors.js";
import type { DiscSelectionSourceIdentityInput } from "../disc-selection-source-identity.js";
import type { CorrectedEncodeReplacementPlan, DiscSelectionId, EncodeJob, EncodeJobId, OriginalDiscArchiveId } from "../types.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import { runKeyedWrite } from "./keyed-write.js";
import { requireRow } from "./persistence.js";
import { archivePlaybackHistory, discCatalogDispositions, discSelections, discSelectionSupersessions, encodeJobs, encodingProfiles, legacyCatalogSelectionLinks, originalDiscArchives } from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Archive = typeof originalDiscArchives.$inferSelect;
type Source = ArchiveEncodingSource & {
  ambiguousSelectionBindings: ReadonlySet<string>;
  selectionSourcesByBinding: ReadonlyMap<string, { sourceIdentity: DiscSelectionSourceIdentityInput; chapterCount: number }>;
};
type Profile = typeof encodingProfiles.$inferSelect;

const reason = (code: string, message: string) => ({ code, message });
const planChanged = reason("STALE_ARCHIVE_REVIEW", "The reviewed replacement plan changed. Preview the current plan again.");
const incomplete = reason("CATALOGING_INCOMPLETE", "Complete the Disc Catalog before confirming legacy source review.");
const unproved = reason("PLAYBACK_BINDING_UNRESOLVED", "The current Disc Catalog needs a proved playback binding on this saved source.");
const unavailable = reason("LEGACY_SOURCE_REVIEW_UNAVAILABLE", "This source requires a different Archive Review decision.");

function encodingProfileEvidence(profile: Profile) {
  const { id, key, version, displayName, isActive, mediaDomain, settings } = profile;
  return { id, key, version, displayName, isActive, mediaDomain, settings };
}

function jobReceipt(job: EncodeJob) {
  const { id, predecessorEncodeJobId, discSelectionId, catalogBinding, encodingProfileId, outputPath,
    status, priority, replaceExistingOutput } = job;
  return { id, predecessorEncodeJobId, discSelectionId, catalogBinding, encodingProfileId, outputPath,
    status, priority, replaceExistingOutput };
}

export function createArchiveReviewCompletionStore<Validated>(database: Database, deps: {
  readSource(id: OriginalDiscArchiveId, reader: Reader): Source;
  readCorrectionPlans(id: OriginalDiscArchiveId, predecessors: readonly EncodeJobId[]): CorrectedEncodeReplacementPlan[];
  validateReplacement(reader: Reader, input: ArchiveReviewCompletionRequest["replacementEncodes"][number], job: EncodeJob): Validated;
  confirm(transaction: Transaction, archive: Archive, source: ReturnType<typeof proveSource>, timestamp: Date): Archive;
  queue(transaction: Transaction, archive: Archive, source: ReturnType<typeof proveSource>,
    candidates: ReturnType<typeof planReplacements<Validated>>, timestamp: Date): EncodeJob[];
  readFailedReservations(id: OriginalDiscArchiveId): { encodeJobId: EncodeJobId; outputPath: string }[];
  releaseFailedReservations(id: OriginalDiscArchiveId, timestamp: Date): void;
}) {
  function readSource(reader: Reader, id: OriginalDiscArchiveId) {
    const archive = requireRow(reader.select().from(originalDiscArchives).where(eq(originalDiscArchives.id, id)).get(),
      "original disc archive", id);
    return { archive, ...proveSource(archive, deps.readSource(id, reader)) };
  }

  function choicesFor(reader: Reader, id: OriginalDiscArchiveId, source: ReturnType<typeof proveSource>, rows: readonly PredecessorRow[]) {
    if (rows.length === 0) return [];
    return readChoices(reader, id, source, rows, deps.readCorrectionPlans(id, rows.map(({ job }) => job.id)));
  }

  function read(id: OriginalDiscArchiveId, after?: EncodeJobId, limit = 20) {
    const source = readSource(database, id);
    const actionable = source.confirmReasons.length === 0 || source.queueReasons.length === 0;
    const rows = actionable ? readPredecessors(database, id, source.expected.completedRevisionId!, { after, limit: limit + 1 }) : [];
    const page = rows.slice(0, limit);
    const replacementChoices = choicesFor(database, id, source, page);
    const nextPredecessorId = rows.length > limit ? page.at(-1)!.job.id : null;
    return {
      playback: source.playback,
      bindings: source.bindings,
      replacementChoices,
      nextPredecessorId,
      profiles: readProfiles(database, replacementChoices),
      actions: [
        { action: "confirm_legacy_review" as const, available: source.confirmReasons.length === 0, reasons: source.confirmReasons },
        { action: "queue_replacements" as const, available: source.queueReasons.length === 0, requiresSelection: true, reasons: source.queueReasons },
      ],
    };
  }

  function prepare(reader: Reader, id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest) {
    const source = readSource(reader, id);
    const { expected, archive, bindings } = source;
    const affectedIds = { originalDiscArchiveId: id };
    const fail = (code: ArchiveReviewCompletionError["code"], reasons: readonly ReturnType<typeof reason>[]): never => {
      throw new ArchiveReviewCompletionError(code, { current: expected, affectedIds, reasons });
    };
    if (request.expected.completedRevisionId !== expected.completedRevisionId) {
      fail("STALE_CATALOG_REVISION", [reason("STALE_CATALOG_REVISION", "The completed Disc Catalog changed. Preview this decision again.")]);
    }
    if (canonicalJson(request.expected) !== canonicalJson(expected)) fail("STALE_ARCHIVE_REVIEW", [planChanged]);
    const confirming = request.action === "confirm_legacy_review";
    let blockingReasons = confirming ? source.confirmReasons : source.queueReasons;
    let candidates: ReturnType<typeof planReplacements<Validated>> = [];
    if (blockingReasons.length === 0) {
      try {
        const predecessors = request.replacementEncodes.map(({ predecessorEncodeJobId }) => predecessorEncodeJobId);
        const rows = readPredecessors(reader, id, expected.completedRevisionId!, { predecessors });
        const choices = choicesFor(reader, id, source, rows);
        candidates = planReplacements(reader, request, choices, expected.completedRevisionId!, deps.validateReplacement);
      } catch (error) {
        if (!(error instanceof DomainInvariantError) && !(error instanceof RecordNotFoundError)) throw error;
        blockingReasons = [reason("CORRECTED_REPLACEMENT_REJECTED", error.message)];
      }
    }
    const transferred = new Set(candidates.filter(({ reviewed }) => reviewed.reservation === "transfer")
      .map(({ reviewed }) => reviewed.predecessorEncodeJobId));
    const effects = {
      reviewOutcome: confirming ? "reviewed_with_selections" as const : archive.catalogReviewOutcome,
      confirmedBindings: confirming ? bindings : [],
      replacementEncodes: candidates.map(({ reviewed }) => reviewed),
      failedOutputReservationsToRelease: confirming && blockingReasons.length === 0 ? deps.readFailedReservations(id)
        .filter(({ encodeJobId }) => !transferred.has(encodeJobId)) : [],
    };
    const previewToken = blockingReasons.length > 0 ? null
      : catalogDigest(["archive-review-completion-v1", id, request, effects]);
    return { source, candidates, preview: {
      schemaVersion: 1 as const, originalDiscArchiveId: id, action: request.action, expected, affectedIds,
      previewToken, blockingReasons, requiresAcknowledgement: previewToken !== null, effects,
    } };
  }

  return {
    read,
    preview(id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest, validateDestinations: () => void) {
      return database.transaction((reader) => {
        validateDestinations();
        return prepare(reader, id, request).preview;
      });
    },
    commit(id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest, mutationKey: string, previewToken: string,
      validateDestinations: () => void) {
      return runKeyedWrite(database, mutationKey, `archive_review.${request.action}`, { originalDiscArchiveId: id, request, previewToken },
        (transaction, timestamp) => {
          validateDestinations();
          const { source, candidates, preview } = prepare(transaction, id, request);
          if (preview.previewToken !== previewToken) {
            const reasons = preview.blockingReasons.length ? preview.blockingReasons : [planChanged];
            throw new ArchiveReviewCompletionError(preview.blockingReasons.length ? "ARCHIVE_REVIEW_COMPLETION_REJECTED" : "STALE_ARCHIVE_REVIEW",
              { current: preview.expected, affectedIds: preview.affectedIds, reasons });
          }
          const confirming = request.action === "confirm_legacy_review";
          const archive = confirming ? deps.confirm(transaction, source.archive, source, timestamp) : source.archive;
          const jobs = deps.queue(transaction, archive, source, candidates, timestamp);
          if (confirming) deps.releaseFailedReservations(id, timestamp);
          return {
            schemaVersion: 1 as const, originalDiscArchiveId: id, action: request.action, affectedIds: preview.affectedIds,
            review: { outcome: archive.catalogReviewOutcome, revision: archive.updatedAt.toISOString(),
              reviewedAt: archive.catalogReviewedAt?.toISOString() ?? null },
            confirmedBindings: preview.effects.confirmedBindings,
            replacementEncodeJobs: jobs.map(jobReceipt),
          };
        });
    },
  };
}

function proveSource(archive: Archive, { playback, selectionIdsByBinding, ambiguousSelectionBindings, selectionSourcesByBinding }: Source) {
  const { expected } = playback;
  const bindings = playback.items.flatMap((binding) => {
    const { id, mapping, mediaTitle, playback: path, proof } = binding;
    if (!path || proof?.kind !== "original_full_copy" || ambiguousSelectionBindings.has(id)) return [];
    return [{ bindingId: id, mapping, mediaTitle, playback: path, proof,
      replacementDiscSelectionId: selectionIdsByBinding.get(id) ?? null }];
  });
  const retiredSource = playback.readinessReasons.find(({ code }) => code === "REARCHIVE_SOURCE_SUPERSEDED");
  const commonReasons = playback.admissionReasons.length > 0 ? [...playback.admissionReasons]
    : retiredSource ? [retiredSource]
    : archive.legacyCutoverPending || archive.rearchiveSourceArchiveId !== null ? [unavailable]
    : expected.completedRevisionId === null ? [incomplete]
    : bindings.length === 0 ? [unproved] : [];
  const confirmReasons = commonReasons.length > 0 ? commonReasons
    : archive.catalogReviewOutcome === "needs_review" && archive.catalogReviewedAt === null ? [] : [unavailable];
  const queueReasons = commonReasons.length > 0 ? commonReasons
    : archive.catalogReviewOutcome === "reviewed_with_selections" && archive.catalogReviewedAt !== null ? []
    : [reason("ARCHIVE_REVIEW_REQUIRED", "Confirm legacy source review before requesting separate corrected replacements.")];
  return { playback, expected, bindings, selectionSourcesByBinding, confirmReasons, queueReasons };
}

type Binding = ReturnType<typeof proveSource>["bindings"][number] & { replacementDiscSelectionId: DiscSelectionId | null };
type Choice = Binding & Omit<CorrectedEncodeReplacementPlan, "replacementDiscSelectionId" | "releasesFailedOutputReservation">;

const replacementJob = alias(encodeJobs, "current_corrected_replacement");

function readPredecessors(reader: Reader, id: OriginalDiscArchiveId, currentRevision: string,
  query: { after?: EncodeJobId; limit: number } | { predecessors: readonly EncodeJobId[] },
) {
  if ("predecessors" in query && query.predecessors.length === 0) return [];
  const select = reader.select({ job: encodeJobs, selection: discSelections, legacy: legacyCatalogSelectionLinks })
    .from(encodeJobs).innerJoin(discSelections, eq(discSelections.id, encodeJobs.discSelectionId))
    .leftJoin(replacementJob, eq(replacementJob.predecessorEncodeJobId, encodeJobs.id))
    .leftJoin(legacyCatalogSelectionLinks, and(eq(legacyCatalogSelectionLinks.selectionId, discSelections.id),
      eq(legacyCatalogSelectionLinks.archiveId, id)))
    .where(and(eq(discSelections.originalDiscArchiveId, id), isNull(replacementJob.id),
      or(sql`json_extract(${encodeJobs.catalogBinding}, '$.completedRevisionId') <> ${currentRevision}`,
        and(isNull(encodeJobs.catalogBinding), sql`json_extract(${legacyCatalogSelectionLinks.outcome}, '$.status') = 'linked'`,
          sql`${legacyCatalogSelectionLinks.catalogRevisionId} <> ${currentRevision}`),
        sql`exists (select 1 from ${discSelectionSupersessions} where ${discSelectionSupersessions.supersededDiscSelectionId} = ${discSelections.id})`),
      "predecessors" in query ? inArray(encodeJobs.id, [...query.predecessors])
        : query.after ? gt(encodeJobs.id, query.after) : undefined))
    .orderBy(asc(encodeJobs.id));
  return "limit" in query ? select.limit(query.limit).all() : select.all();
}

type PredecessorRow = ReturnType<typeof readPredecessors>[number];
type Assignment = {
  mapping: Pick<CatalogMapping, "mappingId" | "mediaItemId" | "role">;
  playback: Pick<ArchivePlaybackPath, "titleNumber" | "chapterStart" | "chapterEnd" | "effectiveAngle">;
  proofId: string;
};

function samePath(a: Assignment["playback"], b: Assignment["playback"], chapterCount: number) {
  return a.titleNumber === b.titleNumber && a.effectiveAngle === b.effectiveAngle &&
    (a.chapterStart ?? 1) === (b.chapterStart ?? 1) && (a.chapterEnd ?? chapterCount) === (b.chapterEnd ?? chapterCount);
}

function readChoices(reader: Reader, id: OriginalDiscArchiveId, source: ReturnType<typeof proveSource>,
  rows: readonly PredecessorRow[], plans: readonly CorrectedEncodeReplacementPlan[],
): Choice[] {
  const choices: Choice[] = plans.flatMap((plan) => source.bindings.filter((binding) =>
    binding.replacementDiscSelectionId === plan.replacementDiscSelectionId).map((binding) => ({ ...plan, ...binding })));
  const legacyPredecessors = new Set(plans.map(({ predecessorEncodeJobId }) => predecessorEncodeJobId));
  const usable = rows.flatMap((row) => {
    const revision = row.job.catalogBinding?.completedRevisionId ?? row.legacy?.catalogRevisionId;
    return !legacyPredecessors.has(row.job.id) && revision && revision !== source.expected.completedRevisionId
      ? [{ row, revision }] : [];
  });
  const bindingIds = [...new Set(usable.flatMap(({ row }) => row.job.catalogBinding ? [row.job.catalogBinding.bindingId] : []))];
  const history = bindingIds.length === 0 ? [] : reader.select({ value: archivePlaybackHistory.value }).from(archivePlaybackHistory)
    .where(and(eq(archivePlaybackHistory.archiveId, id),
      sql`json_extract(${archivePlaybackHistory.value}, '$.binding.id') in (select value from json_each(${JSON.stringify(bindingIds)}))`))
    .groupBy(sql`json_extract(${archivePlaybackHistory.value}, '$.binding.id')`).all();
  const historyById = new Map(history.map(({ value }) => [value.binding.id, value.binding]));
  const priorMappings = readPriorMappings(reader, [...new Set(usable.map(({ revision }) => revision))]);
  for (const { row, revision } of usable) {
    const { job, selection } = row;
    const previousMappings = priorMappings.get(revision) ?? [];
    const catalogBinding = job.catalogBinding;
    const priorBinding = catalogBinding ? historyById.get(catalogBinding.bindingId) : undefined;
    const previous = priorBinding?.playback && priorBinding.proof?.kind === "original_full_copy"
      ? { mapping: priorBinding.mapping, playback: priorBinding.playback, proofId: priorBinding.proof.id }
      : catalogBinding ? null : migratedAssignment(row, previousMappings);
    if (!previous || previous.mapping.mediaItemId !== selection.mediaItemId) continue;
    const pathMatches = (prior: Assignment, binding: Binding) => prior.proofId === binding.proof.id && samePath(
      prior.playback, binding.playback, source.selectionSourcesByBinding.get(binding.bindingId)!.chapterCount,
    );
    const originalStillMapped = source.playback.items.some((binding) => {
      if (binding.mapping.mediaItemId !== previous.mapping.mediaItemId || binding.mapping.role !== previous.mapping.role) return false;
      const chapterCount = source.selectionSourcesByBinding.get(binding.id)?.chapterCount;
      return binding.playback && binding.proof && chapterCount !== undefined
        ? binding.proof.id === previous.proofId && samePath(previous.playback, binding.playback, chapterCount)
        : binding.mapping.mappingId === previous.mapping.mappingId;
    });
    if (originalStillMapped) continue;
    for (const binding of source.bindings) {
      if (binding.proof.id !== previous.proofId || binding.mapping.role !== previous.mapping.role ||
        (binding.mapping.mediaItemId !== previous.mapping.mediaItemId && !pathMatches(previous, binding)) ||
        previousMappings.some((prior) => sameCatalogMapping(prior, binding.mapping,
          source.selectionSourcesByBinding.get(binding.bindingId)!.chapterCount))) continue;
      choices.push({ ...binding, predecessorEncodeJobId: job.id, proposedEncodingProfileId: job.encodingProfileId,
        proposedOutputPath: job.outputPath, predecessorStatus: job.status, predecessorReady: isEncodeJobSafelyTerminal(job) });
    }
  }
  return choices;
}

function sameCatalogMapping(a: CatalogMapping, b: CatalogMapping, chapterCount: number) {
  if (a.mediaItemId !== b.mediaItemId || a.role !== b.role || a.source.layoutTitleId !== b.source.layoutTitleId) return false;
  const range = (source: CatalogMapping["source"]) => source.kind === "whole_title"
    ? [1, chapterCount] : [source.chapterStart, source.chapterEnd];
  const [start, end] = range(a.source);
  const [otherStart, otherEnd] = range(b.source);
  return start === otherStart && end === otherEnd;
}

function readPriorMappings(reader: Reader, revisions: readonly string[]) {
  const byRevision = new Map<string, CatalogMapping[]>();
  if (!revisions.length) return byRevision;
  const rows = reader.select({ revision: discCatalogDispositions.revisionId, mapping: discCatalogDispositions.value })
    .from(discCatalogDispositions).where(inArray(discCatalogDispositions.revisionId, [...revisions])).all();
  for (const { revision, mapping } of rows) {
    if (mapping.action !== "map") continue;
    const entries = byRevision.get(revision);
    if (entries) entries.push(mapping);
    else byRevision.set(revision, [mapping]);
  }
  return byRevision;
}

function migratedAssignment({ legacy, selection }: PredecessorRow, previousMappings: readonly CatalogMapping[]): Assignment | null {
  const outcome = legacy?.outcome;
  if (outcome?.status !== "linked" || outcome.mediaItemId !== selection.mediaItemId) return null;
  const mapping = previousMappings.find((item) => item.mappingId === outcome.mappingId && item.mediaItemId === selection.mediaItemId);
  return mapping ? { mapping, playback: outcome.playback, proofId: outcome.playback.proofId } : null;
}

function readProfiles(reader: Reader, choices: readonly Choice[]) {
  if (choices.length === 0) return [];
  const priorIds = [...new Set(choices.map(({ proposedEncodingProfileId }) => proposedEncodingProfileId))];
  const profiles = (condition: ReturnType<typeof eq> | ReturnType<typeof inArray>) => reader.select().from(encodingProfiles)
    .where(and(eq(encodingProfiles.mediaDomain, "dvd_video"), condition))
    .orderBy(asc(encodingProfiles.displayName), asc(encodingProfiles.version), asc(encodingProfiles.id));
  const alternatives = profiles(eq(encodingProfiles.isActive, true)).limit(100).all();
  const prior = profiles(inArray(encodingProfiles.id, priorIds)).all();
  return [...new Map([...prior, ...alternatives].map((profile) => [profile.id, profile])).values()]
    .filter((profile) => encodingProfileQueueBlockingReasons({ ...profile, isActive: true }).length === 0)
    .map(({ id, displayName, version, isActive }) => ({ id, displayName, version, isActive }));
}

function planReplacements<Validated>(reader: Reader, request: ArchiveReviewCompletionRequest,
  choices: ReturnType<typeof readChoices>, completedRevisionId: string,
  validateReplacement: (reader: Reader, input: ArchiveReviewCompletionRequest["replacementEncodes"][number], job: EncodeJob) => Validated,
) {
  const predecessors = new Set<string>();
  const destinations = new Set<string>();
  const byPredecessorAndBinding = new Map(choices.map((choice) =>
    [`${choice.predecessorEncodeJobId}:${choice.bindingId}`, choice]));
  return request.replacementEncodes.map((input) => {
    if (predecessors.has(input.predecessorEncodeJobId) || destinations.has(input.outputPath)) {
      throw new DomainInvariantError("Each corrected replacement needs a distinct predecessor and destination.");
    }
    predecessors.add(input.predecessorEncodeJobId);
    destinations.add(input.outputPath);
    const choice = byPredecessorAndBinding.get(`${input.predecessorEncodeJobId}:${input.bindingId}`);
    if (choice === undefined) throw new DomainInvariantError("Select a predecessor and its current proved replacement binding.");
    const predecessor = requireRow(reader.select().from(encodeJobs).where(eq(encodeJobs.id, input.predecessorEncodeJobId)).get(),
      "encode job", input.predecessorEncodeJobId);
    const sameDestination = input.outputPath === predecessor.outputPath;
    if (sameDestination && (predecessor.status === "queued" || predecessor.status === "running")) {
      throw new DomainInvariantError("The predecessor still requires this destination. Wait for it to settle or choose another output path.");
    }
    const validated = validateReplacement(reader, input, predecessor);
    const profile = requireRow(reader.select().from(encodingProfiles).where(eq(encodingProfiles.id, input.encodingProfileId)).get(),
      "encoding profile", input.encodingProfileId);
    const usingPriorProfile = profile.id === predecessor.encodingProfileId;
    if (encodingProfileQueueBlockingReasons({ ...profile, isActive: usingPriorProfile || profile.isActive }).length > 0) {
      throw new DomainInvariantError("Select a prior or active DVD video Encoding Profile with supported settings.");
    }
    const replacesExistingOutput = sameDestination && (predecessor.status === "completed" || predecessor.replaceExistingOutput);
    const reviewed = {
      ...input, priority: input.priority ?? predecessor.priority, completedRevisionId,
      predecessorStatus: choice.predecessorStatus, predecessorReady: choice.predecessorReady,
      predecessorRevision: encodeRequeueRevision(predecessor),
      predecessorOutputPath: predecessor.outputPath,
      replacementDiscSelectionId: choice.replacementDiscSelectionId,
      playback: choice.playback, proof: choice.proof, mediaTitle: choice.mediaTitle,
      profile: encodingProfileEvidence(profile),
      reservation: sameDestination && predecessor.reservesOutputPath ? "transfer" as const : "new" as const,
      replacesExistingOutput,
      replacesOutputIfPredecessorPublishes: sameDestination && !replacesExistingOutput && !choice.predecessorReady,
    };
    return { validated, reviewed, binding: choice };
  });
}
