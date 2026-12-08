import { constants, fstatSync, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export function savedRescueFileIdentity(stat: BigIntStats) {
  return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
}

function pathInOriginals(path: string, root: string) {
  if (!isAbsolute(path) || !isAbsolute(root)) return null;
  const canonicalRoot = realpathSync(root);
  const canonical = realpathSync(path);
  const location = relative(canonicalRoot, canonical);
  if (canonical !== path || !location || isAbsolute(location) || location === ".." || location.startsWith(`..${sep}`)) return null;
  return canonical;
}

export function currentSavedRescueFileIdentity(path: string, originalsRoot?: string) {
  try {
    const canonical = originalsRoot === undefined ? (realpathSync(path) === path ? path : null) : pathInOriginals(path, originalsRoot);
    return canonical && savedRescueFileIdentity(lstatSync(canonical, { bigint: true }));
  } catch {
    return null;
  }
}

export class SavedRescueSourceChangedError extends Error {
  constructor() { super("The saved rescue ISO no longer matches the verified source."); }
}

export async function openSavedRescueSource(path: string, originalsRoot: string, identity: string) {
  const current = () => currentSavedRescueFileIdentity(path, originalsRoot) === identity;
  if (!current()) throw new SavedRescueSourceChangedError();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new SavedRescueSourceChangedError(); });
  const assertCurrent = () => {
    if (savedRescueFileIdentity(fstatSync(file.fd, { bigint: true })) !== identity || !current()) {
      throw new SavedRescueSourceChangedError();
    }
  };
  try {
    assertCurrent();
    return { file, assertCurrent };
  } catch (error) {
    await file.close();
    throw error;
  }
}
