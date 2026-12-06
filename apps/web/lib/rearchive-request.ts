import type { createApplicationOperations } from "@rip-dvd/application";

import { createMutationKey } from "./mutation-key";

const pendingKeys = new Map<string, string>();

type Receipt = ReturnType<ReturnType<typeof createApplicationOperations>["submitRearchiveRequest"]>;

export async function submitRearchiveRequest(sourceArchiveId: string): Promise<string> {
  const mutationKey = pendingKeys.get(sourceArchiveId) ?? createMutationKey();
  pendingKeys.set(sourceArchiveId, mutationKey);
  const response = await fetch("/api/rearchive-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceArchiveId, mutationKey }),
  });
  if (!response.ok) throw new Error("Re-archive Request creation failed");
  const { archiveRequest } = await response.json() as Receipt;
  if (typeof archiveRequest?.id !== "string") throw new Error("Invalid Re-archive Request receipt");
  pendingKeys.delete(sourceArchiveId);
  return archiveRequest.id;
}
