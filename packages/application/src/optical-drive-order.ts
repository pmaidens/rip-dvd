import { OpticalDriveOrderSaveError, type ConsistentReadAccess, type DataAccess, type RegisteredOpticalDrive } from "@rip-dvd/data-access";

import { parseMutationKey } from "./mutation-key.js";

function driveNames(registrations: readonly RegisteredOpticalDrive[]): string[] {
  const labels = registrations.map((drive) => drive.displayName?.trim() || "Optical Drive");
  const counts = new Map<string, number>();
  for (const label of labels) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const usedNames = new Set(counts.keys());
  return labels.map((label, index) => {
    if (counts.get(label.toLowerCase()) === 1) return label;
    const numbered = `${label} (drive ${registrations[index]!.registrationNumber})`;
    let name = numbered;
    let suffix = 2;
    while (usedNames.has(name.toLowerCase())) name = `${numbered} (${suffix++})`;
    usedNames.add(name.toLowerCase());
    return name;
  });
}

export function readOpticalDriveOrder(access: ConsistentReadAccess) {
  const { registrations, ...order } = access.opticalDriveOrder.read();
  // Duplicate names use registration positions so a reorder does not rename a drive.
  const names = driveNames(registrations);
  const drives = new Map(registrations.map((drive, index) => [String(drive.id), {
    id: drive.id,
    name: names[index]!,
    hardwareName: [drive.vendor, drive.product].filter(Boolean).join(" ") || null,
    configuration: { enabled: drive.isEnabled },
    connection: {
      state: drive.isPresent ? "connected" as const : "disconnected" as const,
      lastSeenAt: drive.lastSeenAt.toISOString(),
    },
  }]));
  return { schemaVersion: 1 as const, ...order, drives: order.driveIds.map((id) => drives.get(id)!) };
}

export type OpticalDriveOrderReview = ReturnType<typeof readOpticalDriveOrder>;

export function setOpticalDriveOrder(access: DataAccess, input: unknown) {
  const { mutationKey: submittedKey, expectedRevision, membershipToken, driveIds } =
    typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const mutationKey = parseMutationKey(submittedKey);
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      typeof membershipToken !== "string" || !/^[a-f0-9]{64}$/.test(membershipToken) ||
      !Array.isArray(driveIds) || !driveIds.every((id: unknown) => typeof id === "string" && id.trim().length > 0)) {
    throw new OpticalDriveOrderSaveError("INVALID_ARGUMENTS", "Provide the reviewed order revision, membership token and ordered drive IDs.");
  }
  return { schemaVersion: 1 as const, ...access.opticalDriveOrder.save({
    mutationKey, expectedRevision, membershipToken, driveIds,
  }) };
}
