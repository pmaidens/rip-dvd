import type { createApplicationOperations } from "@rip-dvd/application";

type Receipt = ReturnType<ReturnType<typeof createApplicationOperations>["submitRearchiveRequest"]>;

export async function submitRearchiveRequest(sourceArchiveId: string, mutationKey: string): Promise<string> {
  const response = await fetch("/api/rearchive-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceArchiveId, mutationKey }),
  });
  if (!response.ok) throw new Error("Re-archive Request creation failed");
  const { archiveRequest } = await response.json() as Receipt;
  return archiveRequest.id;
}
