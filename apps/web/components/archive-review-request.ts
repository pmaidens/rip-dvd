export class DecisionRejection extends Error {}

export async function postDecision<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (response.ok) return await response.json() as T;
  if (response.status >= 400 && response.status < 500) {
    const { error } = await response.json().catch(() => ({}));
    const reasons = Array.isArray(error?.reasons) ? error.reasons.map(({ message }: { message: string }) => message).join(" ") : "";
    throw new DecisionRejection(typeof error === "string" ? error : reasons || error?.message || "The decision was rejected.");
  }
  throw new Error("Archive Review request unavailable");
}
