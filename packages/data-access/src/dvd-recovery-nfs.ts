import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statfsSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

function decodeMountField(field: string) {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)));
}

function exportDigest(source: string, path: string) {
  return createHash("sha256").update(JSON.stringify(["dvd-recovery-nfs-v1", source, path])).digest("hex");
}

/** Match the live mount by device but omit that transient device from its export identity. */
export function dvdRecoveryNfsMount(mountInfo: string, path: string, device: bigint, archiveId: string) {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
  const minor = (device & 0xffn) | ((device >> 12n) & ~0xffn);
  const rows = mountInfo.split("\n").filter(Boolean).map(line => line.split(" "));
  const evidenceRoot = join(path, ".dvd-evidence");
  const archiveEvidence = join(evidenceRoot, archiveId);
  const imagePath = join(path, `${archiveId}.iso`);
  if (rows.some(fields => {
    const mountpoint = decodeMountField(fields[4]);
    return (basename(path) === ".dvd-staging" && mountpoint.startsWith(path + sep)) ||
      mountpoint === imagePath || mountpoint === evidenceRoot || mountpoint === archiveEvidence ||
      mountpoint.startsWith(`${archiveEvidence}${sep}`);
  })) return null;
  const selected = rows.reverse().flatMap(fields => {
    const separator = fields.indexOf("-");
    if (fields[2] !== `${major}:${minor}` || separator < 6 ||
        !["nfs", "nfs4"].includes(fields[separator + 1]) || !fields[separator + 2]) return [];
    const mountpoint = decodeMountField(fields[4]);
    const suffix = relative(mountpoint, path);
    if (suffix === ".." || suffix.startsWith(`..${sep}`)) return [];
    return [{
      mountId: fields[0],
      mountpoint,
      source: decodeMountField(fields[separator + 2]),
      exportPath: join(decodeMountField(fields[3]), suffix),
    }];
  }).sort((left, right) => right.mountpoint.length - left.mountpoint.length)[0];
  return selected ? { identity: exportDigest(selected.source, selected.exportPath), mountId: selected.mountId, device } : null;
}

export function readDvdRecoveryNfsExport(root: string, archiveId: string) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory()) return null;
  if (process.platform === "linux" &&
      BigInt.asUintN(32, statfsSync(root, { bigint: true }).type) === 0x6969n) {
    return dvdRecoveryNfsMount(
      readFileSync("/proc/self/mountinfo", "utf8"), root, stat.dev, archiveId,
    );
  }
  // The worker fixtures supply a simulated NFS destination and use local files.
  return process.env.NODE_ENV === "test"
    ? { identity: exportDigest("synthetic-nfs", root), mountId: "synthetic", device: stat.dev }
    : null;
}


export function isDvdCheckpointImageIdentity(value: string): boolean {
  return /^(?:[0-9]+|nfs:[0-9a-f]{64}):[0-9]+$/.test(value);
}

export function dvdCheckpointImageIdentity(path: string, stat: { dev: bigint; ino: bigint }): string {
  const root = dirname(path);
  if (basename(root) !== ".dvd-staging") return `${stat.dev}:${stat.ino}`;
  const mount = readDvdRecoveryNfsExport(root, basename(path, ".iso"));
  if (mount === null || mount.device !== stat.dev) {
    throw new Error("DVD staging export changed");
  }
  return `nfs:${mount.identity}:${stat.ino}`;
}
