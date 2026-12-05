import { expect, it } from "vitest";
import { dvdRecoveryNfsMount } from "./dvd-recovery-nfs.js";

it("identifies the same NFS export and directory across remounts", () => {
  const mount = (minor: number, source = "storage.example:/dvd", root = "/") =>
    `32 29 0:${minor} ${root} /library rw - nfs4 ${source} rw`;
  const identify = (mountInfo: string, device: bigint) => dvdRecoveryNfsMount(mountInfo, "/library/originals", device, "dvd-synthetic")?.identity;
  const initial = identify(mount(41), 41n);
  expect(initial).toMatch(/^[0-9a-f]{64}$/);
  expect(identify(mount(42), 42n)).toBe(initial);
  expect(identify(mount(42, "another.example:/dvd"), 42n)).not.toBe(initial);
  expect(identify(mount(42, "storage.example:/dvd", "/different"), 42n)).not.toBe(initial);
  expect(identify(mount(42), 41n)).toBeUndefined();
});

it.each([".dvd-evidence", ".dvd-evidence/dvd-synthetic", ".dvd-evidence/dvd-synthetic/checkpoint.json", "dvd-synthetic.iso"])(
  "rejects a nested bind mount over %s even when its device is the same",
  entry => {
    const mountInfo = `32 29 0:41 / /library rw - nfs4 storage.example:/dvd rw\n` +
      `33 32 0:41 /different /library/originals/${entry} rw - nfs4 storage.example:/dvd rw`;
    expect(dvdRecoveryNfsMount(mountInfo, "/library/originals", 41n, "dvd-synthetic")).toBeNull();
  },
);
