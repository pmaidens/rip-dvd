import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { DiscIdentificationLookupAccess, DiscIdentificationLookupResult } from "../disc-identification-lookup.js";
import type { DiscInspectionId, DiscRecordId, MediaItemId } from "../types.js";
import {
  discIdentificationLookups as lookups, discInspectionScans, discRecords, mediaItems, mediaItemTmdbIdentities,
} from "./schema.js";

type Transaction = Parameters<Parameters<NodeSQLiteDatabase["transaction"]>[0]>[0];
const maxAttempts = 3;
const leaseMs = 90_000;
const unfinished = () => inArray(lookups.state, ["pending", "searching"]);

export function queueDiscIdentification(
  transaction: Transaction,
  input: { discRecordId: DiscRecordId; discInspectionId: DiscInspectionId; observedLabel: string; now: Date },
) {
  const { discRecordId, discInspectionId, observedLabel, now } = input;
  const record = transaction.select({ decidedAt: discRecords.identificationDecidedAt })
    .from(discRecords).where(eq(discRecords.id, discRecordId)).get();
  if (record?.decidedAt) return;
  // The comparable Disc Record fingerprint binds the layout. Its separately
  // observed label is the only automatic input that can vary on reinsertion.
  transaction.update(lookups).set({ isCurrent: false })
    .where(and(eq(lookups.discRecordId, discRecordId), eq(lookups.isCurrent, true), ne(lookups.observedLabel, observedLabel))).run();
  transaction.insert(lookups).values({
    id: randomUUID(), discRecordId, discInspectionId, observedLabel, isCurrent: true,
    state: "pending", reason: "queued", availableAt: now,
  }).onConflictDoUpdate({
    target: [lookups.discRecordId, lookups.observedLabel], set: { isCurrent: true },
    setWhere: eq(lookups.isCurrent, false),
  }).run();
}

export function readDiscIdentificationLookup(database: Pick<NodeSQLiteDatabase, "select">, id: DiscRecordId) {
  return database.select({ state: lookups.state, reason: lookups.reason }).from(lookups)
    .where(and(eq(lookups.discRecordId, id), eq(lookups.isCurrent, true))).get() ?? null;
}

export function settleLookupForOperator(transaction: Transaction, id: DiscRecordId) {
  transaction.update(lookups).set({ state: "unavailable", reason: "operator_decision", claimToken: null })
    .where(and(eq(lookups.discRecordId, id), eq(lookups.isCurrent, true), unfinished())).run();
}

export function findDiscIdentificationCatalogSeason(
  reader: Pick<NodeSQLiteDatabase, "select">, showId: MediaItemId, seasonNumber: number,
) {
  return reader.select({ id: mediaItems.id }).from(mediaItems).where(and(
    eq(mediaItems.parentId, showId), eq(mediaItems.kind, "season"), eq(mediaItems.seasonNumber, seasonNumber),
  )).get()?.id ?? null;
}

function catalogSubjectStillCurrent(transaction: Transaction, result: Extract<DiscIdentificationLookupResult, { state: "selected" }>) {
  const { subject } = result.identity;
  if (subject?.source !== "catalog") return true;
  const row = transaction.select({
    kind: mediaItems.kind, title: mediaItems.title, updatedAt: mediaItems.updatedAt,
    tmdbId: mediaItemTmdbIdentities.tmdbId,
  }).from(mediaItems).leftJoin(mediaItemTmdbIdentities, eq(mediaItems.id, mediaItemTmdbIdentities.mediaItemId))
    .where(eq(mediaItems.id, subject.id)).get();
  const { catalogEvidence, identity } = result;
  if (row?.kind !== subject.kind || row.title.trim() !== identity.title ||
      row.updatedAt.getTime() !== catalogEvidence?.updatedAt.getTime() ||
      (result.evidence.candidate.providerId !== null && result.evidence.candidate.providerId !== row.tmdbId)) return false;
  return !catalogEvidence.seasonId || (identity.seasonNumber !== null &&
    findDiscIdentificationCatalogSeason(transaction, subject.id, identity.seasonNumber) === catalogEvidence.seasonId);
}

export function createDiscIdentificationLookupAccess(database: NodeSQLiteDatabase, now: () => Date): DiscIdentificationLookupAccess {
  function nextDue(reader: Pick<NodeSQLiteDatabase, "select">, timestamp: Date) {
    // SQLite matches these literals to the partial ready index. A bound
    // state/flag here would scan the entire lookup history before each claim.
    return reader.select().from(lookups).where(and(
      sql`${lookups.isCurrent} = 1 and ${lookups.state} in ('pending', 'searching')`,
      lte(lookups.availableAt, timestamp),
    )).orderBy(asc(lookups.availableAt), asc(lookups.id)).limit(1).get();
  }

  return {
    claim() {
      if (!nextDue(database, now())) return null;
      return database.transaction((transaction) => {
        const timestamp = now();
        const pause = transaction.select({ until: lookups.providerPausedUntil }).from(lookups)
          .where(and(isNotNull(lookups.providerPausedUntil), sql`${lookups.providerPausedUntil} > ${timestamp.getTime()}`))
          .limit(1).get();
        if (pause) return null;

        const job = nextDue(transaction, timestamp);
        if (!job) return null;
        if (job.attemptCount >= maxAttempts) {
          transaction.update(lookups).set({ state: "unavailable", reason: "interrupted", claimToken: null })
            .where(eq(lookups.id, job.id)).run();
          return null;
        }

        const token = randomUUID();
        transaction.update(lookups).set({
          state: "searching", reason: "searching", claimToken: token, attemptCount: job.attemptCount + 1,
          availableAt: new Date(timestamp.getTime() + leaseMs),
        }).where(eq(lookups.id, job.id)).run();
        const scan = transaction.select({ scanData: discInspectionScans.scanData }).from(discInspectionScans)
          .where(eq(discInspectionScans.discInspectionId, job.discInspectionId)).get();
        return { id: job.id, token, discRecordId: job.discRecordId, observedLabel: job.observedLabel, scanData: scan?.scanData };
      }, { behavior: "immediate" });
    },

    finish(claim, result) {
      database.transaction((transaction) => {
        const timestamp = now();
        const guard = eq(lookups.id, claim.id);
        if (result.state === "retry" && result.reason === "rate_limited") {
          // Provider cooldown applies even if the operator took over while the request was in flight.
          const until = timestamp.getTime() + result.delayMs;
          transaction.update(lookups).set({
            providerPausedUntil: sql`max(coalesce(${lookups.providerPausedUntil}, 0), ${until})`,
          }).where(guard).run();
        }
        const job = transaction.select().from(lookups).where(and(
          guard, eq(lookups.claimToken, claim.token), eq(lookups.state, "searching"),
        )).get();
        if (!job) return;
        if (result.state === "retry") {
          const due = new Date(timestamp.getTime() + result.delayMs);
          const retry = job.attemptCount < maxAttempts;
          transaction.update(lookups).set({
            state: retry ? "pending" : "unavailable",
            reason: retry && result.reason !== "rate_limited" ? "retry_scheduled" : result.reason,
            availableAt: due, claimToken: null,
          }).where(guard).run();
          return;
        }
        if (result.state === "selected") {
          if (!catalogSubjectStillCurrent(transaction, result)) {
            transaction.update(lookups).set({
              state: job.attemptCount < maxAttempts ? "pending" : "unavailable",
              reason: "catalog_changed", claimToken: null, availableAt: timestamp,
            }).where(guard).run();
            return;
          }
          // An older input or an explicit decision can win while provider I/O is in flight.
          const saved = job.isCurrent && transaction.update(discRecords).set({
            identificationIdentity: result.identity,
            identificationAutomaticEvidence: result.evidence,
            identificationDecidedAt: timestamp,
            identificationSubjectRevision: sql`${discRecords.identificationSubjectRevision} + 1`,
          }).where(and(eq(discRecords.id, job.discRecordId), isNull(discRecords.identificationDecidedAt))).run().changes === 1;
          transaction.update(lookups).set(saved
            ? { state: "selected", reason: "matched", claimToken: null }
            : { state: "pending", reason: "queued", claimToken: null, availableAt: timestamp })
            .where(guard).run();
          return;
        }
        transaction.update(lookups).set({ state: result.state, reason: result.reason, claimToken: null }).where(guard).run();
      }, { behavior: "immediate" });
    },
  };
}
