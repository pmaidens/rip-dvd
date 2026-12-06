import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { ArchiveEncodingSource } from "../archive-playback.js";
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
import { archivePlaybackHistory, discSelections, encodeJobs, encodingProfiles, originalDiscArchives } from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Archive = typeof originalDiscArchives.$inferSelect;
type Source = ArchiveEncodingSource & {
  ambiguousSelectionBindings: ReadonlySet<string>;
  selectionSourcesByBinding: ReadonlyMap<string, DiscSelectionSourceIdentityInput>;
};
type Profile = typeof encodingProfiles.$inferSelect;

const reason = (code: string, message: string) => ({ code, message });
const planChanged = reason("STALE_ARCHIVE_REVIEW", "The reviewed replacement plan changed. Preview the current plan again.");
const incomplete = reason("CATALOGING_INCOMPLETE", "Complete the Disc Catalog before confirming legacy source review.");
const unproved = reason("PLAYBACK_BINDING_UNRESOLVED", "The current Disc Catalog needs a proved playback binding on this saved source.");
const unavailable = reason("LEGACY_SOURCE_REVIEW_UNAVAILABLE", "This source requires a different Archive Review decision.");
const noReplacements = reason("CORRECTED_REPLACEMENTS_UNAVAILABLE", "No corrected replacement matches a current proved binding.");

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
  readCorrectionPlans(id: OriginalDiscArchiveId): CorrectedEncodeReplacementPlan[];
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
    const source = proveSource(archive, deps.readSource(id, reader));
    const actionable = source.confirmReasons.length === 0 || source.queueReasons.length === 0;
    const plans = actionable ? deps.readCorrectionPlans(id) : [];
    return { archive, ...source, choices: actionable ? readChoices(reader, id, source, plans) : [] };
  }

  function read(id: OriginalDiscArchiveId) {
    const source = readSource(database, id);
    return {
      playback: source.playback,
      bindings: source.bindings,
      replacementChoices: source.choices,
      profiles: readProfiles(database, source.choices),
      actions: (["confirm_legacy_review", "queue_replacements"] as const).map((action) => {
        const reasons = action === "confirm_legacy_review" ? source.confirmReasons : source.queueReasons;
        const blocking = action === "queue_replacements" && reasons.length === 0 && source.choices.length === 0
          ? [noReplacements] : reasons;
        return { action, available: blocking.length === 0, reasons: blocking };
      }),
    };
  }

  function prepare(reader: Reader, id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest) {
    const source = readSource(reader, id);
    const { expected, archive, bindings, choices } = source;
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
    preview(id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest) {
      return database.transaction((reader) => prepare(reader, id, request).preview);
    },
    commit(id: OriginalDiscArchiveId, request: ArchiveReviewCompletionRequest, mutationKey: string, previewToken: string) {
      return runKeyedWrite(database, mutationKey, `archive_review.${request.action}`, { originalDiscArchiveId: id, request, previewToken },
        (transaction, timestamp) => {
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
  const commonReasons = playback.admissionReasons.length > 0 ? [...playback.admissionReasons]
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

function readChoices(reader: Reader, id: OriginalDiscArchiveId, source: ReturnType<typeof proveSource>,
  plans: readonly CorrectedEncodeReplacementPlan[],
): Choice[] {
  const choices: Choice[] = plans.flatMap((plan) => source.bindings.filter((binding) =>
    binding.replacementDiscSelectionId === plan.replacementDiscSelectionId).map((binding) => ({ ...plan, ...binding })));
  if (!source.expected.completedRevisionId || source.bindings.length === 0) return choices;
  const legacyPredecessors = new Set(plans.map(({ predecessorEncodeJobId }) => predecessorEncodeJobId));
  const replacement = alias(encodeJobs, "current_corrected_replacement");
  const priorJobs = reader.select({ job: encodeJobs, selectionId: discSelections.id }).from(encodeJobs)
    .innerJoin(discSelections, eq(discSelections.id, encodeJobs.discSelectionId))
    .leftJoin(replacement, eq(replacement.predecessorEncodeJobId, encodeJobs.id))
    .where(and(eq(discSelections.originalDiscArchiveId, id), isNotNull(encodeJobs.catalogBinding), isNull(replacement.id)))
    .orderBy(asc(encodeJobs.createdAt), asc(encodeJobs.id)).all()
    .filter(({ job }) => !legacyPredecessors.has(job.id) && job.catalogBinding!.completedRevisionId !== source.expected.completedRevisionId);
  if (priorJobs.length === 0) return choices;
  const history = reader.select({ value: archivePlaybackHistory.value }).from(archivePlaybackHistory)
    .where(and(eq(archivePlaybackHistory.archiveId, id),
      sql`json_extract(${archivePlaybackHistory.value}, '$.binding.id') in
        (select value from json_each(${JSON.stringify(priorJobs.map(({ job }) => job.catalogBinding!.bindingId))}))`)).all();
  const byBinding = new Map(history.map(({ value }) => [value.binding.id, value.binding]));
  for (const { job, selectionId } of priorJobs) {
    const previous = byBinding.get(job.catalogBinding!.bindingId);
    if (!previous?.proof || !previous.playback) continue;
    for (const binding of source.bindings) {
      if (binding.mapping.mediaItemId !== previous.mapping.mediaItemId || binding.mapping.role !== previous.mapping.role ||
        binding.replacementDiscSelectionId === selectionId || canonicalJson(previous.playback) === canonicalJson(binding.playback)) continue;
      choices.push({ ...binding, predecessorEncodeJobId: job.id, proposedEncodingProfileId: job.encodingProfileId,
        proposedOutputPath: job.outputPath, predecessorStatus: job.status, predecessorReady: isEncodeJobSafelyTerminal(job) });
    }
  }
  return choices;
}

function readProfiles(reader: Reader, choices: readonly Choice[]) {
  if (choices.length === 0) return [];
  const priorIds = new Set(choices.map(({ proposedEncodingProfileId }) => proposedEncodingProfileId));
  return reader.select().from(encodingProfiles).where(and(eq(encodingProfiles.mediaDomain, "dvd_video"),
    sql`(${encodingProfiles.isActive} = 1 or ${encodingProfiles.id} in
      (select value from json_each(${JSON.stringify([...priorIds])})))`))
    .orderBy(asc(encodingProfiles.displayName), asc(encodingProfiles.version), asc(encodingProfiles.id)).all()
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
    const validated = validateReplacement(reader, input, predecessor);
    const profile = requireRow(reader.select().from(encodingProfiles).where(eq(encodingProfiles.id, input.encodingProfileId)).get(),
      "encoding profile", input.encodingProfileId);
    const usingPriorProfile = profile.id === predecessor.encodingProfileId;
    if (encodingProfileQueueBlockingReasons({ ...profile, isActive: usingPriorProfile || profile.isActive }).length > 0) {
      throw new DomainInvariantError("Select a prior or active DVD video Encoding Profile with supported settings.");
    }
    const sameDestination = input.outputPath === predecessor.outputPath;
    const reviewed = {
      ...input, priority: input.priority ?? predecessor.priority, completedRevisionId,
      predecessorStatus: choice.predecessorStatus, predecessorReady: choice.predecessorReady,
      predecessorRevision: encodeRequeueRevision(predecessor),
      predecessorOutputPath: predecessor.outputPath,
      replacementDiscSelectionId: choice.replacementDiscSelectionId,
      playback: choice.playback, proof: choice.proof, mediaTitle: choice.mediaTitle,
      profile: encodingProfileEvidence(profile),
      reservation: sameDestination && predecessor.reservesOutputPath ? "transfer" as const : "new" as const,
      replacesExistingOutput: sameDestination && (predecessor.status === "completed" || predecessor.replaceExistingOutput),
    };
    return { validated, reviewed, binding: choice };
  });
}
