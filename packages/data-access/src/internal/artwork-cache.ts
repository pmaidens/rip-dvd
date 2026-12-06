import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { and, asc, desc, eq, gte, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { ArtworkCacheAccess, ArtworkDefaultSlot, TmdbIdentity } from "../types.js";
import { artworkDefaultDiscoveries, artworkPreviewDiscoveries, artworkVersions, artworkWithdrawals } from "./schema.js";

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function isUnavailable(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ELOOP");
}

export function createArtworkCache(database: NodeSQLiteDatabase, databasePath: string): ArtworkCacheAccess {
  const root = databasePath === ":memory:" ? null : join(dirname(resolve(databasePath)), "artwork", "v1");

  function versionPath(versionId: string) {
    return root && /^[0-9a-f]{64}$/u.test(versionId) ? join(root, versionId.slice(0, 2), versionId) : null;
  }

  async function readExactBytes(versionId: string, expectedDigest: string) {
    const path = versionPath(versionId);
    if (!path) return null;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) return null;
        const bytes = await file.readFile();
        return digest(bytes) === expectedDigest ? bytes : null;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (isUnavailable(error)) return null;
      throw error;
    }
  }

  function findVersion(versionId: string) {
    return database.select().from(artworkVersions).where(eq(artworkVersions.versionId, versionId)).get() ?? null;
  }

  function isWithdrawn(providerAssetId: string) {
    return database.select().from(artworkWithdrawals)
      .where(eq(artworkWithdrawals.providerAssetId, providerAssetId)).get() !== undefined;
  }

  async function readFile(versionId: string) {
    const version = findVersion(versionId);
    if (!version || isWithdrawn(version.providerAssetId)) return null;
    const bytes = await readExactBytes(versionId, version.digest);
    return bytes && !isWithdrawn(version.providerAssetId) ? { bytes, contentType: version.contentType } : null;
  }

  function subjectMatch({ mediaType, tmdbId }: TmdbIdentity) {
    return and(eq(artworkPreviewDiscoveries.mediaType, mediaType), eq(artworkPreviewDiscoveries.tmdbId, tmdbId));
  }

  function defaultSlotMatch({ mediaType, tmdbId, seasonNumber, kind }: ArtworkDefaultSlot) {
    return and(eq(artworkDefaultDiscoveries.mediaType, mediaType), eq(artworkDefaultDiscoveries.tmdbId, tmdbId),
      eq(artworkDefaultDiscoveries.seasonNumber, seasonNumber ?? -1), eq(artworkDefaultDiscoveries.kind, kind));
  }

  return {
    findPreview(subject) {
      const discovery = database.select({ checkedAt: artworkPreviewDiscoveries.checkedAt, version: artworkVersions })
        .from(artworkPreviewDiscoveries)
        .leftJoin(artworkVersions, eq(artworkPreviewDiscoveries.versionId, artworkVersions.versionId))
        .where(subjectMatch(subject)).get();
      return discovery ?? null;
    },
    findDefault(slot, width) {
      return database.select({
        checkedAt: artworkDefaultDiscoveries.checkedAt, result: artworkDefaultDiscoveries.result,
        minimumWidth: artworkDefaultDiscoveries.minimumWidth, maximumWidth: artworkDefaultDiscoveries.maximumWidth,
        version: artworkVersions,
      })
        .from(artworkDefaultDiscoveries)
        .leftJoin(artworkVersions, eq(artworkDefaultDiscoveries.versionId, artworkVersions.versionId))
        .where(and(defaultSlotMatch(slot),
          lte(artworkDefaultDiscoveries.minimumWidth, width), gte(artworkDefaultDiscoveries.maximumWidth, width)))
        .orderBy(desc(isNotNull(artworkDefaultDiscoveries.versionId)), desc(artworkDefaultDiscoveries.checkedAt),
          desc(artworkDefaultDiscoveries.minimumWidth))
        .get() ?? null;
    },
    findDefaultFallbacks(slot, width) {
      const { minimumWidth, maximumWidth, versionId, checkedAt } = artworkDefaultDiscoveries;
      return database.select({ version: artworkVersions }).from(artworkDefaultDiscoveries)
        .innerJoin(artworkVersions, eq(versionId, artworkVersions.versionId))
        .where(defaultSlotMatch(slot))
        // Prefer a matching range, the smallest larger rendition, then the largest smaller one.
        .orderBy(desc(sql`${width} BETWEEN ${minimumWidth} AND ${maximumWidth}`), desc(gte(maximumWidth, width)),
          asc(sql`CASE WHEN ${maximumWidth} >= ${width} THEN ${maximumWidth} ELSE -${maximumWidth} END`), desc(checkedAt))
        .all().map(({ version }) => version);
    },
    isWithdrawn,
    async hasLocalFile(versionId) {
      const path = versionPath(versionId);
      if (!path) return false;
      try {
        return (await lstat(path)).isFile();
      } catch (error) {
        if (isUnavailable(error)) return false;
        throw error;
      }
    },
    async hasFile(versionId) {
      return await readFile(versionId) !== null;
    },
    readFile,
    recordPreviewDiscovery(subject, checkedAt, versionId) {
      database.insert(artworkPreviewDiscoveries).values({ ...subject, checkedAt, versionId })
        .onConflictDoUpdate({
          target: [artworkPreviewDiscoveries.mediaType, artworkPreviewDiscoveries.tmdbId],
          set: { checkedAt, versionId: versionId ?? sql`${artworkPreviewDiscoveries.versionId}` },
          setWhere: lte(artworkPreviewDiscoveries.checkedAt, checkedAt),
        }).run();
    },
    recordDefaultDiscovery({ mediaType, tmdbId, seasonNumber, kind }, {
      checkedAt, result, versionId, minimumWidth, maximumWidth,
    }) {
      database.insert(artworkDefaultDiscoveries)
        .values({ mediaType, tmdbId, seasonNumber: seasonNumber ?? -1, kind, checkedAt, result, versionId, minimumWidth, maximumWidth })
        .onConflictDoUpdate({
          target: [artworkDefaultDiscoveries.mediaType, artworkDefaultDiscoveries.tmdbId,
            artworkDefaultDiscoveries.seasonNumber, artworkDefaultDiscoveries.kind,
            artworkDefaultDiscoveries.minimumWidth, artworkDefaultDiscoveries.maximumWidth],
          set: { checkedAt, result, versionId: versionId ?? sql`${artworkDefaultDiscoveries.versionId}` },
          setWhere: lt(artworkDefaultDiscoveries.checkedAt, checkedAt),
        }).run();
    },
    async publishVersion(input, bytes) {
      const byteDigest = digest(bytes);
      const { provider, mediaType, tmdbId, kind, providerAssetId, rendition, seasonNumber } = input;
      const identity = seasonNumber == null ? [mediaType, tmdbId] : [mediaType, tmdbId, seasonNumber];
      const versionId = digest(JSON.stringify([provider, ...identity, kind, providerAssetId, rendition, byteDigest]));
      if (isWithdrawn(providerAssetId)) throw new Error("Artwork was withdrawn.");
      const path = versionPath(versionId);
      if (!path) throw new Error("Artwork requires a persistent application data volume.");

      if (!(await readExactBytes(versionId, byteDigest))) {
        await mkdir(dirname(path), { recursive: true });
        const partial = join(dirname(path), `.${randomUUID()}.partial`);
        try {
          const file = await open(partial, "wx");
          try {
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
          // Concurrent publishers of the same ID have identical bytes.
          await rename(partial, path);
        } finally {
          await rm(partial, { force: true });
        }
      }

      database.insert(artworkVersions).values({ ...input, versionId, digest: byteDigest, acquiredAt: Date.now() })
        .onConflictDoNothing().run();
      const version = findVersion(versionId);
      if (!version) throw new Error("Artwork version was not committed.");
      return version;
    },
  };
}
