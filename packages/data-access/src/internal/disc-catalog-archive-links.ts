import { and, eq, inArray, isNull } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";
import { union } from "drizzle-orm/sqlite-core";

import type { DiscRecordId, OriginalDiscArchiveId } from "../types.js";
import {
  archiveJobs, detectedDiscs, discInspections, legacyCatalogAssociation, originalDiscArchives,
} from "./schema.js";

export function readDiscCatalogArchiveLinks(
  reader: Pick<ReturnType<typeof drizzle>, "select">,
  discRecordIds: readonly DiscRecordId[],
): { id: OriginalDiscArchiveId; discRecordId: DiscRecordId }[] {
  const result: { id: OriginalDiscArchiveId; discRecordId: DiscRecordId }[] = [];
  for (let offset = 0; offset < discRecordIds.length; offset += 1000) {
    const ids = discRecordIds.slice(offset, offset + 1000);
    const fromDetectedDisc = reader.select({ id: originalDiscArchives.id, discRecordId: detectedDiscs.discRecordId })
      .from(detectedDiscs)
      .innerJoin(originalDiscArchives, eq(originalDiscArchives.detectedDiscId, detectedDiscs.id))
      .leftJoin(legacyCatalogAssociation, eq(legacyCatalogAssociation.archiveId, originalDiscArchives.id))
      .where(and(inArray(detectedDiscs.discRecordId, ids), isNull(legacyCatalogAssociation.archiveId)));
    const fromMigration = reader.select({ id: legacyCatalogAssociation.archiveId, discRecordId: legacyCatalogAssociation.discRecordId })
      .from(legacyCatalogAssociation)
      .where(inArray(legacyCatalogAssociation.discRecordId, ids));
    const fromInspection = reader.select({ id: originalDiscArchives.id, discRecordId: discInspections.discRecordId })
      .from(discInspections)
      .innerJoin(archiveJobs, eq(archiveJobs.discInspectionId, discInspections.id))
      .innerJoin(originalDiscArchives, eq(originalDiscArchives.id, archiveJobs.originalDiscArchiveId))
      .leftJoin(legacyCatalogAssociation, eq(legacyCatalogAssociation.archiveId, originalDiscArchives.id))
      .where(and(inArray(discInspections.discRecordId, ids), isNull(legacyCatalogAssociation.archiveId)));
    for (const { id, discRecordId } of union(fromDetectedDisc, fromMigration, fromInspection).all()) {
      if (discRecordId !== null) result.push({ id, discRecordId });
    }
  }
  return result.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

export function findArchiveDiscRecordIds(
  reader: Pick<ReturnType<typeof drizzle>, "select">,
  id: OriginalDiscArchiveId,
): DiscRecordId[] {
  const migrated = reader.select({ discRecordId: legacyCatalogAssociation.discRecordId })
    .from(legacyCatalogAssociation).where(eq(legacyCatalogAssociation.archiveId, id)).get();
  if (migrated) return migrated.discRecordId ? [migrated.discRecordId] : [];

  const detected = reader.select({ discRecordId: detectedDiscs.discRecordId }).from(originalDiscArchives)
    .innerJoin(detectedDiscs, eq(detectedDiscs.id, originalDiscArchives.detectedDiscId))
    .where(eq(originalDiscArchives.id, id));
  const inspected = reader.select({ discRecordId: discInspections.discRecordId }).from(archiveJobs)
    .innerJoin(discInspections, eq(discInspections.id, archiveJobs.discInspectionId))
    .where(eq(archiveJobs.originalDiscArchiveId, id));
  return union(detected, inspected).all().flatMap(({ discRecordId }) => discRecordId ? [discRecordId] : []);
}
