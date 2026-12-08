import type { UnreadableSectorRange } from "./types.js";

export function readBadSectorBitmap(bitmapHex: string, totalSectorCount: number): Buffer {
  const expectedByteCount = Math.ceil(totalSectorCount / 8);
  if (bitmapHex.length !== expectedByteCount * 2 || !/^[0-9a-f]*$/.test(bitmapHex)) {
    throw new Error("DVD recovery helper result is malformed");
  }
  const bytes = Buffer.from(bitmapHex, "hex");
  const trailingBits = totalSectorCount % 8;
  if (trailingBits !== 0 && (bytes[bytes.length - 1]! >> trailingBits) !== 0) {
    throw new Error("DVD recovery helper result is malformed");
  }
  return bytes;
}

export function isBadSector(bitmap: Buffer, lba: number) {
  return (bitmap[Math.floor(lba / 8)]! & (1 << (lba % 8))) !== 0;
}

export function* badSectorRanges(bitmap: Buffer, totalSectorCount: number): Generator<UnreadableSectorRange> {
  let rangeStart: number | undefined;
  for (let lba = 0; lba < totalSectorCount; lba += 1) {
    if (isBadSector(bitmap, lba)) {
      rangeStart ??= lba;
    } else if (rangeStart !== undefined) {
      yield { startLba: rangeStart, sectorCount: lba - rangeStart };
      rangeStart = undefined;
    }
  }
  if (rangeStart !== undefined) yield { startLba: rangeStart, sectorCount: totalSectorCount - rangeStart };
}

export function parseBadSectorBitmap(bitmapHex: string, totalSectorCount: number): UnreadableSectorRange[] {
  return [...badSectorRanges(readBadSectorBitmap(bitmapHex, totalSectorCount), totalSectorCount)];
}
