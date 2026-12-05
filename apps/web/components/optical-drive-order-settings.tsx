"use client";

import type { OpticalDriveOrderReview } from "@rip-dvd/application";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { createMutationKey } from "../lib/mutation-key";

const orderUrl = "/api/optical-drive-order";

async function readOrder(signal?: AbortSignal): Promise<OpticalDriveOrderReview> {
  const response = await fetch(orderUrl, { signal });
  if (!response.ok) throw new Error("The Optical Drive order is unavailable.");
  const order: Partial<OpticalDriveOrderReview> | null = await response.json();
  if (order?.schemaVersion !== 1 || !Number.isSafeInteger(order.revision) ||
      typeof order.membershipToken !== "string" || !Array.isArray(order.driveIds) || !Array.isArray(order.drives)) {
    throw new Error("The Optical Drive order response is invalid.");
  }
  return order as OpticalDriveOrderReview;
}

export function OpticalDriveOrderSettings() {
  const [review, setReview] = useState<OpticalDriveOrderReview | null>(null);
  const [draft, setDraft] = useState<OpticalDriveOrderReview["drives"] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [status, setStatus] = useState<"ready" | "saving" | "uncertain" | "conflict">("ready");
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const pendingKey = useRef<string | null>(null);
  const movedControl = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void readOrder(controller.signal).then((saved) => {
      if (controller.signal.aborted) return;
      setReview(saved);
    }).catch(() => {
      if (!controller.signal.aborted) setProblem("The Optical Drive order is unavailable.");
    });
    return () => controller.abort();
  }, [loadAttempt]);

  useLayoutEffect(() => {
    const control = movedControl.current;
    movedControl.current = null;
    if (control) {
      control.focus({ preventScroll: true });
      control.scrollIntoView({ block: "nearest" });
    }
  }, [draft]);

  const drives = draft ?? review?.drives ?? [];
  const dirty = review !== null && drives.some((drive, index) => drive.id !== review.driveIds[index]);
  const canSave = dirty && (status === "ready" || status === "uncertain");

  function move(index: number, direction: -1 | 1, control: HTMLButtonElement) {
    const target = index + direction;
    if (status !== "ready" || target < 0 || target >= drives.length) return;
    const ordered = [...drives];
    const drive = ordered[index]!;
    ordered[index] = ordered[target]!;
    ordered[target] = drive;
    if (document.activeElement === control) movedControl.current = control;
    setDraft(ordered);
    setMessage(`${drive.name} moved to position ${target + 1} of ${ordered.length}.`);
    setProblem("");
  }

  async function save() {
    if (!review || !canSave) return;
    const mutationKey = pendingKey.current ?? createMutationKey();
    pendingKey.current = mutationKey;
    setStatus("saving");
    setMessage("Saving Optical Drive order…");
    setProblem("");
    try {
      const response = await fetch(orderUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mutationKey, expectedRevision: review.revision,
          membershipToken: review.membershipToken, driveIds: drives.map(({ id }) => id) }),
      });
      if (response.status === 409 || response.status === 400 || response.status === 403) {
        const failure = await response.json();
        pendingKey.current = null;
        setMessage("");
        setProblem(failure?.error?.message ?? "The Optical Drive order could not be saved.");
        setStatus(response.status === 409 ? "conflict" : "ready");
        return;
      }
      if (!response.ok) throw new Error("Save request failed.");
      // A replay may return an older committed order. Show the current setting.
      setReview(await readOrder());
      pendingKey.current = null;
      setDraft(null);
      setStatus("ready");
      setMessage("Optical Drive order saved.");
    } catch {
      setStatus("uncertain");
      setMessage("");
      setProblem("The save could not be confirmed. Retry save to check the same change.");
    }
  }

  function reload() {
    setReview(null);
    setDraft(null);
    setStatus("ready");
    setMessage("");
    setProblem("");
    setLoadAttempt((attempt) => attempt + 1);
  }

  return <section id="optical-drive-order" className="optical-drive-order" aria-labelledby="optical-drive-order-heading">
    <h2 id="optical-drive-order-heading">Optical Drive order</h2>
    <p>This order applies to Disc intake on every client.</p>
    {review === null && !problem && <p>Loading Optical Drives…</p>}
    {review && drives.length === 0 && <p>No Optical Drives registered.</p>}
    {problem && <p role="alert">{problem}</p>}
    {problem && (review === null || status === "conflict") &&
      <button type="button" onClick={reload}>Reload order</button>}
    {drives.length > 1 && <button type="button" aria-disabled={!canSave} onClick={() => void save()}>
      {status === "uncertain" ? "Retry save" : "Save"}
    </button>}
    <p aria-live="polite" aria-atomic="true">{message}</p>
    {drives.length > 0 && <ol className="optical-drive-order-list" aria-label="Registered Optical Drives">
      {drives.map((drive, index) => <li key={drive.id}>
        <div className="optical-drive-order-row">
          <div>
            <strong>{drive.name}</strong>
            <div>{drive.configuration.enabled ? "Enabled" : "Disabled"} · {drive.connection.state === "connected" ? "Connected" : "Disconnected"}</div>
          </div>
          {drives.length > 1 && <div className="optical-drive-order-actions">
            <button type="button" aria-label={`Move up ${drive.name}`} aria-disabled={status !== "ready" || index === 0}
              onClick={(event) => move(index, -1, event.currentTarget)}>Move up</button>
            <button type="button" aria-label={`Move down ${drive.name}`} aria-disabled={status !== "ready" || index === drives.length - 1}
              onClick={(event) => move(index, 1, event.currentTarget)}>Move down</button>
          </div>}
        </div>
      </li>)}
    </ol>}
  </section>;
}
