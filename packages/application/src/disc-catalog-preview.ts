import type { DataAccess } from "@rip-dvd/data-access";

import { parseMovieCatalogPreview } from "./movie-catalog-write.js";
import { parseTvCatalogPreview } from "./tv-catalog-write.js";

export function previewDiscCatalogCorrection(access: DataAccess, id: string | undefined, input: unknown) {
  const movie = input !== null && typeof input === "object" && "kind" in input && input.kind === "movie";
  const write = movie ? parseMovieCatalogPreview(id, input) : parseTvCatalogPreview(id, input);
  const { movieTitles, ...preview } = access.discCatalog.previewCompletion(write);
  return {
    schemaVersion: 1 as const, discRecordId: write.discRecordId, ...preview,
    ...(movieTitles ? { titles: movieTitles } : {}),
  };
}
