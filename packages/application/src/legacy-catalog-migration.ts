import type { DataAccess, LegacyCatalogMigrationUnit } from "@rip-dvd/data-access";

export class InvalidLegacyCatalogMigrationInputError extends Error {}

function reviewedUnit(input: unknown) {
  if (!input || typeof input !== "object") throw new InvalidLegacyCatalogMigrationInputError("Provide one unit from the reviewed migration plan.");
  const { key, revision } = input as Partial<LegacyCatalogMigrationUnit>;
  const digest = /^[a-f0-9]{64}$/;
  if (typeof key !== "string" || !digest.test(key) || typeof revision !== "string" || !digest.test(revision)) {
    throw new InvalidLegacyCatalogMigrationInputError("Provide one unit from the reviewed migration plan.");
  }
  return { key, revision };
}

export function planLegacyCatalogMigration(access: DataAccess) {
  return { schemaVersion: 1, units: access.legacyCatalogMigration.planWithProgress() };
}

export function applyLegacyCatalogMigration(access: DataAccess, input: unknown) {
  return { schemaVersion: 1, unit: { ...access.legacyCatalogMigration.apply(reviewedUnit(input)), applied: true } };
}
