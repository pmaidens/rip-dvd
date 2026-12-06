import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { ArtworkCacheAccess, ArtworkDefaultSlot, ArtworkVersion, TmdbIdentity } from "../types.js";
import { artworkDefaultDiscoveries, artworkPreviewDiscoveries, artworkVersions, artworkWithdrawals } from "./schema.js";

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function isUnavailable(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ELOOP");
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function createArtworkCache(database: NodeSQLiteDatabase, databasePath: string): ArtworkCacheAccess & {
  hasExactFile(version: ArtworkVersion): boolean;
} {
  const root = databasePath === ":memory:" ? null : join(dirname(resolve(databasePath)), "artwork", "v1");

  function versionPath(versionId: string) {
    return root && /^[0-9a-f]{64}$/u.test(versionId) ? join(root, versionId.slice(0, 2), versionId) : null;
  }

  async function readExactBytes(versionId: string, expectedDigest: string) {
    const path = versionPath(versionId);
    if (!path) return null;
    try {
      const file = await open(path, readFlags);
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

  async function publishFile(
    versionId: string, byteDigest: string, providerAssetId: string, bytes: Uint8Array, commit: () => boolean,
  ) {
    const path = versionPath(versionId);
    if (!path) throw new Error("Artwork requires a persistent application data volume.");
    const finalize = (staged?: string) => database.transaction(() => {
      if (isWithdrawn(providerAssetId) || !commit()) return false;
      // Publishers of the same ID always have identical bytes.
      if (staged) renameSync(staged, path);
      return true;
    }, { behavior: "immediate" });
    if (await readExactBytes(versionId, byteDigest)) return finalize();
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
      return finalize(partial);
    } finally {
      await rm(partial, { force: true });
    }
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
          eq(artworkDefaultDiscoveries.preferredLanguage, slot.preferredLanguage),
          lte(artworkDefaultDiscoveries.minimumWidth, width), gte(artworkDefaultDiscoveries.maximumWidth, width)))
        .orderBy(desc(isNotNull(artworkDefaultDiscoveries.versionId)), desc(artworkDefaultDiscoveries.checkedAt),
          desc(artworkDefaultDiscoveries.minimumWidth))
        .get() ?? null;
    },
    findDefaultFallbacks(slot, width, languageScope = "preferred") {
      const { minimumWidth, maximumWidth, versionId, checkedAt, preferredLanguage, result } = artworkDefaultDiscoveries;
      const matchesLanguage = eq(preferredLanguage, slot.preferredLanguage);
      const languageFilter = languageScope === "preferred" ? matchesLanguage
        : languageScope === "other" ? ne(preferredLanguage, slot.preferredLanguage) : undefined;
      // Retention records the width of the request, which may exceed the cached rendition.
      const renditionWidth = sql`CASE WHEN ${artworkVersions.rendition} = 'original' THEN ${artworkVersions.width}
        ELSE CAST(substr(${artworkVersions.rendition}, 2) AS INTEGER) END`;
      const fallbackWidth = sql`CASE WHEN ${result} = 'retained' THEN ${renditionWidth} ELSE ${maximumWidth} END`;
      return database.select({ version: artworkVersions }).from(artworkDefaultDiscoveries)
        .innerJoin(artworkVersions, eq(versionId, artworkVersions.versionId))
        .where(and(defaultSlotMatch(slot), languageFilter))
        // Prefer a matching range, the smallest larger rendition, then the largest smaller one.
        .orderBy(desc(sql`${result} != 'retained' AND ${width} BETWEEN ${minimumWidth} AND ${maximumWidth}`),
          desc(gte(fallbackWidth, width)),
          asc(sql`CASE WHEN ${fallbackWidth} >= ${width} THEN ${fallbackWidth} ELSE -${fallbackWidth} END`),
          desc(matchesLanguage), desc(checkedAt), asc(versionId))
        .all().map(({ version }) => version);
    },
    findVersion,
    findPosterVersions({ mediaType, tmdbId }, seasonNumber) {
      return database.select().from(artworkVersions).where(and(
        eq(artworkVersions.mediaType, mediaType), eq(artworkVersions.tmdbId, tmdbId), eq(artworkVersions.kind, "poster"),
        or(isNull(artworkVersions.seasonNumber), seasonNumber === null ? undefined : eq(artworkVersions.seasonNumber, seasonNumber)),
      )).orderBy(desc(artworkVersions.acquiredAt), asc(artworkVersions.versionId)).all();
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
    hasExactFile(version) {
      // The preference write checks file availability inside a synchronous SQLite transaction.
      const path = versionPath(version.versionId);
      if (!path) return false;
      try {
        const file = openSync(path, readFlags);
        try {
          return fstatSync(file).isFile() && digest(readFileSync(file)) === version.digest;
        } finally {
          closeSync(file);
        }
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
    recordDefaultDiscovery({ mediaType, tmdbId, seasonNumber, kind, preferredLanguage }, {
      checkedAt, result, versionId, minimumWidth, maximumWidth,
    }) {
      const priorRankedVersion = sql`case when ${artworkDefaultDiscoveries.result} = 'retained'
        then null else ${artworkDefaultDiscoveries.versionId} end`;
      database.insert(artworkDefaultDiscoveries)
        .values({ mediaType, tmdbId, seasonNumber: seasonNumber ?? -1, kind, preferredLanguage,
          checkedAt, result, versionId, minimumWidth, maximumWidth })
        .onConflictDoUpdate({
          target: [artworkDefaultDiscoveries.mediaType, artworkDefaultDiscoveries.tmdbId,
            artworkDefaultDiscoveries.seasonNumber, artworkDefaultDiscoveries.kind, artworkDefaultDiscoveries.preferredLanguage,
            artworkDefaultDiscoveries.minimumWidth, artworkDefaultDiscoveries.maximumWidth],
          set: { checkedAt, result, versionId: result === "no_matching_language" ? null : versionId ?? priorRankedVersion },
          setWhere: lt(artworkDefaultDiscoveries.checkedAt, checkedAt),
        }).run();
    },
    async publishVersion(input, bytes) {
      const byteDigest = digest(bytes);
      const { provider, mediaType, tmdbId, kind, providerAssetId, rendition, seasonNumber } = input;
      const identity = seasonNumber == null ? [mediaType, tmdbId] : [mediaType, tmdbId, seasonNumber];
      const versionId = digest(JSON.stringify([provider, ...identity, kind, providerAssetId, rendition, byteDigest]));
      const published = await publishFile(versionId, byteDigest, providerAssetId, bytes, () => {
        database.insert(artworkVersions).values({ ...input, versionId, digest: byteDigest, acquiredAt: Date.now() })
          .onConflictDoNothing().run();
        return true;
      });
      if (!published) throw new Error("Artwork was withdrawn.");
      const version = findVersion(versionId);
      if (!version) throw new Error("Artwork version was not committed.");
      return version;
    },
    async restoreVersion(version, bytes) {
      if (digest(bytes) !== version.digest) return "different_bytes";
      const restored = await publishFile(version.versionId, version.digest, version.providerAssetId, bytes,
        () => findVersion(version.versionId)?.digest === version.digest);
      return restored ? "restored" : "unavailable";
    },
  };
}
