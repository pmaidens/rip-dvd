import type { UnreadableSectorRange } from "./types.js";

export function parseBadSectorBitmap(
  bitmapHex: string,
  totalSectorCount: number,
): UnreadableSectorRange[] {
  const expectedByteCount = Math.ceil(totalSectorCount / 8);
  if (
    bitmapHex.length !== expectedByteCount * 2 ||
    !/^[0-9a-f]*$/.test(bitmapHex)
  ) {
    throw new Error("DVD recovery helper result is malformed");
  }
  const bytes = Buffer.from(bitmapHex, "hex");
  const ranges: UnreadableSectorRange[] = [];
  let rangeStart: number | undefined;
  for (let lba = 0; lba < bytes.length * 8; lba += 1) {
    const isUnreadable =
      (bytes[Math.floor(lba / 8)]! & (1 << (lba % 8))) !== 0;
    if (lba >= totalSectorCount && isUnreadable) {
      throw new Error("DVD recovery helper result is malformed");
    }
    if (lba < totalSectorCount && isUnreadable && rangeStart === undefined) {
      rangeStart = lba;
    } else if (!isUnreadable && rangeStart !== undefined) {
      ranges.push({ startLba: rangeStart, sectorCount: lba - rangeStart });
      rangeStart = undefined;
    }
  }
  if (rangeStart !== undefined) {
    ranges.push({
      startLba: rangeStart,
      sectorCount: totalSectorCount - rangeStart,
    });
  }
  return ranges;
}
