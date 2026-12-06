import { and, eq, isNotNull } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import type { ArchiveEncodingSource, ArchivePlaybackReason } from "../archive-playback.js";
import {
  ArchiveReviewRearchiveError,
  type ArchiveReviewRearchiveDecision,
  type ArchiveReviewRearchivePlan,
  type ArchiveReviewRearchiveRequest,
  type RearchiveDecisionRequest,
  type RearchiveWorkPreview,
} from "../archive-review-rearchive.js";
import { canonicalJson } from "../canonical-json.js";
import { DomainInvariantError, RecordNotFoundError } from "../errors.js";
import type { OriginalDiscArchiveId } from "../types.js";
import { archivePlaybackBindingId } from "./archive-playback-store.js";
import { catalogDigest } from "./disc-catalog-roster.js";
import { runKeyedWrite } from "./keyed-write.js";
import { archiveReviewRearchivePlans, originalDiscArchives } from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;
type Archive = typeof originalDiscArchives.$inferSelect;
type ReadPlayback = (id: OriginalDiscArchiveId, reader: Reader) => ArchiveEncodingSource;

export function acceptedRearchiveFrom(reader: Pick<Database, "select">, sourceId: OriginalDiscArchiveId) {
  return reader.select({ freshArchiveId: archiveReviewRearchivePlans.freshArchiveId })
    .from(archiveReviewRearchivePlans).where(and(eq(archiveReviewRearchivePlans.sourceArchiveId, sourceId),
      isNotNull(archiveReviewRearchivePlans.decision))).get()?.freshArchiveId ?? null;
}

function findPlan(reader: Reader, id: OriginalDiscArchiveId) {
  return reader.select().from(archiveReviewRearchivePlans)
    .where(eq(archiveReviewRearchivePlans.freshArchiveId, id)).get();
}

function findArchive(reader: Reader, id: OriginalDiscArchiveId) {
  const archive = reader.select().from(originalDiscArchives).where(eq(originalDiscArchives.id, id)).get();
  if (!archive) throw new RecordNotFoundError("Original Disc Archive", id);
  return archive;
}

export interface RearchiveReviewContext {
  source: Archive;
  fresh: Archive;
  prior: ArchiveEncodingSource;
  target: ArchiveEncodingSource;
}

function blocking(code: string, message: string): ArchivePlaybackReason {
  return { code, message };
}

export function createArchiveReviewRearchiveAccess(database: Database, dependencies: {
  readPlayback: ReadPlayback;
  inspectFreshSource: (reader: Reader, context: RearchiveReviewContext) => ArchivePlaybackReason[];
  planWork: (reader: Reader, context: RearchiveReviewContext, plan: ArchiveReviewRearchivePlan,
    replacements: RearchiveDecisionRequest["replacementEncodes"]) => RearchiveWorkPreview;
  adopt: (transaction: Transaction, context: RearchiveReviewContext, plan: ArchiveReviewRearchivePlan, work: RearchiveWorkPreview,
    timestamp: Date) => Pick<ArchiveReviewRearchiveDecision, "affectedEncodeJobs" | "replacementEncodeJobs" | "releasedFailedOutputReservations">;
}) {
  function contextFor(reader: Reader, id: OriginalDiscArchiveId): RearchiveReviewContext | null {
    const fresh = findArchive(reader, id);
    if (!fresh.rearchiveSourceArchiveId) return null;
    const source = findArchive(reader, fresh.rearchiveSourceArchiveId);
    return { fresh, source, prior: dependencies.readPlayback(source.id, reader), target: dependencies.readPlayback(id, reader) };
  }

  function scope(context: RearchiveReviewContext) {
    return { sourceArchiveId: context.source.id, expected: {
      prior: context.prior.playback.expected, fresh: context.target.playback.expected,
    } };
  }

  function stalePlan(context: RearchiveReviewContext, reasons: readonly ArchivePlaybackReason[] = []) {
    const message = "The Re-archive evidence or plan changed. Preview the current decision before confirming it.";
    return new ArchiveReviewRearchiveError("STALE_REARCHIVE_PLAN", message, {
      current: scope(context),
      affectedIds: { originalDiscArchiveId: context.fresh.id, sourceArchiveId: context.source.id },
      reasons: reasons.length > 0 ? reasons : [blocking("STALE_REARCHIVE_PLAN", message)],
    });
  }

  function buildPlan(context: RearchiveReviewContext, bindings: readonly { mappingId: string; playback: unknown }[]) {
    const { prior, target, fresh } = context;
    const items = target.playback.items;
    const targetRevision = target.playback.expected.completedRevisionId;
    if (!prior.playback.expected.completedRevisionId || !targetRevision || items.length === 0) return null;
    const byMapping = new Map(bindings.map((binding) => [binding.mappingId, binding.playback]));
    if (bindings.length !== items.length || byMapping.size !== bindings.length) return null;
    const proved = items.flatMap((item) => {
      const candidate = item.candidates.find(({ playback }) => byMapping.has(item.mapping.mappingId) &&
        canonicalJson(playback) === canonicalJson(byMapping.get(item.mapping.mappingId)));
      if (!candidate) return [];
      return [{ ...candidate, mappingId: item.mapping.mappingId, mediaTitle: item.mediaTitle,
        bindingId: archivePlaybackBindingId(fresh.id, target.playback.expected.sourceRevision, targetRevision, item.mapping.mappingId, candidate) }];
    });
    if (proved.length !== items.length) return null;
    const plan = { ...scope(context), freshArchiveId: fresh.id, bindings: proved };
    const revision = catalogDigest([plan, prior.playback.items, prior.playback.decisionRevision, target.playback.decisionRevision]);
    return { ...plan, revision };
  }

  function read(reader: Reader, id: OriginalDiscArchiveId) {
    const context = contextFor(reader, id);
    if (!context) return null;
    const saved = findPlan(reader, id);
    const reasons = dependencies.inspectFreshSource(reader, context);
    return {
      ...scope(context),
      plan: saved?.plan ?? null,
      planCurrent: Boolean(saved && buildPlan(context, saved.plan.bindings)?.revision === saved.plan.revision),
      decision: saved?.decision ?? null,
      acceptanceBlockingReasons: reasons,
    };
  }

  function evaluate(reader: Reader, id: OriginalDiscArchiveId, request: ArchiveReviewRearchiveRequest) {
    const context = contextFor(reader, id);
    if (!context || context.source.id !== request.sourceArchiveId) {
      throw new ArchiveReviewRearchiveError("REARCHIVE_UNAVAILABLE", "Select the recorded prior archive for this Re-archive.", { reasons: [] });
    }
    const current = scope(context);
    if (canonicalJson(request.expected) !== canonicalJson(current.expected)) {
      throw stalePlan(context);
    }

    const saved = findPlan(reader, id);
    const bindingChoices = request.action === "save_rearchive_plan" ? request.bindings : saved?.plan.bindings ?? [];
    const plan = buildPlan(context, bindingChoices);
    const reasons: ArchivePlaybackReason[] = [];
    let work: RearchiveWorkPreview | null = null;
    if (saved?.decision || context.fresh.catalogReviewedAt !== null) {
      reasons.push(blocking("REARCHIVE_ALREADY_REVIEWED", "The fresh archive already has a completed review."));
    }
    if (!plan) {
      reasons.push(blocking("REARCHIVE_BINDINGS_UNPROVED", "Both archives need completed Disc Catalogs. Choose a proved playback path for every fresh mapping."));
    }
    if (request.action === "accept_rearchive") {
      reasons.push(...dependencies.inspectFreshSource(reader, context));
      if (!saved || request.planRevision !== saved.plan.revision || plan?.revision !== saved.plan.revision) {
        reasons.push(blocking("STALE_REARCHIVE_PLAN", "Save a fresh-source plan against the current evidence before previewing acceptance."));
      }
      if (plan && reasons.length === 0) {
        try {
          work = dependencies.planWork(reader, context, plan, request.replacementEncodes);
        } catch (error) {
          if (!(error instanceof DomainInvariantError) && !(error instanceof RecordNotFoundError)) throw error;
          reasons.push(blocking("REARCHIVE_REPLACEMENT_UNAVAILABLE", error.message));
        }
      }
    }
    const previewToken = reasons.length === 0 && plan
      ? catalogDigest([id, request, plan, saved?.plan.revision ?? null, work]) : null;
    return { context, result: { schemaVersion: 1 as const, originalDiscArchiveId: id,
      action: request.action, ...current, plan, work, previewToken,
      requiresAcknowledgement: previewToken !== null, blockingReasons: reasons } };
  }

  const snapshot = { read: (id: OriginalDiscArchiveId) => read(database, id) };
  return {
    snapshot,
    access: {
      read: (id: OriginalDiscArchiveId) => database.transaction((transaction) => read(transaction, id)),
      preview: (id: OriginalDiscArchiveId, request: ArchiveReviewRearchiveRequest, validateDestinations: () => void) =>
        database.transaction((transaction) => {
          validateDestinations();
          return evaluate(transaction, id, request).result;
        }),
      commit(id: OriginalDiscArchiveId, request: ArchiveReviewRearchiveRequest, mutationKey: string, previewToken: string,
        validateDestinations: () => void) {
        return runKeyedWrite(database, mutationKey, `archive_review.${request.action}`, { id, request, previewToken }, (transaction, timestamp) => {
          validateDestinations();
          const { context, result } = evaluate(transaction, id, request);
          const { plan, work, blockingReasons } = result;
          if (!plan || result.previewToken !== previewToken) {
            throw stalePlan(context, blockingReasons);
          }
          if (request.action === "save_rearchive_plan") {
            transaction.insert(archiveReviewRearchivePlans).values({ freshArchiveId: id, sourceArchiveId: context.source.id, plan })
              .onConflictDoUpdate({ target: archiveReviewRearchivePlans.freshArchiveId, set: { plan } }).run();
            return { schemaVersion: 1 as const, originalDiscArchiveId: id, action: request.action, plan };
          }
          if (!work) throw new Error("Missing reviewed Re-archive work.");
          const effects = dependencies.adopt(transaction, context, plan, work, timestamp);
          const decision = { id: catalogDigest([id, mutationKey]), sourceArchiveId: context.source.id, freshArchiveId: id,
            plan, recordedAt: timestamp.toISOString(), ...effects };
          transaction.update(archiveReviewRearchivePlans).set({ decision })
            .where(eq(archiveReviewRearchivePlans.freshArchiveId, id)).run();
          return { schemaVersion: 1 as const, originalDiscArchiveId: id, action: request.action, decision };
        });
      },
    },
  };
}

export type ArchiveReviewRearchiveAccess = ReturnType<typeof createArchiveReviewRearchiveAccess>["access"];
