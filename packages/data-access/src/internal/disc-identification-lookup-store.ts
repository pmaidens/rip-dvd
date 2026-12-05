import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { DiscIdentificationLookupAccess } from "../disc-identification-lookup.js";
import type { DiscInspectionId, DiscRecordId } from "../types.js";
import { discIdentificationLookups as lookups, discInspectionScans, discRecords } from "./schema.js";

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

export function createDiscIdentificationLookupAccess(database: NodeSQLiteDatabase, now: () => Date): DiscIdentificationLookupAccess {
  return {
    claim() {
      return database.transaction((transaction) => {
        const timestamp = now();
        const pause = transaction.select({ until: lookups.providerPausedUntil }).from(lookups)
          .where(and(isNotNull(lookups.providerPausedUntil), sql`${lookups.providerPausedUntil} > ${timestamp.getTime()}`))
          .limit(1).get();
        if (pause) return null;

        const job = transaction.select().from(lookups)
          .where(and(eq(lookups.isCurrent, true), unfinished(), lte(lookups.availableAt, timestamp)))
          .orderBy(asc(lookups.availableAt), asc(lookups.id)).limit(1).get();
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
        const job = transaction.select().from(lookups).where(and(
          eq(lookups.id, claim.id), eq(lookups.claimToken, claim.token), eq(lookups.state, "searching"),
        )).get();
        if (!job) return;
        const timestamp = now();
        const guard = eq(lookups.id, job.id);
        if (result.state === "retry") {
          const due = new Date(timestamp.getTime() + result.delayMs);
          const retry = job.attemptCount < maxAttempts;
          transaction.update(lookups).set({
            state: retry ? "pending" : "unavailable",
            reason: retry && result.reason !== "rate_limited" ? "retry_scheduled" : result.reason,
            availableAt: due, claimToken: null,
            providerPausedUntil: result.reason === "rate_limited" ? due : null,
          }).where(guard).run();
          return;
        }
        if (result.state === "selected") {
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
