import type { DiscIntakeMutationAction } from "@rip-dvd/application";
import { useEffect, useSyncExternalStore } from "react";

import type { ArchiveDetailOrigin } from "./disc-inspection-navigation";

const responseTimeoutMs = 12_000;
const pendingStorageKey = "rip-dvd.disc-intake.pending-archiving-v1";

export type IntakeSubmission = {
  scope: string;
  action: DiscIntakeMutationAction;
  label: string;
  driveId?: string;
  returnOptions?: { origin?: ArchiveDetailOrigin; focus?: string; previousCursor?: string };
  key: string;
  phase: "sending" | "unconfirmed" | "resolved";
  message: string;
  observedStatus?: string;
  archiveId?: string;
  requestId?: string;
  reviewChanged?: boolean;
};

const empty: readonly IntakeSubmission[] = [];
let submissions = empty;
let restored = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function sameArchivingTarget(left: DiscIntakeMutationAction, right: DiscIntakeMutationAction) {
  return left.target.kind === right.target.kind && left.target.id === right.target.id;
}

function publishSubmissions(entries: readonly IntakeSubmission[]) {
  submissions = entries;
  try {
    const pending = entries.filter(({ phase }) => phase !== "resolved");
    if (pending.length) sessionStorage.setItem(pendingStorageKey, JSON.stringify(pending));
    else sessionStorage.removeItem(pendingStorageKey);
  } catch {
    // Recovery remains available in this page when the browser blocks storage.
  }
  for (const listener of listeners) listener();
}

function update(entry: IntakeSubmission) {
  publishSubmissions([...submissions.filter(({ action }) => !sameArchivingTarget(action, entry.action)), entry]);
}

export function dismissArchivingSubmission(entry: IntakeSubmission) {
  publishSubmissions(submissions.filter((submission) => submission !== entry));
}

export function hasOutstandingArchivingSubmission(action: DiscIntakeMutationAction) {
  return submissions.some((entry) => sameArchivingTarget(entry.action, action) && entry.phase !== "resolved");
}

export function useDiscIntakeSubmissions() {
  useEffect(restoreSubmissions, []);
  return useSyncExternalStore(subscribe, () => submissions, () => empty);
}

function restoreSubmissions() {
  if (restored) return;
  restored = true;
  let saved: IntakeSubmission[];
  try {
    const pending: unknown = JSON.parse(sessionStorage.getItem(pendingStorageKey) ?? "[]");
    if (!Array.isArray(pending)) return;
    saved = pending.filter((entry): entry is IntakeSubmission => entry &&
      (entry.phase === "sending" || entry.phase === "unconfirmed") &&
      typeof entry.key === "string" && typeof entry.scope === "string" &&
      typeof entry.label === "string" && typeof entry.action?.target?.id === "string" &&
      entry.action.review && mutationRequest(entry.action) !== undefined);
  } catch {
    return;
  }
  const recovered = saved.filter((entry) => !submissions.some(({ action }) => sameArchivingTarget(action, entry.action)))
    .map(unconfirmedSubmission);
  if (recovered.length) {
    publishSubmissions([...submissions, ...recovered]);
    for (const entry of recovered) void checkOriginalTarget(entry);
  }
}

function unconfirmedSubmission(entry: IntakeSubmission): IntakeSubmission {
  return { ...entry, phase: "unconfirmed", message: "Outcome not yet confirmed.", observedStatus: undefined };
}

function mutationRequest(action: DiscIntakeMutationAction) {
  const id = encodeURIComponent(action.target.id);
  switch (action.operation) {
    case "request_archive":
    case "request_archive_again":
      return { url: "/api/archive-requests", method: "POST", body: { detectedDiscId: action.target.id } };
    case "retry_inspection":
      return { url: `/api/disc-inspections/${id}/retry`, method: "POST" };
    case "retry_archive":
      return { url: `/api/archive-requests/${id}/retry`, method: "POST" };
    case "cancel_archive":
      return { url: `/api/archive-requests/${id}`, method: "DELETE" };
  }
}

async function checkOriginalTarget(entry: IntakeSubmission) {
  const { kind, id } = entry.action.target;
  const params = new URLSearchParams({ kind, id });
  if (kind !== "detected-discs") params.set("view", "summary");
  let observedStatus = "The original target's current state is unavailable.";
  try {
    const response = await fetch(`/api/operations?${params}`, { cache: "no-store", signal: AbortSignal.timeout(responseTimeoutMs) });
    const { item } = response.ok ? await response.json() : {};
    const status = kind === "detected-discs" ? item?.currentArchiveRequest?.status ?? item?.status : item?.status;
    if (typeof status === "string") observedStatus = `Original target now: ${status.replaceAll("_", " ")}.`;
  } catch {
    // Only an exact replay confirms this submission's outcome.
  }
  if (submissions.includes(entry)) update({ ...entry, observedStatus });
}

export async function submitArchivingAction(entry: IntakeSubmission, refresh: () => void) {
  if (entry.phase === "unconfirmed" ? !submissions.includes(entry) : hasOutstandingArchivingSubmission(entry.action)) return;
  const sending: IntakeSubmission = { ...entry, phase: "sending", message: "Submitting…" };
  update(sending);
  const { url, method, body } = mutationRequest(entry.action);
  try {
    const response = await fetch(url, {
      method, headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(responseTimeoutMs),
      body: JSON.stringify({ ...body, mutationKey: entry.key, review: entry.action.review }),
    });
    if (response.status >= 500) throw new Error("Response unavailable");
    const result = await response.json();
    if (!response.ok) {
      update({
        ...entry, phase: "resolved", message: result.error?.message ??
          (typeof result.error === "string" ? result.error : "Archiving action could not be completed."),
        archiveId: result.error?.current?.savedArchiveId ?? undefined,
        reviewChanged: result.error?.code === "STALE_ARCHIVING_REVIEW",
      });
    } else {
      const outcome = result.archiveRequest ?? result.inspection;
      if (typeof outcome?.id !== "string") throw new Error("Outcome unavailable");
      const requested = entry.action.target.kind === "detected-discs";
      const message = requested ? "Archive Request accepted."
        : entry.action.operation === "cancel_archive"
          ? outcome.status === "cancellation_requested" ? "Running cancellation accepted." : "Archive Request cancelled."
          : "Retry requested.";
      update({ ...entry, phase: "resolved", message, requestId: requested ? outcome.id : undefined });
    }
  } catch {
    const unconfirmed = unconfirmedSubmission(entry);
    update(unconfirmed);
    void checkOriginalTarget(unconfirmed);
  }
  refresh();
}
