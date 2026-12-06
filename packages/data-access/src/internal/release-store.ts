import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { canonicalJson } from "../canonical-json.js";
import { ReleaseError, type DiscReleaseMembership, type ReleaseAccess, type ReleaseMembership, type ReleaseSummary } from "../release.js";
import type { DiscRecordId, ReleaseId } from "../types.js";
import { runKeyedWrite } from "./keyed-write.js";
import { newId, requireRow } from "./persistence.js";
import { discInspections, discRecords, releaseLabelReviews, releaseMemberships, releases } from "./schema.js";

type Database = ReturnType<typeof drizzle>;
type Reader = Pick<Database, "select">;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

function normalized(text: string) {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function digest(input: unknown) {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

function pageCursor(scope: string, id: string) {
  return Buffer.from(JSON.stringify([scope, id])).toString("base64url");
}

function cursorBoundary(scope: string, cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (Array.isArray(value) && value.length === 2 && value[0] === scope && typeof value[1] === "string" && value[1]) {
      return value[1];
    }
  } catch {
    // An invalid cursor is handled the same way as a cursor from an earlier page.
  }
  return stalePage();
}

function stalePage(): never {
  throw new ReleaseError("STALE_CURSOR", "The Release page changed or the cursor is invalid. Start from the first page.");
}

function requireDiscRecord(reader: Reader, id: DiscRecordId) {
  requireRow(reader.select({ id: discRecords.id }).from(discRecords).where(eq(discRecords.id, id)).get(), "Disc Record", id);
}

const membershipFields = {
  discRecordId: releaseMemberships.discRecordId, discNumber: releaseMemberships.discNumber,
  role: releaseMemberships.role, revision: releaseMemberships.revision,
};
const releaseFields = {
  id: releases.id, label: releases.label, details: releases.details,
};
const membershipCount = sql<number>`(select count(*) from ${releaseMemberships}
  where ${releaseMemberships.releaseId} = ${releases.id})`;

function findMembership(reader: Reader, id: ReleaseId, discRecordId: DiscRecordId): ReleaseMembership | null {
  return reader.select(membershipFields).from(releaseMemberships)
    .where(and(eq(releaseMemberships.releaseId, id), eq(releaseMemberships.discRecordId, discRecordId))).get() ?? null;
}

export function listDiscReleaseMemberships(reader: Reader, discRecordId: DiscRecordId): DiscReleaseMembership[] {
  return reader.select({ ...membershipFields, releaseId: releases.id, label: releases.label, details: releases.details })
    .from(releaseMemberships).innerJoin(releases, eq(releases.id, releaseMemberships.releaseId))
    .where(eq(releaseMemberships.discRecordId, discRecordId)).orderBy(asc(releases.normalizedLabel), asc(releases.id)).all();
}

export function requireReleaseMembership(reader: Reader, id: ReleaseId, discRecordId: DiscRecordId) {
  if (!findMembership(reader, id, discRecordId)) {
    throw new ReleaseError("RELEASE_MEMBERSHIP_CHANGED", "This Disc Record is no longer linked to that Release. Review its current memberships.",
      { current: null });
  }
}

function readRelease(reader: Reader, id: ReleaseId): ReleaseSummary & { membershipRevision: number; normalizedLabel: string } {
  return requireRow(reader.select({ ...releaseFields, membershipCount,
    membershipRevision: releases.membershipRevision, normalizedLabel: releases.normalizedLabel })
    .from(releases).where(eq(releases.id, id)).get(), "Release", id);
}

function duplicateToken(reader: Reader, normalizedLabel: string) {
  const version = reader.select({ revision: releaseLabelReviews.revision }).from(releaseLabelReviews)
    .where(eq(releaseLabelReviews.normalizedLabel, normalizedLabel)).get()?.revision ?? 0;
  return digest(["release-duplicates-v1", normalizedLabel, version]);
}

// A membership change can alter the evidence an operator reviewed for every Release with this label.
function advanceLabelReview(transaction: Transaction, normalizedLabel: string) {
  transaction.insert(releaseLabelReviews).values({ normalizedLabel, revision: 1 }).onConflictDoUpdate({
    target: releaseLabelReviews.normalizedLabel, set: { revision: sql`revision + 1` },
  }).run();
}

function advanceMembershipReview(transaction: Transaction, id: ReleaseId, revision: number, normalizedLabel: string) {
  transaction.update(releases).set({ membershipRevision: revision }).where(eq(releases.id, id)).run();
  advanceLabelReview(transaction, normalizedLabel);
}

export function createReleaseAccess(database: Database): ReleaseAccess {
  return {
    search({ query, exact, discRecordId, limit, cursor }) {
      return database.transaction((reader) => {
        if (discRecordId) requireDiscRecord(reader, discRecordId);
        const label = normalized(query);
        const duplicateReview = exact ? duplicateToken(reader, label) : null;
        const scope = digest(["release-search-v1", label, discRecordId ?? null, duplicateReview]);
        const afterId = cursorBoundary(scope, cursor);
        const after = afterId ? reader.select({ id: releases.id, label: releases.normalizedLabel }).from(releases)
          .where(eq(releases.id, afterId as ReleaseId)).get() ?? stalePage() : undefined;
        const linked = discRecordId ? inArray(releases.id, reader.select({ id: releaseMemberships.releaseId })
          .from(releaseMemberships).where(eq(releaseMemberships.discRecordId, discRecordId))) : undefined;
        const matches = exact ? eq(releases.normalizedLabel, label) : label
          ? sql`instr(${releases.normalizedLabel}, ${label}) > 0` : undefined;
        const rows = reader.select({ ...releaseFields, membershipCount }).from(releases)
          .where(and(linked, matches, after && or(gt(releases.normalizedLabel, after.label),
            and(eq(releases.normalizedLabel, after.label), gt(releases.id, after.id)))))
          .orderBy(asc(releases.normalizedLabel), asc(releases.id)).limit(limit + 1).all();
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return { schemaVersion: 1, duplicateReview, items, nextCursor: rows.length > limit && last ? pageCursor(scope, last.id) : null };
      });
    },
    show(id, { discRecordId, limit, cursor }) {
      return database.transaction((reader) => {
        const { membershipRevision, normalizedLabel: _normalizedLabel, ...release } = readRelease(reader, id);
        if (discRecordId) requireDiscRecord(reader, discRecordId);
        const scope = digest(["release-memberships-v1", id, membershipRevision, discRecordId ?? null]);
        const after = cursorBoundary(scope, cursor);
        const rows = reader.select({
          ...membershipFields,
          title: sql<string | null>`json_extract(${discRecords.identificationIdentity}, '$.title')`,
          observedLabel: sql<string | null>`(select ${discInspections.volumeLabel} from ${discInspections}
            where ${discInspections.discRecordId} = ${discRecords.id} and ${discInspections.volumeLabel} is not null
            order by ${desc(discInspections.completedAt)}, ${desc(discInspections.id)} limit 1)`,
        }).from(releaseMemberships).innerJoin(discRecords, eq(releaseMemberships.discRecordId, discRecords.id))
          .where(and(eq(releaseMemberships.releaseId, id), after ? gt(releaseMemberships.discRecordId, after as DiscRecordId) : undefined))
          .orderBy(asc(releaseMemberships.discRecordId)).limit(limit + 1).all();
        const memberships = rows.slice(0, limit);
        const last = memberships.at(-1);
        return { schemaVersion: 1, release, memberships,
          currentMembership: discRecordId ? findMembership(reader, id, discRecordId) : null,
          nextCursor: rows.length > limit && last ? pageCursor(scope, last.discRecordId) : null };
      });
    },
    create({ mutationKey, ...input }) {
      return runKeyedWrite(database, mutationKey, "release.create", input, (transaction) => {
        const { discRecordId, label, details, expectedDuplicateToken, discNumber, role } = input;
        requireDiscRecord(transaction, discRecordId);
        const normalizedLabel = normalized(label);
        if (expectedDuplicateToken !== duplicateToken(transaction, normalizedLabel)) {
          const firstMatch = transaction.select({ ...releaseFields, membershipCount }).from(releases)
            .where(eq(releases.normalizedLabel, normalizedLabel)).orderBy(asc(releases.id)).limit(1).get() ?? null;
          throw new ReleaseError("RELEASE_DUPLICATES_CHANGED", "Matching Releases changed. Review the package label again.",
            { current: { label, firstMatch } });
        }
        const normalizedDetails = details ? normalized(details) || null : null;
        const samePackage = transaction.select({ id: releases.id }).from(releases).where(and(
          eq(releases.normalizedLabel, normalizedLabel), normalizedDetails ? eq(releases.normalizedDetails, normalizedDetails) : undefined,
        )).limit(1).get();
        if (samePackage) {
          throw new ReleaseError("RELEASE_DETAILS_REQUIRED", "Enter packaging details that distinguish this Release from the matching packages.");
        }
        const id = newId<ReleaseId>();
        const membership = { discRecordId, discNumber, role, revision: 1 };
        advanceLabelReview(transaction, normalizedLabel);
        transaction.insert(releases).values({ id, label, normalizedLabel, details, normalizedDetails, membershipRevision: 1 }).run();
        transaction.insert(releaseMemberships).values({ releaseId: id, ...membership }).run();
        return { schemaVersion: 1, release: { id, label, details, membershipCount: 1 }, membership };
      });
    },
    putMembership(id, { mutationKey, ...input }) {
      return runKeyedWrite(database, mutationKey, "release.put-membership", { id, ...input }, (transaction) => {
        const { membershipRevision, normalizedLabel, ...release } = readRelease(transaction, id);
        const { discRecordId, discNumber, role, expectedMembershipRevision } = input;
        requireDiscRecord(transaction, discRecordId);
        const current = findMembership(transaction, id, discRecordId);
        if ((current?.revision ?? null) !== expectedMembershipRevision) {
          throw new ReleaseError("RELEASE_MEMBERSHIP_CHANGED", "The membership changed. Review the current membership.", { current });
        }
        // Use the Release's counter so linking again cannot reuse a removed membership's revision.
        const revision = membershipRevision + 1;
        const membership = { discRecordId, discNumber, role, revision };
        transaction.insert(releaseMemberships).values({ releaseId: id, ...membership }).onConflictDoUpdate({
          target: [releaseMemberships.releaseId, releaseMemberships.discRecordId], set: { discNumber, role, revision },
        }).run();
        advanceMembershipReview(transaction, id, revision, normalizedLabel);
        return { schemaVersion: 1, release: { ...release, membershipCount: release.membershipCount + Number(!current) }, membership };
      });
    },
    removeMembership(id, { mutationKey, ...input }) {
      return runKeyedWrite(database, mutationKey, "release.remove-membership", { id, ...input }, (transaction) => {
        const { membershipRevision, normalizedLabel, ...release } = readRelease(transaction, id);
        const { discRecordId, expectedMembershipRevision, expectedLastMember, emptyRelease } = input;
        requireDiscRecord(transaction, discRecordId);
        const current = findMembership(transaction, id, discRecordId);
        const isLastMember = current !== null && release.membershipCount === 1;
        if (current?.revision !== expectedMembershipRevision || isLastMember !== expectedLastMember) {
          throw new ReleaseError("RELEASE_MEMBERSHIP_CHANGED", "The membership or last-member state changed. Review the Release again.",
            { current, isLastMember });
        }
        transaction.delete(releaseMemberships).where(and(
          eq(releaseMemberships.releaseId, id), eq(releaseMemberships.discRecordId, discRecordId),
        )).run();
        transaction.update(discRecords).set({
          identificationReleaseId: null,
          identificationDecisionRevision: sql`${discRecords.identificationDecisionRevision} + 1`,
        }).where(and(eq(discRecords.id, discRecordId), eq(discRecords.identificationReleaseId, id))).run();
        const deleteRelease = emptyRelease === "delete";
        if (deleteRelease) {
          transaction.delete(releases).where(eq(releases.id, id)).run();
          advanceLabelReview(transaction, normalizedLabel);
        } else {
          advanceMembershipReview(transaction, id, membershipRevision + 1, normalizedLabel);
        }
        return { schemaVersion: 1, releaseId: id, discRecordId, membership: null,
          release: deleteRelease ? null : { ...release, membershipCount: release.membershipCount - 1 } };
      });
    },
  };
}
