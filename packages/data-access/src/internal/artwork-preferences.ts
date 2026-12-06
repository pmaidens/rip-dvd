import { and, eq } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { DiscRecordId } from "../types.js";
import { discArtworkPreferences } from "./schema.js";

export function carryArtworkPreference(
  writer: Pick<NodeSQLiteDatabase, "update">, id: DiscRecordId, reviewedRevision: number, newRevision: number,
) {
  writer.update(discArtworkPreferences).set({ subjectRevision: newRevision }).where(and(
    eq(discArtworkPreferences.discRecordId, id),
    eq(discArtworkPreferences.subjectRevision, reviewedRevision),
  )).run();
}
